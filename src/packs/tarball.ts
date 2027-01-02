/**
 * Reads a pack's npm tarball (docs/architecture.md, section 9) without trusting it: the integrity is checked by the
 * caller before this runs, and this refuses anything that isn't a plain file or folder inside the package.
 *
 * Only ustar and pax headers are understood (what `npm pack` writes). Links (hard or symbolic), devices, FIFOs and
 * unknown entry types are refused, as are paths that would leave the pack (`packPathError`), the same path twice
 * (also differing only in case, which is one file on Windows and macOS), and anything over PACK_LIMITS. Nothing
 * is written here: the caller gets the files in memory.
 */
import { gunzipSync } from 'node:zlib';
import { PACK_LIMITS, packPathError } from '../protocol/packs.ts';

export interface PackFile {
  /** Path inside the pack, with `/`. */
  rel: string;
  content: Buffer;
  /** Whether the tarball marked it executable (any x bit). */
  executable: boolean;
}

export class PackRefusedError extends Error {}

const BLOCK = 512;

function field(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString('utf8');
}

function octal(header: Buffer, offset: number, length: number, what: string): number {
  const text = field(header, offset, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new PackRefusedError(`the tarball has a bad ${what} field`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new PackRefusedError(`the tarball has a bad ${what} field`);
  return value;
}

function checksumOk(header: Buffer): boolean {
  const stored = octal(header, 148, 8, 'checksum');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  return sum === stored;
}

/** Pax records: `<length> <key>=<value>\n`. Only `path` is used; `linkpath` means a link and is refused. */
function parsePax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) throw new PackRefusedError('the tarball has a bad pax header');
    const length = Number(data.subarray(at, space).toString('ascii'));
    if (!Number.isSafeInteger(length) || length <= space - at || at + length > data.length) throw new PackRefusedError('the tarball has a bad pax header');
    const record = data.subarray(space + 1, at + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq === -1) throw new PackRefusedError('the tarball has a bad pax header');
    out.set(record.slice(0, eq), record.slice(eq + 1));
    at += length;
  }
  return out;
}

/**
 * The files of `tgz`, a gzipped npm tarball, with npm's leading `package/` removed. Throws PackRefusedError,
 * naming the reason, for anything the pack policy doesn't allow.
 */
export function readPackTarball(tgz: Buffer): PackFile[] {
  if (tgz.length > PACK_LIMITS.maxTarballBytes) throw new PackRefusedError(`the tarball is over ${PACK_LIMITS.maxTarballBytes} bytes`);
  // The cap holds the unpacked size too, with room for headers and padding: every allowed pack fits.
  const cap = PACK_LIMITS.maxTotalBytes + (PACK_LIMITS.maxFiles * 3 + 2) * BLOCK;
  let tar: Buffer;
  try {
    tar = gunzipSync(tgz, { maxOutputLength: cap });
  } catch {
    // Over the cap (or not gzip). Unpacked again, to a larger hard cap, only to name the reason (too many files,
    // too many bytes): nothing from this copy is ever accepted.
    let wide: Buffer | undefined;
    try {
      wide = gunzipSync(tgz, { maxOutputLength: REASON_CAP });
    } catch {
      wide = undefined;
    }
    if (wide !== undefined) parseTar(wide);
    throw new PackRefusedError('the tarball is not valid gzip, or unpacks to more than the limit');
  }
  return parseTar(tar);
}

/** How far an over-size tarball is unpacked just to say why it is refused. */
const REASON_CAP = 32 * 1024 * 1024;

function parseTar(tar: Buffer): PackFile[] {
  const files: PackFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  let pax = new Map<string, string>();
  let at = 0;
  while (at + BLOCK <= tar.length) {
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((b) => b === 0)) break; // the end: two zero blocks
    if (!checksumOk(header)) throw new PackRefusedError('the tarball has a header with a bad checksum');
    const size = octal(header, 124, 12, 'size');
    const type = String.fromCharCode(header[156]!);
    const dataStart = at + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new PackRefusedError('the tarball is cut short');
    const data = tar.subarray(dataStart, dataEnd);
    at = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      if (size > 64 * 1024) throw new PackRefusedError('the tarball has an oversized pax header');
      pax = parsePax(data);
      if (pax.has('linkpath')) throw new PackRefusedError('the tarball holds a link');
      continue;
    }
    if (type === 'g') continue; // global pax header: nothing in it is used
    const paxPath = pax.get('path');
    pax = new Map();
    const prefix = field(header, 345, 155);
    const name = paxPath ?? (prefix === '' ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`);
    if (type === '1' || type === '2') throw new PackRefusedError(`the tarball holds a link (${name})`);
    if (type === '5') continue; // folders are made from the files' paths
    if (type !== '0' && type !== '\0' && type !== '7') throw new PackRefusedError(`the tarball holds something other than files and folders (${name})`);
    if (!name.startsWith('package/')) throw new PackRefusedError(`the tarball has a file outside package/ (${name})`);
    const rel = name.slice('package/'.length);
    const bad = packPathError(rel);
    if (bad !== undefined) throw new PackRefusedError(`the tarball has ${bad} (${JSON.stringify(rel.slice(0, 80))})`);
    const folded = rel.toLowerCase();
    if (seen.has(folded)) throw new PackRefusedError(`the tarball has ${rel} twice`);
    seen.add(folded);
    if (size > PACK_LIMITS.maxFileBytes) throw new PackRefusedError(`${rel} is over ${PACK_LIMITS.maxFileBytes} bytes`);
    total += size;
    if (total > PACK_LIMITS.maxTotalBytes) throw new PackRefusedError(`the pack's files are over ${PACK_LIMITS.maxTotalBytes} bytes in all`);
    if (files.length >= PACK_LIMITS.maxFiles) throw new PackRefusedError(`the pack has more than ${PACK_LIMITS.maxFiles} files`);
    const mode = octal(header, 100, 8, 'mode');
    files.push({ rel, content: Buffer.from(data), executable: (mode & 0o111) !== 0 });
  }
  // A file and a folder of the same name (a/b as a file, and a/b/c) can't both be written.
  for (const f of files) {
    const parts = f.rel.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) if (seen.has(parts.slice(0, i).join('/'))) throw new PackRefusedError(`the tarball has ${parts.slice(0, i).join('/')} as both a file and a folder`);
  }
  return files;
}
