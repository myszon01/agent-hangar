/**
 * The launcher's git check (docs/architecture.md, section 4.2), against real git: read-only, and nothing the
 * repository configures runs. Each trap is first shown to fire under a plain `git status`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { checkGit, gitEnv } from '../../src/coordinator/git-check.ts';
import { countPorcelain, filterDriverNames, gitCheckText, parseGitCheckRequest } from '../../src/protocol/git.ts';

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'ah-git-')));
after(() => rmSync(root, { recursive: true, force: true }));

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const env = gitEnv(process.env);
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
let n = 0;
function repo(): string {
  const dir = path.join(root, `r${n++}`);
  mkdirSync(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'first');
  return dir;
}
/** Same size, newer timestamp: git has to read the file (and run its clean filter) to tell. */
function touchSameSize(file: string, text: string): void {
  writeFileSync(file, text);
  const later = new Date(statSync(file).mtimeMs + 120_000);
  utimesSync(file, later, later);
}

describe('git check: the output', () => {
  it('counts changed and untracked entries, and says when the output was cut', () => {
    assert.deepEqual(countPorcelain('', false), { state: 'clean' });
    assert.deepEqual(countPorcelain(' M a.txt\0M  b.txt\0?? c.txt\0', false), { state: 'changes', changed: 2, untracked: 1, more: false });
    assert.deepEqual(countPorcelain(' M a.txt\0?? c', true), { state: 'changes', changed: 1, untracked: 0, more: true });
    assert.equal(gitCheckText({ state: 'changes', changed: 1, untracked: 2, more: false }), 'Git: 1 changed file and 2 untracked files not committed yet. The agent will work on top of them.');
    assert.equal(gitCheckText({ state: 'clean' }), 'Git: nothing uncommitted here.');
  });

  it('lists filter drivers to switch off, and refuses a name that can\'t be passed back', () => {
    assert.deepEqual(filterDriverNames('filter.lfs.clean\0filter.lfs.process\0filter.a.b.clean\0'), ['lfs', 'a.b']);
    assert.equal(filterDriverNames('filter.x=y.clean\0'), undefined);
    assert.equal(filterDriverNames('filter.x\ny.clean\0'), undefined);
    assert.deepEqual(filterDriverNames(''), []);
  });

  it('takes exactly {cwd}', () => {
    assert.deepEqual(parseGitCheckRequest({ cwd: '/x' }), { cwd: '/x' });
    assert.equal(parseGitCheckRequest({ cwd: '/x', extra: 1 }), undefined);
    assert.equal(parseGitCheckRequest({ cwd: 'a\0b' }), undefined);
  });
});

describe('git check against git', { skip: !hasGit && 'git is not installed' }, () => {
  it('says clean, changes, or not a repository', async () => {
    const dir = repo();
    assert.deepEqual(await checkGit(dir), { state: 'clean' });
    writeFileSync(path.join(dir, 'a.txt'), 'changed a lot\n');
    writeFileSync(path.join(dir, 'new.txt'), 'x');
    assert.deepEqual(await checkGit(dir), { state: 'changes', changed: 1, untracked: 1, more: false });
    const plain = path.join(root, `plain${n++}`);
    mkdirSync(plain);
    // A folder inside no repository (the temp dir is outside this checkout).
    const result = await checkGit(plain, { env: { ...process.env, GIT_CEILING_DIRECTORIES: root } });
    assert.ok(result.state === 'not_repo' || result.state === 'clean', JSON.stringify(result));
  });

  it('runs no filter the repository configures, and writes nothing', async () => {
    const dir = repo();
    writeFileSync(path.join(dir, '.gitattributes'), 'a.txt filter=trap\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'attributes');
    // Configured after the commits, so it is only ever run by a status.
    git(dir, 'config', 'filter.trap.clean', 'echo ran >> FILTER_RAN; cat');
    const index = readFileSync(path.join(dir, '.git', 'index'));
    touchSameSize(path.join(dir, 'a.txt'), 'hellO\n');
    execFileSync('git', ['status', '--porcelain'], { cwd: dir, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } });
    assert.ok(existsSync(path.join(dir, 'FILTER_RAN')), 'a plain git status runs the filter (the trap works)');
    rmSync(path.join(dir, 'FILTER_RAN'));
    touchSameSize(path.join(dir, 'a.txt'), 'hellP\n');
    const result = await checkGit(dir);
    assert.equal(existsSync(path.join(dir, 'FILTER_RAN')), false, 'the check did not run it');
    assert.equal(result.state, 'changes');
    assert.deepEqual(readFileSync(path.join(dir, '.git', 'index')), index, 'the index was not rewritten');
  });

  it('runs no fsmonitor hook', { skip: process.platform === 'win32' && 'a shell script hook' }, async () => {
    const dir = repo();
    const hook = path.join(dir, 'fsmonitor.sh');
    writeFileSync(hook, '#!/bin/sh\necho ran >> "$(dirname "$0")/FSMONITOR_RAN"\n');
    chmodSync(hook, 0o755);
    git(dir, 'config', 'core.fsmonitor', hook);
    execFileSync('git', ['status', '--porcelain'], { cwd: dir, env, stdio: 'ignore' });
    assert.ok(existsSync(path.join(dir, 'FSMONITOR_RAN')), 'a plain git status runs it (the trap works)');
    rmSync(path.join(dir, 'FSMONITOR_RAN'));
    await checkGit(dir);
    assert.equal(existsSync(path.join(dir, 'FSMONITOR_RAN')), false);
  });

  it('ignores GIT_* variables the coordinator inherited', async () => {
    const dir = repo();
    const other = repo();
    writeFileSync(path.join(other, 'a.txt'), 'other repository changed\n');
    assert.deepEqual(await checkGit(dir, { env: { ...process.env, GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other } }), { state: 'clean' });
  });

  it('gives up at the time limit', { skip: process.platform === 'win32' && 'a shell script stands in for git' }, async () => {
    const slow = path.join(root, `slow-git${n++}`);
    writeFileSync(slow, '#!/bin/sh\nexec sleep 10\n');
    chmodSync(slow, 0o755);
    const started = Date.now();
    const result = await checkGit(root, { git: slow, timeoutMs: 300 });
    assert.deepEqual(result, { state: 'unknown', reason: 'git took longer than 0.3 s' });
    assert.ok(Date.now() - started < 3000);
  });

  it('says so when git is missing', async () => {
    assert.deepEqual(await checkGit(root, { git: path.join(root, 'no-such-git') }), { state: 'unknown', reason: 'git was not found on PATH' });
  });
});
