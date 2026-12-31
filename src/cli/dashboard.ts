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

/** A coordinator that proved it holds the control secret, with the challenge it answered (used once). */
export interface VerifiedCoordinator {
  discovery: DiscoveryFile;
  clientNonce: string;
  serverNonce: string;
}

const post = (url: string, body: unknown) =>
  getJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/**
 * The running coordinator for these paths, or undefined. Nothing secret is sent before it has proved itself:
 * 1. coordinator.json must name a live process with the identity it recorded (a stale file names a dead one);
 * 2. `GET /api/health` must answer with our API version;
 * 3. it must answer the control challenge with a proof only the holder of the control secret can make.
 * A process squatting the port of a coordinator that died fails 1 or 3, and has only seen a random nonce.
 */
export async function findCoordinator(paths: HangarPaths): Promise<VerifiedCoordinator | undefined> {
  const discovery = readDiscovery(paths);
  if (discovery === undefined) return undefined;
  if (holderIsGone({ pid: discovery.pid, nonce: '', ...(discovery.identity !== undefined && { identity: discovery.identity }) })) return undefined;
  const base = dashboardUrl(discovery);
  const health = await getJson(`${base}api/health`);
  if (health === undefined || parseHealthResponse(health.body)?.protocol !== HTTP_API_VERSION) return undefined;

  const secret = loadOrCreateSecret(paths, 'control');
  const clientNonce = randomBytes(32).toString('hex');
  const answer = await post(`${base}api/auth/challenge`, { clientNonce });
  const challenge = answer?.status === 200 ? parseChallengeResponse(answer.body) : undefined;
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
  const minted = answer?.status === 200 ? parseLaunchCodeResponse(answer.body) : undefined;
  if (minted === undefined) throw new DashboardOpenError(`the coordinator at ${url} did not give a launch code${answer === undefined ? '' : ` (HTTP ${answer.status})`}`);
  const codeUrl = `${url}#code=${minted.code}`;
  if (launcher === undefined) return { url, codeUrl };
  const file = writeLauncherPage(paths.runtime, launcher, codeUrl);
  const opened = await (options.opener ?? openFile)(file);
  if (!opened) removeLauncherPage(paths.runtime, launcher);
  return { url, opened };
}
