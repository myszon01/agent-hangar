/**
 * Reads a pack from a local folder, for development (docs/architecture.md, section 9): the same checks as a
 * tarball's, on what is on disk. A link of any kind (a symbolic link, a Windows junction) is refused rather than
 * followed, and so is a hard link (a file with more than one name) or anything that isn't a plain file or folder.
 * Nothing is written.
 *
 * Against a swap between the check and the read: each file is opened without following a link where the system
 * has O_NOFOLLOW, and without blocking (O_NONBLOCK), so a FIFO put in its place can't hang the load; the open
 * handle must be the file `lstat` saw (same device and inode, a plain file with one name), and after the open its
 * real path must still be the one under the folder's real path, with each folder on the way still the one that was
 * listed. Its bytes are read from that handle, at most the size cap. A folder is checked before and after it is
 * listed too. What remains (a swap and a swap back between these checks) is a known limit: development folders
 * are trusted as the person's own files are, since only their own settings can point Hangar at one (section 9).
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, type Stats } from 'node:fs';
import path from 'node:path';
import { PACK_LIMITS, packPathError } from '../protocol/packs.ts';
import { PackRefusedError, type PackFile } from './tarball.ts';

/** Folders a development checkout has that are never part of a pack. */
const SKIPPED = new Set(['.git', 'node_modules', '.DS_Store']);

export function readPackFolder(root: string): PackFile[] {
  const files: PackFile[] = [];
  let total = 0;
  const folders = new Map<string, Stats>(); // rel of each folder listed ('' for the root) → its lstat
  let realRoot = '';
  const walk = (dir: string, prefix: string, seen: Stats): void => {
    folders.set(prefix, seen);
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
      files.push({ rel, content: readChecked(root, realRoot, rel, stat, folders), executable: (stat.mode & 0o111) !== 0 });
    }
  };
  let top: ReturnType<typeof lstatSync>;
  try {
    top = lstatSync(root);
  } catch {
    throw new PackRefusedError('the pack folder could not be read');
  }
  if (top.isSymbolicLink() || !top.isDirectory()) throw new PackRefusedError('the pack folder is not a plain folder');
  try {
    realRoot = realpathSync.native(root);
  } catch {
    throw new PackRefusedError('the pack folder could not be read');
  }
  walk(root, '', top);
  return files;
}

function same(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

const flag = (name: 'O_NOFOLLOW' | 'O_NONBLOCK'): number => (typeof constants[name] === 'number' ? constants[name] : 0);

/** The file `seen` describes, read through one handle that is checked to be it, still under the folder. */
function readChecked(root: string, realRoot: string, rel: string, seen: Stats, folders: ReadonlyMap<string, Stats>): Buffer {
  const abs = path.join(root, ...rel.split('/'));
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | flag('O_NOFOLLOW') | flag('O_NONBLOCK'));
  } catch {
    throw new PackRefusedError(`${rel} could not be opened as a plain file`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1 || !same(seen, st)) throw new PackRefusedError(`${rel} changed while it was read`);
    // A folder on the way swapped for a link resolves both the lstat and the open through it: check where it is now.
    let real: string;
    try {
      real = realpathSync.native(abs);
    } catch {
      throw new PackRefusedError(`${rel} changed while it was read`);
    }
    if (path.relative(realRoot, real) !== path.join(...rel.split('/'))) throw new PackRefusedError(`${rel} is no longer inside the pack folder`);
    const parts = rel.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      const sub = parts.slice(0, i + 1).join('/');
      const now = lstatSync(path.join(root, ...parts.slice(0, i + 1)));
      const was = folders.get(sub);
      if (was === undefined || now.isSymbolicLink() || !now.isDirectory() || !same(was, now)) throw new PackRefusedError(`a folder changed while it was read (${sub})`);
    }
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
