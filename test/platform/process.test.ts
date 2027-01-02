import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { leadsOwnGroup, parseProcStat, parsePsGroup, readProcessGroup, runBoundedDetailed } from '../../src/platform/process.ts';

describe('process group parsing', () => {
  it('counts /proc stat fields from the last parenthesis', () => {
    assert.deepEqual(parseProcStat('1234 (node) S 1 1234 1234 34816 1234 4194560'), { state: 'S', pgid: 1234, sid: 1234 });
    assert.deepEqual(parseProcStat('99 (a) b (c)) R 1 7 8 0'), { state: 'R', pgid: 7, sid: 8 });
    assert.equal(parseProcStat('garbage'), undefined);
  });

  it('parses ps output', () => {
    assert.deepEqual(parsePsGroup(' 4321 Ss\n'), { pgid: 4321, state: 'Ss' });
    assert.equal(parsePsGroup(''), undefined);
  });

  it('refuses PIDs 0 and 1 and negative ones without looking', async () => {
    for (const pid of [0, 1, -5, 1.5]) assert.equal(await readProcessGroup(pid), undefined);
    assert.equal(await leadsOwnGroup(1), false);
  });
});

describe('process groups on this machine', { skip: process.platform === 'win32' }, () => {
  it('reads our own group', async () => {
    const info = await readProcessGroup(process.pid);
    assert.ok(info !== undefined && info.pgid > 0);
  });

  it('sees a detached child as a group (and session) leader, and a gone one as nothing', async () => {
    // detached: true makes the child call setsid() on Unix, like node-pty's session leaders.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    try {
      assert.equal(await leadsOwnGroup(child.pid!), true);
      const notLeader = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      assert.equal(await leadsOwnGroup(notLeader.pid!), false, 'a child in our group does not lead one');
      notLeader.kill('SIGKILL');
    } finally {
      child.kill('SIGKILL');
    }
    await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(await leadsOwnGroup(child.pid!), false);
  });
});

describe('runBoundedDetailed', () => {
  const node = (code: string) => [process.execPath, ['-e', code]] as const;
  const opts = { env: process.env, timeoutMs: 5000, maxBytes: 1024 };
  it('gives it stdin, and says how it ended', async () => {
    const [f, a] = node("let s='';process.stdin.on('data',(d)=>s+=d).on('end',()=>process.stdout.write('got:'+s))");
    assert.deepEqual(await runBoundedDetailed(f, a, { ...opts, input: 'usage-provider/1\n' }), { kind: 'ok', stdout: 'got:usage-provider/1\n' });
    assert.deepEqual(await runBoundedDetailed(...node('process.exit(3)'), opts), { kind: 'failed', code: 3 });
    assert.deepEqual(await runBoundedDetailed(...node('setInterval(() => {}, 1000)'), { ...opts, timeoutMs: 300 }), { kind: 'timeout' });
    assert.deepEqual(await runBoundedDetailed(...node("process.stdout.write('x'.repeat(5000))"), { ...opts, overflow: 'refuse' }), { kind: 'too-big' });
    const cut = await runBoundedDetailed(...node("process.stdout.write('x'.repeat(5000))"), opts);
    assert.ok(cut.kind === 'ok' && cut.stdout.length === 1024, 'truncated by default, as runBounded');
    assert.deepEqual(await runBoundedDetailed('/nonexistent/binary', [], opts), { kind: 'not-started' });
  });

  it('an abort ends it at once', async () => {
    const abort = new AbortController();
    const started = Date.now();
    const run = runBoundedDetailed(...node('setInterval(() => {}, 1000)'), { ...opts, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    assert.deepEqual(await run, { kind: 'aborted' });
    assert.ok(Date.now() - started < 3000);
  });

  it('closes its ends of the pipes when a grandchild that left the group still holds them', { skip: process.platform !== 'linux' }, async () => {
    const { readdirSync, readFileSync, mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = mkdtempSync(path.join(tmpdir(), 'bounded-fd-'));
    const pidFile = path.join(dir, 'pid');
    // The command starts a grandchild in its own session (out of reach of the group kill) that inherits stdout.
    const code = `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`;
    const fds = () => readdirSync('/proc/self/fd').length;
    const before = fds();
    const grandchildren: number[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        assert.deepEqual(await runBoundedDetailed(process.execPath, ['-e', code], { env: process.env, timeoutMs: 700, maxBytes: 1024 }), { kind: 'timeout' });
        grandchildren.push(Number(readFileSync(pidFile, 'utf8')));
      }
      await new Promise((r) => setTimeout(r, 200));
      // Counted while the grandchildren still hold the pipes: none of our ends may stay open.
      assert.ok(fds() <= before + 1, `descriptors before ${before}, after ${fds()}`);
    } finally {
      for (const pid of grandchildren) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
