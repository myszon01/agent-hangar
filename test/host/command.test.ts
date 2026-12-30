/** `agent-hangar host` end to end: the real CLI entry, a temporary AGENT_HANGAR_HOME, a client with the secret. */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HostClient } from '../../src/host/client.ts';
import { hostEndpoint } from '../../src/platform/ipc.ts';
import { resolveHangarPaths } from '../../src/platform/paths.ts';
import { loadOrCreateHostSecret } from '../../src/platform/secret.ts';

const MAIN = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
const home = mkdtempSync(path.join(tmpdir(), 'ah-cmd-'));
after(() => rmSync(home, { recursive: true, force: true }));
const env = { ...process.env, AGENT_HANGAR_HOME: home };
const paths = resolveHangarPaths({ platform: process.platform, env, home });

function startHost(): { child: ChildProcess; stderr: () => string; listening: Promise<void>; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [MAIN, 'host'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const listening = new Promise<void>((resolve, reject) => {
    child.stderr!.on('data', (d: Buffer) => {
      err += d.toString();
      if (err.includes('listening')) resolve();
    });
    child.once('exit', () => reject(new Error(`host exited: ${err}`)));
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, stderr: () => err, listening, exited };
}

describe('agent-hangar host', () => {
  it('serves clients that hold the secret, refuses a second host, and stops on SIGTERM', async () => {
    const host = startHost();
    try {
      await host.listening;
      assert.doesNotMatch(host.stderr(), /[0-9a-f]{64}/, 'the secret is never logged');
      const client = await HostClient.connect(hostEndpoint(paths), loadOrCreateHostSecret(paths));
      await client.spawn({ argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], cwd: home, env: {}, cols: 80, rows: 24 });
      assert.equal((await client.list()).length, 1);

      const second = startHost();
      second.listening.catch(() => {}); // it is expected not to listen
      assert.equal(await second.exited, 1);
      assert.match(second.stderr(), /already running/);

      if (process.platform !== 'win32') {
        const exit = new Promise((resolve) => client.once('exit', resolve));
        host.child.kill('SIGTERM');
        await exit; // the host terminates its sessions before it stops
        assert.equal(await host.exited, 0);
        assert.match(host.stderr(), /terminating 1 session/);
      }
      client.close();
    } finally {
      host.child.kill('SIGKILL');
    }
  });

  it('refuses arguments', async () => {
    const child = spawn(process.execPath, [MAIN, 'host', '--foo'], { env, stdio: 'ignore' });
    assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 2);
  });
});
