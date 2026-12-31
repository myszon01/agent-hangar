/**
 * The dashboard HTTP API's shared shapes and checks (docs/architecture.md, sections 5.2, 5.6 and 11.4): the Host
 * check against DNS rebinding (L2), our own Origin, launch codes and credentials, the health answer and the
 * discovery file. Pure functions: the coordinator applies them, the CLI and the SPA use the same validators.
 */
import { isIsoTime, isRecord, parseJsonStrict } from './json.ts';
import { CREDENTIAL_PATTERN } from './terminal.ts';
import { HTTP_API_VERSION } from './version.ts';

export const HTTP_LIMITS = {
  maxBodyBytes: 64 * 1024,
  /** Launch codes: 128 random bits, single use, valid this long. */
  launchCodeTtlMs: 60_000,
  maxLaunchCodes: 32,
  /** Dashboard credentials: idle and absolute expiry. */
  credentialIdleMs: 12 * 60 * 60 * 1000,
  credentialMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxCredentials: 64,
  maxDiscoveryBytes: 16 * 1024,
} as const;

/** 128 bits, base64url without padding. */
export const LAUNCH_CODE_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** What this API can do; a cached SPA checks these before using a route (follow-up row of section 14). */
export const HTTP_CAPABILITIES = ['auth.exchange', 'events.sse', 'state'] as const;
export type HttpCapability = (typeof HTTP_CAPABILITIES)[number];

export const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const;

/**
 * L2: the Host header must name loopback and our port exactly. Anything else (a rebound DNS name, another port,
 * a missing header) is refused with 421. Case-insensitive for `localhost`, as hostnames are.
 */
export function isAllowedHost(header: string | undefined, port: number): boolean {
  if (header === undefined || header.length > 64) return false;
  const value = header.toLowerCase();
  return LOOPBACK_HOSTS.some((host) => value === `${host}:${port}`);
}

/** Our own origins for a port, plus the Vite dev origin when dev mode is on (section 5.6, item 4). */
export function ownOrigins(port: number, options: { dev?: boolean } = {}): string[] {
  const origins = LOOPBACK_HOSTS.map((host) => `http://${host}:${port}`);
  if (options.dev === true) origins.push('http://127.0.0.1:5173');
  return origins;
}

export function isOwnOrigin(header: string | undefined, origins: readonly string[]): boolean {
  return header !== undefined && origins.includes(header);
}

/** `Authorization: Bearer <value>`, with the value matching `pattern`; undefined otherwise. */
export function bearerToken(header: string | undefined, pattern: RegExp): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]{1,128})$/.exec(header);
  return match !== null && pattern.test(match[1]!) ? match[1] : undefined;
}

/** The control secret as a bearer token: 32 bytes, base64url (43 characters), like a credential. */
export const CONTROL_TOKEN_PATTERN = CREDENTIAL_PATTERN;

export function parseExchangeRequest(body: unknown): { code: string } | undefined {
  if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body['code'] !== 'string') return undefined;
  return LAUNCH_CODE_PATTERN.test(body['code']) ? { code: body['code'] } : undefined;
}

/** The launcher page the CLI writes into the runtime directory (section 5.6, item 2). */
export const LAUNCHER_FILE_PATTERN = /^open-[0-9a-f]{32}\.html$/;

/** `POST /api/auth/launch-code`: optionally names the launcher page to delete once the code is used or expires. */
export function parseLaunchCodeRequest(body: unknown): { launcher?: string } | undefined {
  if (!isRecord(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length === 0) return {};
  if (keys.length !== 1 || typeof body['launcher'] !== 'string' || !LAUNCHER_FILE_PATTERN.test(body['launcher'])) return undefined;
  return { launcher: body['launcher'] };
}

export interface ExchangeResponse {
  credential: string;
  expiresAt: string;
}

export interface LaunchCodeResponse {
  code: string;
  expiresAt: string;
}

export function parseLaunchCodeResponse(value: unknown): LaunchCodeResponse | undefined {
  if (!isRecord(value) || typeof value['code'] !== 'string' || !LAUNCH_CODE_PATTERN.test(value['code']) || !isIsoTime(value['expiresAt'])) return undefined;
  return { code: value['code'], expiresAt: value['expiresAt'] };
}

export interface HealthResponse {
  ok: true;
  /** HTTP_API_VERSION. */
  protocol: number;
  /** The package version. */
  version: string;
  instanceId: string;
  capabilities: string[];
}

export function parseHealthResponse(value: unknown): HealthResponse | undefined {
  if (!isRecord(value) || value['ok'] !== true) return undefined;
  const { protocol, version, instanceId, capabilities } = value;
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) return undefined;
  if (typeof version !== 'string' || version.length > 64 || typeof instanceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(instanceId)) return undefined;
  if (!Array.isArray(capabilities) || capabilities.length > 64 || !capabilities.every((c) => typeof c === 'string' && c.length <= 64)) return undefined;
  return { ok: true, protocol, version, instanceId, capabilities: [...(capabilities as string[])] };
}

export interface ApiError {
  error: { code: string; message: string };
}

// ---------------------------------------------------------------------------------------------------------
// coordinator.json

export const DISCOVERY_SCHEMA_VERSION = 1;

/** `<state>/coordinator.json`: how the CLI, hooks and a second `agent-hangar start` find the coordinator. */
export interface DiscoveryFile {
  schemaVersion: typeof DISCOVERY_SCHEMA_VERSION;
  instanceId: string;
  pid: number;
  host: '127.0.0.1' | '::1';
  port: number;
  protocol: number;
  version: string;
  startedAt: string;
}

export function parseDiscoveryFile(raw: string): DiscoveryFile | undefined {
  if (raw.length > HTTP_LIMITS.maxDiscoveryBytes) return undefined;
  const parsed = parseJsonStrict(raw);
  if (!parsed.ok || !isRecord(parsed.value)) return undefined;
  const v = parsed.value;
  if (v['schemaVersion'] !== DISCOVERY_SCHEMA_VERSION) return undefined;
  const { instanceId, pid, host, port, protocol, version, startedAt } = v;
  if (typeof instanceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(instanceId)) return undefined;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
  if (host !== '127.0.0.1' && host !== '::1') return undefined;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  if (typeof protocol !== 'number' || !Number.isInteger(protocol) || typeof version !== 'string' || version.length > 64 || !isIsoTime(startedAt)) return undefined;
  return { schemaVersion: DISCOVERY_SCHEMA_VERSION, instanceId, pid, host, port, protocol, version, startedAt };
}

/** The dashboard URL for a discovery file, with no code in it. */
export function dashboardUrl(discovery: Pick<DiscoveryFile, 'host' | 'port'>): string {
  return `http://${discovery.host === '::1' ? '[::1]' : discovery.host}:${discovery.port}/`;
}

export { HTTP_API_VERSION };
