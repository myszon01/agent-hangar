/**
 * Process-group checks for the session host's group kill (docs/architecture.md, sections 4.3 and 10).
 *
 * Node has no getpgid, so the group and session IDs are read from /proc on Linux and from `ps` on macOS. The
 * host signals a group only when the leader it spawned still leads it.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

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
    execFile('ps', ['-o', 'pgid=,stat=', '-p', String(pid)], { timeout: 2000 }, (error, stdout) => resolve(error ? undefined : stdout));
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
