/**
 * Process-group checks for the session host's group kill (docs/architecture.md, sections 4.3 and 10).
 *
 * Node has no getpgid, so the group and session IDs are read from /proc on Linux and from `ps` on macOS. The
 * host signals a group only when the leader it spawned still leads it.
 */
import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export interface ProcessGroupInfo {
  pgid: number;
  /** The session ID, where the OS exposes it (Linux). */
  sid?: number;
}

/**
 * Parses /proc/<pid>/stat. The command name (field 2) is in parentheses and may itself contain spaces and
 * parentheses, so the fields are counted from the *last* ')'. After it come state (3), ppid (4), pgrp (5) and
 * session (6).
 */
export function parseProcStat(text: string): (ProcessGroupInfo & { state: string }) | undefined {
  const end = text.lastIndexOf(')');
  if (end < 0) return undefined;
  const fields = text.slice(end + 1).trim().split(/\s+/);
  const [state, , pgrp, session] = fields;
  const pgid = Number(pgrp);
  const sid = Number(session);
  if (state === undefined || !Number.isInteger(pgid) || !Number.isInteger(sid)) return undefined;
  return { state, pgid, sid };
}

/** Parses `ps -o pgid=,stat= -p <pid>` output: the group ID and the state letters. */
export function parsePsGroup(text: string): { pgid: number; state: string } | undefined {
  const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(text);
  if (match === null) return undefined;
  return { pgid: Number(match[1]), state: match[2]! };
}

function ps(pid: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'pgid=,stat=', '-p', String(pid)], { timeout: 2000 }, (error, stdout) => resolve(error ? undefined : stdout));
  });
}

/**
 * The group (and on Linux, session) of a live process, or undefined if it is gone, a zombie, or the check
 * can't be made. Zombies count as gone: in a container without a reaping init they linger, and signalling
 * their old group ID would be pointless at best.
 */
export async function readProcessGroup(pid: number, platform: NodeJS.Platform = process.platform): Promise<ProcessGroupInfo | undefined> {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  if (platform === 'linux') {
    try {
      const info = parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      if (info === undefined || info.state === 'Z' || info.state === 'X') return undefined;
      return { pgid: info.pgid, sid: info.sid! };
    } catch {
      return undefined;
    }
  }
  if (platform === 'win32') return undefined;
  const out = await ps(pid);
  const info = out === undefined ? undefined : parsePsGroup(out);
  if (info === undefined || info.state.startsWith('Z')) return undefined;
  return { pgid: info.pgid };
}

/**
 * True if `pid` still leads its own process group (and on Linux its own session), as the session leader that
 * node-pty spawned does. macOS `ps` has no portable session-ID column, so there only the group is checked; the
 * host also only asks while it hasn't seen the leader exit, so the PID can't have been reused.
 */
export async function leadsOwnGroup(pid: number, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const info = await readProcessGroup(pid, platform);
  if (info === undefined) return false;
  return info.pgid === pid && (info.sid === undefined || info.sid === pid);
}

/** Ends a process and everything it started: its process group on POSIX (spawned `detached`), its tree on Windows. */
export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    } else process.kill(-pid, 'SIGKILL');
  } catch {
    // Gone already.
  }
}

/** How a bounded run ended (runBoundedDetailed). */
export type BoundedResult =
  | { kind: 'ok'; stdout: string }
  | { kind: 'failed'; code: number | null }
  | { kind: 'timeout' }
  | { kind: 'too-big' }
  | { kind: 'not-started' }
  | { kind: 'aborted' };

/**
 * Runs a short command off the event loop, as an argument array: its own process group (its tree on Windows), its
 * stdout kept up to `maxBytes`, and the whole group ended at `timeoutMs` or once that much output arrived. Resolves
 * to its stdout, or undefined if it failed, timed out or could not start; never rejects.
 */
export async function runBounded(file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number; maxBytes: number }): Promise<string | undefined> {
  const result = await runBoundedDetailed(file, args, { ...options, overflow: 'truncate' });
  return result.kind === 'ok' ? result.stdout : undefined;
}

/**
 * runBounded, saying how it ended, with optional text on stdin (then closed) and an AbortSignal that ends the
 * group at once. With `overflow: 'refuse'`, output past `maxBytes` ends the group and is `too-big`; with
 * `'truncate'` the first `maxBytes` are the answer. Never rejects.
 */
export function runBoundedDetailed(
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number; maxBytes: number; input?: string; signal?: AbortSignal; overflow?: 'truncate' | 'refuse' },
): Promise<BoundedResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted === true) return resolve({ kind: 'aborted' });
    let out = '';
    let bytes = 0;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, [...args], { env: options.env, ...(options.cwd !== undefined && { cwd: options.cwd }), stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsHide: true });
    } catch {
      return resolve({ kind: 'not-started' });
    }
    const onAbort = () => {
      killTree(child.pid);
      finish({ kind: 'aborted' });
    };
    const finish = (value: BoundedResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      // A grandchild that left the group (setsid) can hold the pipes open past the kill: close our ends, so no
      // descriptor outlives the run.
      child.stdout?.destroy();
      child.stdin?.destroy();
      resolve(value);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ kind: 'timeout' });
    }, options.timeoutMs);
    if (options.input !== undefined) {
      child.stdin!.on('error', () => {});
      child.stdin!.end(options.input);
    }
    child.stdout!.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (bytes + chunk.length > options.maxBytes && options.overflow === 'refuse') {
        killTree(child.pid);
        finish({ kind: 'too-big' });
        return;
      }
      const part = chunk.subarray(0, options.maxBytes - bytes);
      bytes += part.length;
      out += part.toString('utf8');
      if (bytes >= options.maxBytes && options.overflow !== 'refuse') {
        killTree(child.pid);
        finish({ kind: 'ok', stdout: out });
      }
    });
    child.once('error', () => finish({ kind: 'not-started' }));
    child.once('close', (code) => {
      // A grandchild may outlive the command: end the group either way.
      killTree(child.pid);
      finish(code === 0 ? { kind: 'ok', stdout: out } : { kind: 'failed', code });
    });
  });
}
