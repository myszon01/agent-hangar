/**
 * Starting the session host detached, from an installed copy (docs/architecture.md, sections 2.3 and 8.4). Used by
 * the coordinator (step 4); it lives here because it knows the host's entry and endpoint, not the coordinator's.
 *
 * - The host runs `node <copy>/host/entry.js` with the coordinator's resolved directories, in its own process
 *   group (`detached`), with no stdin and its output appended to `<state>/logs/host-v1.log`, then `unref()`.
 * - It is ready when a handshake with the host secret succeeds; a timeout or an early exit is an error that
 *   points to the log.
 * - An endpoint that is already served by a host that proves the secret is used as is: the endpoint is the lock.
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, hostEndpoint } from '../platform/ipc.ts';
import type { HangarPaths } from '../platform/paths.ts';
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
}

export interface StartedHost {
  client: HostClient;
  /** False when a host was already serving the endpoint. */
  started: boolean;
  pid?: number;
  logFile: string;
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
    return { client: await HostClient.connect(endpoint, secret), started: false, logFile };
  }

  ensurePrivateDir(path.dirname(logFile));
  const out = openSync(logFile, 'a', 0o600);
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
    if (exited !== undefined) throw new HostStartError(`the session host ${exited}; see ${logFile}`);
    if ((await isListening(endpoint)) === true) {
      try {
        return { client: await HostClient.connect(endpoint, secret), started: true, logFile, ...(pid !== undefined && { pid }) };
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new HostStartError(`the session host did not answer within ${options.timeoutMs ?? 10_000} ms${lastError instanceof Error ? ` (${lastError.message})` : ''}; see ${logFile}`);
}
