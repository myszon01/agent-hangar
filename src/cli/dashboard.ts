/**
 * `agent-hangar start` and `agent-hangar open` (docs/architecture.md, sections 4.1 and 5.6): find a running
 * coordinator, mint a one-time launch code with the control secret, and open the dashboard through a launcher
 * page, so the code is never on a command line. `--print` prints the code-bearing URL instead, for headless,
 * SSH or confined-browser setups.
 */
import type { HangarPaths } from '../platform/paths.ts';
import { openFile } from '../platform/open.ts';
import { loadOrCreateSecret } from '../platform/secret.ts';
import { readDiscovery } from '../coordinator/discovery.ts';
import { newLauncherName, removeLauncherPage, writeLauncherPage } from '../coordinator/launcher.ts';
import { HTTP_API_VERSION, dashboardUrl, parseHealthResponse, parseLaunchCodeResponse, type DiscoveryFile } from '../protocol/http.ts';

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

/** The running coordinator for these paths: its discovery file, confirmed by a health check with our protocol. */
export async function findCoordinator(paths: HangarPaths): Promise<DiscoveryFile | undefined> {
  const discovery = readDiscovery(paths);
  if (discovery === undefined) return undefined;
  const answer = await getJson(`${dashboardUrl(discovery)}api/health`);
  const health = answer === undefined ? undefined : parseHealthResponse(answer.body);
  if (health === undefined || health.instanceId !== discovery.instanceId || health.protocol !== HTTP_API_VERSION) return undefined;
  return discovery;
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

/** Opens the dashboard of the running coordinator `discovery`. */
export async function openDashboard(paths: HangarPaths, discovery: DiscoveryFile, options: { print?: boolean; opener?: (file: string) => Promise<boolean> } = {}): Promise<OpenResult> {
  const url = dashboardUrl(discovery);
  const control = loadOrCreateSecret(paths, 'control').toString('base64url');
  const launcher = options.print === true ? undefined : newLauncherName();
  const answer = await getJson(`${url}api/auth/launch-code`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${control}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(launcher === undefined ? {} : { launcher }),
  });
  const minted = answer?.status === 200 ? parseLaunchCodeResponse(answer.body) : undefined;
  if (minted === undefined) throw new DashboardOpenError(`the coordinator at ${url} did not give a launch code${answer === undefined ? '' : ` (HTTP ${answer.status})`}`);
  const codeUrl = `${url}#code=${minted.code}`;
  if (launcher === undefined) return { url, codeUrl };
  const file = writeLauncherPage(paths.runtime, launcher, codeUrl);
  const opened = await (options.opener ?? openFile)(file);
  if (!opened) removeLauncherPage(paths.runtime, launcher);
  return { url, opened };
}
