import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { LockTimeoutError, acquireLock, holderIsGone, processIdentity, statSaysExited, withLock } from '../../src/platform/lock.ts';
import { openLog, rotateLogIfLarge } from '../../src/platform/log.ts';

const root = mkdtempSync(path.join(tmpdir(), 'ah-lock-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = (name = 'x.lock') => path.join(mkdtempSync(path.join(root, `${n++}-`)), name);
const hasIdentity = process.platform !== 'win32';

/** A process that is gone: its PID was real a moment ago. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((r) => child.once('exit', r));
  return child.pid!;
}

/** A live process for the duration of a test. */
function liveChild() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  return { pid: child.pid!, stop: () => child.kill() };
}

const hourAgo = () => new Date(Date.now() - 3600_000);

describe('the file lock', () => {
  it('a process identity is stable and tells two processes apart', { skip: !hasIdentity }, () => {
    const own = processIdentity(process.pid);
    assert.ok(own !== undefined);
    assert.equal(processIdentity(process.pid), own);
    const other = liveChild();
    try {
      const theirs = processIdentity(other.pid);
      assert.ok(theirs !== undefined);
      // Linux start times are in clock ticks; `ps` on macOS gives whole seconds, so two processes started in the
      // same second share an identity there (a PID is not reused that fast).
      if (process.platform === 'linux') assert.notEqual(theirs, own);
    } finally {
      other.stop();
    }
  });

  it('takes over a lock whose holder is dead', async () => {
    const lock = fresh();
    writeFileSync(lock, JSON.stringify({ pid: await deadPid(), nonce: 'old' }));
    const handle = await acquireLock(lock, 2000);
    assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, process.pid);
    await handle.release();
    assert.ok(!existsSync(lock));
  });

  it('never takes over a live holder on age alone (a suspended laptop), and names it after the wait', async () => {
    const holder = liveChild();
    try {
      const lock = fresh();
      const identity = processIdentity(holder.pid);
      writeFileSync(lock, JSON.stringify({ pid: holder.pid, ...(identity !== undefined && { identity }), nonce: 'live' }));
      utimesSync(lock, hourAgo(), hourAgo());
      await assert.rejects(acquireLock(lock, 300), (e: Error) => e instanceof LockTimeoutError && e.message.includes(`PID ${holder.pid}`));
      assert.equal(JSON.parse(readFileSync(lock, 'utf8')).nonce, 'live');
    } finally {
      holder.stop();
    }
  });

  it('takes over a live PID with another identity (a reused PID)', { skip: !hasIdentity }, async () => {
    const holder = liveChild();
    try {
      const lock = fresh();
      writeFileSync(lock, JSON.stringify({ pid: holder.pid, identity: 'linux:1', nonce: 'reused' }));
      const handle = await acquireLock(lock, 2000);
      await handle.release();
    } finally {
      holder.stop();
    }
  });

  it('a zombie (exited, not yet reaped, as just after a kill -9) is gone, not alive', { skip: process.platform === 'win32' }, async () => {
    assert.equal(statSaysExited('123 (node x) Z 1 2 3'), true);
    assert.equal(statSaysExited('123 (a) b) S 1 2 3'), false, 'the command name can hold ") "');
    // sh starts a child, then becomes sleep, which never reaps it: the child stays a zombie while sleep runs.
    const parent = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 5'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const pid = Number(await new Promise<string>((resolve) => parent.stdout.once('data', (d: Buffer) => resolve(String(d).trim()))));
      assert.ok(Number.isInteger(pid) && pid > 0);
      const end = Date.now() + 5000;
      while (!holderIsGone({ pid, nonce: '' }) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      assert.equal(holderIsGone({ pid, nonce: '' }), true);
      assert.equal(holderIsGone({ pid: parent.pid!, nonce: '' }), false, 'its live parent is not');
    } finally {
      parent.kill('SIGKILL');
    }
  });

  it('takes over an unparsable lock once it is old, not while it may be being written', async () => {
    const lock = fresh();
    writeFileSync(lock, '{"pid":');
    await assert.rejects(acquireLock(lock, 300), LockTimeoutError);
    utimesSync(lock, hourAgo(), hourAgo());
    await (await acquireLock(lock, 2000)).release();
  });

  it('waiting does not block the event loop', async () => {
    const lock = fresh();
    const held = await acquireLock(lock);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    await assert.rejects(acquireLock(lock, 400), LockTimeoutError);
    clearInterval(timer);
    await held.release();
    assert.ok(ticks >= 10, `only ${ticks} ticks in 400 ms`);
  });

  it('serializes holders in one process', async () => {
    const lock = fresh();
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        withLock(lock, async () => {
          most = Math.max(most, ++inside);
          await new Promise((r) => setTimeout(r, 2));
          inside--;
        }),
      ),
    );
    assert.equal(most, 1);
  });

  it('concurrent processes taking over one stale lock never end up with two holders', { timeout: 120_000 }, async () => {
    const script = `
      import { writeFileSync, unlinkSync } from 'node:fs';
      import { withLock } from ${JSON.stringify(new URL('../../src/platform/lock.ts', import.meta.url).href)};
      const [lock, marker] = process.argv.slice(1);
      for (let i = 0; i < 4; i++) {
        await withLock(lock, async () => {
          try { writeFileSync(marker, String(process.pid), { flag: 'wx' }); } catch { console.log('DOUBLE'); return; }
          await new Promise((r) => setTimeout(r, 3));
          unlinkSync(marker);
        }, 60000);
      }
    `;
    for (let trial = 0; trial < 8; trial++) {
      const lock = fresh();
      writeFileSync(lock, JSON.stringify({ pid: await deadPid(), nonce: 'stale' }));
      const outputs = await Promise.all(
        Array.from({ length: 6 }, () => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', script, lock, `${lock}.holder`], { stdio: ['ignore', 'pipe', 'inherit'] });
          let out = '';
          child.stdout.on('data', (d) => (out += d));
          return new Promise<string>((resolve) => child.on('exit', (code) => resolve(`${code}:${out}`)));
        }),
      );
      for (const o of outputs) assert.equal(o, '0:', `trial ${trial}: ${o}`);
      assert.ok(!existsSync(lock) && !existsSync(`${lock}.takeover`));
    }
  });
});

describe('rotating logs', () => {
  it('rotates past the cap, and two rotations at once rotate once', async () => {
    const file = fresh('host.log');
    writeFileSync(file, 'a'.repeat(200));
    writeFileSync(`${file}.1`, 'older');
    const results = await Promise.all([rotateLogIfLarge(file, 100), rotateLogIfLarge(file, 100)]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(readFileSync(`${file}.1`, 'utf8'), 'a'.repeat(200), 'the big log is .1, not clobbered by a second rotation');
    assert.ok(!existsSync(file));
  });

  it('a writer rotates its own log while it runs', async () => {
    const file = fresh('host.log');
    const log = openLog(file, 100);
    for (let i = 0; i < 10; i++) log.line(`line ${i} ${'x'.repeat(20)}`);
    await log.flush();
    log.line('after');
    assert.match(readFileSync(`${file}.1`, 'utf8'), /line 0/);
    assert.match(readFileSync(file, 'utf8'), /after/);
    assert.ok(readFileSync(file, 'utf8').length <= 200);
  });
});
