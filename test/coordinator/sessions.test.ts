/**
 * Sessions end to end (docs/architecture.md, sections 4.1–4.3, 5.2 and 8.2): a coordinator with a fake agent
 * adapter, a real session host started from an installed copy of this checkout, and the HTTP routes.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
import { CoordinatorRunningError, startCoordinator, type CoordinatorOptions, type RunningCoordinator } from '../../src/coordinator/main.ts';
import { expandHome, isRefusedWindowsCwd } from '../../src/coordinator/sessions.ts';
import { LAUNCH_GRACE_MS } from '../../src/coordinator/terminal.ts';
import type { HostConnector } from '../../src/coordinator/hosts.ts';
import type { SessionView } from '../../src/protocol/session.ts';
import { bucketId, bucketKeyFor } from '../../src/protocol/groups.ts';
import { fakeAdapters, type FakeAgentControl } from './fake-adapter.ts';
import type { AgentAdapters } from '../../src/agents/adapter.ts';
import { claudeAdapter } from '../../src/agents/claude.ts';
import { codexAdapter } from '../../src/agents/codex.ts';
import { opencodeAdapter } from '../../src/agents/opencode.ts';
import { piAdapter } from '../../src/agents/pi.ts';
import { execFileSync } from 'node:child_process';
import { raw } from './helpers.ts';
import { stopLiveHosts } from './live-hosts.ts';
import { fixturePack, writeFixture } from '../packs/fixture-packs.ts';
import { WebSocket } from 'ws';
import { decodeOutputFrame } from '../../src/protocol/terminal.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'ah-sessions-'));
/** Every set of paths a test here used: their hosts are asked at the end what still runs. */
const allPaths = new Set<string>();

after(async () => {
  await stopLiveHosts([...allPaths].map((json) => JSON.parse(json) as Paths));
  const unlock = (dir: string) => {
    chmodSync(dir, 0o755);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(path.join(dir, e.name));
  };
  unlock(root);
  // Windows can still hold a folder for a moment after its last process has exited: retry for up to 5 s.
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

let n = 0;
function fresh() {
  const dir = path.join(root, String(n++));
  const paths = { state: path.join(dir, 'state'), runtime: path.join(dir, 'run'), config: path.join(dir, 'config') };
  allPaths.add(JSON.stringify(paths));
  return paths;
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
  credential: string;
  api: (method: string, route: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> }>;
  close: () => Promise<void>;
}

async function harness(paths: Paths = fresh(), options: { version?: string; wrap?: (connect: HostConnector) => HostConnector; hookSilenceMs?: number; capStopWaitMs?: number; log?: (line: string) => void; adapters?: AgentAdapters; agentEnv?: NodeJS.ProcessEnv; developmentPacks?: string } = {}): Promise<Harness> {
  allPaths.add(JSON.stringify(paths));
  const fake = fakeAdapters();
  const control = fake.control;
  const adapters = options.adapters ?? fake.adapters;
  const base = defaultHostConnector(paths, { version: options.version ?? '0.0.0', log: quiet, distRoot: SRC });
  const connect = options.wrap?.(base) ?? base;
  const coordinator = await startCoordinator(paths, {
    version: options.version ?? '0.0.0',
    log: options.log ?? quiet,
    flags: { bind: { port: 0 }, ...(options.developmentPacks !== undefined && { developmentPacks: options.developmentPacks, runUnverifiedDevelopmentScripts: true }) },
    adapters,
    ...(options.agentEnv !== undefined && { agentEnv: options.agentEnv }),
    ...(options.hookSilenceMs !== undefined && { hookSilenceMs: options.hookSilenceMs }),
    ...(options.capStopWaitMs !== undefined && { capStopWaitMs: options.capStopWaitMs }),
    // Every host is asked at the end what still runs there (its paths are in allPaths), and stopped.
    hostConnector: connect,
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
    return { status: res.status, headers: res.headers, body: res.body === '' ? {} : (res.json() as Record<string, unknown>) };
  };
  return { paths, coordinator, control, credential, api, close: () => coordinator.close() };
}

const sessionOf = (res: { body: Record<string, unknown> }) => res.body['session'] as SessionView;
const statusOf = async (h: Harness, id: string) => sessionOf(await h.api('GET', `/api/sessions/${id}`)).status;
const startedFiles = (paths: Paths, id: string) => {
  const dir = path.join(paths.state, 'sessions', id);
  type Started = { args: string[]; cwd: string; sessionId: string; secretSeen: string[] };
  // A file the fake agent is still writing (seen on Windows) doesn't count yet: callers poll until it does.
  const parse = (f: string): Started[] => {
    try {
      return [JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Started];
    } catch {
      return [];
    }
  };
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('started-')).flatMap(parse) : [];
};

describe('sessions: launch, stop, resume, remove', () => {
  it('lists the agents for the launcher, and passes the chosen model at launch and again on resume', async () => {
    const h = await harness();
    try {
      const agents = await h.api('GET', '/api/agents');
      assert.equal(agents.status, 200);
      assert.deepEqual((agents.body['agents'] as { kind: string; installed: boolean }[]).map((a) => [a.kind, a.installed]), [['claude', true]]);
      h.control.installed = false;
      assert.equal(((await h.api('GET', '/api/agents')).body['agents'] as { installed: boolean }[])[0]!.installed, false);
      h.control.installed = true;

      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, model: 'opus' }));
      await eventually(() => startedFiles(h.paths, s.id).length === 1);
      const args = startedFiles(h.paths, s.id)[0]!.args;
      assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'opus']);
      assert.equal(h.coordinator.sessions.record(s.id)?.model, 'opus');
      assert.equal((await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, model: '--yolo' })).status, 400);
    } finally {
      await h.close();
    }
  });

  it('packs: listed, applied to the session folder at launch and again on resume; refused where they can\'t be', async () => {
    const dev = path.join(root, 'dev-packs');
    writeFixture(path.join(dev, 'crew-core'), fixturePack('crew-core', { scripts: true }));
    writeFixture(path.join(dev, 'crew-java'), fixturePack('crew-java', { requires: ['crew-core'] }));
    writeFixture(path.join(dev, 'crew-bad'), fixturePack('crew-bad', { extra: { 'hooks/hooks.json': '{}' } }));
    const h = await harness(fresh(), { developmentPacks: dev });
    try {
      const listed = await h.api('GET', '/api/packs');
      assert.equal(listed.status, 200);
      const packs = listed.body['packs'] as { name: string; verified: boolean; source: { kind: string }; error?: string; executables: unknown[] }[];
      assert.deepEqual(packs.map((p) => [p.name, p.verified, p.source.kind, p.error !== undefined]), [['crew-bad', false, 'development', true], ['crew-core', false, 'development', false], ['crew-java', false, 'development', false]]);
      assert.equal(packs[1]!.executables.length, 1);
      assert.deepEqual(((await h.api('GET', '/api/agents')).body['agents'] as { packs: unknown }[])[0]!.packs, { supported: true });

      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, packs: ['crew-java'] }));
      assert.deepEqual(s.packs, ['crew-core', 'crew-java'], 'crew-java brings crew-core, first');
      await eventually(() => startedFiles(h.paths, s.id).length === 1);
      const dir = path.join(h.paths.state, 'sessions', s.id, 'packs');
      const flags = (args: string[]) => args.flatMap((a, i) => (a === '--pack' ? [args[i + 1]!] : []));
      assert.deepEqual(flags(startedFiles(h.paths, s.id)[0]!.args), [path.join(dir, 'crew-core'), path.join(dir, 'crew-java')]);
      assert.ok(existsSync(path.join(dir, 'crew-core', 'skills', 'crew-core-skill', 'SKILL.md')));
      // Nothing was written into the project.
      assert.ok(!existsSync(path.join(work, '.claude')) && !existsSync(path.join(work, 'skills')));

      // A resume renders them again (the folder was removed meanwhile) and passes them again.
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 200);
      await eventually(async () => (await statusOf(h, s.id)) !== 'running');
      rmSync(dir, { recursive: true, force: true });
      h.coordinator.sessions.setConversationRef(s.id, { kind: 'claude', value: 'conv-packs' });
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/resume`, {})).status, 200);
      await eventually(() => startedFiles(h.paths, s.id).length === 2);
      assert.ok(existsSync(path.join(dir, 'crew-java', '.claude-plugin', 'plugin.json')));

      const refused = async (body: Record<string, unknown>, status: number, pattern: RegExp) => {
        const res = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, ...body });
        assert.equal(res.status, status, JSON.stringify(res.body));
        if (status !== 400) assert.match((res.body['error'] as { message: string }).message, pattern);
      };
      await refused({ packs: ['crew-bad'] }, 422, /hooks/);
      await refused({ packs: ['crew-nope'] }, 422, /no pack named crew-nope/);
      await refused({ packs: ['../x'] }, 400, /./);
      await refused({ packs: ['crew-core', 'crew-core'] }, 400, /./);
      h.control.packNameConflict = 'your configuration already has an agent named "x"';
      await refused({ packs: ['crew-java'] }, 422, /packs can't be applied: your configuration already has an agent named "x"/);
      const card = ((await h.api('GET', '/api/packs')).body['packs'] as { name: string; lastRefusal?: string }[]).find((p) => p.name === 'crew-java')!;
      assert.match(card.lastRefusal ?? '', /already has an agent named "x"/, 'the pack\'s card says why too');
      delete h.control.packNameConflict;
      h.control.packs = false;
      await refused({ packs: ['crew-core'] }, 422, /fake: no packs/);
      assert.deepEqual(((await h.api('GET', '/api/agents')).body['agents'] as { packs: unknown }[])[0]!.packs, { supported: false, reason: 'fake: no packs' });
    } finally {
      await h.close();
    }
  });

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
      assert.deepEqual(Object.keys(view).sort(), ['attention', 'bucketId', 'colour', 'createdAt', 'cwd', 'exitCode', 'exitSignal', 'groupId', 'hooksSilent', 'id', 'kind', 'name', 'packs', 'recreatedFromId', 'resumable', 'status', 'stoppedByHangar', 'hidden', 'spend', 'spendCap'].sort());
      // The automatic bucket of a cwd outside any repository (case-folded on Windows, whose paths compare that way).
      assert.equal(view.groupId, bucketId(bucketKeyFor({ cwd: work, platform: process.platform })));

      const started = await eventually(() => startedFiles(h.paths, view.id)[0]);
      assert.equal(started.cwd, work);
      assert.equal(started.sessionId, view.id);
      assert.deepEqual(started.secretSeen, [], 'no AGENT_HANGAR_* variable reaches the agent but the session ID, the URL and its hook token');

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
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${view.id}`)).stoppedByHangar, true, 'Hangar stopped it');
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
      assert.deepEqual([clean.id, crash.id].map((id) => h.coordinator.sessions.view(id).stoppedByHangar), [false, false], 'they exited on their own');
      // Recorded, so the host can drop its own record of the exit.
      const host = h.coordinator.hosts.current!;
      await eventually(async () => (await host.client.list()).length === 0);
    } finally {
      await h.close();
    }
  });

  it('a crashed session: its full log as plain text, then Restart fresh starts a new run of it, with a new conversation', async () => {
    const h = await harness();
    try {
      h.control.hooks = true;
      h.control.extra = ['--exit', '3'];
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(async () => (await statusOf(h, s.id)) === 'crashed');
      // The log is written just after the exit is recorded: null until then.
      const log = await eventually(async () => ((await h.api('GET', `/api/sessions/${s.id}/log`)).body['log'] as { text: string; fromStart: boolean } | null) ?? undefined);
      assert.match(log.text, /fake agent ready/);
      /* eslint-disable-next-line no-control-regex -- no terminal controls left */
      assert.doesNotMatch(log.text, /[\x00-\x08\x0b-\x1f\x7f]/);
      assert.equal(log.fromStart, true);

      h.control.extra = [];
      const restarted = await h.api('POST', `/api/sessions/${s.id}/restart`, {});
      assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
      assert.match(restarted.body['launchToken'] as string, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(sessionOf(restarted).id, s.id, 'the same session');
      await eventually(async () => (await statusOf(h, s.id)) === 'running');
      const again = await h.api('POST', `/api/sessions/${s.id}/restart`, {});
      assert.deepEqual([again.status, (again.body['error'] as { code: string }).code], [409, 'still_running']);
      assert.equal((await h.api('GET', `/api/sessions/${s.id}/log`)).body['log'], null, 'nothing while it runs');
      assert.equal((await h.api('GET', '/api/sessions/s_00000000000000000000000000/log')).status, 404);
    } finally {
      await h.close();
    }
  });

  it('the full log is never served while a run is starting or running, not even the previous run\'s', async () => {
    const h = await harness();
    try {
      h.control.extra = ['--exit', '3'];
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(async () => (await statusOf(h, s.id)) === 'crashed');
      await eventually(async () => (await h.api('GET', `/api/sessions/${s.id}/log`)).body['log'] !== null);
      h.control.extra = [];
      // Polling all through the restart: a log served between two reads that both say the new run is up is wrong.
      let polling = true;
      const seen: string[] = [];
      const up = (status: unknown) => status === 'running' || status === 'starting';
      const poll = (async () => {
        while (polling) {
          const before = await statusOf(h, s.id);
          const log = (await h.api('GET', `/api/sessions/${s.id}/log`)).body['log'];
          const after = await statusOf(h, s.id);
          if (log !== null && up(before) && up(after)) seen.push(`log while ${before}/${after}`);
        }
      })();
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/restart`, {})).status, 200);
      await eventually(async () => (await statusOf(h, s.id)) === 'running');
      await new Promise((r) => setTimeout(r, 1000));
      polling = false;
      await poll;
      assert.deepEqual(seen, []);
    } finally {
      await h.close();
    }
  });

  it('an exit that reaches the coordinator before the spawn reply is applied once the spawn claims it', async () => {
    // The host can send the spawn reply and an immediate exit in one socket read; the exit is then handled before
    // the spawn's await resumes. Holding the reply until after the agent has exited makes that order certain.
    const h = await harness(fresh(), {
      wrap: (connect) => async (o) => {
        const host = await connect(o);
        const spawn = host.client.spawn.bind(host.client);
        host.client.spawn = async (request) => {
          // Listening before the spawn: the exit can arrive before the reply's await resumes (on a slow runner the
          // agent's 200 ms exit beats it), and a listener added after it would wait forever.
          const exited = new Promise<void>((resolve) => host.client.once('exit', () => setTimeout(resolve, 50)));
          const info = await spawn(request);
          await exited;
          return info;
        };
        return host;
      },
    });
    try {
      h.control.extra = ['--exit', '3'];
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(async () => (await statusOf(h, s.id)) === 'crashed');
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).exitCode, 3);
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
      assert.equal(put.headers['etag'], '"1"', 'the new revision as a strong ETag');
      assert.equal((await h.api('GET', '/api/groups')).headers['etag'], '"1"');
      const stale = await h.api('PUT', '/api/groups', { groups: [] }, { 'If-Match': '0' });
      assert.equal(stale.status, 409, 'a stale revision');
      assert.equal(stale.headers['etag'], '"1"', 'a refusal carries the current revision');
      assert.equal((await h.api('PUT', '/api/groups', { groups: [] }, { 'If-Match': 'W/"1"' })).status, 409, 'a weak tag never matches');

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

  it('the coordinator applies the group name rule itself (422 with the reason), and a launch makes its new group only if the session starts', async () => {
    const h = await harness();
    try {
      const G = 'g_01JH0000000000000000000000';
      const put = (groups: unknown[]) => h.api('PUT', '/api/groups', { groups }, { 'If-Match': `"${h.coordinator.sessions.groups.revision}"` });
      assert.equal((await put([{ id: G, name: 'Focus' }])).status, 200);
      const cases: [string, RegExp][] = [
        ['focus', /Another group has this name/],
        ['FOCUS', /Another group has this name/],
        ['Focus\u3164', /Use visible characters only/],
        ['x'.repeat(61), /At most 60 characters/],
        ['  ', /A group needs a name/],
        ['Focus\u200D', /Use visible characters only/],
        ['Focus\uFE0F', /Use visible characters only/],
        ['Focus\u{E0041}', /Use visible characters only/],
      ];
      for (const [name, reason] of cases) {
        const res = await put([{ id: G, name: 'Focus' }, { id: 'g_01JH0000000000000000000001', name }]);
        assert.equal(res.status, 422, JSON.stringify(name));
        assert.equal((res.body['error'] as { code: string }).code, 'invalid_group');
        assert.match((res.body['error'] as { message: string }).message, reason);
      }
      assert.equal((await put([{ id: G, name: 'Focus' }, { id: 'g_01JH0000000000000000000001', name: '🚀'.repeat(31) }])).status, 200, '31 emoji are 31 characters');
      assert.equal((await put([{ id: G, name: 'Focus' }, { id: 'g_01JH0000000000000000000001', name: '🚀'.repeat(31) }, { id: 'g_01JH0000000000000000000002', name: 'Cafe\u0301' }])).status, 200);
      assert.equal((await put([...h.coordinator.sessions.groups.groups, { id: 'g_01JH0000000000000000000003', name: 'CAF\u00c9' }])).status, 422, 'NFC and case folded');
      assert.equal(h.coordinator.sessions.groups.groups[2]!.name, 'Caf\u00e9', 'stored as NFC');

      // A flood of tag characters is refused at once, before any scan.
      const flood = `🏴${'\u{E0067}'.repeat(15000)}`;
      const t0 = performance.now();
      const floodPut = await put([...h.coordinator.sessions.groups.groups, { id: 'g_01JH0000000000000000000007', name: flood }]);
      assert.equal(floodPut.status, 422);
      assert.ok(performance.now() - t0 < 50, `answered in ${Math.round(performance.now() - t0)} ms`);

      // The launcher's new group: a launch that fails makes none; a name the rule refuses starts nothing.
      const before = h.coordinator.sessions.groups;
      const failed = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: path.join(work, 'no-such-folder'), newGroup: 'Launched' });
      assert.equal(failed.status, 422, JSON.stringify(failed.body));
      assert.deepEqual(h.coordinator.sessions.groups, before, 'no group left behind');
      const refused = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, newGroup: 'focus' });
      assert.equal(refused.status, 422);
      assert.equal((refused.body['error'] as { code: string }).code, 'invalid_group');
      assert.equal(h.coordinator.sessions.views().length, 0, 'nothing started');
      assert.equal((await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, newGroup: 'X', groupId: G })).status, 400, 'one or the other');
      // Spaces of any kind collapse to one, on a PUT and on a launch; duplicates within one PUT are refused.
      const three = await put([...h.coordinator.sessions.groups.groups, { id: 'g_01JH0000000000000000000004', name: 'A  B' }, { id: 'g_01JH0000000000000000000005', name: 'A B' }, { id: 'g_01JH0000000000000000000006', name: 'A\u00A0B' }]);
      assert.equal(three.status, 422, 'three spellings of one name');
      assert.equal((await put([...h.coordinator.sessions.groups.groups, { id: 'g_01JH0000000000000000000004', name: 'A \u3000 B' }])).status, 200);
      assert.equal(h.coordinator.sessions.groups.groups.at(-1)!.name, 'A B', 'stored collapsed');
      const spaced = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, newGroup: 'C\u00A0\u00A0D' });
      assert.equal(spaced.status, 201, JSON.stringify(spaced.body));
      assert.equal(h.coordinator.sessions.groups.groups.at(-1)!.name, 'C D');
      const before2 = h.coordinator.sessions.groups.revision;
      const reused = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, newGroup: 'c d' });
      assert.equal(reused.status, 422, 'a launch into a taken name is refused before it starts');
      assert.equal(h.coordinator.sessions.groups.revision, before2);
      const started = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, newGroup: ' Launched ' });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const made = h.coordinator.sessions.groups.groups.find((g) => g.name === 'Launched');
      assert.ok(made !== undefined);
      assert.equal(sessionOf(started).groupId, made.id);
      assert.equal(h.coordinator.sessions.groups.revision, before2 + 1);
    } finally {
      await h.close();
    }
  });

  it('a groups.json with names that now count as the same loads with " (2)" and says so; the next save keeps it', async () => {
    const paths = fresh();
    mkdirSync(paths.state, { recursive: true });
    // The hand-edited lookalikes come first; the names that were already clean keep them.
    const names = ['Focus\u200D', 'Focus', 'A  B', 'A B', `🏴${'\u{E0067}'.repeat(15000)}`];
    const groups = names.map((name, i) => ({ id: `g_01JH000000000000000000000${i}`, name }));
    writeFileSync(path.join(paths.state, 'groups.json'), JSON.stringify({ schemaVersion: 1, revision: 4, groups, collapsedBuckets: [] }));
    const t0 = performance.now();
    const h = await harness(paths);
    try {
      assert.ok(performance.now() - t0 < 5000);
      assert.deepEqual(h.coordinator.sessions.groups.groups.map((g) => g.name), ['Focus (2)', 'Focus', 'A B (2)', 'A B', '🏴']);
      const warnings = (await h.api('GET', '/api/state')).body['warnings'] as { code: string; reason: string; renamed: unknown[] }[];
      const changed = warnings.find((w) => w.reason === 'duplicate_names');
      assert.ok(changed !== undefined, JSON.stringify(warnings));
      assert.equal(changed.code, 'changed');
      assert.deepEqual(changed.renamed, [{ from: 'Focus', to: 'Focus (2)' }, { from: 'A B', to: 'A B (2)' }]);
      await h.coordinator.sessions.flush();
      const saved = JSON.parse(readFileSync(path.join(paths.state, 'groups.json'), 'utf8')) as { groups: { name: string }[] };
      assert.deepEqual(saved.groups.map((g) => g.name), ['Focus (2)', 'Focus', 'A B (2)', 'A B', '🏴']);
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

  it('concurrent launches cannot pass the cap', async () => {
    const paths = fresh();
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(path.join(paths.config, 'settings.json'), JSON.stringify({ maxSessions: 2 }));
    const h = await harness(paths);
    try {
      const results = await Promise.all(Array.from({ length: 8 }, () => h.api('POST', '/api/sessions', { kind: 'claude', cwd: work })));
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [201, 201, 409, 409, 409, 409, 409, 409], JSON.stringify(results.map((r) => r.body)));
      assert.equal(h.coordinator.sessions.views().length, 2);
      assert.equal((await h.coordinator.hosts.current!.client.list()).filter((s) => s.running).length, 2, 'exactly two agents run');
    } finally {
      await h.close();
    }
  });

  it('concurrent resumes start the agent once; Stop and Remove are refused while it starts', async () => {
    let spawns = 0;
    let gate: Promise<void> | undefined;
    const h = await harness(fresh(), {
      wrap: (connect) => async (o) => {
        const host = await connect(o);
        const spawn = host.client.spawn.bind(host.client);
        host.client.spawn = async (request) => {
          spawns++;
          await gate;
          return spawn(request);
        };
        return host;
      },
    });
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await h.api('POST', `/api/sessions/${s.id}/stop`, {});
      await eventually(async () => (await statusOf(h, s.id)) === 'exited');
      h.coordinator.sessions.setConversationRef(s.id, { kind: 'claude', value: 'conv-9' });

      let open!: () => void;
      gate = new Promise<void>((r) => (open = r));
      const resumes = Promise.all(Array.from({ length: 5 }, () => h.api('POST', `/api/sessions/${s.id}/resume`, {})));
      await eventually(() => spawns === 2);
      assert.equal(await statusOf(h, s.id), 'starting');
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 409, 'Stop while starting');
      assert.equal((await h.api('DELETE', `/api/sessions/${s.id}`)).status, 409, 'Remove while starting');
      open();
      const results = await resumes;
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409], JSON.stringify(results.map((r) => r.body)));
      assert.equal(spawns, 2, 'the launch and one resume: the agent was not started five times');
      assert.equal(await statusOf(h, s.id), 'running');
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 200);
      await eventually(async () => (await statusOf(h, s.id)) === 'exited');
      assert.equal((await h.coordinator.hosts.current!.client.list()).filter((x) => x.running).length, 0, 'no agent left running');
    } finally {
      await h.close();
    }
  });

  it('a launch that fails leaves no session directory behind', async () => {
    let fail = false;
    const h = await harness(fresh(), {
      wrap: (connect) => async (o) => {
        const host = await connect(o);
        const spawn = host.client.spawn.bind(host.client);
        host.client.spawn = async (request) => {
          if (fail) throw new Error('refused by the test');
          return spawn(request);
        };
        return host;
      },
    });
    try {
      assert.equal((await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work })).status, 201, 'starts the host');
      fail = true;
      const failed = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      assert.equal((failed.body['error'] as { code: string }).code, 'spawn_failed', JSON.stringify(failed.body));
      assert.equal(readdirSync(path.join(h.paths.state, 'sessions')).length, 1, "only the first session's directory");
      assert.equal(h.coordinator.sessions.views().length, 1);
    } finally {
      await h.close();
    }
  });

  it('accepts only drive-letter paths as a cwd on Windows, before touching them (L7)', () => {
    const refused = ['\\\\server\\share', '//server/share', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', '\\\\?\\UNC\\server\\share', '\\??\\UNC\\host\\share', '\\??\\C:\\x', 'C:foo', 'C:', '\\Users\\me', '/Users/me', 'relative'];
    for (const p of refused) assert.equal(isRefusedWindowsCwd(p, 'win32'), true, p);
    for (const p of ['C:\\Users\\me', 'C:/Users/me', 'd:\\']) assert.equal(isRefusedWindowsCwd(p, 'win32'), false, p);
    assert.equal(isRefusedWindowsCwd('//srv/x', 'linux'), false, 'not applied on POSIX');
  });

  it('expands ~ and ~/x to the home directory, and nothing else', () => {
    assert.equal(expandHome('~', '/home/u'), '/home/u');
    assert.equal(expandHome('~/src/app', '/home/u'), path.join('/home/u', 'src/app'));
    for (const p of ['~other/x', '/abs/~/x', 'rel/~']) assert.equal(expandHome(p, '/home/u'), p);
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

  it('an exit that reaches the coordinator before adoption\'s list reply is not overwritten by that list', async () => {
    const paths = fresh();
    const first = await harness(paths);
    const s = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    await first.close();

    // The host's list says "running"; the agent then exits and that exit is handled before adoption reads the
    // list, as when both arrive in one socket read.
    const second = await harness(paths, {
      wrap: (connect) => async (o) => {
        const host = await connect(o);
        const list = host.client.list.bind(host.client);
        let once = true;
        host.client.list = async () => {
          const result = await list();
          if (once && result.length > 0) {
            once = false;
            const exited = new Promise<void>((r) => host.client.once('exit', () => r()));
            await host.client.kill(result[0]!.hostId);
            await exited;
          }
          return result;
        };
        return host;
      },
    });
    try {
      await eventually(async () => (await statusOf(second, s.id)) !== 'running' && (await statusOf(second, s.id)) !== 'lost');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(await statusOf(second, s.id), 'crashed', 'killed, not stopped from Hangar');
      assert.equal((await second.api('DELETE', `/api/sessions/${s.id}`)).status, 200, 'and it can be removed');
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

  it('a session launched while adoption waits for the host list is kept, not marked lost', async () => {
    const paths = fresh();
    const first = await harness(paths);
    const old = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    await first.close();

    // The list is fetched, then delivered late: a launch in between is newer than what it says.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let listed = false;
    const second = await harness(paths, {
      wrap: (connect) => async (o) => {
        const host = await connect(o);
        const list = host.client.list.bind(host.client);
        let first = true;
        host.client.list = async () => {
          const result = await list();
          if (first) {
            first = false;
            listed = true;
            await gate;
          }
          return result;
        };
        return host;
      },
    });
    try {
      await eventually(() => listed);
      const launched = await second.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      assert.equal(launched.status, 201, JSON.stringify(launched.body));
      const fresh2 = sessionOf(launched);
      release();
      await eventually(async () => (await statusOf(second, old.id)) === 'running');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(await statusOf(second, fresh2.id), 'running', 'the new session is not marked lost');
      assert.equal((await second.api('GET', '/api/state')).body['unknownSessions'], 0);
      assert.equal((await second.api('POST', `/api/sessions/${fresh2.id}/stop`, {})).status, 200, 'and it can be stopped');
      await eventually(async () => (await statusOf(second, fresh2.id)) === 'exited');
    } finally {
      release();
      await second.close();
    }
  });

  it('two coordinators never share a state directory; the lock is released on close', async () => {
    const paths = fresh();
    const options: CoordinatorOptions = { version: '0.0.0', log: quiet, flags: { bind: { port: 0 } }, lockWaitMs: 300 };
    const results = await Promise.allSettled([startCoordinator(paths, options), startCoordinator(paths, options)]);
    const started = results.filter((r): r is PromiseFulfilledResult<RunningCoordinator> => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    try {
      assert.equal(started.length, 1);
      assert.equal(refused.length, 1);
      assert.ok(refused[0]!.reason instanceof CoordinatorRunningError, String(refused[0]!.reason));
    } finally {
      for (const s of started) await s.value.close();
    }
    const again = await startCoordinator(paths, options);
    await again.close();
  });

  it('keeps sessions.json within its limits by forgetting the oldest ended sessions, never a reconnectable one', async () => {
    const paths = fresh();
    mkdirSync(paths.state, { recursive: true });
    const ended = Array.from({ length: 1005 }, (_, i) => ({
      id: `s_01JH${String(i).padStart(22, '0')}`,
      name: `old ${i}`,
      kind: 'claude',
      cwd: work,
      bucketKey: `dir:${work}`,
      status: 'exited',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    }));
    const reconnectable = { ...ended[0]!, id: 's_01JHZZZZZZZZZZZZZZZZZZZZZZ', status: 'running', createdAt: '2025-01-01T00:00:00.000Z', hostTarget: { backend: 'pty', hostId: 'h_01JH0000000000000000000000', hostMajor: 1 } };
    // The reconnectable one is last in the file, where the old loader dropped it.
    writeFileSync(path.join(paths.state, 'sessions.json'), JSON.stringify({ schemaVersion: 1, sessions: [...ended, reconnectable] }));
    const lines: string[] = [];
    const coordinator = await startCoordinator(paths, { version: '0.0.0', log: (l) => lines.push(l), flags: { bind: { port: 0 } } });
    try {
      const ids = new Set(coordinator.sessions.views().map((v) => v.id));
      assert.equal(ids.size, 1000);
      assert.ok(ids.has(reconnectable.id), 'the session that may still run is kept');
      for (let i = 0; i < 6; i++) assert.ok(!ids.has(ended[i]!.id), `the oldest ended session ${i} is forgotten`);
      assert.ok(lines.some((l) => /forgot the 6 oldest .* its limit of 1000 records$/.test(l)), lines.join('\n'));
    } finally {
      await coordinator.close();
    }
  });

  it('a sessions.json that cannot be restored is kept as a backup and reported in /api/state', async () => {
    const paths = fresh();
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(path.join(paths.state, 'sessions.json'), '{"schemaVersion": 1, "sessions": [' + ' '.repeat(6 * 1024 * 1024) + ']}');
    const h = await harness(paths);
    try {
      const warnings = (await h.api('GET', '/api/state')).body['warnings'] as { code: string; file: string; reason: string; backup?: string }[];
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      assert.equal(warnings[0]!.code, 'not_restored');
      assert.equal(warnings[0]!.reason, 'too_large');
      assert.equal(path.basename(warnings[0]!.file), 'sessions.json');
      assert.ok(warnings[0]!.backup !== undefined && existsSync(warnings[0]!.backup), 'the backup is kept where it says');
    } finally {
      await h.close();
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

describe('sessions: hooks and the inbox', () => {
  const hostIdOf = (paths: Paths, id: string) =>
    (JSON.parse(readFileSync(path.join(paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; hostTarget: { hostId: string } }[] }).sessions.find((s) => s.id === id)!.hostTarget.hostId;
  type Item = { id: string; sessionId: string; kind: string; title: string; confidence: string; agentRequestId?: string; risk?: string; detail?: { command?: string; tool?: string }; resolution?: { outcome: string; resolvedBy: { via: string } } };

  it('the agent reports through notify: conversation, attention, inbox and Ready for review', async () => {
    const h = await harness();
    try {
      h.control.hooks = true;
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      // session-start records the conversation (so it can be resumed) and the session is idle.
      await eventually(async () => sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention === 'idle');
      await h.coordinator.sessions.flush();
      const stored = (JSON.parse(readFileSync(path.join(h.paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; conversationRef?: { kind: string; value: string } }[] }).sessions.find((r) => r.id === s.id);
      assert.equal(stored?.conversationRef?.kind, 'claude');
      assert.match(stored?.conversationRef?.value ?? '', /^[0-9a-f-]{36}$/);

      const host = h.coordinator.hosts.current!;
      const type = (word: string) => host.client.write(hostIdOf(h.paths, s.id), `${word}\r`);
      await type('permission');
      const inbox = await eventually(async () => {
        const items = (await h.api('GET', '/api/inbox')).body['inbox'] as Item[];
        return items.length === 1 ? items : undefined;
      });
      assert.equal(inbox[0]!.kind, 'permission');
      assert.equal(inbox[0]!.title, 'Fake agent needs your permission to use Bash');
      assert.equal(inbox[0]!.confidence, 'hook');
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention, 'needs-you');
      assert.equal(((await h.api('GET', '/api/state')).body['inbox'] as Item[]).length, 1, '/api/state carries the inbox');

      // Snooze, then Dismiss and its undo (section 6.1).
      const wait = inbox[0]!.id;
      assert.equal((await h.api('POST', `/api/inbox/${wait}/snooze`, { minutes: 0 })).status, 400);
      const snoozed = await h.api('POST', `/api/inbox/${wait}/snooze`, { minutes: 15 });
      assert.equal(snoozed.status, 200);
      assert.match((snoozed.body['item'] as { snooze: { until: string } }).snooze.until, /^\d{4}-/);
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention, 'needs-you', 'snoozed, the agent still waits');
      assert.equal((await h.api('POST', `/api/inbox/${wait}/snooze`, { off: true })).status, 200);
      assert.equal((await h.api('POST', `/api/inbox/${wait}/resolve`, { outcome: 'dismissed' })).status, 200);
      assert.equal((await h.api('POST', `/api/inbox/${wait}/reopen`, { now: 1 })).status, 400);
      assert.equal((await h.api('POST', `/api/inbox/${wait}/reopen`, {})).status, 200);
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention, 'needs-you', 'undone');
      assert.equal((await h.api('POST', `/api/inbox/${wait}/reopen`, {})).status, 409, 'it is open');
      assert.equal((await h.api('POST', `/api/inbox/${wait}/undo`, {})).status, 404);

      // A tool call before a permission previews it: the command, the folder, the risk; the call's end resolves it.
      await type('tool');
      const preview = await eventually(async () => ((await h.api('GET', '/api/inbox')).body['inbox'] as Item[]).find((i) => i.agentRequestId === 'toolu_fake1'));
      assert.equal(preview.detail?.command, 'git push origin main');
      assert.equal(preview.detail?.tool, 'Bash');
      assert.equal(preview.risk, 'touches-remote');
      await type('tool-done');
      await eventually(async () => !((await h.api('GET', '/api/inbox')).body['inbox'] as Item[]).some((i) => i.id === preview.id));

      // The agent carried on (the user answered in the terminal): the permission is superseded, the turn is for review.
      await type('stop');
      await eventually(async () => ((await h.api('GET', '/api/inbox')).body['inbox'] as Item[]).length === 0);
      const review = await eventually(async () => {
        const items = (await h.api('GET', '/api/inbox')).body['review'] as Item[];
        return items.length === 1 ? items : undefined;
      });
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention, 'review');
      assert.equal((await h.api('POST', `/api/inbox/${review[0]!.id}/resolve`, { outcome: 'denied' })).status, 400, 'v0.1 resolves only acknowledged or dismissed');
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/attention/ack`, {})).status, 200);
      assert.equal(((await h.api('GET', '/api/inbox')).body['review'] as Item[]).length, 0);
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention, 'idle');
      assert.equal((await h.api('POST', `/api/inbox/${review[0]!.id}/resolve`, { outcome: 'dismissed' })).status, 409, 'already resolved');

      // Persisted, so attention survives a restart; the token only as a hash.
      await h.coordinator.sessions.flush();
      await new Promise((r) => setTimeout(r, 100));
      const inboxFile = JSON.parse(readFileSync(path.join(h.paths.state, 'inbox.json'), 'utf8')) as { items: Item[] };
      assert.equal(inboxFile.items.length, 3, 'the two permissions and the review');
      const hooksFile = readFileSync(path.join(h.paths.state, 'tokens', 'hooks.json'), 'utf8');
      assert.match(hooksFile, new RegExp(`"${s.id}": "[0-9a-f]{64}"`));
      assert.ok(!readFileSync(path.join(h.paths.state, 'sessions.json'), 'utf8').includes('AGENT_HANGAR'), 'no token in sessions.json');
    } finally {
      await h.close();
    }
  });

  it('a bell in a session nobody watches is a fallback item: one at a time, and gone with the next prompt', async () => {
    const h = await harness();
    try {
      h.control.hooks = true;
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(async () => sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention === 'idle');
      await h.coordinator.sessions.flush();
      const host = h.coordinator.hosts.current!;
      const type = (word: string) => host.client.write(hostIdOf(h.paths, s.id), `${word}\r`);
      const open = async () => (await h.api('GET', '/api/inbox')).body['inbox'] as Item[];
      await type('bell');
      const [item] = await eventually(async () => ((await open()).length === 1 ? open() : undefined));
      assert.deepEqual([item!.kind, item!.title, item!.confidence], ['question', 'The agent rang the terminal bell', 'fallback']);
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention, 'needs-you');
      await new Promise((r) => setTimeout(r, 1100));
      await type('bell');
      await type('size');
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual((await open()).map((i) => i.id), [item!.id], 'a second bell adds nothing');
      await type('prompt');
      await eventually(async () => (await open()).length === 0);
    } finally {
      await h.close();
    }
  });

  it('a flood of forged notifications keeps the coordinator responsive and raises one item, the latest', async () => {
    const h = await harness();
    try {
      h.control.hooks = true;
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(async () => sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention === 'idle');
      await h.coordinator.sessions.flush();
      // The longest the event loop went without a turn, counting only the CPU time this process used meanwhile: on
      // a shared CI runner the process is also preempted, which stalls the loop without any work of ours (seen:
      // 20 to 110 ms on the same code). A real stall, our code busy, uses CPU throughout and still counts.
      let worst = 0;
      let last = { wall: performance.now(), cpu: process.cpuUsage() };
      const timer = setInterval(() => {
        const now = { wall: performance.now(), cpu: process.cpuUsage() };
        const cpu = process.cpuUsage(last.cpu);
        worst = Math.max(worst, Math.min(now.wall - last.wall, (cpu.user + cpu.system) / 1000));
        last = now;
      }, 10);
      try {
        await h.coordinator.hosts.current!.client.write(hostIdOf(h.paths, s.id), 'notify-flood\r');
        const open = async () => (await h.api('GET', '/api/inbox')).body['inbox'] as Item[];
        await eventually(async () => (await open()).some((i) => i.title === 'the last one'));
        assert.deepEqual((await open()).map((i) => i.title), ['the last one'], 'one open item, with the latest text');
      } finally {
        clearInterval(timer);
      }
      assert.ok(worst < 100, `the event loop stalled for ${worst.toFixed(0)} ms`);
    } finally {
      await h.close();
    }
  });

  it('with no tab attached, the host answers DA1 (the startup one after the launch grace) and nothing else', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await h.coordinator.sessions.flush();
      const received = () => readdirSync(path.join(h.paths.state, 'sessions', s.id)).filter((f) => f.startsWith('input-')).map((f) => readFileSync(path.join(h.paths.state, 'sessions', s.id, f), 'utf8')).join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string).join('');
      // The PTY is in line mode, so what the host types reaches the stand-in when a line ends: each step types one.
      const type = (word: string) => h.coordinator.hosts.current!.client.write(hostIdOf(h.paths, s.id), `${word}\r`);
      const lines = () => received().replace(/\r\n|\r|\n/g, '|');
      // The stand-in's startup queries (CSI 6 n, CSI c): only DA1 is answered, once the launching tab didn't come.
      await new Promise((r) => setTimeout(r, LAUNCH_GRACE_MS - 700));
      await type('early');
      await eventually(() => lines().endsWith('early|'));
      await new Promise((r) => setTimeout(r, 1000));
      await type('later');
      await eventually(() => lines().endsWith('later|'));
      // On Windows, ConPTY answers DA1 (and the cursor report) itself and never passes DA1 on (section 10): the
      // host sees none, so adds none. There, each batch of queries still gets exactly one DA1 answer, ConPTY's.
      /* eslint-disable no-control-regex -- terminal replies */
      const conpty = process.platform === 'win32';
      const da1s = () => lines().match(/\x1b\[\?[\d;]*c/g) ?? [];
      const words = () => lines().replace(/\x1b\[[\d;?]*[Rc]/g, '');
      /* eslint-enable no-control-regex */
      if (conpty) assert.deepEqual([da1s().length, words()], [1, 'early|later|'], `ConPTY's one answer: ${JSON.stringify(lines())}`);
      else assert.equal(lines(), 'early|\x1b[?1;2clater|', 'not during the grace, then once');
      // A TUI's probe (CSI 6 n, OSC 11 ?, then DA1 as the end marker): DA1 alone is answered, at once.
      await type('queries');
      await new Promise((r) => setTimeout(r, 300));
      await type('done');
      await eventually(() => lines().endsWith('done|'));
      if (conpty) {
        assert.deepEqual([da1s().length, words()], [2, 'early|later|queries|done|'], `one DA1 answer per batch: ${JSON.stringify(lines())}`);
        assert.ok(!lines().includes('\x1b[?1;2c'), 'none from the host');
      } else assert.equal(lines(), 'early|\x1b[?1;2clater|queries|\x1b[?1;2cdone|', 'no other answer, nothing twice');
    } finally {
      await h.close();
    }
  });

  it('the hook route takes only the session\'s own token, never a browser request, and only valid bodies', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      const port = h.coordinator.port;
      const body = JSON.stringify({ v: 1, agent: 'claude', event: 'permission', payload: { message: 'forged' } });
      const post = (id: string, token: string, extra: Record<string, string> = {}, text = body) =>
        raw(port, { method: 'POST', path: `/api/hooks/${id}`, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra }, body: text });
      assert.equal((await post(s.id, 'x'.repeat(43))).status, 401, 'a wrong token');
      assert.equal((await post('s_01JH0000000000000000000000', 'x'.repeat(43))).status, 401, 'an unknown session looks the same');
      assert.equal((await post(s.id, 'x'.repeat(43), { Origin: `http://127.0.0.1:${port}` })).status, 403, 'never from a browser');
      assert.equal((await raw(port, { method: 'POST', path: `/api/hooks/${s.id}`, headers: { 'Content-Type': 'application/json' }, body })).status, 401);
      // A body that isn't a valid hook event is refused before any token is looked at.
      assert.equal((await post(s.id, 'y'.repeat(43), {}, JSON.stringify({ v: 2, agent: 'claude', event: 'stop' }))).status, 422, 'an unknown body version');
      assert.equal((await post(s.id, 'y'.repeat(43), {}, '{"v":1,"agent":"claude","event":"stop","extra":1}')).status, 400);
      assert.equal(((await h.api('GET', '/api/inbox')).body['inbox'] as unknown[]).length, 0, 'nothing forged got in');
    } finally {
      await h.close();
    }
  });

  it('after a restart on another port, hooks reach the new coordinator; a squatter on the old port gets no token', async () => {
    const paths = fresh();
    const first = await harness(paths);
    first.control.hooks = true;
    const s = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    await eventually(async () => sessionOf(await first.api('GET', `/api/sessions/${s.id}`)).attention === 'idle');
    const oldPort = first.coordinator.port;
    await first.close();

    const seen: { url: string; authorization?: string; body: string }[] = [];
    const squatter = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', ...(req.headers.authorization !== undefined && { authorization: req.headers.authorization }), body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ proof: '0'.repeat(64) }));
      });
    });
    await new Promise<void>((r) => squatter.listen(oldPort, '127.0.0.1', r));
    const second = await harness(paths);
    try {
      assert.notEqual(second.coordinator.port, oldPort);
      await eventually(async () => (await statusOf(second, s.id)) === 'running');
      await second.coordinator.hosts.current!.client.write(hostIdOf(paths, s.id), 'permission\r');
      await eventually(async () => ((await second.api('GET', '/api/inbox')).body['inbox'] as unknown[]).length === 1);
      assert.ok(seen.every((r) => r.authorization === undefined && r.url.endsWith('/challenge')), JSON.stringify(seen));
    } finally {
      await second.close();
      squatter.close();
    }
  });

  it('a hook token stops working when its session exits', async () => {
    const h = await harness();
    try {
      h.control.hooks = true;
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(async () => sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention === 'idle');
      const token = (startedFiles(h.paths, s.id)[0] as unknown as { hookToken: string }).hookToken;
      const post = () =>
        raw(h.coordinator.port, {
          method: 'POST',
          path: `/api/hooks/${s.id}`,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ v: 1, agent: 'claude', event: 'permission', payload: { message: 'late' } }),
        });
      assert.equal((await post()).status, 204, 'valid while it runs');
      await eventually(async () => ((await h.api('GET', '/api/inbox')).body['inbox'] as unknown[]).length === 1);
      await h.api('POST', `/api/inbox/${(((await h.api('GET', '/api/inbox')).body['inbox'] as { id: string }[])[0]!).id}/resolve`, { outcome: 'dismissed' });
      await h.api('POST', `/api/sessions/${s.id}/stop`, {});
      await eventually(async () => (await statusOf(h, s.id)) === 'exited');
      assert.equal((await post()).status, 401, 'refused after the exit');
      assert.equal(((await h.api('GET', '/api/inbox')).body['inbox'] as unknown[]).length, 0, 'and it created nothing');
      await h.coordinator.sessions.flush();
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(!readFileSync(path.join(h.paths.state, 'tokens', 'hooks.json'), 'utf8').includes(s.id), 'revoked on disk');
    } finally {
      await h.close();
    }
  });

  it('a hook\'s status is saved on each hook, and a saved Running reads as unknown after a coordinator restart (section 8.2)', async () => {
    const paths = fresh();
    const first = await harness(paths);
    first.control.hooks = true;
    first.control.extra = ['--exit', '3'];
    const s = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    try {
      await eventually(async () => (await statusOf(first, s.id)) === 'crashed');
      first.control.extra = [];
      await first.api('POST', `/api/sessions/${s.id}/restart`, {});
      const v = await viewer(first, s.id);
      await eventually(() => v.output().includes('fake agent ready'));
      // Its start hook first, as an agent sends it before taking a prompt: each of the fake's hooks is a process of
      // its own, so a start hook still on its way would land after the prompt's and set it back to Idle.
      await eventually(async () => sessionOf(await first.api('GET', `/api/sessions/${s.id}`)).attention === 'idle');
      v.ws.send(JSON.stringify({ type: 'input', data: 'prompt\r' }));
      await eventually(async () => sessionOf(await first.api('GET', `/api/sessions/${s.id}`)).attention === 'running');
      v.ws.close();
      await v.closed;
    } finally {
      await first.close();
    }
    // Saved at once: no flush or debounce stands between the hook and inbox.json.
    assert.equal((JSON.parse(readFileSync(path.join(paths.state, 'inbox.json'), 'utf8')) as { lifecycle: Record<string, string> }).lifecycle[s.id], 'running');
    const h = await harness(paths);
    try {
      await eventually(async () => (await statusOf(h, s.id)) === 'running');
      // Not trusted across a restart: the turn may have ended while no coordinator listened (its Stop hook lost).
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention, 'unknown');
    } finally {
      await h.close();
    }
  });

  it('a session that sends no hook soon after it starts is reported as possibly broken', async () => {
    const lines: string[] = [];
    const paths = fresh();
    const first = await harness(paths, { hookSilenceMs: 300, log: (l) => lines.push(l) });
    const s = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    await eventually(() => lines.some((l) => l.includes(`session ${s.id} sent no hook`)));
    assert.equal(sessionOf(await first.api('GET', `/api/sessions/${s.id}`)).attention, 'unknown');
    assert.equal(sessionOf(await first.api('GET', `/api/sessions/${s.id}`)).hooksSilent, true, 'the view says so, for the dashboard');
    await first.close();
    const h = await harness(paths, { hookSilenceMs: 300 });
    try {
      await eventually(async () => (await statusOf(h, s.id)) === 'running');
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).hooksSilent, true, 'and still after a coordinator restart');
      await h.api('POST', `/api/sessions/${s.id}/stop`, {});
      await eventually(async () => (await statusOf(h, s.id)) === 'exited');
      assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).hooksSilent, false, 'only while it runs');
    } finally {
      await h.close();
    }
  });
});

/** A terminal viewer for tests: collects JSON messages and output (checking offsets are contiguous). */
interface Viewer {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  output: () => string;
  /** The offset one past the last byte received. */
  offset: () => number;
  closed: Promise<{ code: number; reason: string }>;
}

function viewer(h: Harness, id: string, options: { offset?: number; origin?: string; credential?: string | null; protocol?: string; launch?: string } = {}): Promise<Viewer> {
  const port = h.coordinator.port;
  const query = new URLSearchParams();
  if (options.offset !== undefined) query.set('offset', String(options.offset));
  const url = `ws://127.0.0.1:${port}/api/sessions/${id}/terminal${query.size > 0 ? `?${query}` : ''}`;
  const ws = new WebSocket(url, options.protocol ?? 'agent-hangar.terminal.v1', { origin: options.origin ?? `http://127.0.0.1:${port}` });
  const messages: Record<string, unknown>[] = [];
  const chunks: Buffer[] = [];
  let next: number | undefined;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })));
  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      messages.push(message);
      if (message['type'] === 'replay-start') next ??= message['from'] as number;
      if (message['type'] === 'gap') next = message['to'] as number;
      return;
    }
    const frame = decodeOutputFrame(new Uint8Array(data as Buffer));
    assert.ok(frame !== undefined);
    assert.equal(frame.offset, next, 'output frames are contiguous, never repeated');
    next = frame.offset + frame.data.length;
    chunks.push(Buffer.from(frame.data));
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      if (options.credential !== null) ws.send(JSON.stringify({ type: 'auth', credential: options.credential ?? h.credential, ...(options.launch !== undefined && { launch: options.launch }) }));
      resolve({ ws, messages, output: () => Buffer.concat(chunks).toString('utf8'), offset: () => next ?? 0, closed });
    });
    ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

/**
 * A tab as xterm.js is one: it owns the terminal (it sends its size) and answers the queries in its live output
 * (from `hello.liveFrom`), in order. It records which queries it saw at all.
 */
async function answeringTab(h: Harness, id: string, options: { launch?: string } = {}) {
  const v = await viewer(h, id, options);
  let liveFrom = Number.POSITIVE_INFINITY;
  const seen: string[] = [];
  v.ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      const m = JSON.parse(String(data)) as Record<string, unknown>;
      if (m['type'] === 'hello') {
        liveFrom = m['liveFrom'] as number;
        v.ws.send(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
      }
      return;
    }
    const frame = decodeOutputFrame(new Uint8Array(data as Buffer))!;
    const text = Buffer.from(frame.data).toString('latin1');
    /* eslint-disable-next-line no-control-regex -- terminal queries */
    for (const match of text.matchAll(/\x1b\[6n|\x1b\]11;\?\x1b\\|\x1b\[c/g)) {
      seen.push(match[0]);
      if (frame.offset + match.index + match[0].length <= liveFrom) continue; // replay: not answered
      const reply = match[0] === '\x1b[6n' ? '\x1b[1;1R' : match[0] === '\x1b[c' ? '\x1b[?1;2c' : '\x1b]11;rgb:0000/0000/0000\x1b\\';
      v.ws.send(JSON.stringify({ type: 'input', data: reply }));
    }
  });
  return { ...v, seen };
}

describe('sessions: terminal queries (section 5.4)', () => {
  const answersOf = (h: Harness, id: string) => {
    const dir = path.join(h.paths.state, 'sessions', id);
    const all = readdirSync(dir).filter((f) => f.startsWith('input-')).map((f) => readFileSync(path.join(dir, f), 'utf8')).join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string).join('');
    /* eslint-disable no-control-regex -- terminal replies */
    return { da1: all.match(/\x1b\[\?[\d;]*c/g)?.length ?? 0, cpr: all.match(/\x1b\[\d+;\d+R/g)?.length ?? 0, osc11: all.match(/\x1b\]11;/g)?.length ?? 0, all };
    /* eslint-enable no-control-regex */
  };
  // The PTY is in line mode: what is typed into the agent reaches it when a line ends.
  const flush = async (h: Harness, id: string, word: string) => {
    await h.coordinator.hosts.current!.client.write(hostIdOf(h.paths, id), `${word}\r`);
    await eventually(() => answersOf(h, id).all.includes(word));
  };
  const hostIdOf = (paths: Paths, id: string) =>
    (JSON.parse(readFileSync(path.join(paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; hostTarget: { hostId: string } }[] }).sessions.find((s) => s.id === id)!.hostTarget.hostId;
  // On Windows, ConPTY answers DA1 and the cursor report itself and doesn't pass them on (section 10): there the
  // answers are ConPTY's, and no tab sees the queries. Everywhere, each query gets exactly one answer.
  const conpty = process.platform === 'win32';

  it('the launching tab answers the startup queries; closed later, nothing answers them again (nor a probe it answered)', async () => {
    const h = await harness();
    try {
      const launched = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      const s = sessionOf(launched);
      const tab = await answeringTab(h, s.id, { launch: launched.body['launchToken'] as string });
      await h.coordinator.sessions.flush();
      await eventually(() => tab.output().includes('fake agent ready'));
      await new Promise((r) => setTimeout(r, LAUNCH_GRACE_MS + 1000)); // past the grace, as the reviewer did
      tab.ws.close();
      await tab.closed;
      await new Promise((r) => setTimeout(r, 300));
      await flush(h, s.id, 'one');
      // Once each, on every OS: if ConPTY answered a query and also passed it on, the tab's answer would be a second.
      const seen = JSON.stringify(tab.seen);
      assert.deepEqual([answersOf(h, s.id).da1, answersOf(h, s.id).cpr], [1, 1], `once each: ${JSON.stringify(answersOf(h, s.id).all)}; the tab saw ${seen}`);
      if (!conpty) assert.deepEqual(tab.seen, ['\x1b[6n', '\x1b[c'], 'the queries reach the tab, which answers them');

      // Client A's sequence: an owner tab answers a probe and closes about 30 ms later. No answer comes again.
      const other = await answeringTab(h, s.id);
      await eventually(() => other.messages.some((m) => m['type'] === 'size' || m['type'] === 'hello'));
      await new Promise((r) => setTimeout(r, 200));
      other.ws.send(JSON.stringify({ type: 'input', data: 'queries\r' }));
      await eventually(() => other.output().includes('got queries'));
      await new Promise((r) => setTimeout(r, 30));
      other.ws.close();
      await other.closed;
      await new Promise((r) => setTimeout(r, 500));
      await flush(h, s.id, 'two');
      const after = answersOf(h, s.id);
      assert.deepEqual([after.da1, after.cpr], [2, 2], `once each: ${JSON.stringify(after.all)}`);
      if (!conpty) assert.equal(after.osc11, 1);
    } finally {
      await h.close();
    }
  });

  it('the launch token: once, for its session only; a resume gets a new one; `launched=1` is gone', async () => {
    const h = await harness();
    try {
      const launched = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      const s = sessionOf(launched);
      const token = launched.body['launchToken'] as string;
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      const other = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      const helloOf = async (id: string, launch?: string) => {
        const v = await viewer(h, id, launch === undefined ? {} : { launch });
        await eventually(() => v.messages.some((m) => m['type'] === 'hello'));
        const hello = v.messages.find((m) => m['type'] === 'hello')!;
        v.ws.close();
        await v.closed;
        return hello['liveFrom'] === 0 ? 'launched' : 'not launched';
      };
      await h.coordinator.sessions.flush();
      // Both have printed: with no output yet, any tab would be live from 0, launched or not.
      for (const id of [s.id, sessionOf(other).id]) await eventually(async () => (await viewer(h, id).then(async (v) => { await eventually(() => v.output().length > 0); v.ws.close(); await v.closed; return true; })));
      assert.equal(await helloOf(sessionOf(other).id, token), 'not launched', "another session's token");
      assert.equal(await helloOf(s.id, token), 'launched');
      assert.equal(await helloOf(s.id, token), 'not launched', 'used once');
      assert.equal((await raw(h.coordinator.port, { path: `/api/sessions/${s.id}/terminal?launched=1`, headers: { Origin: `http://127.0.0.1:${h.coordinator.port}`, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Protocol': 'agent-hangar.terminal.v1' } })).status, 400);
      // A resume: a fresh token, the old one stays used.
      await h.api('POST', `/api/sessions/${s.id}/stop`, {});
      await eventually(async () => (await statusOf(h, s.id)) !== 'running');
      const resumed = await h.api('POST', `/api/sessions/${s.id}/resume`, {});
      if (resumed.status === 200) {
        const again = resumed.body['launchToken'] as string;
        assert.notEqual(again, token);
        assert.equal(await helloOf(s.id, again), 'launched');
      }
    } finally {
      await h.close();
    }
  });

  it('a launching tab that arrives after another tab typed is a viewer: one owner, and the server says which', async () => {
    const h = await harness();
    try {
      const launched = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work });
      const s = sessionOf(launched);
      const x = await viewer(h, s.id);
      await eventually(() => x.output().includes('fake agent ready'));
      x.ws.send(JSON.stringify({ type: 'input', data: 'one\r' }));
      await eventually(() => x.messages.some((m) => m['type'] === 'size' && m['sizeOwner'] === true));
      const y = await viewer(h, s.id, { launch: launched.body['launchToken'] as string });
      await eventually(() => y.messages.some((m) => m['type'] === 'hello'));
      const hello = y.messages.find((m) => m['type'] === 'hello')!;
      assert.equal(hello['sizeOwner'], false, 'X owns the terminal');
      assert.equal(hello['liveFrom'], hello['offset'], 'and Y answers nothing it was sent before');
      y.ws.send(JSON.stringify({ type: 'resize', cols: 70, rows: 20 }));
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(!x.messages.some((m) => m['type'] === 'size' && m['sizeOwner'] === false), 'X still owns it');
      for (const v of [x, y]) v.ws.close();
    } finally {
      await h.close();
    }
  });

  it('the coordinator stops during the launch grace with no tab: the next one has the host answer the startup DA1', async () => {
    const paths = fresh();
    const first = await harness(paths);
    let s: SessionView;
    try {
      s = sessionOf(await first.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await first.coordinator.sessions.flush();
      // The startup queries are out, written with "ready" (a viewer that doesn't size the terminal neither owns
      // nor answers it)...
      const watching = await viewer(first, s.id);
      await eventually(() => watching.output().includes('ready'));
      watching.ws.close();
      await watching.closed;
    } catch (error) {
      await first.close();
      throw error;
    }
    // ...and the coordinator stops within the grace: no tab answered them, and the host was never told to.
    await first.close();
    const h = await harness(paths);
    try {
      await eventually(async () => (await statusOf(h, s.id)) === 'running');
      await new Promise((r) => setTimeout(r, 500));
      await flush(h, s.id, 'one');
      const got = answersOf(h, s.id);
      assert.equal(got.da1, 1, `the startup DA1, once: ${JSON.stringify(got.all)}`);
      // And a third coordinator leaves it: it has been dealt with.
      await h.close();
      const third = await harness(paths);
      try {
        await eventually(async () => (await statusOf(third, s.id)) === 'running');
        await new Promise((r) => setTimeout(r, 500));
        await flush(third, s.id, 'two');
        assert.equal(answersOf(third, s.id).da1, 1, 'not answered again');
      } finally {
        await third.close();
      }
    } catch (error) {
      await h.close().catch(() => {});
      throw error;
    }
  });

  it('a tab that attaches during the grace but didn\'t launch: the host answers the startup DA1 it saw as replay, once', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await h.coordinator.sessions.flush();
      await new Promise((r) => setTimeout(r, 300));
      const tab = await answeringTab(h, s.id);
      await eventually(() => tab.output().includes('fake agent ready'));
      await new Promise((r) => setTimeout(r, LAUNCH_GRACE_MS + 500));
      await flush(h, s.id, 'one');
      const got = answersOf(h, s.id);
      assert.equal(got.da1, 1, `one DA1 answer: ${JSON.stringify(got.all)}`);
      assert.equal(got.cpr, conpty ? 1 : 0, 'the cursor report: only ConPTY answers it there; replay here');
      tab.ws.close();
      await tab.closed;
      await new Promise((r) => setTimeout(r, 300));
      await flush(h, s.id, 'two');
      assert.equal(answersOf(h, s.id).da1, 1, 'and not again when it closes');
    } finally {
      await h.close();
    }
  });
});

describe('sessions: terminal WebSocket', () => {
  it('an ended session keeps its last output: replayed read-only after a reconnect and after a coordinator restart', async () => {
    const paths = fresh();
    const h = await harness(paths);
    const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
    const a = await viewer(h, s.id);
    await eventually(() => a.output().includes('fake agent ready'));
    a.ws.send(JSON.stringify({ type: 'input', data: 'remember me\r' }));
    a.ws.send(JSON.stringify({ type: 'input', data: 'quit\r' }));
    await eventually(async () => (await statusOf(h, s.id)) === 'exited');
    await a.closed;
    const kept = path.join(paths.state, 'sessions', s.id, 'last-output.json');
    await eventually(() => existsSync(kept));
    await h.close();

    const next = await harness(paths);
    try {
      // From the start (a reload): everything kept, then the exit; read-only.
      const b = await viewer(next, s.id);
      await b.closed;
      assert.match(b.output(), /got remember me/);
      assert.equal(b.messages[0]!['readOnly'], true);
      assert.deepEqual(b.messages.map((m) => m['type']).filter((t) => t !== 'output'), ['hello', 'replay-start', 'replay-end', 'exit']);
      // From where a tab left off: only the rest (here nothing).
      const end = b.messages.find((m) => m['type'] === 'replay-end')!['offset'] as number;
      const c = await viewer(next, s.id, { offset: end });
      await c.closed;
      assert.equal(c.output(), '');
      // A file that was tampered with is not shown.
      writeFileSync(kept, '{"schemaVersion":1,"data":"\u001b]0;x"}');
      const d = await viewer(next, s.id);
      await d.closed;
      assert.equal(d.output(), '');
      assert.deepEqual(d.messages.map((m) => m['type']), ['hello', 'exit']);
    } finally {
      await next.close();
    }
  });

  it('a viewer whose history was evicted gets a gap with the modes in force, a clean start, and a repaint', async () => {
    const paths = fresh();
    // The smallest ring the settings allow (64 KiB), so a little output evicts the start (read by the host).
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(path.join(paths.config, 'settings.json'), JSON.stringify({ ringBufferBytes: 64 * 1024 }));
    const h = await harness(paths);
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, cols: 100, rows: 30 }));
      const a = await viewer(h, s.id);
      await eventually(() => a.output().includes('fake agent ready'));
      a.ws.send(JSON.stringify({ type: 'input', data: 'fullscreen\r' }));
      await eventually(() => a.output().includes('got fullscreen'));
      a.ws.send(JSON.stringify({ type: 'input', data: 'flood 200\r' }));
      await eventually(() => a.output().includes('got flood 200'), 20_000);
      a.ws.close();
      await a.closed;

      // A new viewer from the start (a reload): the start is gone.
      const b = await viewer(h, s.id);
      await eventually(() => b.messages.some((m) => m['type'] === 'replay-end'));
      const gap = b.messages.find((m) => m['type'] === 'gap');
      assert.ok(gap !== undefined, 'a gap');
      assert.equal(gap['from'], 0);
      // The alternate screen and bracketed paste, switched on before the gap (in this order; Windows' ConPTY also
      // switches on focus reporting, which is in force too and so belongs in the preamble).
      // eslint-disable-next-line no-control-regex -- matching escape sequences
      assert.match(String(gap['preamble']), /^\x1b\[\?1049h(\x1b\[\?1004h)?\x1b\[\?2004h$/, 'the modes switched on before the gap');
      // The replay starts at a checkpoint: not inside a character (no replacement character from a cut UTF-8
      // sequence) and not inside an escape sequence (no leftover parameters such as "2m" at the start).
      const replayed = b.output();
      assert.ok(!replayed.startsWith('\uFFFD'), `not inside a character: ${JSON.stringify(replayed.slice(0, 20))}`);
      assert.doesNotMatch(replayed, /^[0-9;?]*[@-~]/, 'not inside an escape sequence');
      assert.match(replayed, /flood \d{6}/);
      // And the program is asked to repaint: resized by one column and back.
      const tail = () => JSON.stringify(b.output().slice(-300));
      await eventually(() => b.output().includes('redraw 99x30')).catch(() => assert.fail(`no redraw at 99 columns; the output ends ${tail()}`));
      await eventually(() => b.output().includes('redraw 100x30')).catch(() => assert.fail(`no redraw at 100 columns; the output ends ${tail()}`));
      const info = (await h.coordinator.hosts.current!.client.list()).find((x) => x.hostId === h.coordinator.sessions.record(s.id)?.hostTarget?.hostId);
      assert.equal(`${info?.cols}x${info?.rows}`, '100x30', 'the size is back');
    } finally {
      await h.close();
    }
  });

  it('replays, then streams live output; input reaches the agent; a second viewer and a reconnect get no duplicates', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, cols: 100, rows: 30 }));
      const a = await viewer(h, s.id);
      await eventually(() => a.output().includes('fake agent ready'));
      const types = a.messages.map((m) => m['type']);
      assert.deepEqual(types.slice(0, 2), ['hello', 'replay-start']);
      assert.ok(types.includes('replay-end'));
      assert.deepEqual([a.messages[0]!['cols'], a.messages[0]!['rows'], a.messages[0]!['readOnly']], [100, 30, false]);

      a.ws.send(JSON.stringify({ type: 'input', data: 'one\r' }));
      await eventually(() => a.output().includes('got one'));

      // A second viewer from the start: the hub attaches again from 0; the first viewer sees nothing twice.
      const b = await viewer(h, s.id, { offset: 0 });
      await eventually(() => b.output().includes('got one'));
      b.ws.send(JSON.stringify({ type: 'input', data: 'two\r' }));
      await eventually(() => a.output().includes('got two') && b.output().includes('got two'));
      assert.equal(a.output(), b.output());

      // Reconnect from where it was: only what came after.
      const at = a.offset();
      a.ws.close();
      await a.closed;
      b.ws.send(JSON.stringify({ type: 'input', data: 'three\r' }));
      await eventually(() => b.output().includes('got three'));
      const c = await viewer(h, s.id, { offset: at });
      await eventually(() => c.output().includes('got three'));
      assert.ok(!c.output().includes('got two'), 'nothing before its offset');
      assert.equal(c.messages.find((m) => m['type'] === 'replay-start')!['from'], at);

      // Resize: opening a session never takes the size from the tab that has it (b, which typed last): only the
      // owner resizes, and typing takes the size.
      c.ws.send(JSON.stringify({ type: 'resize', cols: 90, rows: 20 }));
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(!b.messages.some((m) => m['type'] === 'size' && m['cols'] === 90), 'a tab that only opened the session does not resize it');
      b.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
      await eventually(() => c.messages.some((m) => m['type'] === 'size' && m['cols'] === 120 && m['sizeOwner'] === false));
      c.ws.send(JSON.stringify({ type: 'resize', cols: 91, rows: 21 }));
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(!b.messages.some((m) => m['type'] === 'size' && m['cols'] === 91), 'a later resize from a viewer that does not own the size does nothing');
      c.ws.send(JSON.stringify({ type: 'input', data: 'x' }));
      await eventually(() => b.messages.some((m) => m['type'] === 'size' && m['cols'] === 91 && m['rows'] === 21 && m['sizeOwner'] === false));

      // An invalid frame closes that socket only.
      c.ws.send(JSON.stringify({ type: 'input', data: 'x', extra: 1 }));
      assert.equal((await c.closed).code, 1008);
      b.ws.close();
      await b.closed;
    } finally {
      await h.close();
    }
  });

  it('a too-small viewer never squeezes the PTY below usable, and the size returns to the remaining viewer', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      // The PTY's size as the host holds it (what the coordinator sets; how an agent reads it varies by OS).
      const sizeIs = async (_from: Viewer, expected: string) =>
        eventually(async () => {
          const info = (await h.coordinator.hosts.current!.client.list())[0];
          return info !== undefined && `${info.cols}x${info.rows}` === expected;
        });
      const desk = await viewer(h, s.id);
      await eventually(() => desk.output().includes('fake agent ready'));
      desk.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
      await sizeIs(desk, '120x40');
      const phone = await viewer(h, s.id);
      phone.ws.send(JSON.stringify({ type: 'resize', cols: 2, rows: 3 }));
      phone.ws.send(JSON.stringify({ type: 'input', data: 'hi\r' })); // typing takes the size
      await sizeIs(phone, '40x10');
      phone.ws.close();
      await phone.closed;
      await eventually(() => desk.messages.some((m) => m['type'] === 'size' && m['cols'] === 120 && m['sizeOwner'] === true));
      await sizeIs(desk, '120x40');
      desk.ws.close();
    } finally {
      await h.close();
    }
  });

  it('a viewer whose offset is ahead of the stream is replayed from the start', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      const first = await viewer(h, s.id);
      await eventually(() => first.output().includes('fake agent ready'));
      first.ws.close();
      const ahead = await viewer(h, s.id, { offset: 1_000_000 });
      await eventually(() => ahead.output().includes('fake agent ready'));
      assert.equal(ahead.messages.find((m) => m['type'] === 'replay-start')!['from'], 0);
      ahead.ws.close();
    } finally {
      await h.close();
    }
  });

  it('refuses a foreign Origin, a missing subprotocol and a bad offset; reveals nothing before a valid credential', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await assert.rejects(viewer(h, s.id, { origin: 'http://evil.example' }), /403/);
      await assert.rejects(viewer(h, s.id, { protocol: 'other' }), /400/);
      await assert.rejects(
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${h.coordinator.port}/api/sessions/${s.id}/terminal?offset=01`, 'agent-hangar.terminal.v1', { origin: `http://127.0.0.1:${h.coordinator.port}` });
          ws.once('open', resolve);
          ws.once('unexpected-response', (_q, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
        }),
        /400/,
      );
      // An unknown session upgrades like a real one; only a valid credential learns it doesn't exist.
      const wrong = await viewer(h, 's_01JH0000000000000000000000', { credential: 'x'.repeat(43) });
      assert.equal((await wrong.closed).code, 1008);
      assert.deepEqual(wrong.messages, []);
      const unknown = await viewer(h, 's_01JH0000000000000000000000');
      assert.equal((await unknown.closed).code, 4404);
      // Any first frame but auth closes it.
      const early = await viewer(h, s.id, { credential: null });
      early.ws.send(JSON.stringify({ type: 'input', data: 'x' }));
      assert.equal((await early.closed).code, 1008);
      assert.deepEqual(early.messages, []);
    } finally {
      await h.close();
    }
  });

  it('tells viewers when the session exits, and a later viewer that it is not running', async () => {
    const h = await harness();
    try {
      h.control.extra = ['--exit', '3'];
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      const a = await viewer(h, s.id);
      const closed = await a.closed;
      assert.equal(closed.code, 1000);
      const exit = a.messages.find((m) => m['type'] === 'exit');
      assert.equal(exit?.['code'], 3);
      await eventually(async () => (await statusOf(h, s.id)) === 'crashed');
      // A later viewer gets the output kept at the exit (once it is kept), read-only, then the exit.
      await eventually(() => existsSync(path.join(h.paths.state, 'sessions', s.id, 'last-output.json')));
      const later = await viewer(h, s.id);
      await later.closed;
      assert.deepEqual(later.messages.map((m) => m['type']).filter((t) => t !== 'output'), ['hello', 'replay-start', 'replay-end', 'exit']);
      assert.match(later.output(), /fake agent ready/);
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

describe('sessions: reported spend', () => {
  it('a run\'s spend never goes down: forged or out-of-order reports below it are ignored; a resume adds runs', async () => {
    const h = await harness();
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(() => startedFiles(h.paths, s.id).length === 1);
      // Each run has its own token; directory order isn't start order, so the current one is the one not used yet.
      const tokens = () => startedFiles(h.paths, s.id).map((f) => (f as unknown as { hookToken: string }).hookToken);
      let token = tokens()[0]!;
      const report = (spendUsd: unknown) => h.coordinator.sessions.hook(s.id, token, { v: 1, agent: 'claude', event: 'spend', payload: { spendUsd } });
      const spend = () => h.coordinator.sessions.record(s.id)?.spend;
      report(0.5);
      assert.deepEqual(spend(), { microUsd: 500_000, earlierRunsMicroUsd: 0 });
      for (const forged of [0, 0.2, -5, Number.NaN, 1e7, '9']) report(forged);
      assert.deepEqual(spend(), { microUsd: 500_000, earlierRunsMicroUsd: 0 }, 'a lower, negative, NaN, huge or non-number report changes nothing');
      report(1e6);
      assert.equal(spend()?.microUsd, 1e12, 'the sanity bound itself is accepted');
      report(0.75);
      assert.equal(spend()?.microUsd, 1e12);

      assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 200);
      await eventually(async () => (await statusOf(h, s.id)) === 'exited');
      h.coordinator.sessions.setConversationRef(s.id, { kind: 'claude', value: '01940000-0000-7000-8000-000000000000' });
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/resume`, {})).status, 200);
      await eventually(() => startedFiles(h.paths, s.id).length === 2);
      const first = token;
      token = tokens().find((t) => t !== first)!;
      assert.equal(report(0.1), true, 'the new run\'s token is accepted');
      report(0.25);
      assert.deepEqual(spend(), { microUsd: 1e12 + 250_000, earlierRunsMicroUsd: 1e12 }, 'the new run reports from zero and is added');
      report(0.1);
      assert.equal(h.coordinator.sessions.hook(s.id, first, { v: 1, agent: 'claude', event: 'spend', payload: { spendUsd: 5 } }), false, 'the old run\'s token no longer works');
      assert.equal(spend()?.microUsd, 1e12 + 250_000);
    } finally {
      await h.close();
    }
  });
});

describe('sessions: the spend cap', () => {
  it('stops the session at its cap with an item saying why; it stays capped on Resume until the cap is raised, and Restart fresh counts from $0', async () => {
    const h = await harness();
    try {
      for (const bad of [0, -1, 0.001, 20_000, '5', Number.NaN]) {
        const res = await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, spendCapUsd: bad });
        assert.equal(res.status, 400, String(bad));
      }
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, spendCapUsd: 1 }));
      assert.deepEqual(s.spendCap, { microUsd: 1_000_000, usedMicroUsd: 0, reached: false, totalMicroUsd: null });
      await eventually(() => startedFiles(h.paths, s.id).length === 1);
      const used = new Set<string>();
      const nextToken = () => {
        const t = startedFiles(h.paths, s.id).map((f) => (f as unknown as { hookToken: string }).hookToken).find((x) => !used.has(x))!;
        used.add(t);
        return t;
      };
      let token = nextToken();
      const report = (spendUsd: number) => h.coordinator.sessions.hook(s.id, token, { v: 1, agent: 'claude', event: 'spend', payload: { spendUsd } });
      const view = () => h.coordinator.sessions.view(s.id);
      const run = async (action: 'resume' | 'restart', body: Record<string, unknown> = {}) => {
        h.coordinator.sessions.setConversationRef(s.id, { kind: 'claude', value: '01940000-0000-7000-8000-000000000000' });
        const before = startedFiles(h.paths, s.id).length;
        const res = await h.api('POST', `/api/sessions/${s.id}/${action}`, body);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        await eventually(() => startedFiles(h.paths, s.id).length === before + 1);
        token = nextToken();
      };

      report(0.6);
      assert.equal(view().status, 'running');
      assert.deepEqual(view().spend, { microUsd: 600_000, figure: 'reported', agent: 'Claude Code' });
      report(1.02);
      assert.equal(view().spendCap?.reached, true, 'at the end of the turn that passed it');
      await eventually(() => view().status === 'exited');
      assert.equal(view().stoppedByHangar, true);
      const review = ((await h.api('GET', '/api/inbox')).body as unknown as { review: { sessionId: string; title: string; detail?: { text?: string }; fromHangar?: boolean }[] }).review.filter((i) => i.sessionId === s.id);
      assert.equal(review.length, 1);
      assert.equal(review[0]!.title, 'Stopped at its spend cap: $1.02 of $1.00, as reported by Claude Code');
      assert.match(review[0]!.detail?.text ?? '', /may have gone over by up to one turn/);
      assert.equal((review[0] as { fromHangar?: boolean }).fromHangar, true, 'its text is Hangar\'s, not the agent\'s');

      // Resume at the cap stays capped (maintainer decision 2027-01-01): refused until the cap is above the use.
      h.coordinator.sessions.setConversationRef(s.id, { kind: 'claude', value: '01940000-0000-7000-8000-000000000000' });
      const refused = await h.api('POST', `/api/sessions/${s.id}/resume`, {});
      assert.equal(refused.status, 409);
      assert.match(String((refused.body['error'] as { message?: string } | undefined)?.message ?? JSON.stringify(refused.body)), /Stopped at its spend cap \(\$1\.02 of \$1\.00\): raise the cap above \$1\.02 to resume/);
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/resume`, { spendCapUsd: 1.02 })).status, 409, 'not above the use');
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/resume`, { spendCapUsd: 'lots' })).status, 400);
      assert.equal(view().status, 'exited', 'nothing started');
      assert.deepEqual(view().spendCap, { microUsd: 1_000_000, usedMicroUsd: 1_020_000, reached: true, totalMicroUsd: null });
      // Raised to $1.50: it resumes, still counting from $0 (the basis never moves on a resume).
      await run('resume', { spendCapUsd: 1.5 });
      assert.deepEqual(view().spendCap, { microUsd: 1_500_000, usedMicroUsd: 1_020_000, reached: false, totalMicroUsd: null });
      report(0.3);
      assert.equal(view().status, 'running');
      // A Stop of the person's own and a Resume keep counting against the same cap.
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 200);
      await eventually(() => view().status === 'exited');
      await run('resume');
      assert.deepEqual(view().spendCap, { microUsd: 1_500_000, usedMicroUsd: 1_320_000, reached: false, totalMicroUsd: null }, 'not refilled');
      report(0.2);
      assert.equal(view().spendCap?.reached, true, '$1.32 + $0.20 reaches the raised $1.50');
      await eventually(() => view().status === 'exited');
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/resume`, {})).status, 409);
      // Restart fresh takes no fields (a cap there would be ignored, so it is refused), and nothing starts.
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/restart`, { spendCapUsd: 5 })).status, 400);
      assert.equal(view().status, 'exited');
      // Restart fresh: a new run with a fresh basis, so the cap counts from $0 again.
      await run('restart');
      assert.deepEqual(view().spendCap, { microUsd: 1_500_000, usedMicroUsd: 0, reached: false, totalMicroUsd: 1_520_000 });
      assert.deepEqual(h.coordinator.sessions.record(s.id)?.spendCap, { microUsd: 1_500_000, basisMicroUsd: 1_520_000 });
    } finally {
      await h.close();
    }
  });
});

describe('sessions: a stop at the spend cap that fails', () => {
  it('says it couldn\'t stop it, not that it stopped, and checks the cap again at the next report', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
    const h = await harness(fresh(), { capStopWaitMs: 300 });
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work, spendCapUsd: 1 }));
      await eventually(() => startedFiles(h.paths, s.id).length === 1);
      const token = (startedFiles(h.paths, s.id)[0] as unknown as { hookToken: string }).hookToken;
      const report = (spendUsd: number) => h.coordinator.sessions.hook(s.id, token, { v: 1, agent: 'claude', event: 'spend', payload: { spendUsd } });
      const view = () => h.coordinator.sessions.view(s.id);
      const hostId = h.coordinator.sessions.record(s.id)!.hostTarget!.hostId;
      h.coordinator.hosts.current!.client.write(hostId, 'stubborn\r');
      const dir = path.join(h.paths.state, 'sessions', s.id);
      await eventually(() => {
        const log = readdirSync(dir).find((f) => f.startsWith('input-'));
        return log !== undefined && readFileSync(path.join(dir, log), 'utf8').includes('stubborn');
      });
      await new Promise((r) => setTimeout(r, 200));
      report(1.2);
      const items = async () => {
        const body = (await h.api('GET', '/api/inbox')).body as unknown as { inbox: { sessionId: string; kind: string; title: string; fromHangar?: boolean }[]; review: { sessionId: string; kind: string; title: string; fromHangar?: boolean }[] };
        return [...body.inbox, ...body.review].filter((i) => i.sessionId === s.id);
      };
      await eventually(async () => (await items()).some((i) => i.title.startsWith("Couldn't stop it at its spend cap")));
      const all = await items();
      const failed = all.find((i) => i.title.startsWith("Couldn't stop it"))!;
      assert.equal(failed.title, "Couldn't stop it at its spend cap ($1.20 of $1.00, as reported by Claude Code): the agent did not exit in time");
      assert.equal(failed.fromHangar, true);
      assert.equal(all.some((i) => i.title.startsWith('Stopped at its spend cap')), false, 'never says Stopped');
      assert.equal(view().status, 'running', 'it is still running');
      assert.equal(view().spendCap?.reached, false, 'so the next report checks the cap again');
    } finally {
      await h.close();
    }
  });
});

describe('sessions: every agent kind, through the real adapters and the stand-ins', () => {
  // scripts/stand-ins.mjs, as the clients use it: claude, codex, opencode and pi on PATH, each reporting
  // through the hook path its real agent uses, from the flags Hangar's adapter passed.
  const bin = path.join(root, 'stand-ins');
  execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/stand-ins.mjs', import.meta.url)), bin]);
  const piDir = path.join(root, 'pi-agent');
  // A copy of process.env is a plain object: on Windows its key is `Path`, no longer matched case-insensitively.
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const agentEnv = { ...process.env, [pathKey]: `${bin}${path.delimiter}${process.env[pathKey] ?? ''}`, PI_CODING_AGENT_DIR: piDir, CODEX_HOME: path.join(root, 'no-codex-home') };
  const adapters: AgentAdapters = new Map([
    ['claude', claudeAdapter()],
    ['codex', codexAdapter()],
    ['opencode', opencodeAdapter()],
    ['pi', piAdapter()],
  ]);
  type Item = { id: string; kind: string; title: string; earlierRun?: boolean; detail?: { text?: string } };
  const kinds: { kind: string; model: string; waits: string[]; answer?: string; spends: boolean; skip?: boolean }[] = [
    // Claude Code's hook commands run through a POSIX shell (Git Bash on Windows, not on every machine).
    { kind: 'claude', model: 'opus', waits: ['permission', 'idle'], spends: false, skip: process.platform === 'win32' },
    // Codex: an approval request comes from its terminal (OSC 9, section 6.7), answered there: it lasts the turn.
    { kind: 'codex', model: 'gpt-5-codex', waits: ['permission'], answer: 'stop', spends: false },
    { kind: 'opencode', model: 'anthropic/claude-sonnet-4-5', waits: ['permission'], answer: 'allow', spends: true },
    { kind: 'pi', model: 'anthropic/claude-sonnet-4-5:high', waits: ['question'], answer: 'answer', spends: true },
  ];
  it('every stand-in answers --version and exits (try-it checks PATH that way)', { skip: process.platform === 'win32' }, () => {
    for (const k of kinds) {
      const out = execFileSync(path.join(bin, k.kind), ['--version'], { encoding: 'utf8', timeout: 10_000 });
      assert.match(out, new RegExp(`stand-in \\(fake ${k.kind}\\)`));
    }
  });
  it('a spend cap only for the agents that report spend: pi stops at a $0.02 cap on its second turn and resumes with a raised cap', async () => {
    const h = await harness(fresh(), { adapters, agentEnv });
    try {
      const agents = (await h.api('GET', '/api/agents')).body['agents'] as { kind: string; spend: { figure: string; cap: boolean; source: string } }[];
      assert.deepEqual(agents.map((a) => [a.kind, a.spend.figure, a.spend.cap]).sort(), [['claude', 'estimate', false], ['codex', 'none', false], ['opencode', 'reported', true], ['pi', 'reported', true]]);
      for (const kind of ['claude', 'codex']) {
        const res = await h.api('POST', '/api/sessions', { kind, cwd: work, spendCapUsd: 5 });
        assert.equal(res.status, 422, kind);
        assert.match(String((res.body['error'] as { message: string }).message), /takes no spend cap: /);
      }
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'pi', cwd: work, spendCapUsd: 0.02 }));
      await eventually(() => h.coordinator.sessions.record(s.id)?.hostTarget);
      const turn = () => h.coordinator.hosts.current!.client.write(h.coordinator.sessions.record(s.id)!.hostTarget!.hostId, 'stop\r');
      turn();
      await eventually(() => h.coordinator.sessions.view(s.id).spend?.microUsd === 12_500);
      assert.equal(h.coordinator.sessions.view(s.id).status, 'running', '$0.0125 of $0.02');
      assert.equal(h.coordinator.sessions.view(s.id).spend?.agent, 'pi');
      turn();
      await eventually(async () => (await statusOf(h, s.id)) === 'exited');
      assert.deepEqual(h.coordinator.sessions.view(s.id).spendCap, { microUsd: 20_000, usedMicroUsd: 25_000, reached: true, totalMicroUsd: null });
      assert.equal(h.coordinator.sessions.view(s.id).resumable, true, 'stopped at the cap, resumable');
      const review = (await h.api('GET', '/api/inbox')).body['review'] as { sessionId: string; title: string }[];
      assert.deepEqual(review.filter((i) => i.sessionId === s.id).map((i) => i.title), ['Stopped at its spend cap: $0.025 of $0.02, as reported by pi']);
      // It stays capped: Resume needs a cap above the $0.025 used.
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/resume`, {})).status, 409);
      assert.equal((await h.api('POST', `/api/sessions/${s.id}/resume`, { spendCapUsd: 0.05 })).status, 200);
      await eventually(() => h.coordinator.sessions.view(s.id).status === 'running');
      assert.deepEqual(h.coordinator.sessions.view(s.id).spendCap, { microUsd: 50_000, usedMicroUsd: 25_000, reached: false, totalMicroUsd: null });
      assert.equal(((await h.api('GET', '/api/inbox')).body['review'] as { sessionId: string }[]).filter((i) => i.sessionId === s.id).length, 0, 'the Resume accepted the item');
    } finally {
      await h.close();
    }
  });
  it("Codex plan limits through the real spawn path: its version is kept, a tested one shows the bars, another says it isn't tested", async () => {
    for (const [version, expect] of [['0.180.0', 'windows'], ['0.181.2', 'not_reported']] as const) {
      const codexHome = mkdtempSync(path.join(tmpdir(), 'hangar-codex-home-'));
      const h = await harness(fresh(), { adapters, agentEnv: { ...agentEnv, CODEX_HOME: codexHome, FAKE_AGENT_VERSION: version } });
      try {
        assert.equal((await h.api('PATCH', '/api/usage/prefs', { codexPlanLimits: true })).status, 200);
        const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'codex', cwd: work }));
        await eventually(() => h.coordinator.sessions.record(s.id)?.agentVersion === version);
        // The turn's input only once the agent is up and reading (its banner is out): on Windows, input sent into
        // the pseudo-terminal before the program has attached can be lost, and then no turn ends.
        const v = await viewer(h, s.id);
        await eventually(() => v.output().includes('ready'));
        v.ws.close();
        const onDisk = JSON.parse(readFileSync(path.join(h.paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; agentVersion?: string }[] };
        assert.equal(onDisk.sessions.find((r) => r.id === s.id)?.agentVersion, version, 'kept in sessions.json');
        h.coordinator.hosts.current!.client.write(h.coordinator.sessions.record(s.id)!.hostTarget!.hostId, 'stop\r');
        const card = async () => ((await h.api('GET', '/api/usage')).body['cards'] as { agent: string; state: string; note: string; windows: { key: string; usedPercent: number }[] }[]).find((c) => c.agent === 'codex');
        await eventually(async () => (await card())?.state === expect || ((await card())?.windows.length ?? 0) > 0);
        const c = (await card())!;
        if (expect === 'windows') assert.deepEqual(c.windows.map((w) => [w.key, w.usedPercent]), [['primary', 42]], JSON.stringify(c));
        else assert.match(c.note, /not 0\.181\.2/, JSON.stringify(c));
      } finally {
        await h.close();
        rmSync(codexHome, { recursive: true, force: true });
      }
    }
  });
  it('pi stopped before its first answer offers no Resume, and says why; after one it does', async () => {
    const h = await harness(fresh(), { adapters, agentEnv });
    try {
      const view = async (id: string) => sessionOf(await h.api('GET', `/api/sessions/${id}`));
      const first = sessionOf(await h.api('POST', '/api/sessions', { kind: 'pi', cwd: work }));
      await eventually(() => h.coordinator.sessions.record(first.id)?.conversationRef);
      await h.api('POST', `/api/sessions/${first.id}/stop`, {});
      await eventually(async () => (await statusOf(h, first.id)) === 'exited');
      assert.equal((await view(first.id)).resumable, false, 'pi wrote no session file yet');
      const agents = (await h.api('GET', '/api/agents')).body['agents'] as { kind: string; noResumeReason: string }[];
      assert.match(agents.find((a) => a.kind === 'pi')!.noResumeReason, /^Nothing to resume: pi hadn't saved its session yet/);

      const second = sessionOf(await h.api('POST', '/api/sessions', { kind: 'pi', cwd: work }));
      await eventually(() => h.coordinator.sessions.record(second.id)?.conversationRef);
      await h.coordinator.sessions.flush();
      const hostId = (JSON.parse(readFileSync(path.join(h.paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; hostTarget: { hostId: string } }[] }).sessions.find((r) => r.id === second.id)!.hostTarget.hostId;
      h.coordinator.hosts.current!.client.write(hostId, 'stop\r');
      await eventually(async () => ((await h.api('GET', '/api/inbox')).body['review'] as unknown[]).length === 1);
      await h.api('POST', `/api/sessions/${second.id}/stop`, {});
      await eventually(async () => (await statusOf(h, second.id)) === 'exited');
      assert.equal((await view(second.id)).resumable, true, 'its session file exists now');
    } finally {
      await h.close();
    }
  });
  for (const k of kinds) {
    it(`${k.kind}: launches with its model, reports waits and finished turns, its spend, and resumes its conversation`, { skip: k.skip }, async () => {
      // A short silence window: an agent without a start hook (Codex) must not be reported as having broken hooks.
      const h = await harness(fresh(), { adapters, agentEnv, hookSilenceMs: 300 });
      try {
        const agents = (await h.api('GET', '/api/agents')).body['agents'] as { kind: string; installed: boolean }[];
        assert.ok(agents.find((a) => a.kind === k.kind)?.installed, 'the stand-in is found on PATH');
        const launched = await h.api('POST', '/api/sessions', { kind: k.kind, cwd: work, model: k.model });
        assert.equal(launched.status, 201, JSON.stringify(launched.body));
        const s = sessionOf(launched);
        const hostId = () => (JSON.parse(readFileSync(path.join(h.paths.state, 'sessions.json'), 'utf8')) as { sessions: { id: string; hostTarget: { hostId: string } }[] }).sessions.find((r) => r.id === s.id)!.hostTarget.hostId;
        await h.coordinator.sessions.flush();
        const type = (word: string) => h.coordinator.hosts.current!.client.write(hostId(), `${word}\r`);
        const inbox = async () => (await h.api('GET', '/api/inbox')).body as { inbox: Item[]; review: Item[] };
        // Each hook is its own process, so they can arrive out of order: wait for each word's effect before the next.
        const attention = async () => sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).attention;
        if (k.kind === 'codex') {
          assert.equal(await attention(), 'idle', 'Codex has no start hook: Idle from launch, not unknown');
          await new Promise((resolve) => setTimeout(resolve, 600));
          assert.equal(sessionOf(await h.api('GET', `/api/sessions/${s.id}`)).hooksSilent, false, 'and its quiet start is no hooks_silent');
        }
        if (k.kind !== 'codex') await eventually(() => h.coordinator.sessions.record(s.id)?.conversationRef);
        if (k.kind !== 'codex') {
          await type('prompt');
          await eventually(async () => (await attention()) === 'running');
        }
        for (const wait of k.waits) {
          await type(wait);
          const items = await eventually(async () => ((await inbox()).inbox.length === 1 ? (await inbox()).inbox : undefined));
          if (k.kind === 'codex') {
            // Seen with no viewer attached: the coordinator watches every running session's output.
            assert.deepEqual([items[0]!.kind, items[0]!.title], ['question', 'Approval requested: npm test']);
            assert.equal(await attention(), 'needs-you');
            break; // answered in the terminal; the turn's end ('stop', below) resolves it
          }
          assert.equal(items[0]!.kind, wait === 'idle' ? 'question' : wait);
          await type(k.answer ?? 'prompt');
          await eventually(async () => (await inbox()).inbox.length === 0 && (await attention()) === 'running');
        }
        await type('stop');
        if (k.kind === 'codex') await eventually(async () => (await inbox()).inbox.length === 0);
        const review = await eventually(async () => ((await inbox()).review.length === 1 ? (await inbox()).review : undefined));
        if (k.kind === 'codex') assert.equal(review[0]!.detail?.text, 'Fake Codex finished.', 'the last message is on the review item');
        if (k.kind === 'opencode' || k.kind === 'pi') {
          // Client A's repro: an error in the run, then Stop and Resume, used to keep the old run's attention.
          await type('error');
          await eventually(async () => (await inbox()).inbox.some((i) => i.kind === 'error'));
        }
        const record = await eventually(() => h.coordinator.sessions.record(s.id)?.conversationRef);
        assert.equal(record.kind, k.kind);
        if (k.spends) assert.equal((await eventually(() => h.coordinator.sessions.record(s.id)?.spend)).microUsd, 12_500);
        else assert.equal(h.coordinator.sessions.record(s.id)?.spend, undefined, 'no spend: this agent reports none');

        assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 200);
        await eventually(async () => (await statusOf(h, s.id)) === 'exited');
        const resumed = await h.api('POST', `/api/sessions/${s.id}/resume`, {});
        assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
        await eventually(async () => (await statusOf(h, s.id)) === 'running');
        // A new run starts afresh, for every kind: Idle, the old run's review accepted. An error it reported
        // stays in the Inbox, as the previous run's, until it is dismissed.
        await eventually(async () => (await attention()) === 'idle');
        const after = await inbox();
        assert.deepEqual(after.review, []);
        if (k.kind === 'opencode' || k.kind === 'pi') {
          assert.deepEqual(after.inbox.map((i) => [i.kind, i.earlierRun]), [['error', true]]);
          assert.equal((await h.api('POST', `/api/inbox/${after.inbox[0]!.id}/resolve`, { outcome: 'dismissed' })).status, 200);
          assert.deepEqual((await inbox()).inbox, []);
        } else assert.deepEqual(after.inbox, []);
        await type('stop');
        if (k.spends) assert.equal((await eventually(() => (h.coordinator.sessions.record(s.id)?.spend?.microUsd ?? 0) > 20_000 && h.coordinator.sessions.record(s.id)!.spend)).microUsd, 25_000, 'the earlier run is added, exactly');
        // pi's session file comes back canonical (macOS /var is /private/var): the same file.
        const same = (ref: { value: string } | undefined) => (k.kind === 'pi' && ref !== undefined ? realpathSync.native(ref.value) : ref?.value);
        assert.equal(same(h.coordinator.sessions.record(s.id)?.conversationRef), same(record), 'the same conversation');
      } finally {
        await h.close();
      }
    });
  }
});

describe('account usage (section 6.13)', () => {
  it('a status line report fills the card; one warning per window and period, which a finished turn leaves in place; prefs persist', async () => {
    const paths = fresh();
    let h = await harness(paths);
    try {
      const s = sessionOf(await h.api('POST', '/api/sessions', { kind: 'claude', cwd: work }));
      await eventually(() => startedFiles(h.paths, s.id).length === 1);
      const token = (startedFiles(h.paths, s.id)[0] as unknown as { hookToken: string }).hookToken;
      const usage = async () => (await h.api('GET', '/api/usage')).body as unknown as { cards: { state: string; note: string; windows: { key: string; usedPercent: number; near: boolean }[] }[]; prefs: { warnPercent: number; codexPlanLimits: boolean } };
      assert.deepEqual((await usage()).cards.map((c) => c.state), ['no_data']);
      const resets = Math.floor(Date.now() / 1000) + 3600;
      const report = (used: number) => h.coordinator.sessions.hook(s.id, token, { v: 1, agent: 'claude', event: 'statusline', payload: { rate_limits: { five_hour: { used_percentage: used, resets_at: resets } } } });
      const warnings = async () => ((await h.api('GET', '/api/inbox')).body as unknown as { review: { sessionId: string; title: string; fromHangar?: boolean }[] }).review.filter((i) => i.sessionId === s.id && /limit at/.test(i.title));

      assert.equal(report(50), true);
      assert.deepEqual((await usage()).cards[0]!.windows.map((w) => [w.key, w.usedPercent, w.near]), [['five_hour', 50, false]]);
      assert.deepEqual(await warnings(), []);
      report(91);
      report(95);
      const warned = await warnings();
      assert.deepEqual(warned.map((w) => [w.title, w.fromHangar]), [['Claude Code: 5-hour limit at 91%', true]]);
      assert.equal(h.coordinator.sessions.view(s.id).status, 'running', 'a warning only');
      // A finished turn supersedes the agent's review items, not Hangar's notice.
      h.coordinator.sessions.hook(s.id, token, { v: 1, agent: 'claude', event: 'stop', payload: {} });
      assert.equal((await warnings()).length, 1);
      // Nor does a prompt, which accepts the agent's finished turn.
      h.coordinator.sessions.hook(s.id, token, { v: 1, agent: 'claude', event: 'prompt', payload: {} });
      assert.equal((await warnings()).length, 1);

      assert.equal((await h.api('PATCH', '/api/usage/prefs', { warnPercent: 20 })).status, 400);
      assert.equal((await h.api('PATCH', '/api/usage/prefs', { warnPercent: 80, codexPlanLimits: true })).status, 200);
      await h.close();
      h = await harness(paths);
      const after = await usage();
      assert.deepEqual(after.prefs, { warnPercent: 80, codexPlanLimits: true, providers: [] });
      // Usage providers (usage-provider/1): only <pack>/<id> keys; one whose pack isn't loaded is listed, to turn off.
      assert.equal((await h.api('PATCH', '/api/usage/prefs', { providers: ['../x'] })).status, 400);
      // Turning one on is a state change: the credential and the dashboard's own Origin, as every other.
      const port = h.coordinator.port;
      const body = JSON.stringify({ providers: ['crew-gone/x'] });
      assert.equal((await raw(port, { method: 'PATCH', path: '/api/usage/prefs', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }, body })).status, 401);
      assert.equal((await h.api('PATCH', '/api/usage/prefs', { providers: ['crew-gone/x'] }, { Origin: 'http://evil.example' })).status, 403);
      assert.deepEqual(h.coordinator.usage.prefs.providers, [], 'neither turned it on');
      const on = await h.api('PATCH', '/api/usage/prefs', { providers: ['crew-gone/x'] });
      assert.equal(on.status, 200);
      const gone = (on.body['providers'] as { key: string; enabled: boolean; unavailable?: string }[]).find((p) => p.key === 'crew-gone/x')!;
      assert.ok(gone.enabled && /isn't loaded/.test(gone.unavailable ?? ''));
      assert.equal((await h.api('PATCH', '/api/usage/prefs', { providers: [] })).status, 200);
      assert.deepEqual(after.cards[0]!.windows.map((w) => [w.key, w.usedPercent]), [['five_hour', 95]]);
    } finally {
      await h.close();
    }
  });
});
