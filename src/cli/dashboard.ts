/**
 * `agent-hangar start` and `agent-hangar open` (docs/architecture.md, sections 4.1 and 5.6): find a running
 * coordinator, mint a one-time launch code with the control secret, and open the dashboard through a launcher
 * page, so the code is never on a command line. `--print` prints the code-bearing URL instead, for headless,
 * SSH or confined-browser setups.
 */
import { randomBytes } from 'node:crypto';
import type { HangarPaths } from '../platform/paths.ts';
import { holderIsGone } from '../platform/lock.ts';
import { openFile } from '../platform/open.ts';
import { loadOrCreateSecret } from '../platform/secret.ts';
import { controlProof, proofsEqual } from '../coordinator/auth.ts';
import { readDiscovery } from '../coordinator/discovery.ts';
import { newLauncherName, removeLauncherPage, writeLauncherPage } from '../coordinator/launcher.ts';
import {
  HTTP_API_VERSION,
  dashboardUrl,
  parseChallengeResponse,
  parseHealthResponse,
  parseLaunchCodeResponse,
  type DiscoveryFile,
} from '../protocol/http.ts';

/** The coordinator's process is alive but doesn't answer (a flood of connections, L9), or answers wrongly. */
export class CoordinatorUnreachableError extends Error {
  override name = 'CoordinatorUnreachableError';
}

const UNREACHABLE =
  'the coordinator (pid %PID%) is running but refusing connections; another process may be flooding it. ' +
  'Try again once it stops, or end the process that holds the connections.';

async function getJson(url: string, init: RequestInit = {}, timeoutMs = 2000): Promise<{ status: number; body: unknown } | undefined> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  } catch {
    return undefined;
  }
}

/** What a health check of the recorded coordinator found, reading only its discovery file (doctor, status). */
export type CoordinatorHealth =
  | { state: 'none' | 'stale' }
  | { state: 'answers'; pid: number; port: number; url: string; version: string; startedAt: string }
  | { state: 'other-protocol' | 'not-answering'; pid: number; port: number };

/**
 * The recorded coordinator's health, without the control handshake: reads coordinator.json and sends one
 * `GET /api/health` to the loopback address it names. It reads no secret and writes nothing.
 */
export async function coordinatorHealth(paths: HangarPaths): Promise<CoordinatorHealth> {
  const discovery = readDiscovery(paths);
  if (discovery === undefined) return { state: 'none' };
  if (holderIsGone({ pid: discovery.pid, nonce: '', ...(discovery.identity !== undefined && { identity: discovery.identity }) })) return { state: 'stale' };
  const health = await withRetry(() => getJson(`${dashboardUrl(discovery)}api/health`));
  const { pid, port } = discovery;
  if (health === undefined) return { state: 'not-answering', pid, port };
  if (parseHealthResponse(health.body)?.protocol !== HTTP_API_VERSION) return { state: 'other-protocol', pid, port };
  return { state: 'answers', pid, port, url: dashboardUrl(discovery), version: discovery.version, startedAt: discovery.startedAt };
}

/** A coordinator that proved it holds the control secret, with the challenge it answered (used once). */
export interface VerifiedCoordinator {
  discovery: DiscoveryFile;
  clientNonce: string;
  serverNonce: string;
}

const post = (url: string, body: unknown) =>
  getJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/**
 * `request`, tried up to 3 times over about a second while it gets no HTTP answer at all. Only for requests
 * that are safe to repeat (health, the stateless challenge); a launch code or a stop is sent once, since a reply
 * lost after the coordinator acted would make the retry's proof look like a replay.
 */
async function withRetry<T>(request: () => Promise<T | undefined>): Promise<T | undefined> {
  for (let attempt = 0; ; attempt++) {
    const result = await request();
    if (result !== undefined || attempt === 2) return result;
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
}

/**
 * The running coordinator for these paths, or undefined. Nothing secret is sent before it has proved itself:
 * 1. coordinator.json must name a live process with the identity it recorded (a stale file names a dead one);
 * 2. `GET /api/health` must answer with our API version;
 * 3. it must answer the control challenge with a proof only the holder of the control secret can make.
 * A process squatting the port of a coordinator that died fails 1 or 3, and has only seen a random nonce.
 *
 * When the recorded process is alive with its recorded identity but nothing answers over HTTP, even after a
 * retry, it throws `CoordinatorUnreachableError`: that is a coordinator under a connection flood (L9), and
 * starting a second one would only take another port. Without a recorded identity (Windows), a live PID may be
 * a reused one, so it reports no coordinator instead.
 */
export async function findCoordinator(paths: HangarPaths): Promise<VerifiedCoordinator | undefined> {
  const discovery = readDiscovery(paths);
  if (discovery === undefined) return undefined;
  if (holderIsGone({ pid: discovery.pid, nonce: '', ...(discovery.identity !== undefined && { identity: discovery.identity }) })) return undefined;
  const base = dashboardUrl(discovery);
  const unreachable = (): undefined => {
    if (discovery.identity === undefined) return undefined;
    throw new CoordinatorUnreachableError(UNREACHABLE.replace('%PID%', String(discovery.pid)));
  };
  const health = await withRetry(() => getJson(`${base}api/health`));
  if (health === undefined) return unreachable();
  if (parseHealthResponse(health.body)?.protocol !== HTTP_API_VERSION) return undefined;

  const secret = loadOrCreateSecret(paths, 'control');
  const clientNonce = randomBytes(32).toString('hex');
  const answer = await withRetry(() => post(`${base}api/auth/challenge`, { clientNonce }));
  if (answer === undefined) return unreachable();
  const challenge = answer.status === 200 ? parseChallengeResponse(answer.body) : undefined;
  if (challenge === undefined) return undefined;
  const expected = controlProof(secret, 'coordinator', clientNonce, challenge.serverNonce, discovery.port);
  if (!proofsEqual(challenge.proof, expected)) return undefined;
  return { discovery, clientNonce, serverNonce: challenge.serverNonce };
}

export class DashboardOpenError extends Error {
  override name = 'DashboardOpenError';
}

export interface OpenResult {
  /** The plain dashboard URL (no code). */
  url: string;
  /** With `print`: the code-bearing URL, valid 60 s. */
  codeUrl?: string;
  /** Without `print`: whether the system opener started. */
  opened?: boolean;
}

/** Opens the dashboard of a coordinator that `findCoordinator` verified (its challenge is used up here). */
export async function openDashboard(
  paths: HangarPaths,
  coordinator: VerifiedCoordinator,
  options: { print?: boolean; opener?: (file: string) => Promise<boolean> } = {},
): Promise<OpenResult> {
  const { discovery, clientNonce, serverNonce } = coordinator;
  const url = dashboardUrl(discovery);
  const secret = loadOrCreateSecret(paths, 'control');
  const launcher = options.print === true ? undefined : newLauncherName();
  const proof = controlProof(secret, 'cli', serverNonce, clientNonce, discovery.port);
  const answer = await post(`${url}api/auth/launch-code`, { clientNonce, serverNonce, proof, ...(launcher !== undefined && { launcher }) });
  if (answer === undefined) throw new DashboardOpenError(`the coordinator (pid ${discovery.pid}) did not answer; run the command again`);
  const minted = answer.status === 200 ? parseLaunchCodeResponse(answer.body) : undefined;
  if (minted === undefined) throw new DashboardOpenError(`the coordinator at ${url} did not give a launch code (HTTP ${answer.status})`);
  const codeUrl = `${url}#code=${minted.code}`;
  if (launcher === undefined) return { url, codeUrl };
  const file = writeLauncherPage(paths.runtime, launcher, codeUrl);
  const opened = await (options.opener ?? openFile)(file);
  if (!opened) removeLauncherPage(paths.runtime, launcher);
  return { url, opened };
}

/**
 * `agent-hangar stop [--logout]`: the control handshake with the `cli-stop` proof, then waits until the
 * coordinator has removed its discovery file (it does so last), for up to 10 s.
 */
export async function stopCoordinator(paths: HangarPaths, coordinator: VerifiedCoordinator, options: { logout: boolean }): Promise<void> {
  const { discovery, clientNonce, serverNonce } = coordinator;
  const url = dashboardUrl(discovery);
  const secret = loadOrCreateSecret(paths, 'control');
  const proof = controlProof(secret, 'cli-stop', serverNonce, clientNonce, discovery.port);
  const answer = await post(`${url}api/control/stop`, { clientNonce, serverNonce, proof, logout: options.logout });
  // No answer may still mean it is stopping (the reply was lost): the discovery file going away says so.
  if (answer !== undefined && answer.status !== 200) throw new DashboardOpenError(`the coordinator at ${url} refused to stop (HTTP ${answer.status})`);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (readDiscovery(paths)?.instanceId !== discovery.instanceId) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new DashboardOpenError(
    answer === undefined
      ? `the coordinator (pid ${discovery.pid}) did not answer the stop request and is still running; run the command again`
      : `the coordinator (pid ${discovery.pid}) said it would stop but is still running`,
  );
}
