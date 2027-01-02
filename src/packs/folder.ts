/**
 * Reads a pack from a local folder, for development (docs/architecture.md, section 9): the same checks as a
 * tarball's, on what is on disk. A link of any kind (a symbolic link, a Windows junction) is refused rather than
 * followed, and so is a hard link (a file with more than one name) or anything that isn't a plain file or folder.
 * Nothing is written.
 *
 * Against a swap between the check and the read: each file is opened without following a link where the system
 * has O_NOFOLLOW, and the open handle must be the file `lstat` saw (same device and inode, still a plain file);
 * its bytes are read from that handle, at most the size cap. A folder is checked the same way before and after it
 * is listed. What remains (a folder swapped and swapped back while it is listed) is a known limit of development
 * packs, which are the person's own folder and labelled not verified (section 9).
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, type Stats } from 'node:fs';
import path from 'node:path';
import { PACK_LIMITS, packPathError } from '../protocol/packs.ts';
import { PackRefusedError, type PackFile } from './tarball.ts';

/** Folders a development checkout has that are never part of a pack. */
const SKIPPED = new Set(['.git', 'node_modules', '.DS_Store']);

export function readPackFolder(root: string): PackFile[] {
  const files: PackFile[] = [];
  let total = 0;
  const walk = (dir: string, prefix: string, seen: Stats): void => {
    const names = readdirSync(dir).sort();
    const after = lstatSync(dir);
    if (after.isSymbolicLink() || !after.isDirectory() || !same(seen, after)) throw new PackRefusedError(`a folder changed while it was read (${prefix || '.'})`);
    for (const name of names) {
      if (SKIPPED.has(name)) continue;
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const bad = packPathError(rel);
      if (bad !== undefined) throw new PackRefusedError(`the folder has ${bad} (${JSON.stringify(rel.slice(0, 80))})`);
      const abs = path.join(dir, name);
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) throw new PackRefusedError(`the folder holds a link (${rel})`);
      if (stat.isDirectory()) {
        walk(abs, rel, stat);
        continue;
      }
      if (!stat.isFile()) throw new PackRefusedError(`the folder holds something other than files and folders (${rel})`);
      // A hard link, as a tarball's is: the same file reachable from outside the pack. Windows reports NTFS hard
      // links in nlink too.
      if (stat.nlink > 1) throw new PackRefusedError(`the folder holds a hard link (${rel})`);
      if (stat.size > PACK_LIMITS.maxFileBytes) throw new PackRefusedError(`${rel} is over ${PACK_LIMITS.maxFileBytes} bytes`);
      total += stat.size;
      if (total > PACK_LIMITS.maxTotalBytes) throw new PackRefusedError(`the pack's files are over ${PACK_LIMITS.maxTotalBytes} bytes in all`);
      if (files.length >= PACK_LIMITS.maxFiles) throw new PackRefusedError(`the pack has more than ${PACK_LIMITS.maxFiles} files`);
      files.push({ rel, content: readChecked(abs, rel, stat), executable: (stat.mode & 0o111) !== 0 });
    }
  };
  let top: ReturnType<typeof lstatSync>;
  try {
    top = lstatSync(root);
  } catch {
    throw new PackRefusedError('the pack folder could not be read');
  }
  if (top.isSymbolicLink() || !top.isDirectory()) throw new PackRefusedError('the pack folder is not a plain folder');
  walk(root, '', top);
  return files;
}

function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** The file `seen` describes, read through one handle that is checked to be it. */
function readChecked(abs: string, rel: string, seen: Stats): Buffer {
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | noFollow);
  } catch {
    throw new PackRefusedError(`${rel} could not be opened as a plain file`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1 || !same(seen, st)) throw new PackRefusedError(`${rel} changed while it was read`);
    const buf = Buffer.alloc(Math.min(st.size, PACK_LIMITS.maxFileBytes) + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, n);
      if (got === 0) break;
      n += got;
    }
    if (n > PACK_LIMITS.maxFileBytes) throw new PackRefusedError(`${rel} is over ${PACK_LIMITS.maxFileBytes} bytes`);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}
