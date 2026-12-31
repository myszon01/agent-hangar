/**
 * Sessions end to end (docs/architecture.md, sections 4.1–4.3, 5.2 and 8.2): a coordinator with a fake agent
 * adapter, a real session host started from an installed copy of this checkout, and the HTTP routes.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findCoordinator, openDashboard, stopCoordinator } from '../../src/cli/dashboard.ts';
import { HostClient } from '../../src/host/client.ts';
import { startHost } from '../../src/host/launch.ts';
import { hostEndpoint } from '../../src/platform/ipc.ts';
import { loadOrCreateHostSecret } from '../../src/platform/secret.ts';
import { installVersion, packageCopyFiles, readRefs } from '../../src/platform/versions.ts';
import { defaultHostConnector } from '../../src/coordinator/hosts.ts';
import { startCoordinator, type RunningCoordinator } from '../../src/coordinator/main.ts';
import type { SessionView } from '../../src/protocol/session.ts';
import { bucketId, bucketKeyFor } from '../../src/protocol/groups.ts';
import { fakeAdapters, type FakeAgentControl } from './fake-adapter.ts';
import { raw } from './helpers.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'ah-sessions-'));
const hostPids = new Set<number>();
after(() => {
  for (const pid of hostPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  const unlock = (dir: string) => {
    chmodSync(dir, 0o755);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(path.join(dir, e.name));
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

let n = 0;
function fresh() {
  const dir = path.join(root, String(n++));
  return { state: path.join(dir, 'state'), runtime: path.join(dir, 'run'), config: path.join(dir, 'config') };
}
type Paths = ReturnType<typeof fresh>;
const quiet = () => {};
const work = realpathSync.native(mkdtempSync(path.join(root, 'cwd-')));

async function eventually<T>(check: () => T | undefined | false | Promise<T | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface Harness {
  paths: Paths;
  coordinator: RunningCoordinator;
  control: FakeAgentControl;
  api: (method: string, route: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

async function harness(paths: Paths = fresh(), options: { version?: string } = {}): Promise<Harness> {
  const { adapters, control } = fakeAdapters();
  const connect = defaultHostConnector(paths, { version: options.version ?? '0.0.0', log: quiet, distRoot: SRC });
  const coordinator = await startCoordinator(paths, {
    version: options.version ?? '0.0.0',
    log: quiet,
    flags: { bind: { port: 0 } },
    adapters,
    // Every host a test connects to is killed at the end, even one connected before this function returns.
    hostConnector: async (o) => {
      const host = await connect(o);
      hostPids.add(host.info.pid);
      return host;
    },
  });
  const port = coordinator.port;
  const origin = `http://127.0.0.1:${port}`;
  const found = await findCoordinator(paths);
  const link = await openDashboard(paths, found!, { print: true });
  const code = new URL(link.codeUrl!).hash.slice('#code='.length);
  const exchanged = await raw(port, { method: 'POST', path: '/api/auth/exchange', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ code }) });
  const credential = (exchanged.json() as { credential: string }).credential;
  const api: Harness['api'] = async (method, route, body, headers = {}) => {
    const res = await raw(port, {
      method,
      path: route,
      headers: { Authorization: `Bearer ${credential}`, Origin: origin, ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: res.body === '' ? {} : (res.json() as Record<string, unknown>) };
  };
  return { paths, coordinator, control, api, close: () => coordinator.close() };
}

const sessionOf = (res: { body: Record<string, unknown> }) => res.body['session'] as SessionView;
const statusOf = async (h: Harness, id: string) => sessionOf(await h.api('GET', `/api/sessions/${id}`)).status;
const startedFiles = (paths: Paths, id: string) => {
  const dir = path.join(paths.state, 'sessions', id);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('started-')).map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { args: string[]; cwd: string; sessionId: string; secretSeen: string[] }) : [];
};

describe('sessions: launch, stop, resume, remove', () => {
  it('launches the agent in the host, projects only the view, stops, resumes and removes it', async () => {
    const h = await harness();
    try {
      const launched = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, name: 'first' });
      assert.equal(launched.status, 201, JSON.stringify(launched.body));
      const view = sessionOf(launched);
      assert.equal(view.status, 'running');
      assert.equal(view.name, 'first');
      assert.equal(view.cwd, work);
      assert.equal(view.resumable, false);
      assert.deepEqual(Object.keys(view).sort(), ['attention', 'colour', 'createdAt', 'cwd', 'exitCode', 'groupId', 'id', 'kind', 'name', 'recreatedFromId', 'resumable', 'status'].sort());
      // The automatic bucket of a cwd outside any repository (case-folded on Windows, whose paths compare that way).
      assert.equal(view.groupId, bucketId(bucketKeyFor({ cwd: work, platform: process.platform })));

      const started = await eventually(() => startedFiles(h.paths, view.id)[0]);
      assert.equal(started.cwd, work);
      assert.equal(started.sessionId, view.id);
      assert.deepEqual(started.secretSeen, [], 'no AGENT_HANGAR_* variable but the session ID reaches the agent');

      // Persisted with its host target; never in the view.
      await h.coordinator.sessions.flush();
      const file = JSON.parse(readFileSync(path.join(h.paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; hostTarget?: { hostId: string; hostMajor: number } }[] };
      assert.equal(file.sessions[0]!.id, view.id);
      assert.equal(file.sessions[0]!.hostTarget?.hostMajor, 1);
      assert.ok(!JSON.stringify((await h.api('GET', '/api/state')).body).includes(file.sessions[0]!.hostTarget!.hostId), 'the host ID stays server-side');

      // A copy reference protects the code the session runs on.
      assert.ok(Object.values(readRefs(h.paths)).some((refs) => refs.includes(`session:${view.id}`)));

      assert.equal((await h.api('POST', `/api/sessions/${view.id}/resume`, {})).status, 409, 'running: nothing to resume');
      assert.equal((await h.api('POST', `/api/sessions/${view.id}/stop`, {})).status, 200);
      await eventually(async () => (await statusOf(h, view.id)) === 'exited');
      assert.equal((await h.api('POST', `/api/sessions/${view.id}/stop`, {})).status, 409, 'already stopped');

      const notResumable = await h.api('POST', `/api/sessions/${view.id}/resume`, {});
      assert.equal(notResumable.status, 409);
      assert.equal((notResumable.body['error'] as { code: string }).code, 'not_resumable', 'no conversation reference: no resume, never a fresh start');

      h.coordinator.sessions.setConversationRef(view.id, { kind: 'claude', value: 'conv-123' });
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${view.id}`)).resumable, true);
      const resumed = await h.api('POST', `/api/sessions/${view.id}/resume`, {});
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.equal(sessionOf(resumed).id, view.id, 'same session ID');
      const runs = await eventually(() => {
        const files = startedFiles(h.paths, view.id);
        return files.length === 2 ? files : undefined;
      });
      assert.ok(runs.some((r) => r.args.join(' ').includes('--resume conv-123')));

      const removed = await h.api('DELETE', `/api/sessions/${view.id}`);
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal((await h.api('GET', `/api/sessions/${view.id}`)).status, 404);
      assert.equal(existsSync(path.join(h.paths.state, 'sessions', view.id)), false, 'the session directory is removed');
      assert.ok(!Object.values(readRefs(h.paths)).some((refs) => refs.includes(`session:${view.id}`)), 'its copy reference is released');
      await h.coordinator.sessions.flush();
      assert.deepEqual((JSON.parse(readFileSync(path.join(h.paths.state, 'sessions.json'), 'utf8')) as { sessions: unknown[] }).sessions, []);
    } finally {
      await h.close();
    }
  });

  it('an agent that exits on its own is exited with code 0, or crashed with its code', async () => {
    const h = await harness();
    try {
      h.control.extra = ['--exit', '0'];
      const clean = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      h.control.extra = ['--exit', '3'];
      const crash = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(async () => (await statusOf(h, clean.id)) === 'exited');
      await eventually(async () => (await statusOf(h, crash.id)) === 'crashed');
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${crash.id}`)).exitCode, 3);
      // Recorded, so the host can drop its own record of the exit.
      const host = h.coordinator.hosts.current!;
      await eventually(async () => (await host.client.list()).length === 0);
    } finally {
      await h.close();
    }
  });

  it('renames, colours and moves sessions between groups, with revisions on the group model', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      assert.equal((await h.api('PUT', '/api/groups', { groups: [{ id: 'g_01JH0000000000000000000000', name: 'Mine' }] })).status, 428, 'If-Match is required');
      const put = await h.api('PUT', '/api/groups', { groups: [{ id: 'g_01JH0000000000000000000000', name: 'Mine' }] }, { 'If-Match': '0' });
      assert.equal(put.status, 200);
      assert.equal((await h.api('PUT', '/api/groups', { groups: [] }, { 'If-Match': '0' })).status, 409, 'a stale revision');

      const moved = await h.api('PATCH', `/api/sessions/${s.id}`, { name: 'renamed', colour: 'teal', groupId: 'g_01JH0000000000000000000000' });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      assert.deepEqual([sessionOf(moved).name, sessionOf(moved).colour, sessionOf(moved).groupId], ['renamed', 'teal', 'g_01JH0000000000000000000000']);
      assert.equal((await h.api('PATCH', `/api/sessions/${s.id}`, { groupId: 'g_01JH0000000000000000000001' })).status, 422, 'unknown group');
      assert.equal((await h.api('PATCH', `/api/sessions/${s.id}`, { groupId: 'auto:dir:/elsewhere' })).status, 422, "another repository's bucket");
      assert.equal((await h.api('PATCH', `/api/sessions/${s.id}`, { colour: null, groupId: null })).status, 200);
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).colour, null);
      assert.equal((await h.api('PATCH', `/api/sessions/${s.id}`, { nonsense: 1 })).status, 400);

      await h.coordinator.sessions.flush();
      const groups = JSON.parse(readFileSync(path.join(h.paths.state, 'groups.json'), 'utf8')) as { revision: number };
      assert.equal(groups.revision, 1);
      const state = (await h.api('GET', '/api/state')).body;
      assert.equal((state['groups'] as { revision: number }).revision, 1);
      assert.ok(Array.isArray(state['sidebar']));
    } finally {
      await h.close();
    }
  });

  it('refuses bad launches with actionable codes, and every session route needs a credential and our Origin', async () => {
    const h = await harness();
    try {
      const code = async (body: unknown) => ((await h.api('POST', '/api/sessions', body)).body['error'] as { code: string }).code;
      assert.equal(await code({ kind: 'codex', cwd: work }), 'agent_not_found', 'no adapter yet');
      h.control.installed = false;
      assert.equal(await code({ kind: 'claude', cwd: work }), 'agent_not_found', 'not on PATH');
      h.control.installed = true;
      assert.equal(await code({ kind: 'claude', cwd: path.join(work, 'missing') }), 'cwd_not_found');
      writeFileSync(path.join(work, 'a-file'), '');
      assert.equal(await code({ kind: 'claude', cwd: path.join(work, 'a-file') }), 'cwd_not_found');
      assert.equal(await code({ kind: 'claude', cwd: 'relative/dir' }), 'cwd_not_found');
      assert.equal(await code({ kind: 'shell', cwd: work }), 'bad_request');
      assert.equal(await code({ kind: 'claude', cwd: work, args: ['--danger'] }), 'bad_request', 'no extra arguments from the browser');
      assert.equal(await code({ kind: 'claude', cwd: work, groupId: 'g_01JH0000000000000000000009' }), 'unknown_group');
      assert.equal(h.coordinator.sessions.views().length, 0, 'nothing registered');

      const port = h.coordinator.port;
      assert.equal((await raw(port, { path: '/api/sessions' })).status, 401);
      const s = (await h.api('GET', '/api/sessions')).body;
      assert.deepEqual(s, { sessions: [] });
      const noOrigin = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }, { Origin: 'http://evil.example' });
      assert.equal(noOrigin.status, 403);
      assert.equal((await h.api('GET', '/api/sessions/not-an-id')).status, 404);
      assert.equal((await h.api('GET', '/api/sessions/s_01JH0000000000000000000000')).status, 404);
    } finally {
      await h.close();
    }
  });

  it('launches go through the cap of running sessions', async () => {
    const paths = fresh();
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(path.join(paths.config, 'settings.json'), JSON.stringify({ maxSessions: 1 }));
    const h = await harness(paths);
    try {
      assert.equal((await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work })).status, 201);
      const second = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      assert.equal((second.body['error'] as { code: string }).code, 'too_many_sessions');
    } finally {
      await h.close();
    }
  });
});

describe('sessions: adoption, lost hosts and stopping the coordinator', () => {
  it('a new coordinator adopts running sessions, records exits it missed, and lists sessions it has no record of', async () => {
    const paths = fresh();
    const first = await harness(paths);
    const keep = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    const endMeanwhile = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    await first.close();
    // The host and its sessions keep running without a coordinator. One session ends meanwhile, and something
    // else starts a session in the host directly.
    const secret = loadOrCreateHostSecret(paths);
    const direct = await HostClient.connect(hostEndpoint(paths), secret);
    const hostIdOf = (id: string) => (JSON.parse(readFileSync(path.join(paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; hostTarget: { hostId: string } }[] }).sessions.find((s) => s.id === id)!.hostTarget.hostId;
    await direct.kill(hostIdOf(endMeanwhile.id));
    await eventually(async () => (await direct.list()).some((s) => s.hostId === hostIdOf(endMeanwhile.id) && !s.running));
    await direct.spawn({ argv: [process.execPath, '-e', 'setInterval(() => {}, 1e9)'], cwd: work, env: { PATH: process.env['PATH'] ?? '' }, cols: 80, rows: 24 });
    direct.close();

    const second = await harness(paths);
    try {
      await eventually(() => second.coordinator.hosts.current);
      await eventually(async () => (await statusOf(second, keep.id)) === 'running');
      await eventually(async () => (await statusOf(second, endMeanwhile.id)) === 'crashed');
      const state = (await second.api('GET', '/api/state')).body;
      assert.equal(state['unknownSessions'], 1, 'shown, not killed');
      assert.equal((await second.api('POST', `/api/sessions/${keep.id}/stop`, {})).status, 200, 'an adopted session can be stopped');
      await eventually(async () => (await statusOf(second, keep.id)) === 'exited');
      const host = second.coordinator.hosts.current!;
      assert.equal((await host.client.list()).filter((s) => s.running).length, 1, 'the unknown session still runs');
    } finally {
      await second.close();
    }
  });

  it('sessions are lost when the host goes away, and the next launch starts a new host', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      const pid = h.coordinator.hosts.current!.info.pid;
      process.kill(pid, 'SIGKILL');
      await eventually(async () => (await statusOf(h, s.id)) === 'lost');
      const again = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      assert.equal(again.status, 201, JSON.stringify(again.body));
      assert.notEqual(h.coordinator.hosts.current!.info.pid, pid);
      await eventually(async () => (await statusOf(h, s.id)) === 'lost');
    } finally {
      await h.close();
    }
  });

  it('a coordinator with no host running starts none until a session needs one', async () => {
    const h = await harness();
    try {
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(h.coordinator.hosts.current, undefined);
      assert.equal(existsSync(path.join(h.paths.state, 'versions')), false, 'not even a copy is installed');
    } finally {
      await h.close();
    }
  });

  it('`stop` stops the coordinator but not its sessions; `--logout` also revokes every credential', async () => {
    const paths = fresh();
    const h = await harness(paths);
    const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    const found = await findCoordinator(paths);
    await Promise.all([stopCoordinator(paths, found!, { logout: true }), h.coordinator.stopRequested.then(() => h.close())]);
    const credentials = JSON.parse(readFileSync(path.join(paths.state, 'tokens', 'credentials.json'), 'utf8')) as { credentials: unknown[] };
    assert.deepEqual(credentials.credentials, []);
    const direct = await HostClient.connect(hostEndpoint(paths), loadOrCreateHostSecret(paths));
    assert.equal((await direct.list()).filter((x) => x.running).length, 1, 'the session keeps running');
    direct.close();
    const next = await harness(paths);
    try {
      await eventually(async () => (await statusOf(next, s.id)) === 'running');
    } finally {
      await next.close();
    }
  });

  it('a launch-code proof cannot stop the coordinator', async () => {
    const h = await harness();
    try {
      const found = await findCoordinator(h.paths);
      const { controlProof } = await import('../../src/coordinator/auth.ts');
      const secret = readFileSync(path.join(h.paths.state, 'tokens', 'control'));
      const proof = controlProof(secret, 'cli', found!.serverNonce, found!.clientNonce, h.coordinator.port);
      const res = await raw(h.coordinator.port, { method: 'POST', path: '/api/control/stop', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientNonce: found!.clientNonce, serverNonce: found!.serverNonce, proof }) });
      assert.equal(res.status, 401);
    } finally {
      await h.close();
    }
  });
});

describe('sessions: upgrades', () => {
  it('replaces an idle host that runs another copy, and keeps one that still has sessions', async () => {
    const paths = fresh();
    const old = await installVersion(paths, '0.0.1', packageCopyFiles({ distRoot: SRC }));
    const started = await startHost(paths, { hostEntry: old.hostEntry, versionId: old.id });
    hostPids.add(started.info.pid);
    started.client.close();

    // Idle: drained and replaced by a host from this coordinator's copy (0.0.0).
    const h = await harness(paths);
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      const host = h.coordinator.hosts.current!;
      assert.notEqual(host.info.versionId, old.id);
      assert.notEqual(host.info.pid, started.info.pid);
      assert.ok(readRefs(paths)[host.info.versionId]?.includes(`session:${s.id}`));
    } finally {
      await h.close();
    }

    // Busy: a newer coordinator (0.0.2) uses it as is; the session keeps its copy.
    const newer = await harness(paths, { version: '0.0.2' });
    try {
      await eventually(() => newer.coordinator.hosts.current);
      const s2 = sessionOf(await newer.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      const host = newer.coordinator.hosts.current!;
      assert.match(host.info.versionId, /^0\.0\.0-/);
      assert.ok(readRefs(paths)[host.info.versionId]?.includes(`session:${s2.id}`));
    } finally {
      await newer.close();
    }
  });
});

describe('the host link', () => {
  it('runs one connection attempt at a time; a caller that needs a host waits for a probe, then starts one', async () => {
    const { HostLink, HostNotRunningError } = await import('../../src/coordinator/hosts.ts');
    const calls: boolean[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fakeClient = Object.assign(new (await import('node:events')).EventEmitter(), { close() {} });
    const link = new HostLink({
      log: quiet,
      connect: async ({ start }) => {
        calls.push(start);
        await gate;
        if (!start) throw new HostNotRunningError('none');
        return { client: fakeClient as never, info: { protocol: 'agent-hangar.host.v1', versionId: 'unversioned', instanceId: 'x', pid: 1, draining: false, sessions: 0, running: 0 } };
      },
    });
    const probe = link.ensure(false);
    const a = link.ensure(true);
    const b = link.ensure(true);
    release();
    await assert.rejects(probe, HostNotRunningError);
    assert.equal(await a, await b);
    assert.deepEqual(calls, [false, true], 'a probe, then exactly one start');
    link.close();
  });
});
