/**
 * Reads a pack from a local folder, for development (docs/architecture.md, section 9): the same checks as a
 * tarball's, on what is on disk. A link of any kind (a symbolic link, a Windows junction) is refused rather than
 * followed, and so is anything that isn't a plain file or folder. Nothing is written.
 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PACK_LIMITS, packPathError } from '../protocol/packs.ts';
import { PackRefusedError, type PackFile } from './tarball.ts';

/** Folders a development checkout has that are never part of a pack. */
const SKIPPED = new Set(['.git', 'node_modules', '.DS_Store']);

export function readPackFolder(root: string): PackFile[] {
  const files: PackFile[] = [];
  let total = 0;
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (SKIPPED.has(name)) continue;
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const bad = packPathError(rel);
      if (bad !== undefined) throw new PackRefusedError(`the folder has ${bad} (${JSON.stringify(rel.slice(0, 80))})`);
      const abs = path.join(dir, name);
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) throw new PackRefusedError(`the folder holds a link (${rel})`);
      if (stat.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!stat.isFile()) throw new PackRefusedError(`the folder holds something other than files and folders (${rel})`);
      if (stat.size > PACK_LIMITS.maxFileBytes) throw new PackRefusedError(`${rel} is over ${PACK_LIMITS.maxFileBytes} bytes`);
      total += stat.size;
      if (total > PACK_LIMITS.maxTotalBytes) throw new PackRefusedError(`the pack's files are over ${PACK_LIMITS.maxTotalBytes} bytes in all`);
      if (files.length >= PACK_LIMITS.maxFiles) throw new PackRefusedError(`the pack has more than ${PACK_LIMITS.maxFiles} files`);
      files.push({ rel, content: readFileSync(abs), executable: (stat.mode & 0o111) !== 0 });
    }
  };
  let top: ReturnType<typeof lstatSync>;
  try {
    top = lstatSync(root);
  } catch {
    throw new PackRefusedError('the pack folder could not be read');
  }
  if (top.isSymbolicLink() || !top.isDirectory()) throw new PackRefusedError('the pack folder is not a plain folder');
  walk(root, '');
  return files;
}
