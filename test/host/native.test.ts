/**
 * Native session host tests: the real PTY module through a real host server and client, on every CI OS
 * (docs/architecture.md, section 13). The "agent" is test/host/fixtures/child.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPtyBackend, ptyBackend } from '../../src/host/backends/pty.ts';
import { HostClient } from '../../src/host/client.ts';
import { HostServer } from '../../src/host/server.ts';
import { hostEndpoint } from '../../src/platform/ipc.ts';
import { parseProcStat } from '../../src/platform/process.ts';

const CHILD = fileURLToPath(new URL('./fixtures/child.mjs', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'ah-native-'));
after(() => rmSync(root, { recursive: true, force: true }));
// Diagnostics: if anything beyond what was active at the start still holds the event loop after the tests (and
// the PTY module's one-second flush), name it in the CI log.
const baseline = process.getActiveResourcesInfo();
after(async () => {
  await new Promise((r) => setTimeout(r, 2500).unref());
  const left = [...process.getActiveResourcesInfo()];
  for (const r of baseline) left.splice(left.indexOf(r), left.includes(r) ? 1 : 0);
  if (left.length > 0) console.error(`native.test.ts: still active after the tests: ${left.join(', ')}`);
  // On Windows a leftover handle (a ConPTY pipe or worker) would keep a host alive after its sessions exit.
  const handles = left.filter((r) => r !== 'Timeout' && r !== 'Immediate');
  if (process.platform === 'win32') assert.deepEqual(handles, [], 'ConPTY handles left open after the sessions exited');
});
const win = process.platform === 'win32';

let server: HostServer;
let client: HostClient;
let n = 0;

beforeEach(async () => {
  checkPtyBackend();
  const secret = randomBytes(32);
  server = new HostServer({ backend: ptyBackend, secret, killTimeouts: { hangupMs: 1500, termMs: 1500, killMs: 3000 } });
  const dir = path.join(root, String(n++));
  const endpoint = hostEndpoint({ state: path.join(dir, 's'), runtime: path.join(dir, 'r'), config: path.join(dir, 'c') });
  await server.listen(endpoint);
  client = await HostClient.connect(endpoint, secret);
});

afterEach(async () => {
  client.close();
  await server.shutdown();
});

/** Collects a session's output and waits for text matching a pattern. */
function output(hostId: string) {
  let text = '';
  const waiters: { pattern: RegExp; resolve: (m: RegExpMatchArray) => void }[] = [];
  client.on('data', (chunk) => {
    if (chunk.hostId !== hostId) return;
    // Strip escape sequences (ConPTY adds titles and repaints).
    // eslint-disable-next-line no-control-regex
    text += new TextDecoder().decode(chunk.data).replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/g, '');
    for (const w of [...waiters]) {
      const m = text.match(w.pattern);
      if (m) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
    }
  });
  return {
    get text() {
      return text;
    },
    wait(pattern: RegExp, ms = 10_000): Promise<RegExpMatchArray> {
      const m = text.match(pattern);
      if (m) return Promise.resolve(m);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; got ${JSON.stringify(text.slice(-500))}`)), ms);
        waiters.push({ pattern, resolve: (match) => (clearTimeout(timer), resolve(match)) });
      });
    },
  };
}

function waitExit(hostId: string, ms = 15_000): Promise<{ exitCode: number; signal?: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for exit')), ms);
    client.on('exit', (e) => {
      if (e.hostId === hostId) {
        clearTimeout(timer);
        resolve(e);
      }
    });
  });
}

/** Alive and not a zombie. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.state !== 'Z';
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    try {
      return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
    } catch {
      return false;
    }
  }
  return true;
}

async function eventually(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

const spawnChild = (mode: string, extra: string[] = []) =>
  client.spawn({
    argv: [process.execPath, CHILD, mode, ...extra],
    cwd: root,
    env: { ...(process.env as Record<string, string>), HANGAR_TEST_MARKER: 'marker-1' },
    cols: 90,
    rows: 30,
  });

describe('session host with the real PTY', () => {
  it('runs a program in a PTY: arguments, size, input, resize and exit code', async () => {
    const info = await spawnChild('echo', ['two words', 'zażółć', '']);
    const out = output(info.hostId);
    await client.attach(info.hostId, 0);
    const ready = await out.wait(/READY (\d+)x(\d+) (\S+) (\[.*\])/);
    assert.deepEqual([ready[1], ready[2], ready[3]], ['90', '30', 'marker-1']);
    assert.deepEqual(JSON.parse(ready[4]!), ['two words', 'zażółć', '']);
    await client.write(info.hostId, 'ping\r');
    await out.wait(/pong/);
    await client.resize(info.hostId, 100, 40);
    await out.wait(/SIZE 100x40/);
    const exited = waitExit(info.hostId);
    await client.write(info.hostId, 'bye\r');
    assert.equal((await exited).exitCode, 7);
    const [listed] = await client.list();
    assert.deepEqual([listed!.running, listed!.exitCode], [false, 7]);
  });

  it('replays output to a client that attaches later, from any offset', async () => {
    const info = await spawnChild('echo');
    const first = output(info.hostId);
    await client.attach(info.hostId, 0);
    await first.wait(/READY/);
    await client.detach(info.hostId);
    const [listed] = await client.list();
    assert.ok(listed!.endOffset > 0);
    const replayed: number[] = [];
    client.on('data', (c) => c.hostId === info.hostId && replayed.push(c.offset));
    const result = await client.attach(info.hostId, 0);
    assert.deepEqual([result.startOffset, result.gap], [0, false]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(replayed[0], 0);
    await client.kill(info.hostId);
  });

  it('kill ends the program and its grandchild', async () => {
    const info = await spawnChild('tree');
    const out = output(info.hostId);
    await client.attach(info.hostId, 0);
    const grandchild = Number((await out.wait(/GRANDCHILD (\d+)/))[1]);
    assert.ok(alive(grandchild));
    const exited = waitExit(info.hostId);
    await client.kill(info.hostId);
    await exited;
    assert.ok(await eventually(() => !alive(grandchild)), `grandchild ${grandchild} still running`);
  });

  it('escalates to SIGKILL for a program that ignores SIGHUP and SIGTERM', { skip: win }, async () => {
    const info = await spawnChild('stubborn');
    const out = output(info.hostId);
    await client.attach(info.hostId, 0);
    await out.wait(/STUBBORN/);
    const exited = waitExit(info.hostId);
    const started = Date.now();
    await client.kill(info.hostId);
    const exit = await exited;
    assert.ok(Date.now() - started >= 2500, 'waited for SIGHUP and SIGTERM first');
    assert.ok(exit.signal === 9 || exit.exitCode !== 0, JSON.stringify(exit));
    assert.match(out.text, /ignored SIGHUP/);
  });

  it('reports a missing program as a spawn failure or an immediate exit, never a hang', async () => {
    const missing = path.join(root, win ? 'no-such-agent.exe' : 'no-such-agent');
    try {
      const info = await client.spawn({ argv: [missing], cwd: root, env: {}, cols: 80, rows: 24 });
      // Unix forks before exec, so the failure shows as an exit.
      const exit = await waitExit(info.hostId).catch(async () => (await client.list())[0]!);
      assert.notEqual(exit.exitCode, 0);
    } catch (error) {
      assert.equal((error as { code?: string }).code, 'spawn_failed');
    }
  });
});
