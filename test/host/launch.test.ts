/**
 * The installed-copy path end to end (docs/architecture.md, sections 5.1 and 8.4): install a copy of the host,
 * start it detached, use it, find it again, drain it, and watch it shut itself down.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PTY_WORKAROUND_VERSION } from '../../src/host/backends/pty.ts';
import { parseEntryArgs } from '../../src/host/entry.ts';
import { HostStartError, collectUnusedCopies, startHost } from '../../src/host/launch.ts';
import { addVersionRef, installVersion, packageCopyFiles } from '../../src/platform/versions.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'ah-launch-'));
const pids: number[] = [];
after(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  const unlock = (dir: string) => {
    chmodSync(dir, 0o755);
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) unlock(p);
      else if (e.isFile()) chmodSync(p, 0o644);
    }
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const paths = { state: path.join(root, 'state'), runtime: path.join(root, 'run'), config: path.join(root, 'config') };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function eventually(check: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

describe('parseEntryArgs', () => {
  it('needs every flag once, absolute paths and a clean version id', async () => {
    const ok = parseEntryArgs(['--state', '/s', '--runtime', '/r', '--config', '/c', '--version-id', '1.0.0-0123456789abcdef'], 'linux');
    assert.deepEqual(ok, { ok: true, paths: { state: '/s', runtime: '/r', config: '/c' }, versionId: '1.0.0-0123456789abcdef' });
    assert.equal(parseEntryArgs(['--state', '/s'], 'linux').ok, false);
    assert.equal(parseEntryArgs(['--state', 'rel', '--runtime', '/r', '--config', '/c', '--version-id', 'x'], 'linux').ok, false);
    assert.equal(parseEntryArgs(['--state', '/s', '--state', '/s', '--config', '/c', '--version-id', 'x'], 'linux').ok, false);
    assert.equal(parseEntryArgs(['--state', '/s', '--runtime', '/r', '--config', '/c', '--version-id', '../x'], 'linux').ok, false);
    assert.equal(parseEntryArgs(['--state', 'C:\\s', '--runtime', 'C:\\r', '--config', 'C:\\c', '--version-id', 'x'], 'win32').ok, true);
  });
});

describe('the session host from an installed copy', () => {
  it('starts detached, is found again, drains and shuts itself down', async () => {
    const copy = await installVersion(paths, '0.0.0', packageCopyFiles({ distRoot: SRC }));
    // The copy carries the PTY module's package.json, so the ConPTY workaround's version guard reads the
    // copy's own version (src/host/backends/pty.ts).
    const ptyPackage = JSON.parse(readFileSync(path.join(copy.dir, 'node_modules', '@homebridge', 'node-pty-prebuilt-multiarch', 'package.json'), 'utf8'));
    assert.equal(ptyPackage.version, PTY_WORKAROUND_VERSION);
    const first = await startHost(paths, { hostEntry: copy.hostEntry, versionId: copy.id });
    assert.equal(first.started, true);
    pids.push(first.pid!);
    const info = await first.client.info();
    assert.deepEqual([info.versionId, info.draining, info.sessions, info.pid], [copy.id, false, 0, first.pid]);

    // A session in the detached host.
    const session = await first.client.spawn({ argv: [process.execPath, '-e', 'setTimeout(() => process.exit(4), 1500)'], cwd: root, env: { ...(process.env as Record<string, string>) }, cols: 80, rows: 24 });

    // The coordinator restarts: it finds the host that's already running instead of starting another.
    first.client.close();
    const again = await startHost(paths, { hostEntry: copy.hostEntry, versionId: copy.id });
    assert.equal(again.started, false);
    assert.equal((await again.client.info()).instanceId, info.instanceId);
    const exit = new Promise<{ exitCode: number }>((resolve) => again.client.on('exit', resolve));

    // Collection never deletes the copy the live host runs, even with no reference to it and no minimum age.
    await addVersionRef(paths, 'other-0000000000000000', 'session:s_x'); // so refs.json exists
    assert.deepEqual(await collectUnusedCopies(paths, { minAgeMs: 0 }), []);
    assert.ok(existsSync(copy.dir));

    // Draining refuses new sessions but keeps the running one.
    await again.client.drain();
    await assert.rejects(startHost(paths, { hostEntry: copy.hostEntry, versionId: copy.id }), (e: Error) => e instanceof HostStartError && /shutting down/.test(e.message), 'a draining host is not reused');
    await assert.rejects(again.client.spawn({ argv: [process.execPath, '-e', ''], cwd: root, env: {}, cols: 80, rows: 24 }), /draining|replaced/);
    assert.equal((await exit).exitCode, 4);
    assert.ok(alive(first.pid!), 'an exited but unforgotten session keeps the host');
    await again.client.forget(session.hostId);
    assert.ok(await eventually(() => !alive(first.pid!)), 'the drained host exits');
    again.client.close();

    const log = readFileSync(first.logFile, 'utf8');
    assert.match(log, /listening/);
    assert.match(log, /drained/);
    assert.doesNotMatch(log, /[0-9a-f]{64}/, 'the secret is never logged');
  });

  it('reports a host that fails to start, with the log file', async () => {
    const broken = path.join(root, 'broken-entry.mjs');
    writeFileSync(broken, 'process.stderr.write("boom\\n"); process.exit(3);\n');
    const other = { state: path.join(root, 'b', 'state'), runtime: path.join(root, 'b', 'run'), config: path.join(root, 'b', 'config') };
    const log = path.join(other.state, 'logs', 'host-v1.log');
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, 'x'.repeat(2048), { mode: 0o644 });
    await assert.rejects(
      startHost(other, { hostEntry: broken, versionId: 'x-0123456789abcdef', timeoutMs: 5000, logMaxBytes: 1024 }),
      (e: Error) => e instanceof HostStartError && /exited with 3/.test(e.message),
    );
    assert.match(readFileSync(log, 'utf8'), /boom/);
    assert.equal(readFileSync(`${log}.1`, 'utf8').length, 2048, 'the big log was rotated');
    if (process.platform !== 'win32') assert.equal(statSync(log).mode & 0o777, 0o600);
  });
});
