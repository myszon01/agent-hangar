/**
 * The launcher's "git clean" check (docs/architecture.md, section 4.2): `git status` in the folder, read-only,
 * without running anything the repository configures.
 *
 * - Argument arrays, no shell; one deadline (2 s) for both git commands, then they are killed.
 * - Read-only: GIT_OPTIONAL_LOCKS=0, so status doesn't refresh or write the index.
 * - No repository-configured commands: `core.fsmonitor=false` (a hook program otherwise), every configured
 *   filter driver's `clean` and `process` emptied (status runs `clean` to compare a file whose timestamp changed),
 *   submodules ignored (so no git runs in them), no pager. Status runs no hooks, aliases, textconv or external diff.
 * - The coordinator's own GIT_* variables are dropped, so a GIT_DIR or GIT_CONFIG_* it inherited doesn't apply.
 * - No fetch and no transport, so no program the repository names for one (`remote.<name>.uploadpack`,
 *   `core.sshCommand`, a credential helper) runs: a partial clone's status would otherwise lazily fetch a missing
 *   blob (for `text=auto` or `core.autocrlf`). Both are set: GIT_NO_LAZY_FETCH=1 (git 2.44+; older
 *   git ignores it) and an empty GIT_ALLOW_PROTOCOL (every version; empty allows no transport, where "none" would
 *   still allow a remote helper named git-remote-none, e.g. through `remote.<name>.vcs`). PATH keeps its absolute
 *   entries only, so no helper is found in the folder. `-c protocol.allow=never`, `-c core.sshCommand=false` and an
 *   empty `core.askPass` add to them.
 * - git is found on PATH once, absolute entries only (so never in the folder being checked, which Windows would
 *   search first), `.exe` only on Windows; at the deadline the whole process group is killed (the tree on
 *   Windows), so nothing git started lives on.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { absolutePathEntries, resolveExecutable } from '../platform/which.ts';
import { GIT_CHECK_LIMITS, countPorcelain, filterDriverNames, type GitCheck } from '../protocol/git.ts';

interface Run {
  stdout: string;
  stderr: string;
  code: number | null;
  /** Killed at the time limit. */
  timedOut: boolean;
  /** Output stopped at the byte limit. */
  cut: boolean;
  /** git could not be started at all. */
  missing: boolean;
}

export function gitEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^GIT_/i.test(key)) continue;
    // PATH with absolute entries only, so a helper git looks up there (git-remote-<x>) is never one in the folder.
    out[key] = /^path$/i.test(key) && value !== undefined ? absolutePathEntries(value, platform) : value;
  }
  return {
    ...out,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    // Empty: no transport at all. "none" would allow one, a remote helper named git-remote-none.
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    LC_ALL: 'C',
  };
}

/** The options every git command of the check gets, before its own. */
export const GIT_SAFE_OPTIONS = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'core.sshCommand=false', '-c', 'core.askPass='] as const;

const resolved = new Map<string, string | undefined>();
/** git's absolute path from PATH (cached per PATH), never from the folder being checked. */
export function resolveGit(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  const key = `${platform}\0${env['PATH'] ?? ''}\0${env['Path'] ?? ''}`;
  if (!resolved.has(key)) resolved.set(key, resolveExecutable('git', platform === 'win32' ? { ...env, PATHEXT: '.exe' } : env, platform));
  return resolved.get(key);
}

/** Ends a process and everything it started: its process group on POSIX, its tree on Windows. */
function killTree(pid: number | undefined): void {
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

function run(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, maxBytes: number): Promise<Run> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let timedOut = false;
    let cut = false;
    let done = false;
    // Its own process group (POSIX), so the deadline ends whatever git started too.
    const child = spawn(git, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    const finish = (result: Omit<Run, 'stdout' | 'stderr' | 'timedOut' | 'cut'>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr.slice(0, 2000), timedOut, cut, ...result });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      finish({ code: null, missing: false });
    }, Math.max(1, timeoutMs));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (cut) return;
      const room = maxBytes - bytes;
      const size = Buffer.byteLength(chunk);
      if (size > room) {
        stdout += Buffer.from(chunk).subarray(0, room).toString('utf8');
        cut = true;
        killTree(child.pid);
        finish({ code: null, missing: false });
        return;
      }
      bytes += size;
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => finish({ code: null, missing: error.code === 'ENOENT' }));
    child.on('close', (code) => {
      // A group leader that exited can leave children behind in its group: they go too.
      if (process.platform !== 'win32') killTree(child.pid);
      finish({ code, missing: false });
    });
  });
}

/** Checks a canonical, existing directory. Never throws. */
export async function checkGit(cwd: string, options: { env?: NodeJS.ProcessEnv; git?: string; timeoutMs?: number; now?: () => number } = {}): Promise<GitCheck> {
  const env = gitEnv(options.env ?? process.env);
  const git = options.git ?? resolveGit(options.env ?? process.env);
  if (git === undefined) return { state: 'unknown', reason: 'git was not found on PATH' };
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? GIT_CHECK_LIMITS.timeoutMs);
  const tooSlow: GitCheck = { state: 'unknown', reason: `git took longer than ${(options.timeoutMs ?? GIT_CHECK_LIMITS.timeoutMs) / 1000} s` };

  // Which filter drivers exist, in every config git would read here (reading config runs nothing).
  const config = await run(git, [...GIT_SAFE_OPTIONS, 'config', '-z', '--name-only', '--get-regexp', '^filter\\.'], cwd, env, deadline - now(), GIT_CHECK_LIMITS.maxConfigBytes);
  if (config.missing) return { state: 'unknown', reason: 'git was not found on PATH' };
  if (config.timedOut) return tooSlow;
  if (config.cut) return { state: 'unknown', reason: 'its configuration has too many filters to switch off' };
  // Exit 1 means no key matched.
  if (config.code !== 0 && config.code !== 1) return statusError(config);
  const drivers = filterDriverNames(config.stdout);
  if (drivers === undefined) return { state: 'unknown', reason: 'a filter in its configuration has a name that can\'t be switched off safely' };

  const args: string[] = [...GIT_SAFE_OPTIONS];
  for (const name of drivers) args.push('-c', `filter.${name}.clean=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`);
  args.push('status', '--porcelain=v1', '-z', '--no-renames', '--ignore-submodules=all', '--untracked-files=normal');
  const remaining = deadline - now();
  if (remaining <= 0) return tooSlow;
  const status = await run(git, args, cwd, env, remaining, GIT_CHECK_LIMITS.maxStatusBytes);
  if (status.timedOut) return tooSlow;
  if (status.cut) return countPorcelain(status.stdout, true);
  if (status.code !== 0) return statusError(status);
  return countPorcelain(status.stdout, false);
}

function statusError(r: Run): GitCheck {
  if (/not a git repository/i.test(r.stderr)) return { state: 'not_repo' };
  if (/dubious ownership/i.test(r.stderr)) return { state: 'unknown', reason: 'git doesn\'t trust this folder (it belongs to another user; see git\'s safe.directory)' };
  // A partial clone missing an object: the fetch it would need is exactly what the guards refuse.
  if (/could not fetch .* from promisor remote|lazy fetching disabled|transport '[^']*' not allowed/i.test(r.stderr)) {
    return { state: 'unknown', reason: "this repository needs data git would have to fetch, and Hangar doesn't fetch" };
  }
  return { state: 'unknown', reason: `git stopped with exit code ${r.code ?? 'unknown'}` };
}
