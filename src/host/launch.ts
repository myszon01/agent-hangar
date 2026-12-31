/**
 * Starting the session host detached, from an installed copy (docs/architecture.md, sections 2.3 and 8.4). Used by
 * the coordinator (step 4); it lives here because it knows the host's entry and endpoint, not the coordinator's.
 *
 * - The host runs `node <copy>/host/entry.js` with the coordinator's resolved directories, in its own process
 *   group (`detached`), with no stdin and its output appended to `<state>/logs/host-v1.log`, then `unref()`.
 * - It is ready when a handshake with the host secret succeeds; a timeout or an early exit is an error that
 *   points to the log.
 * - An endpoint that is already served by a host that proves the secret is used as is: the endpoint is the lock.
 *   A draining host is refused (it takes no new sessions); one running another copy is used and reported.
 * - The log is 0600 and rotates to `host-v1.log.1` past 10 MiB.
 */
import { spawn } from 'node:child_process';
import { chmodSync, closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, hostEndpoint } from '../platform/ipc.ts';
import { LOG_MAX_BYTES, rotateLogIfLarge } from '../platform/log.ts';
import type { HangarPaths } from '../platform/paths.ts';
import { collectVersions, type CollectOptions } from '../platform/versions.ts';
import type { HostInfo } from '../protocol/host.ts';
import { loadOrCreateHostSecret } from '../platform/secret.ts';
import { HostClient } from './client.ts';
import { isListening } from './server.ts';

export class HostStartError extends Error {
  override name = 'HostStartError';
}

export interface StartHostOptions {
  /** The copy's host entry and id, from installVersion. */
  hostEntry: string;
  versionId: string;
  /** The Node binary to run it with (recorded so `doctor` can tell when it disappears). */
  nodePath?: string;
  /** How long to wait for the host to answer. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  logMaxBytes?: number;
}

export interface StartedHost {
  client: HostClient;
  /** False when a host was already serving the endpoint. */
  started: boolean;
  /** What the host reports; `info.versionId` can differ from the copy asked for when one was already running. */
  info: HostInfo;
  pid?: number;
  logFile: string;
}

export const HOST_LOG_MAX_BYTES = LOG_MAX_BYTES;

/**
 * Opens the host log for the child's stdout and stderr, 0600 even if it existed with another mode, rotated first
 * when too big. (The host writes its own lines through openLog, which rotates while it runs; its stdout and
 * stderr only carry what Node prints when it dies.)
 */
async function openHostLog(logFile: string, maxBytes: number): Promise<number> {
  ensurePrivateDir(path.dirname(logFile));
  await rotateLogIfLarge(logFile, maxBytes);
  const fd = openSync(logFile, 'a', 0o600);
  if (process.platform !== 'win32') chmodSync(logFile, 0o600);
  return fd;
}

/** A host that proved the secret; refused if it is draining. */
async function useHost(endpoint: string, secret: Buffer, logFile: string, started: boolean, pid?: number): Promise<StartedHost> {
  const client = await HostClient.connect(endpoint, secret);
  let info: HostInfo;
  try {
    info = await client.info();
  } catch (error) {
    client.close();
    throw error;
  }
  if (info.draining) {
    client.close();
    throw new HostStartError(`the session host on ${endpoint} (PID ${info.pid}) is shutting down after an upgrade and takes no new sessions; try again once it has exited`);
  }
  return { client, started, info, logFile, ...(pid !== undefined && { pid }) };
}

export function hostLogFile(paths: HangarPaths, major = 1): string {
  return path.join(paths.state, 'logs', `host-v${major}.log`);
}

/** Variables the host needs, and none of the coordinator's other environment (no tokens). */
function hostEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'COMSPEC', 'ComSpec', 'PATHEXT'];
  const out: NodeJS.ProcessEnv = {};
  for (const key of keep) if (env[key] !== undefined) out[key] = env[key];
  return out;
}

export async function startHost(paths: HangarPaths, options: StartHostOptions): Promise<StartedHost> {
  const endpoint = hostEndpoint(paths);
  const secret = loadOrCreateHostSecret(paths);
  const logFile = hostLogFile(paths);
  if ((await isListening(endpoint)) === true) {
    // Connecting verifies the host's proof, so an impostor on the endpoint is refused here.
    return useHost(endpoint, secret, logFile, false);
  }

  const out = await openHostLog(logFile, options.logMaxBytes ?? HOST_LOG_MAX_BYTES);
  let exited: string | undefined;
  let pid: number | undefined;
  try {
    const child = spawn(
      options.nodePath ?? process.execPath,
      [options.hostEntry, '--state', paths.state, '--runtime', paths.runtime, '--config', paths.config, '--version-id', options.versionId],
      { detached: true, stdio: ['ignore', out, out], env: hostEnvironment(options.env ?? process.env), windowsHide: true, cwd: paths.state },
    );
    pid = child.pid;
    child.once('error', (error) => (exited = error.message));
    child.once('exit', (code, signal) => (exited = `exited with ${signal ?? code}`));
    child.unref();
  } finally {
    closeSync(out);
  }

  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  let lastError: unknown;
  while (Date.now() < deadline) {
    if ((await isListening(endpoint)) === true) {
      try {
        // If our child exited because another host bound the endpoint first, this connects to that one.
        return await useHost(endpoint, secret, logFile, exited === undefined, exited === undefined ? pid : undefined);
      } catch (error) {
        if (error instanceof HostStartError) throw error;
        lastError = error;
      }
    }
    if (exited !== undefined) throw new HostStartError(`the session host ${exited}; see ${logFile}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new HostStartError(`the session host did not answer within ${options.timeoutMs ?? 10_000} ms${lastError instanceof Error ? ` (${lastError.message})` : ''}; see ${logFile}`);
}

/**
 * Collects unused installed copies, never the one a reachable live host reports running (its `info.versionId`),
 * whatever refs.json says. A host that is listening but can't be asked, or an endpoint that can't be probed, is
 * a reason to collect nothing.
 */
export async function collectUnusedCopies(paths: HangarPaths, options: CollectOptions = {}): Promise<string[]> {
  const endpoint = hostEndpoint(paths);
  const live: string[] = [];
  const listening = await isListening(endpoint);
  if (listening === undefined) {
    options.log?.(`not collecting versions: can't tell whether a host is serving ${endpoint}`);
    return [];
  }
  if (listening) {
    let client: HostClient | undefined;
    try {
      client = await HostClient.connect(endpoint, loadOrCreateHostSecret(paths));
      live.push((await client.info()).versionId);
    } catch (error) {
      options.log?.(`not collecting versions: the live host could not be asked which copy it runs (${error instanceof Error ? error.message : String(error)})`);
      return [];
    } finally {
      client?.close();
    }
  }
  return collectVersions(paths, live, options);
}
