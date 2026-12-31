import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HELP, run } from '../../src/cli/main.ts';
import { defaultAdapters } from '../../src/coordinator/main.ts';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

function capture(argv: string[]) {
  let out = '';
  let err = '';
  const code = run(argv, { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err };
}

describe('agent-hangar CLI', () => {
  it('prints help with no arguments', () => {
    assert.deepEqual(capture([]), { code: 0, out: HELP, err: '' });
  });

  it('lists the agents this build supports, from the adapter registry', () => {
    const labels = [...defaultAdapters().values()].map((a) => a.label);
    assert.deepEqual(labels, ['Claude Code', 'Codex', 'OpenCode', 'pi']);
    assert.match(HELP, /^Supported agents: Claude Code, Codex, OpenCode and pi\.$/m);
    assert.doesNotMatch(HELP, /later steps/);
  });

  it('prints the package version', () => {
    assert.deepEqual(capture(['--version']), { code: 0, out: `${pkg.version}\n`, err: '' });
  });

  it('accepts the short flags -h and -v', () => {
    assert.deepEqual(capture(['-h']), { code: 0, out: HELP, err: '' });
    assert.deepEqual(capture(['-v']), { code: 0, out: `${pkg.version}\n`, err: '' });
  });

  it('exits 1 with a message when AGENT_HANGAR_HOME is relative', () => {
    const saved = process.env['AGENT_HANGAR_HOME'];
    process.env['AGENT_HANGAR_HOME'] = 'relative/dir';
    try {
      const result = capture(['paths']);
      assert.equal(result.code, 1);
      assert.match(result.err, /AGENT_HANGAR_HOME must be an absolute path/);
    } finally {
      if (saved === undefined) delete process.env['AGENT_HANGAR_HOME'];
      else process.env['AGENT_HANGAR_HOME'] = saved;
    }
  });

  it('`<command> --help` prints the help; status and doctor say they come later', async () => {
    const { runAsync } = await import('../../src/cli/main.ts');
    for (const argv of [['start', '--help'], ['stop', '-h'], ['open', '--print', '--help'], ['host', '--help'], ['paths', '--help']]) {
      let out = '';
      assert.equal(await runAsync(argv, { out: (t) => (out += t), err: () => {} }), 0, argv.join(' '));
      assert.match(out, new RegExp(`^Usage: agent-hangar ${argv[0]}\\b`), 'that command\'s own help');
    }
    let err = '';
    assert.equal(await runAsync(['status', '--help'], { out: () => {}, err: (t) => (err += t) }), 2, 'an unknown command errors, --help or not');
    assert.match(err, /not in this build yet/);
    for (const command of ['status', 'doctor']) {
      const result = capture([command]);
      assert.equal(result.code, 2);
      assert.match(result.err, /not in this build yet \(planned for step 10\)/);
    }
  });

  it('exits 2 on an unknown command', () => {
    const result = capture(['frobnicate']);
    assert.equal(result.code, 2);
    assert.match(result.err, /unknown command "frobnicate"/);
  });

  it('runs as a script', () => {
    const script = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
    const output = execFileSync(process.execPath, [script, 'paths'], {
      env: { ...process.env, AGENT_HANGAR_HOME: join(tmpdir(), 'agent-hangar-test-home') },
      encoding: 'utf8',
    });
    const paths = JSON.parse(output) as Record<string, string>;
    assert.deepEqual(Object.keys(paths), ['state', 'runtime', 'config']);
  });
});

describe('agent-hangar start and open', () => {
  it('start runs the coordinator; open --print gives a one-time link; a signal stops it cleanly', { timeout: 60_000 }, async () => {
    const { spawn } = await import('node:child_process');
    const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
    const home = mkdtempSync(join(tmpdir(), 'ah-cli-start-'));
    const main = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
    const env = { ...process.env, AGENT_HANGAR_HOME: home };
    const child = spawn(process.execPath, [main, 'start', '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.resume();
      const port = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no start line: ${out}`)), 20_000);
        child.stdout.on('data', () => {
          const m = /running at http:\/\/127\.0\.0\.1:(\d+)\//.exec(out);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        child.once('exit', (code) => reject(new Error(`exited ${code}: ${out}`)));
      });

      const open = (args: string[]) =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
          const c = spawn(process.execPath, [main, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
          let o = '';
          let e = '';
          c.stdout.on('data', (d) => (o += d));
          c.stderr.on('data', (d) => (e += d));
          c.on('exit', (code) => resolve({ code, out: o, err: e }));
        });
      const printed = await open(['open', '--print']);
      assert.equal(printed.code, 0, printed.err);
      assert.match(printed.out, new RegExp(`^http://127\\.0\\.0\\.1:${port}/#code=[A-Za-z0-9_-]{22}\\n$`));
      assert.match(printed.err, /60 seconds/);

      const second = await open(['start', '--no-open']);
      assert.equal(second.code, 0);
      assert.match(second.out, /already running/);

      // `stop` works the same on every OS (it doesn't rely on a signal handler).
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      const stopped = await open(['stop', '--logout']);
      assert.equal(stopped.code, 0, stopped.err);
      assert.match(stopped.out, /Stopped the coordinator .* signed out every dashboard\. Any sessions still running keep running/);
      assert.equal(await exited, 0);
      assert.ok(!existsSync(join(home, 'state', 'coordinator.json')));
      assert.match((await open(['stop'])).out, /No coordinator is running/);
      assert.equal((await open(['stop', '--bogus'])).code, 2);
      const after = await open(['open', '--print']);
      assert.equal(after.code, 1);
      assert.match(after.err, /no coordinator is running/);

      // A signal stops it cleanly too (Windows has no SIGTERM handler to run: the process is just ended).
      const again = spawn(process.execPath, [main, 'start', '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let againOut = '';
      again.stdout.on('data', (d) => (againOut += d));
      again.stderr.resume();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no start line: ${againOut}`)), 20_000);
        again.stdout.on('data', () => /running at/.test(againOut) && (clearTimeout(timer), resolve()));
      });
      const againExited = new Promise<number | null>((resolve) => again.once('exit', resolve));
      again.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGHUP'); // a closed terminal
      const code = await againExited;
      if (process.platform !== 'win32') {
        assert.equal(code, 0);
        assert.ok(!existsSync(join(home, 'state', 'coordinator.json')));
      }
    } finally {
      child.kill('SIGKILL');
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('two starts at once give one coordinator; the other reports it', { timeout: 60_000 }, async () => {
    const { spawn } = await import('node:child_process');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const home = mkdtempSync(join(tmpdir(), 'ah-cli-twice-'));
    const main = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
    const env = { ...process.env, AGENT_HANGAR_HOME: home };
    const children = [0, 1].map(() => {
      const c = spawn(process.execPath, [main, 'start', '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const state = { out: '', err: '', exit: new Promise<number | null>((resolve) => c.once('exit', resolve)) };
      c.stdout.on('data', (d) => (state.out += d));
      c.stderr.on('data', (d) => (state.err += d));
      return { c, state };
    });
    try {
      // One of them exits, saying another is running; the other keeps running.
      const loser = await Promise.race(children.map(async (x) => (await x.state.exit, x)));
      assert.equal(await loser.state.exit, 0, loser.state.err);
      assert.match(loser.state.out, /already running/);
      const winner = children.find((x) => x !== loser)!;
      for (let i = 0; i < 200 && !/running at/.test(winner.state.out); i++) await new Promise((r) => setTimeout(r, 50));
      assert.match(winner.state.out, /running at/);
      const stop = spawn(process.execPath, [main, 'stop'], { env, stdio: 'ignore' });
      await new Promise((resolve) => stop.once('exit', resolve));
      assert.equal(await winner.state.exit, 0);
    } finally {
      for (const x of children) x.c.kill('SIGKILL');
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects bad options', async () => {
    const { runAsync } = await import('../../src/cli/main.ts');
    let err = '';
    const io = { out: () => {}, err: (t: string) => (err += t) };
    assert.equal(await runAsync(['start', '--port', '80'], io), 2);
    assert.equal(await runAsync(['open', '--no-open'], io), 2);
    assert.equal(await runAsync(['start', '--bogus'], io), 2);
    assert.match(err, /--port needs/);
  });
});
