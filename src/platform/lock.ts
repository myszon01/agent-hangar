/**
 * A cross-process lock on a file (docs/architecture.md, section 8.4): `refs.lock` for the installed copies, and
 * the host log's rotation lock.
 *
 * - The lock is a file created with O_EXCL that holds the holder's PID and its *process identity*, a value that
 *   tells two processes with the same PID apart: the start time from `/proc/<pid>/stat` on Linux (clock ticks),
 *   from `ps -o lstart` on macOS and the BSDs (whole seconds, enough: a PID isn't reused within a second). Windows has no cheap equivalent, so there a live PID always counts as the holder.
 * - A lock is taken over only when its holder is gone: its PID is dead, or a live process with that PID has
 *   another identity (the PID was reused). Never on age: a suspended holder (a sleeping laptop) keeps its lock.
 *   A lock file that doesn't parse is taken over once it is a few seconds old (a holder writes it at once).
 * - A takeover runs under a second O_EXCL file, `<lock>.takeover`, and re-checks that the lock it removes is the
 *   very file it judged stale, so two processes taking over at once can't remove each other's fresh lock.
 * - Waiting is asynchronous (timer backoff), so a coordinator waiting for the lock keeps serving its terminals.
 *   After the wait limit the error names the holder. Not reentrant: code holding a lock must not take it again.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { isRecord, parseJsonStrict } from '../protocol/json.ts';

export const LOCK_LIMITS = {
  waitMs: 10_000,
  /** A lock file that doesn't parse after this long was left half-written by a crash. */
  unparsableStaleMs: 3000,
} as const;

export class LockTimeoutError extends Error {
  override name = 'LockTimeoutError';
}

interface Holder {
  pid: number;
  identity?: string;
  nonce: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The identity of process `pid` (see above), or undefined where it can't be read. */
export function processIdentity(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    if (platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Field 22 (starttime, clock ticks since boot); fields after the command name, which can hold spaces.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[19] !== undefined && /^\d+$/.test(fields[19]) ? `linux:${fields[19]}` : undefined;
    }
    if (platform === 'win32') return undefined;
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return started === '' ? undefined : `ps:${started}`;
  } catch {
    return undefined;
  }
}

let ownIdentity: string | undefined | null = null;
function selfIdentity(): string | undefined {
  if (ownIdentity === null) ownIdentity = processIdentity(process.pid);
  return ownIdentity;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  // A zombie (exited, not yet reaped by its parent, e.g. just after a kill -9) still answers signal 0, but it is
  // dead: it holds no lock and serves nothing.
  return !processIsZombie(pid);
}

/** Whether `/proc/<pid>/stat` text (Linux) says the process has exited (zombie or dead). */
export function statSaysExited(stat: string): boolean {
  const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  return state === 'Z' || state === 'X' || state === 'x';
}

function processIsZombie(pid: number, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (platform === 'linux') return statSaysExited(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    if (platform === 'win32') return false;
    const state = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return state.startsWith('Z');
  } catch {
    return false;
  }
}

function parseHolder(text: string): Holder | undefined {
  const parsed = parseJsonStrict(text);
  if (!parsed.ok || !isRecord(parsed.value)) return undefined;
  const { pid, identity, nonce } = parsed.value;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || typeof nonce !== 'string') return undefined;
  if (identity !== undefined && typeof identity !== 'string') return undefined;
  return { pid, nonce, ...(identity !== undefined && { identity }) };
}

/** Whether the holder recorded in a lock file is gone. */
export function holderIsGone(holder: Holder): boolean {
  if (holder.pid === process.pid) return holder.identity !== selfIdentity(); // our own PID: only a reused one is gone
  if (!processAlive(holder.pid)) return true;
  if (holder.identity === undefined) return false;
  const actual = processIdentity(holder.pid);
  return actual !== undefined && actual !== holder.identity;
}

/**
 * EEXIST: someone holds the lock. On Windows a file that another process is deleting, or has open, also refuses
 * to be created or deleted for a moment (EPERM, EACCES, EBUSY).
 */
function isBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'));
}

function newToken(): string {
  const identity = selfIdentity();
  return JSON.stringify({ pid: process.pid, ...(identity !== undefined && { identity }), nonce: randomBytes(8).toString('hex') });
}

function tryCreate(file: string, token: string): boolean {
  try {
    writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (isBusy(error)) return false;
    throw error;
  }
}

function read(file: string): { text: string; ageMs: number } | undefined {
  try {
    const text = readFileSync(file, 'utf8');
    return { text, ageMs: Date.now() - lstatSync(file).mtimeMs };
  } catch {
    return undefined;
  }
}

/** The lock file's content if it is stale, else undefined. */
function staleContent(file: string): string | undefined {
  const seen = read(file);
  if (seen === undefined) return undefined;
  const holder = parseHolder(seen.text);
  if (holder === undefined) return seen.ageMs > LOCK_LIMITS.unparsableStaleMs ? seen.text : undefined;
  return holderIsGone(holder) ? seen.text : undefined;
}

/** Removes `file` if it still holds exactly `content`. */
function removeIfUnchanged(file: string, content: string): void {
  try {
    if (readFileSync(file, 'utf8') === content) unlinkSync(file);
  } catch {
    // Gone already, or busy (Windows): the next round looks again.
  }
}

/**
 * Takes over a stale lock: under `<lock>.takeover`, re-checks that the lock is (still) stale and removes exactly
 * that file. Returns whether it removed one. A stale takeover guard (its holder gone) is removed the same way.
 */
function takeOver(lock: string, judged: string): boolean {
  const guard = `${lock}.takeover`;
  const token = newToken();
  if (!tryCreate(guard, token)) {
    const staleGuard = staleContent(guard);
    if (staleGuard !== undefined) removeIfUnchanged(guard, staleGuard);
    return false;
  }
  try {
    const now = staleContent(lock);
    if (now === undefined || now !== judged) return false; // released, or replaced by a live holder meanwhile
    removeIfUnchanged(lock, now);
    return true;
  } finally {
    removeIfUnchanged(guard, token);
  }
}

function describeHolder(lock: string): string {
  const seen = read(lock);
  const holder = seen === undefined ? undefined : parseHolder(seen.text);
  if (holder === undefined) return `${lock} is held`;
  const since = seen === undefined ? '' : `, for ${Math.round(seen.ageMs / 1000)} s`;
  return `${lock} is held by PID ${holder.pid}${since}; if that process is not Agent Hangar, or is stuck, end it or remove the file`;
}

export interface LockHandle {
  release(): Promise<void>;
}

/** Acquires the lock, waiting asynchronously up to `waitMs`. */
export async function acquireLock(lock: string, waitMs: number = LOCK_LIMITS.waitMs): Promise<LockHandle> {
  const token = newToken();
  const deadline = Date.now() + waitMs;
  let delay = 2;
  for (;;) {
    if (tryCreate(lock, token)) return { release: () => releaseLock(lock, token) };
    const stale = staleContent(lock);
    if (stale !== undefined && takeOver(lock, stale)) continue;
    if (Date.now() > deadline) throw new LockTimeoutError(`timed out after ${waitMs} ms: ${describeHolder(lock)}`);
    await sleep(delay + Math.floor(Math.random() * delay));
    delay = Math.min(delay * 2, 100);
  }
}

/** Runs `fn` holding the lock. */
export async function withLock<T>(lock: string, fn: () => T | Promise<T>, waitMs?: number): Promise<T> {
  const handle = await acquireLock(lock, waitMs);
  try {
    return await fn();
  } finally {
    await handle.release();
  }
}

async function releaseLock(lock: string, token: string): Promise<void> {
  // On Windows the delete can briefly fail while another process reads the file: retried for up to ~2 s.
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      if (readFileSync(lock, 'utf8') !== token) return; // not ours any more
      unlinkSync(lock);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || !isBusy(error)) return;
      await sleep(50);
    }
  }
}
