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
 * Stopping the coordinator (`agent-hangar stop`, SIGINT, SIGTERM) never stops sessions: they keep running in
 * the host and the next coordinator adopts them.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFileBounded } from '../platform/files.ts';
import { ensurePrivateDir } from '../platform/ipc.ts';
import type { HangarPaths } from '../platform/paths.ts';
import { processIdentity } from '../platform/lock.ts';
import { loadOrCreateSecret } from '../platform/secret.ts';
import { DISCOVERY_SCHEMA_VERSION, HTTP_API_VERSION, HTTP_CAPABILITIES } from '../protocol/http.ts';
import { resolveSettings, type Settings, type SettingsLayer } from '../protocol/settings.ts';
import { STORAGE_LIMITS, loadSettingsFile } from '../protocol/storage.ts';
import { CredentialStore, LaunchCodes } from './auth.ts';
import { removeDiscovery, writeDiscovery } from './discovery.ts';
import { EventLog } from './events.ts';
import { removeLauncherPage, sweepLauncherPages } from './launcher.ts';
import { CoordinatorServer } from './server.ts';
import type { AgentAdapters } from '../agents/adapter.ts';
import { HostLink, HostNotRunningError, defaultHostConnector, tidyCopies, type HostConnector } from './hosts.ts';
import { SessionManager } from './sessions.ts';

export interface CoordinatorOptions {
  version: string;
  log: (line: string) => void;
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
}

export interface RunningCoordinator {
  instanceId: string;
  host: Settings['bind']['host'];
  port: number;
  settings: Settings;
  sessions: SessionManager;
  hosts: HostLink;
  /** Resolves when `agent-hangar stop` asked this coordinator to stop. */
  stopRequested: Promise<{ logout: boolean }>;
  close(): Promise<void>;
}

function readUserSettings(paths: HangarPaths, log: (line: string) => void): unknown {
  const file = path.join(paths.config, 'settings.json');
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

export async function startCoordinator(paths: HangarPaths, options: CoordinatorOptions): Promise<RunningCoordinator> {
  const log = options.log;
  ensurePrivateDir(paths.state);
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
  const sessions = new SessionManager({
    paths,
    events,
    hosts,
    adapters: options.adapters ?? new Map(),
    maxSessions: settings.maxSessions,
    log,
    ...(options.agentEnv !== undefined && { env: options.agentEnv }),
  });
  sessions.load();
  let requestStop!: (value: { logout: boolean }) => void;
  const stopRequested = new Promise<{ logout: boolean }>((resolve) => (requestStop = resolve));
  const server = new CoordinatorServer({
    sessions,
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
      unknownSessions: sessions.unknownSessions.length,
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
    log(`port ${settings.bind.port} is taken; listening on ${port} instead (the dashboard address changes)`);
  }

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
    hosts,
    stopRequested,
    async close() {
      if (closed) return;
      closed = true;
      codes.clear();
      await server.close();
      hosts.close();
      await sessions.flush();
      await credentials.flush();
      removeDiscovery(paths, instanceId);
      log('stopped');
    },
  };
}

/** Runs the coordinator until SIGINT, SIGTERM or `agent-hangar stop`. Returns the exit code. */
export async function runCoordinator(paths: HangarPaths, options: CoordinatorOptions & { onReady?: (c: RunningCoordinator) => void | Promise<void> }): Promise<number> {
  const coordinator = await startCoordinator(paths, options);
  // The signal handlers go in before onReady announces the coordinator, so a signal sent as soon as the
  // "running at" line appears still stops it cleanly.
  const stopped = new Promise<void>((resolve) => {
    const stop = (signal: NodeJS.Signals) => {
      options.log(`${signal}: stopping`);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    void coordinator.stopRequested.then(({ logout }) => {
      options.log(`stop requested${logout ? ' (all dashboard credentials revoked)' : ''}; sessions keep running in the host`);
      resolve();
    });
  });
  await options.onReady?.(coordinator);
  await stopped;
  await coordinator.close();
  return 0;
}
