/**
 * Starting the coordinator (docs/architecture.md, section 4.1).
 *
 * 1. Settings: defaults → `config/settings.json` → flags.
 * 2. The control secret (`tokens/control`) and the persisted credential hashes are loaded.
 * 3. Leftover launcher pages are swept; `sessions.json` and `groups.json` are loaded.
 * 4. It binds the configured loopback address and port (4317), falling back to an OS-chosen port if taken.
 * 5. It writes `coordinator.json`, and removes it again on close if it is still ours.
 * 6. In the background it connects to the session host (starting it from this package's installed copy if
 *    nothing answers), adopts what the host still runs, then tidies unused copies. A coordinator that can't reach
 *    the host still serves; launches answer `host_unavailable` and the link keeps retrying.
 *
 * Stopping the coordinator (`agent-hangar stop`, SIGINT, SIGTERM, SIGHUP) never stops sessions: they keep running in
 * the host and the next coordinator adopts them.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFileBounded } from '../platform/files.ts';
import { ensurePrivateDir } from '../platform/ipc.ts';
import { settingsFile, type HangarPaths } from '../platform/paths.ts';
import { LockTimeoutError, acquireLock, processIdentity, type LockHandle } from '../platform/lock.ts';
import { loadOrCreateSecret } from '../platform/secret.ts';
import { DISCOVERY_SCHEMA_VERSION, HTTP_API_VERSION, HTTP_CAPABILITIES } from '../protocol/http.ts';
import { resolveSettings, type Settings, type SettingsLayer } from '../protocol/settings.ts';
import { STORAGE_LIMITS, loadSettingsFile } from '../protocol/storage.ts';
import { CredentialStore, HookTokens, LaunchCodes } from './auth.ts';
import { UsageManager } from './usage.ts';
import { ProviderRunner } from './usage-providers.ts';
import type { AttentionSignal } from '../protocol/inbox.ts';
import { InboxManager } from './inbox.ts';
import { removeDiscovery, writeDiscovery } from './discovery.ts';
import { EventLog } from './events.ts';
import { removeLauncherPage, sweepLauncherPages } from './launcher.ts';
import { CoordinatorServer } from './server.ts';
import type { AgentAdapters } from '../agents/adapter.ts';
import { claudeAdapter } from '../agents/claude.ts';
import { codexAdapter } from '../agents/codex.ts';
import { opencodeAdapter } from '../agents/opencode.ts';
import { piAdapter } from '../agents/pi.ts';

/** The agents this version supports (section 2.4). */
export function defaultAdapters(): AgentAdapters {
  return new Map([
    ['claude', claudeAdapter()],
    ['codex', codexAdapter()],
    ['opencode', opencodeAdapter()],
    ['pi', piAdapter()],
  ]);
}
import { HostLink, HostNotRunningError, defaultHostConnector, tidyCopies, type HostConnector } from './hosts.ts';
import { SessionManager } from './sessions.ts';
import { PackStore, type PackStoreOptions, type TarballFetcher } from '../packs/store.ts';
import { npmPackFetcher } from '../packs/fetch.ts';

export interface CoordinatorOptions {
  version: string;
  log: (line: string) => void;
  /** Hook liveness timeout (section 14); tests shorten it. */
  hookSilenceMs?: number;
  /** For tests: how long a stop at the spend cap waits for the exit (sessions.ts). */
  capStopWaitMs?: number;
  /** How long to wait for the coordinator lock (COORDINATOR_LOCK_WAIT_MS). */
  lockWaitMs?: number;
  /** CLI flags, the last settings layer. */
  flags?: SettingsLayer;
  dev?: boolean;
  /** Agent adapters (none until step 5; tests register a fake). */
  adapters?: AgentAdapters;
  /** How to reach the session host (default: this package's installed copy). */
  hostConnector?: HostConnector;
  /** Where the installed copy's files come from, for the default connector (tests: the checkout's src/). */
  distRoot?: string;
  /** The environment agents inherit. */
  agentEnv?: NodeJS.ProcessEnv;
  /** For tests: the pack pins (fixture packs with their own hashes) and how their tarballs are fetched. */
  packPins?: PackStoreOptions['pins'];
  fetchTarball?: TarballFetcher;
}

export interface RunningCoordinator {
  instanceId: string;
  host: Settings['bind']['host'];
  port: number;
  settings: Settings;
  sessions: SessionManager;
  usage: UsageManager;
  hosts: HostLink;
  /** Resolves when `agent-hangar stop` asked this coordinator to stop. */
  stopRequested: Promise<{ logout: boolean }>;
  close(): Promise<void>;
}

function readUserSettings(paths: HangarPaths, log: (line: string) => void): unknown {
  const file = settingsFile(paths);
  const read = readFileBounded(file, STORAGE_LIMITS.maxFileBytes);
  if (!read.ok) {
    if (read.reason !== 'missing') log(`ignoring ${file}: ${read.reason}`);
    return {};
  }
  const loaded = loadSettingsFile(read.text);
  if (!loaded.ok) {
    log(`ignoring ${file}: ${loaded.reason}`);
    return {};
  }
  return loaded.value;
}

/** Another coordinator holds this state directory's lock. */
export class CoordinatorRunningError extends Error {
  override name = 'CoordinatorRunningError';
}

/** How long a start waits for the coordinator lock: long enough for a coordinator that is stopping to let go. */
export const COORDINATOR_LOCK_WAIT_MS = 3000;

/**
 * Starts a coordinator. It first takes `<state>/coordinator.lock` and holds it until it closes, so two
 * coordinators never share one state directory (sessions.json and credentials.json would overwrite each
 * other). The lock records the PID and process identity, so a coordinator that was killed doesn't block the next.
 */
export async function startCoordinator(paths: HangarPaths, options: CoordinatorOptions): Promise<RunningCoordinator> {
  ensurePrivateDir(paths.state);
  let lock: LockHandle;
  try {
    lock = await acquireLock(path.join(paths.state, 'coordinator.lock'), options.lockWaitMs ?? COORDINATOR_LOCK_WAIT_MS);
  } catch (error) {
    if (error instanceof LockTimeoutError) throw new CoordinatorRunningError(`another coordinator is using ${paths.state}: ${error.message}`);
    throw error;
  }
  try {
    return await startLocked(paths, options, lock);
  } catch (error) {
    await lock.release();
    throw error;
  }
}

async function startLocked(paths: HangarPaths, options: CoordinatorOptions, lock: LockHandle): Promise<RunningCoordinator> {
  const log = options.log;
  ensurePrivateDir(paths.runtime);
  const settings = resolveSettings(readUserSettings(paths, log), options.flags ?? {});
  const instanceId = randomBytes(9).toString('base64url');
  const controlSecret = loadOrCreateSecret(paths, 'control');
  const credentials = new CredentialStore(path.join(paths.state, 'tokens', 'credentials.json'));
  credentials.load();
  const swept = sweepLauncherPages(paths.runtime);
  if (swept > 0) log(`removed ${swept} leftover launcher page(s)`);

  const events = new EventLog(instanceId);
  const codes = new LaunchCodes();
  const hosts = new HostLink({
    connect: options.hostConnector ?? defaultHostConnector(paths, { version: options.version, log, ...(options.distRoot !== undefined && { distRoot: options.distRoot }) }),
    log,
  });
  const inbox = new InboxManager({ state: paths.state, events, log });
  inbox.load();
  const hookTokens = new HookTokens(path.join(paths.state, 'tokens', 'hooks.json'));
  hookTokens.load();
  // An extension's warning has no session of its own: it goes to the latest running one (section 6.13).
  let warnLatest: (signal: AttentionSignal) => boolean = () => false;
  const usage = new UsageManager({ state: paths.state, events, log, warn: (id, signal) => inbox.apply(id, [signal]), warnLatest: (signal) => warnLatest(signal) });
  usage.load();
  // Packs are read when first asked for (GET /api/packs, or a launch with packs), not at start.
  const packs = new PackStore({
    stateDir: paths.state,
    developmentPacks: settings.developmentPacks,
    runUnverifiedDevelopmentScripts: settings.runUnverifiedDevelopmentScripts,
    settingsFile: settingsFile(paths),
    log,
    ...(options.packPins !== undefined && { pins: options.packPins }),
    fetchTarball: options.fetchTarball ?? npmPackFetcher({ env: options.agentEnv ?? process.env }),
  });
  if (settings.developmentPacks !== null) log(`packs: loading the pack folders in ${settings.developmentPacks} (development, not verified) instead of the pinned packs${settings.runUnverifiedDevelopmentScripts ? '; their skill scripts are allowed (runUnverifiedDevelopmentScripts)' : '; a pack with scripts is refused unless runUnverifiedDevelopmentScripts is on'}`);
  // Known once the server listens; agents launched after that get it in AGENT_HANGAR_URL.
  const hook: { url?: string } = {};
  const sessions = new SessionManager({
    paths,
    events,
    hosts,
    inbox,
    usage,
    hookTokens,
    hookUrl: () => hook.url,
    ...(options.hookSilenceMs !== undefined && { hookSilenceMs: options.hookSilenceMs }),
    ...(options.capStopWaitMs !== undefined && { capStopWaitMs: options.capStopWaitMs }),
    adapters: options.adapters ?? defaultAdapters(),
    maxSessions: settings.maxSessions,
    log,
    packs,
    ...(options.agentEnv !== undefined && { env: options.agentEnv }),
  });
  sessions.load();
  warnLatest = (signal) => {
    const latest = sessions.views().filter((s) => s.status === 'running').sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
    if (latest === undefined) return false;
    inbox.apply(latest.id, [signal]);
    return true;
  };
  // Usage providers (usage-provider/1): only those the person turned on, from the loaded packs.
  const providers = new ProviderRunner({ packs, usage, env: options.agentEnv ?? process.env, log });
  usage.setProviderSource(() => providers.declared(), (enabled) => {
    void packs.load().then(() => {
      providers.sync(enabled);
      usage.publish();
    });
  });
  if (usage.prefs.providers.length > 0) {
    void packs.load().then(() => {
      providers.sync(usage.prefs.providers);
      usage.publish();
    });
  }
  let requestStop!: (value: { logout: boolean }) => void;
  const stopRequested = new Promise<{ logout: boolean }>((resolve) => (requestStop = resolve));
  const server = new CoordinatorServer({
    sessions,
    inbox,
    usage,
    hookTokens,
    onStop: (value) => requestStop(value),
    version: options.version,
    events,
    codes,
    credentials,
    controlSecret,
    removeLauncher: (name) => removeLauncherPage(paths.runtime, name),
    state: () => ({
      api: HTTP_API_VERSION,
      instanceId,
      capabilities: [...HTTP_CAPABILITIES],
      settings: { terminal: { ...settings.terminal }, maxSessions: settings.maxSessions },
      sessions: sessions.views(),
      groups: sessions.groups,
      sidebar: sessions.sidebar(),
      inbox: inbox.inbox(),
      review: inbox.review(),
      usage: usage.view(),
      unknownSessions: sessions.unknownSessions.length,
      // Files that could not be restored, so the dashboard can say "sessions could not be restored; see <backup>".
      warnings: sessions.warnings.map((w) => ({ ...w })),
      host: hosts.current === undefined ? { connected: false } : { connected: true, versionId: hosts.current.info.versionId },
      eventsSeq: events.seq,
    }),
    ...(options.dev === true && { dev: true }),
    log,
  });

  let port: number;
  try {
    port = await server.listen(settings.bind.host, settings.bind.port);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || settings.bind.port === 0) throw error;
    port = await server.listen(settings.bind.host, 0);
    log(`WARNING: port ${settings.bind.port} is in use by another program, so this coordinator listens on ${port} instead. The dashboard address changes; running sessions' hooks find the new port through coordinator.json.`);
  }

  hook.url = `http://${settings.bind.host === '::1' ? '[::1]' : settings.bind.host}:${port}/`;
  const identity = processIdentity(process.pid);
  await writeDiscovery(paths, {
    schemaVersion: DISCOVERY_SCHEMA_VERSION,
    instanceId,
    pid: process.pid,
    host: settings.bind.host,
    port,
    protocol: HTTP_API_VERSION,
    version: options.version,
    startedAt: new Date().toISOString(),
    ...(identity !== undefined && { identity }),
  });
  log(`listening on ${settings.bind.host === '::1' ? '[::1]' : settings.bind.host}:${port} (instance ${instanceId}, pid ${process.pid})`);

  let tidied = false;
  hosts.on('connected', (host) => {
    if (tidied) return;
    tidied = true;
    void tidyCopies(paths, host.info.instanceId, log);
  });
  // Adopt the sessions of a host that is already running; one is started only when a session needs it.
  hosts.ensure(false).catch((error: unknown) => {
    if (!(error instanceof HostNotRunningError)) log(error instanceof Error ? error.message : String(error));
  });

  let closed = false;
  return {
    instanceId,
    host: settings.bind.host,
    port,
    settings,
    sessions,
    usage,
    hosts,
    stopRequested,
    async close() {
      if (closed) return;
      closed = true;
      codes.clear();
      providers.stop();
      await server.close();
      hosts.close();
      await sessions.flush();
      await inbox.flush();
      await usage.flushed();
      await hookTokens.flush();
      await credentials.flush();
      removeDiscovery(paths, instanceId);
      await lock.release();
      log('stopped');
    },
  };
}

/** Runs the coordinator until SIGINT, SIGTERM or `agent-hangar stop`. Returns the exit code. */
export async function runCoordinator(paths: HangarPaths, options: CoordinatorOptions & { onReady?: (c: RunningCoordinator) => void | Promise<void> }): Promise<number> {
  // The signal handlers go in before anything starts: a signal during startup is kept until the coordinator
  // can close cleanly, and one sent as soon as the "running at" line appears still stops it cleanly.
  let signalled = false;
  let onSignal: (() => void) | undefined;
  const handler = (signal: NodeJS.Signals) => {
    options.log(`${signal}: stopping`);
    signalled = true;
    onSignal?.();
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
  // A closed terminal sends SIGHUP: stop cleanly too (remove coordinator.json), not die in place.
  if (process.platform !== 'win32') process.once('SIGHUP', handler);
  try {
    const coordinator = await startCoordinator(paths, options);
    const stopped = new Promise<void>((resolve) => {
      onSignal = resolve;
      if (signalled) resolve();
      void coordinator.stopRequested.then(({ logout }) => {
        options.log(`stop requested${logout ? ' (all dashboard credentials revoked)' : ''}; sessions keep running in the host`);
        resolve();
      });
    });
    if (!signalled) await options.onReady?.(coordinator);
    await stopped;
    await coordinator.close();
    return 0;
  } finally {
    process.removeListener('SIGINT', handler);
    process.removeListener('SIGTERM', handler);
    process.removeListener('SIGHUP', handler);
  }
}
