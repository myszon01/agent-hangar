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
 */

import { execFile } from 'node:child_process';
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

export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!/^GIT_/i.test(key)) out[key] = value;
  return { ...out, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' };
}

function run(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, maxBytes: number): Promise<Run> {
  return new Promise((resolve) => {
    execFile(git, args, { cwd, env, timeout: Math.max(1, timeoutMs), killSignal: 'SIGKILL', maxBuffer: maxBytes, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
      resolve({
        stdout: String(stdout),
        stderr: String(stderr).slice(0, 2000),
        code: e === null ? 0 : typeof e.code === 'number' ? e.code : null,
        timedOut: e?.killed === true && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        cut: e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        missing: e?.code === 'ENOENT',
      });
    });
  });
}

/** Checks a canonical, existing directory. Never throws. */
export async function checkGit(cwd: string, options: { env?: NodeJS.ProcessEnv; git?: string; timeoutMs?: number; now?: () => number } = {}): Promise<GitCheck> {
  const git = options.git ?? 'git';
  const env = gitEnv(options.env ?? process.env);
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? GIT_CHECK_LIMITS.timeoutMs);
  const tooSlow: GitCheck = { state: 'unknown', reason: `git took longer than ${(options.timeoutMs ?? GIT_CHECK_LIMITS.timeoutMs) / 1000} s` };

  // Which filter drivers exist, in every config git would read here (reading config runs nothing).
  const config = await run(git, ['--no-pager', 'config', '-z', '--name-only', '--get-regexp', '^filter\\.'], cwd, env, deadline - now(), GIT_CHECK_LIMITS.maxConfigBytes);
  if (config.missing) return { state: 'unknown', reason: 'git was not found on PATH' };
  if (config.timedOut) return tooSlow;
  if (config.cut) return { state: 'unknown', reason: 'its configuration has too many filters to switch off' };
  // Exit 1 means no key matched.
  if (config.code !== 0 && config.code !== 1) return statusError(config);
  const drivers = filterDriverNames(config.stdout);
  if (drivers === undefined) return { state: 'unknown', reason: 'a filter in its configuration has a name that can\'t be switched off safely' };

  const args = ['--no-pager', '-c', 'core.fsmonitor=false'];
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
  return { state: 'unknown', reason: `git stopped with exit code ${r.code ?? 'unknown'}` };
}
