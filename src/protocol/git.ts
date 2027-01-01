/**
 * The launcher's "git clean" check (docs/architecture.md, section 4.2): what git's output means, and the answer
 * the dashboard gets. Pure, shared with the dashboard; the coordinator runs git (src/coordinator/git-check.ts).
 */

import { isRecord } from './json.ts';

export type GitCheck =
  /** Nothing to commit: no changed, staged or untracked files (ignored files don't count). */
  | { state: 'clean' }
  /** `changed` tracked files (staged or not) and `untracked` new ones; `more` when the output was cut. */
  | { state: 'changes'; changed: number; untracked: number; more: boolean }
  | { state: 'not_repo' }
  /** The folder isn't there (or can't be used); `reason` is the launch's own message for it. */
  | { state: 'no_folder'; reason: string }
  /** git is missing, refused the folder (safe.directory), took too long, or the check could not be made safely. */
  | { state: 'unknown'; reason: string };

export const GIT_CHECK_LIMITS = {
  /** For both git commands together. */
  timeoutMs: 2000,
  /** Output read from `git status`; past it the count says "or more". */
  maxStatusBytes: 256 * 1024,
  maxConfigBytes: 64 * 1024,
} as const;

/**
 * Counts `git status --porcelain=v1 -z --no-renames` entries: `XY path\0`. `??` is untracked; `!!` (ignored) is
 * not asked for and not counted. `cut` means the output stopped at the byte limit, so the last entry may be partial.
 */
export function countPorcelain(output: string, cut: boolean): Extract<GitCheck, { state: 'clean' | 'changes' }> {
  let changed = 0;
  let untracked = 0;
  const entries = output.split('\0');
  // The entry after the last NUL is empty, or partial when the output was cut.
  entries.pop();
  for (const entry of entries) {
    if (entry.length < 4 || entry[2] !== ' ') continue;
    const xy = entry.slice(0, 2);
    if (xy === '??') untracked++;
    else if (xy !== '!!') changed++;
  }
  if (changed === 0 && untracked === 0 && !cut) return { state: 'clean' };
  return { state: 'changes', changed, untracked, more: cut };
}

/**
 * The filter drivers configured anywhere git looks (`git config -z --name-only --get-regexp ^filter\.`), so each
 * can be switched off for the check. Undefined when a name can't be passed back safely as `-c filter.<name>.clean=`
 * (a `=` or a control character in it): then the check is not made.
 */
export function filterDriverNames(output: string): string[] | undefined {
  const names = new Set<string>();
  for (const key of output.split('\0')) {
    if (key === '') continue;
    const lower = key.toLowerCase();
    if (!lower.startsWith('filter.')) continue;
    const last = key.lastIndexOf('.');
    if (last <= 'filter.'.length) continue;
    const name = key.slice('filter.'.length, last);
    // eslint-disable-next-line no-control-regex
    if (name.includes('=') || /[\u0000-\u001f\u007f]/.test(name)) return undefined;
    names.add(name);
  }
  return [...names];
}

/** `POST /api/git-check` body. */
export function parseGitCheckRequest(body: unknown): { cwd: string } | undefined {
  if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body.cwd !== 'string') return undefined;
  if (body.cwd === '' || body.cwd.length > 4096 || body.cwd.includes('\0')) return undefined;
  return { cwd: body.cwd };
}

/** One line for the launcher. */
export function gitCheckText(check: GitCheck): string {
  switch (check.state) {
    case 'clean':
      return 'Git: nothing uncommitted here.';
    case 'changes': {
      const parts: string[] = [];
      const plus = check.more ? ' or more' : '';
      if (check.changed > 0) parts.push(`${check.changed}${plus} changed file${check.changed === 1 && !check.more ? '' : 's'}`);
      if (check.untracked > 0) parts.push(`${check.untracked}${check.changed > 0 ? '' : plus} untracked file${check.untracked === 1 && !check.more ? '' : 's'}`);
      if (parts.length === 0) parts.push('changes');
      // "1 untracked file is" / "3 changed files and 1 untracked file are": the verb agrees with the whole.
      const one = parts.length === 1 && !check.more && check.changed + check.untracked === 1;
      return `Git: ${parts.join(' and ')} ${one ? 'is' : 'are'} not committed yet. The agent will work on top of ${one ? 'it' : 'them'}.`;
    }
    case 'not_repo':
      return 'Not a git repository: nothing to check.';
    case 'no_folder':
      return `Folder: ${check.reason}.`;
    case 'unknown':
      return `Git status unknown: ${check.reason}.`;
  }
}
