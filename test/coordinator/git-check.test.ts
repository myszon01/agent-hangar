/**
 * The launcher's git check (docs/architecture.md, section 4.2), against real git: read-only, and nothing the
 * repository configures runs. Each trap is first shown to fire under a plain `git status`.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { checkGit, gitEnv, resolveGit } from '../../src/coordinator/git-check.ts';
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
    assert.equal(gitCheckText({ state: 'changes', changed: 1, untracked: 2, more: false }), 'Git: 1 changed file and 2 untracked files are not committed yet. The agent will work on top of them.');
    assert.equal(gitCheckText({ state: 'clean' }), 'Git: nothing uncommitted here.');
    // The verb agrees: one file is, several are (also when "or more" makes one into many).
    assert.equal(gitCheckText({ state: 'changes', changed: 0, untracked: 1, more: false }), 'Git: 1 untracked file is not committed yet. The agent will work on top of it.');
    assert.equal(gitCheckText({ state: 'changes', changed: 1, untracked: 0, more: true }), 'Git: 1 or more changed files are not committed yet. The agent will work on top of them.');
    assert.equal(gitCheckText({ state: 'changes', changed: 1, untracked: 1, more: false }), 'Git: 1 changed file and 1 untracked file are not committed yet. The agent will work on top of them.');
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

  it('fetches nothing in a partial clone, so no upload-pack or ssh command the repository names runs', { skip: process.platform === 'win32' && 'a shell script stands in for upload-pack' }, async () => {
    // A server whose .gitattributes says `* text=auto`: a status in a blobless clone of it, with .gitattributes
    // only in the index, reads the attributes blob it doesn't have, and git would fetch it lazily.
    const srv = repo();
    writeFileSync(path.join(srv, '.gitattributes'), '* text=auto\n');
    writeFileSync(path.join(srv, 't.txt'), 'hi\n');
    git(srv, 'add', '-A');
    git(srv, 'commit', '-qm', 'attributes');
    git(srv, 'config', 'uploadpack.allowFilter', 'true');
    git(srv, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const clone = path.join(root, `partial${n++}`);
    // The test's own setup may use file:// (the check's guards would refuse it).
    const setup = { ...env, GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '0' };
    execFileSync('git', ['clone', '-q', '--no-local', '--no-checkout', '--filter=blob:none', `file://${srv}`, clone], { env: setup, stdio: 'ignore' });
    git(clone, 'reset', '-q');
    writeFileSync(path.join(clone, 't.txt'), 'hi\n');
    const evil = path.join(root, `upload-pack${n++}.sh`);
    writeFileSync(evil, `#!/bin/sh\necho ran >> "${clone}/UPLOADPACK_RAN"\nexec git-upload-pack "$@"\n`);
    chmodSync(evil, 0o755);
    git(clone, 'config', 'remote.origin.uploadpack', evil);
    git(clone, 'config', 'core.sshCommand', `${evil} ssh`);

    execFileSync('git', ['status', '--porcelain'], { cwd: clone, env: setup, stdio: 'ignore' });
    assert.ok(existsSync(path.join(clone, 'UPLOADPACK_RAN')), 'a plain git status fetches through it (the trap works)');
    // Back to a blob still missing: a fresh clone in the same state.
    rmSync(clone, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', '--no-local', '--no-checkout', '--filter=blob:none', `file://${srv}`, clone], { env: setup, stdio: 'ignore' });
    git(clone, 'reset', '-q');
    writeFileSync(path.join(clone, 't.txt'), 'hi\n');
    git(clone, 'config', 'remote.origin.uploadpack', evil);
    const result = await checkGit(clone);
    assert.equal(existsSync(path.join(clone, 'UPLOADPACK_RAN')), false, 'the check fetched nothing');
    // Whether git can answer without the missing blob depends on its version (2.43 stops, 2.56 carries on): either
    // it answers from what it has, or the check says why it can't tell, not just git's exit code.
    if (result.state === 'unknown') assert.deepEqual(result, { state: 'unknown', reason: "this repository needs data git would have to fetch, and Hangar doesn't fetch" });
    else assert.equal(result.state, 'changes', JSON.stringify(result));
    // Both are set (GIT_NO_LAZY_FETCH needs git 2.44; an empty GIT_ALLOW_PROTOCOL allows no transport on any version).
    assert.equal(gitEnv({}).GIT_ALLOW_PROTOCOL, '');
    assert.equal(gitEnv({}).GIT_NO_LAZY_FETCH, '1');
    assert.equal(gitEnv({ GIT_ALLOW_PROTOCOL: 'file' }).GIT_ALLOW_PROTOCOL, '', 'an inherited value is replaced');
  });

  it('runs no remote helper from the folder, even on a git that ignores GIT_NO_LAZY_FETCH', { skip: process.platform === 'win32' && 'a shell script stands in for git' }, async () => {
    const srv = repo();
    writeFileSync(path.join(srv, '.gitattributes'), '* text=auto\n');
    writeFileSync(path.join(srv, 't.txt'), 'hi\n');
    git(srv, 'add', '-A');
    git(srv, 'commit', '-qm', 'attributes');
    git(srv, 'config', 'uploadpack.allowFilter', 'true');
    git(srv, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const setup = { ...env, GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '0' };
    const marker = path.join(root, `helper-ran${n++}`);
    const prepare = () => {
      const clone = path.join(root, `vcs${n++}`);
      execFileSync('git', ['clone', '-q', '--no-local', '--no-checkout', '--filter=blob:none', `file://${srv}`, clone], { env: setup, stdio: 'ignore' });
      git(clone, 'reset', '-q');
      writeFileSync(path.join(clone, 't.txt'), 'hi\n');
      // A remote helper named "none" in the folder, which an empty PATH entry would find.
      writeFileSync(path.join(clone, 'git-remote-none'), `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`);
      chmodSync(path.join(clone, 'git-remote-none'), 0o755);
      git(clone, 'config', 'remote.origin.vcs', 'none');
      return clone;
    };
    const pathWithCwd = `:${process.env['PATH'] ?? ''}`;
    // The trap works with GIT_ALLOW_PROTOCOL=none and the empty PATH entry (what the check used to pass).
    const first = prepare();
    // (status then fails: the helper exits 1)
    spawnSync('git', ['status', '--porcelain'], { cwd: first, env: { ...env, PATH: pathWithCwd, GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '0' }, stdio: 'ignore' });
    assert.ok(existsSync(marker), 'with "none" the helper runs (the trap works)');
    rmSync(marker);
    // The check, through a git that drops GIT_NO_LAZY_FETCH (like git before 2.44), with the empty PATH entry.
    const clone = prepare();
    const oldGit = path.join(root, `old-git${n++}`);
    writeFileSync(oldGit, `#!/bin/sh\nunset GIT_NO_LAZY_FETCH\nexec ${JSON.stringify(resolveGit(process.env)!)} "$@"\n`);
    chmodSync(oldGit, 0o755);
    await checkGit(clone, { env: { ...process.env, PATH: pathWithCwd }, git: oldGit });
    assert.equal(existsSync(marker), false, 'no helper ran');
    assert.equal(gitEnv({ PATH: ':/usr/bin:bin:/bin' }, 'linux').PATH, '/usr/bin:/bin', 'empty and relative PATH entries are dropped');
    assert.equal(gitEnv({ Path: 'C:\\Git\\cmd;;.\\x' }, 'win32').Path, 'C:\\Git\\cmd');
  });

  it('at the time limit ends what git started too, not only git', { skip: process.platform === 'win32' && 'a shell script stands in for git' }, async () => {
    const marker = path.join(root, `grandchild${n++}`);
    const slow = path.join(root, `slow-tree${n++}`);
    // A child that outlives the script unless its process group is killed: it writes the marker after 1.5 s.
    writeFileSync(slow, `#!/bin/sh\n(sleep 1.5; echo alive > "${marker}") &\nexec sleep 10\n`);
    chmodSync(slow, 0o755);
    assert.deepEqual(await checkGit(root, { git: slow, timeoutMs: 300 }), { state: 'unknown', reason: 'git took longer than 0.3 s' });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(existsSync(marker), false, 'the grandchild was killed with its group');
  });

  it('finds git on PATH by absolute entries only, never in the folder being checked', () => {
    const dir = path.join(root, `pathdir${n++}`);
    mkdirSync(dir);
    const name = process.platform === 'win32' ? 'git.exe' : 'git';
    writeFileSync(path.join(dir, name), '');
    chmodSync(path.join(dir, name), 0o755);
    assert.equal(resolveGit({ PATH: `.${path.delimiter}relative${path.delimiter}${dir}`, Path: `.${path.delimiter}${dir}` }), path.join(dir, name));
    assert.equal(resolveGit({ PATH: '.', Path: '.' }), undefined);
    // On Windows only git.exe: a git.cmd would need cmd.exe.
    assert.equal(resolveGit({ Path: dir, PATHEXT: '.CMD;.EXE' }, 'win32') === undefined || resolveGit({ Path: dir }, 'win32')!.toLowerCase().endsWith('.exe'), true);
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
