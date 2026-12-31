/**
 * Append-only log files that stay bounded: past `maxBytes` the file is renamed to `<file>.1` (replacing the
 * previous one) and a new file is started. Rotation runs under `<file>.lock` (src/platform/lock.ts) and re-checks
 * the size there, so two processes rotating at once (a host writing and a coordinator starting another) never
 * rotate twice and lose the previous `.1`.
 */
import { appendFileSync, chmodSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir } from './ipc.ts';
import { withLock } from './lock.ts';

export const LOG_MAX_BYTES = 10 * 1024 * 1024;

const sizeOf = (file: string) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/** Rotates `file` to `<file>.1` if it is over `maxBytes`. Never throws: a log that can't rotate keeps growing. */
export async function rotateLogIfLarge(file: string, maxBytes: number = LOG_MAX_BYTES): Promise<boolean> {
  if (sizeOf(file) <= maxBytes) return false;
  try {
    return await withLock(`${file}.lock`, () => {
      if (sizeOf(file) <= maxBytes) return false; // someone else rotated it while we waited
      renameSync(file, `${file}.1`);
      return true;
    });
  } catch {
    return false;
  }
}

export interface LogWriter {
  /** Appends one line (a newline is added). Never throws. */
  line(text: string): void;
  /** Resolves once a rotation in progress has finished. */
  flush(): Promise<void>;
}

/** A log the process writes itself, 0600, rotated when it passes `maxBytes`. */
export function openLog(file: string, maxBytes: number = LOG_MAX_BYTES): LogWriter {
  ensurePrivateDir(path.dirname(file));
  let size = sizeOf(file);
  let rotating: Promise<void> = Promise.resolve();
  let inFlight = false;
  return {
    line(text) {
      const bytes = Buffer.byteLength(text) + 1;
      try {
        appendFileSync(file, `${text}\n`, { mode: 0o600 });
        if (size === 0 && process.platform !== 'win32') chmodSync(file, 0o600);
        size += bytes;
      } catch {
        return;
      }
      if (size > maxBytes && !inFlight) {
        inFlight = true;
        rotating = rotateLogIfLarge(file, maxBytes).then(() => {
          size = sizeOf(file);
          inFlight = false;
        });
      }
    },
    flush: () => rotating,
  };
}
