/**
 * Atomic files (docs/architecture.md, section 8.2): write to `<file>.<pid>.<random>.tmp`, fsync, rename. On
 * Windows a rename onto a file another process has open fails with EPERM or EBUSY for a moment, so it is retried
 * for up to 1 s. Reads are bounded: an oversized file is refused, never read whole.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir } from './ipc.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Writes `text` to `file` atomically with mode 0600. The directory must exist (or `ensureDir` is set). */
export async function writeFileAtomic(file: string, text: string, options: { ensureDir?: boolean } = {}): Promise<void> {
  if (options.ensureDir === true) ensurePrivateDir(path.dirname(file));
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    const bytes = Buffer.from(text, 'utf8');
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const deadline = Date.now() + 1000;
  for (;;) {
    try {
      renameSync(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && Date.now() < deadline) {
        await sleep(20);
        continue;
      }
      try {
        unlinkSync(temp);
      } catch {
        // Best effort.
      }
      throw error;
    }
  }
}

export type BoundedRead = { ok: true; text: string } | { ok: false; reason: 'missing' | 'too_large' | 'not_a_file' };

/** Reads a UTF-8 file of at most `maxBytes`. */
export function readFileBounded(file: string, maxBytes: number): BoundedRead {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: 'missing' };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'not_a_file' };
    if (stat.size > maxBytes) return { ok: false, reason: 'too_large' };
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = readSync(fd, buffer, read, stat.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return { ok: true, text: buffer.subarray(0, read).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}
