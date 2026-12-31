/**
 * The coordinator's link to the session host (docs/architecture.md, sections 2.3, 4.1, 5.1 and 8.4).
 *
 * - The host is started when it is first needed (a launch or resume), never just because a coordinator started:
 *   a coordinator that only shows the dashboard leaves no daemon behind. At start, and when reconnecting, the
 *   link connects only to a host that is already running, to adopt its sessions.
 * - Starting installs this package's copy (if needed) and starts the host from it, or uses the host already
 *   serving the endpoint (`startHost` verifies its proof and refuses one that is draining).
 * - The link reconnects when the connection drops, with backoff, and reports `connected` / `disconnected`, so the
 *   registry can mark sessions lost and re-adopt them.
 * - Upgrades within a protocol major: a host running another copy is used as is while it has sessions (they keep
 *   running on the code they started with). One with no sessions is drained and replaced by a host from this
 *   copy, so a new version takes effect as soon as nothing depends on the old one.
 * - Upgrades across majors: a coordinator also adopts the previous major's endpoint and launches only in the
 *   current one (section 5.1). v1 is the first major, so `HOST_MAJORS` holds only 1 and there is nothing older
 *   to adopt yet.
 * - References (`refs.json`): `host:<instance>` for each host the link connected to, so its copy is never
 *   collected under it; the registry adds `session:<id>` for each session.
 */
import { EventEmitter } from 'node:events';
import { hostEndpoint } from '../platform/ipc.ts';
import type { HangarPaths } from '../platform/paths.ts';
import { addVersionRef, installVersion, packageCopyFiles, readRefs, removeVersionRef, type InstalledVersion } from '../platform/versions.ts';
import type { HostInfo } from '../protocol/host.ts';
import type { HostClient } from '../host/client.ts';
import { collectUnusedCopies, startHost } from '../host/launch.ts';
import { isListening } from '../host/server.ts';

/** Host protocol majors this coordinator speaks, newest first. */
export const HOST_MAJORS = [1] as const;
export const CURRENT_HOST_MAJOR = HOST_MAJORS[0];

export interface ConnectedHost {
  client: HostClient;
  info: HostInfo;
}

/**
 * How to reach a host. With `start` false it only connects to a host that is already running and throws
 * HostNotRunningError otherwise; with `start` true it starts one (the default installs this package's copy).
 */
export type HostConnector = (options: { start: boolean }) => Promise<ConnectedHost>;

export class HostNotRunningError extends Error {
  override name = 'HostNotRunningError';
}

export interface HostLinkEvents {
  connected: [ConnectedHost];
  disconnected: [];
}

export interface HostLinkOptions {
  connect: HostConnector;
  log: (line: string) => void;
  /** Backoff between reconnect attempts, ms (default 250 → 5000). */
  retry?: { initialMs: number; maxMs: number };
}

export class HostUnavailableError extends Error {
  override name = 'HostUnavailableError';
}

export class HostLink extends EventEmitter<HostLinkEvents> {
  readonly #options: HostLinkOptions;
  #current: ConnectedHost | undefined;
  #connecting: { start: boolean; promise: Promise<ConnectedHost> } | undefined;
  /** Reconnects are tried only after a connection was lost, not for a host that never ran. */
  #wasConnected = false;
  #closed = false;
  #retryTimer: NodeJS.Timeout | undefined;
  #delay: number;
  #lastError: string | undefined;

  constructor(options: HostLinkOptions) {
    super();
    this.#options = options;
    this.#delay = options.retry?.initialMs ?? 250;
  }

  get current(): ConnectedHost | undefined {
    return this.#current;
  }

  /**
   * The connected host, connecting first if needed; `start` also starts one if none runs. Rejects with
   * HostNotRunningError (no host, `start` false) or HostUnavailableError.
   */
  async ensure(start = true): Promise<ConnectedHost> {
    // One connection attempt at a time, so two callers never start or connect to a host twice. A caller that
    // needs a host started waits for an attempt without start, and starts one only if that found none.
    for (;;) {
      if (this.#current !== undefined) return this.#current;
      if (this.#closed) throw new HostUnavailableError('the coordinator is stopping');
      const pending = this.#connecting;
      if (pending === undefined) break;
      try {
        return await pending.promise;
      } catch (error) {
        if (pending.start || !start || !(error instanceof HostNotRunningError)) throw error;
      }
    }
    const attempt = { start, promise: this.#connect(start) };
    this.#connecting = attempt;
    void attempt.promise.finally(() => {
      if (this.#connecting === attempt) this.#connecting = undefined;
    }).catch(() => {});
    return attempt.promise;
  }

  async #connect(start: boolean): Promise<ConnectedHost> {
    let host: ConnectedHost;
    try {
      host = await this.#options.connect({ start });
    } catch (error) {
      if (error instanceof HostNotRunningError) throw error;
      this.#lastError = error instanceof Error ? error.message : String(error);
      if (this.#wasConnected) this.#scheduleRetry();
      throw new HostUnavailableError(`the session host is not available: ${this.#lastError}`);
    }
    if (this.#closed) {
      host.client.close();
      throw new HostUnavailableError('the coordinator is stopping');
    }
    this.#current = host;
    this.#wasConnected = true;
    this.#delay = this.#options.retry?.initialMs ?? 250;
    this.#lastError = undefined;
    host.client.once('close', () => {
      if (this.#current !== host) return;
      this.#current = undefined;
      this.#options.log(`lost the connection to the session host (pid ${host.info.pid})`);
      this.emit('disconnected');
      this.#scheduleRetry();
    });
    this.#options.log(`connected to the session host (pid ${host.info.pid}, instance ${host.info.instanceId}, copy ${host.info.versionId}, ${host.info.running} running)`);
    this.emit('connected', host);
    return host;
  }

  #scheduleRetry(): void {
    if (this.#closed || this.#retryTimer !== undefined) return;
    const delay = this.#delay;
    this.#delay = Math.min(delay * 2, this.#options.retry?.maxMs ?? 5000);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      // Reconnect to a host that still runs; if it is gone, its sessions are lost and the next launch starts one.
      if (this.#current === undefined) this.ensure(false).catch(() => {});
    }, delay);
    this.#retryTimer.unref();
  }

  get lastError(): string | undefined {
    return this.#lastError;
  }

  close(): void {
    this.#closed = true;
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer);
    const host = this.#current;
    this.#current = undefined;
    host?.client.close();
  }
}

async function waitUntilGone(endpoint: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await isListening(endpoint)) === false) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

export interface DefaultConnectorOptions {
  /** This package's version, for the copy's id. */
  version: string;
  log: (line: string) => void;
  /** Where the copy's files come from (tests: the checkout's src/). */
  distRoot?: string;
}

/**
 * The production connector: install this package's copy once, start (or find) the host, record its reference,
 * and, when the running host runs another copy and has no sessions, drain it and start one from ours.
 */
export function defaultHostConnector(paths: HangarPaths, options: DefaultConnectorOptions): HostConnector {
  let copy: InstalledVersion | undefined;
  return async ({ start }) => {
    if (!start && (await isListening(hostEndpoint(paths))) !== true) throw new HostNotRunningError('no session host is running');
    copy ??= await installVersion(paths, options.version, packageCopyFiles(options.distRoot !== undefined ? { distRoot: options.distRoot } : {}));
    let started = await startHost(paths, { hostEntry: copy.hostEntry, versionId: copy.id });
    if (started.info.versionId !== copy.id && started.info.sessions === 0) {
      options.log(`the session host runs copy ${started.info.versionId} and has no sessions; replacing it with ${copy.id}`);
      try {
        await started.client.drain();
      } finally {
        started.client.close();
      }
      if (!(await waitUntilGone(hostEndpoint(paths), 5000))) throw new HostUnavailableError('the old session host did not shut down after draining');
      started = await startHost(paths, { hostEntry: copy.hostEntry, versionId: copy.id });
    } else if (started.info.versionId !== copy.id) {
      options.log(`the session host runs copy ${started.info.versionId} with ${started.info.sessions} session(s); new sessions start there too until it is replaced`);
    }
    await recordRef(paths, started.info.versionId, `host:${started.info.instanceId}`, options.log);
    return { client: started.client, info: started.info };
  };
}

/** Records a reference; a host started by hand reports `unversioned`, which has no copy to protect. */
export async function recordRef(paths: HangarPaths, versionId: string, ref: string, log: (line: string) => void): Promise<void> {
  if (versionId === 'unversioned') return;
  try {
    await addVersionRef(paths, versionId, ref);
  } catch (error) {
    log(`could not record ${ref} for copy ${versionId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Removes the references of hosts that are gone, then collects unused copies; errors are logged, not thrown. */
export async function tidyCopies(paths: HangarPaths, liveHostInstance: string | undefined, log: (line: string) => void): Promise<void> {
  try {
    const refs = readRefs(paths);
    for (const list of Object.values(refs)) {
      for (const ref of list) if (ref.startsWith('host:') && ref !== `host:${liveHostInstance}`) await removeVersionRef(paths, ref);
    }
    const removed = await collectUnusedCopies(paths);
    if (removed.length > 0) log(`removed unused installed copies: ${removed.join(', ')}`);
  } catch (error) {
    log(`not collecting installed copies: ${error instanceof Error ? error.message : String(error)}`);
  }
}
