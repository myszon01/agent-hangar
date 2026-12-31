/**
 * The coordinator end to end, in-process: start it on a temporary AGENT_HANGAR_HOME, find it the way the CLI does,
 * open the dashboard through a launcher page and exchange the code the page carries.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { CoordinatorUnreachableError, findCoordinator, openDashboard } from '../../src/cli/dashboard.ts';
import { processIdentity } from '../../src/platform/lock.ts';
import { discoveryPath, readDiscovery } from '../../src/coordinator/discovery.ts';
import { startCoordinator } from '../../src/coordinator/main.ts';
import { raw } from './helpers.ts';
import { spawnSync } from 'node:child_process';

/** The PID of a process that has exited. */
const deadPid = (): number => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);

const root = mkdtempSync(path.join(tmpdir(), 'ah-coordmain-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = path.join(root, String(n++));
  return { state: path.join(dir, 'state'), runtime: path.join(dir, 'run'), config: path.join(dir, 'config') };
};
const quiet = () => {};

describe('the coordinator', () => {
  it('starts, is found by the CLI, opens a dashboard through a launcher page, and cleans up', async () => {
    const paths = fresh();
    const coordinator = await startCoordinator(paths, { version: '0.0.0-test', log: quiet, flags: { bind: { port: 0 } } });
    try {
      const discovery = readDiscovery(paths);
      assert.equal(discovery?.port, coordinator.port);
      assert.equal(discovery?.pid, process.pid);
      if (process.platform !== 'win32') assert.equal(statSync(discoveryPath(paths)).mode & 0o777, 0o600);
      const found = await findCoordinator(paths);
      assert.equal(found?.discovery.instanceId, coordinator.instanceId);

      let openedFile: string | undefined;
      const result = await openDashboard(paths, found!, { opener: async (file) => ((openedFile = file), true) });
      assert.equal(result.opened, true);
      assert.ok(openedFile !== undefined && path.dirname(openedFile) === paths.runtime);
      if (process.platform !== 'win32') assert.equal(statSync(openedFile).mode & 0o777, 0o600);
      const page = readFileSync(openedFile, 'utf8');
      const code = /#code=([A-Za-z0-9_-]{22})/.exec(page)?.[1];
      assert.ok(code !== undefined, 'the page carries the code');

      // The browser follows the page and the SPA exchanges the code.
      const exchanged = await raw(coordinator.port, {
        method: 'POST',
        path: '/api/auth/exchange',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${coordinator.port}` },
        body: JSON.stringify({ code }),
      });
      assert.equal(exchanged.status, 200);
      assert.ok(!existsSync(openedFile), 'the coordinator deleted the launcher page');
      const credential = (exchanged.json() as { credential: string }).credential;
      const state = await raw(coordinator.port, { path: '/api/state', headers: { Authorization: `Bearer ${credential}` } });
      assert.equal((state.json() as { instanceId: string }).instanceId, coordinator.instanceId);

      await assert.rejects(openDashboard(paths, found!, { print: true }), /HTTP 401/, "a verified challenge is used once");
      const printed = await openDashboard(paths, (await findCoordinator(paths))!, { print: true });
      assert.match(printed.codeUrl!, new RegExp(`^http://127\\.0\\.0\\.1:${coordinator.port}/#code=[A-Za-z0-9_-]{22}$`));
    } finally {
      await coordinator.close();
    }
    assert.equal(readDiscovery(paths), undefined, 'coordinator.json is removed on close');
    assert.equal(await findCoordinator(paths), undefined);
  });

  it('falls back to another port when the configured one is taken', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const taken = (blocker.address() as { port: number }).port;
    const lines: string[] = [];
    const coordinator = await startCoordinator(fresh(), { version: '0', log: (l) => lines.push(l), flags: { bind: { port: taken } } });
    try {
      assert.notEqual(coordinator.port, taken);
      assert.match(lines.join('\n'), /is in use by another program/);
    } finally {
      await coordinator.close();
      blocker.close();
    }
  });

  it('a stale coordinator.json is not trusted, and leftover launcher pages are swept', async () => {
    const paths = fresh();
    const first = await startCoordinator(paths, { version: '0', log: quiet, flags: { bind: { port: 0 } } });
    const stale = readFileSync(discoveryPath(paths), 'utf8');
    await first.close();
    // As if the coordinator had died: the file stays and names a PID that is gone.
    writeFileSync(discoveryPath(paths), JSON.stringify({ ...JSON.parse(stale), pid: deadPid() }));
    assert.equal(await findCoordinator(paths), undefined, 'the recorded process is gone');

    writeFileSync(path.join(paths.runtime, `open-${'c'.repeat(32)}.html`), 'old');
    writeFileSync(path.join(paths.runtime, 'keep.txt'), 'not ours');
    const second = await startCoordinator(paths, { version: '0', log: quiet, flags: { bind: { port: 0 } } });
    try {
      assert.deepEqual(readdirSync(paths.runtime).filter((f) => f.startsWith('open-')), []);
      assert.ok(existsSync(path.join(paths.runtime, 'keep.txt')));
      assert.equal((await findCoordinator(paths))?.discovery.instanceId, second.instanceId);
    } finally {
      await second.close();
    }
  });

  it('a squatter on a dead coordinator\'s port gets no secret and no proof, and the CLI gives up', async () => {
    const { createServer: createHttp } = await import('node:http');
    const paths = fresh();
    const real = await startCoordinator(paths, { version: '0', log: quiet, flags: { bind: { port: 0 } } });
    const stale = readFileSync(discoveryPath(paths), 'utf8');
    const port = real.port;
    await real.close(); // as if killed with -9: the file stays
    writeFileSync(discoveryPath(paths), stale);

    // Another local user binds the same port and answers like a coordinator.
    const seen: { url: string; auth?: string; body: string }[] = [];
    const squatter = createHttp((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', ...(req.headers.authorization !== undefined && { auth: req.headers.authorization }), body });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/health') return res.end(JSON.stringify({ ok: true, protocol: 1 }));
        if (req.url === '/api/auth/challenge') return res.end(JSON.stringify({ serverNonce: 'f'.repeat(92), proof: 'e'.repeat(64) }));
        res.end(JSON.stringify({ code: 'A'.repeat(22), expiresAt: new Date().toISOString() }));
      });
    });
    await new Promise<void>((r) => squatter.listen(port, '127.0.0.1', r));
    try {
      // The recorded PID is this (live) test process, so only the proof stands between the CLI and the squatter.
      assert.equal(await findCoordinator(paths), undefined);
      assert.deepEqual(seen.map((s) => s.url), ['/api/health', '/api/auth/challenge'], 'it never asked for a launch code');
      const control = readFileSync(path.join(paths.state, 'tokens', 'control'));
      for (const request of seen) {
        assert.equal(request.auth, undefined);
        assert.ok(!request.body.includes(control.toString('base64url')) && !request.body.includes(control.toString('hex')));
      }
      assert.deepEqual(Object.keys(JSON.parse(seen[1]!.body)), ['clientNonce'], 'the challenge carries only a random nonce');

      // With a dead PID in coordinator.json, the CLI doesn't even connect.
      const dead = JSON.parse(stale) as Record<string, unknown>;
      dead['pid'] = deadPid();
      delete dead['identity'];
      writeFileSync(discoveryPath(paths), JSON.stringify(dead));
      seen.length = 0;
      assert.equal(await findCoordinator(paths), undefined);
      assert.equal(seen.length, 0);
    } finally {
      squatter.close();
    }
  });

  it('opening the dashboard works while another process floods the challenge route', async () => {
    const { spawn } = await import('node:child_process');
    const paths = fresh();
    const coordinator = await startCoordinator(paths, { version: '0', log: quiet, flags: { bind: { port: 0 } } });
    const flood = spawn(process.execPath, ['-e', `
      const url = 'http://127.0.0.1:${coordinator.port}/api/auth/challenge';
      const body = JSON.stringify({ clientNonce: 'c'.repeat(64) });
      let sent = 0;
      const loop = async () => { for (;;) { try { await (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).text(); sent++; } catch {} } };
      for (let i = 0; i < 16; i++) loop();
      setInterval(() => process.stdout.write(sent + '\\n'), 200);
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    let sent = 0;
    flood.stdout.setEncoding('utf8').on('data', (chunk: string) => (sent = Number(chunk.trim().split('\n').pop())));
    try {
      while (sent < 500) await new Promise((r) => setTimeout(r, 50));
      let ok = 0;
      for (let i = 0; i < 10; i++) {
        const found = await findCoordinator(paths);
        if (found !== undefined && (await openDashboard(paths, found, { print: true })).codeUrl !== undefined) ok++;
      }
      assert.equal(ok, 10, `opened ${ok} of 10 times while ${sent} challenges were flooding in`);
    } finally {
      flood.kill();
      await coordinator.close();
    }
  });

  it('says plainly when the coordinator is alive but nothing answers', async () => {
    const { createServer: createTcp } = await import('node:net');
    const paths = fresh();
    const coordinator = await startCoordinator(paths, { version: '0', log: quiet, flags: { bind: { port: 0 } } });
    const recorded = JSON.parse(readFileSync(discoveryPath(paths), 'utf8')) as Record<string, unknown>;
    await coordinator.close();
    // A port that accepts connections and never answers, recorded for this (live) process with its identity.
    const silent = createTcp(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const port = (silent.address() as { port: number }).port;
    const identity = processIdentity(process.pid);
    writeFileSync(discoveryPath(paths), JSON.stringify({ ...recorded, pid: process.pid, port, ...(identity !== undefined && { identity }) }));
    try {
      if (identity === undefined) assert.equal(await findCoordinator(paths), undefined, 'no identity: a live PID may be a reused one');
      else await assert.rejects(findCoordinator(paths), (error: Error) => error instanceof CoordinatorUnreachableError && /refusing connections; another process may be flooding it/.test(error.message));
    } finally {
      silent.close();
    }
  });
});
