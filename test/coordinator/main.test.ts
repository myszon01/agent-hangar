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
import { findCoordinator, openDashboard } from '../../src/cli/dashboard.ts';
import { discoveryPath, readDiscovery } from '../../src/coordinator/discovery.ts';
import { startCoordinator } from '../../src/coordinator/main.ts';
import { raw } from './helpers.ts';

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
      assert.equal((await findCoordinator(paths))?.instanceId, coordinator.instanceId);

      let openedFile: string | undefined;
      const result = await openDashboard(paths, discovery!, { opener: async (file) => ((openedFile = file), true) });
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

      const printed = await openDashboard(paths, discovery!, { print: true });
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
      assert.match(lines.join('\n'), /is taken/);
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
    writeFileSync(discoveryPath(paths), stale);
    assert.equal(await findCoordinator(paths), undefined, 'nothing answers on that port as that instance');

    writeFileSync(path.join(paths.runtime, `open-${'c'.repeat(32)}.html`), 'old');
    writeFileSync(path.join(paths.runtime, 'keep.txt'), 'not ours');
    const second = await startCoordinator(paths, { version: '0', log: quiet, flags: { bind: { port: 0 } } });
    try {
      assert.deepEqual(readdirSync(paths.runtime).filter((f) => f.startsWith('open-')), []);
      assert.ok(existsSync(path.join(paths.runtime, 'keep.txt')));
      assert.equal((await findCoordinator(paths))?.instanceId, second.instanceId);
    } finally {
      await second.close();
    }
  });
});
