/**
 * The dashboard HTTP API's shared shapes and checks (docs/architecture.md, sections 5.2, 5.6 and 11.4): the Host
 * check against DNS rebinding (L2), our own Origin, launch codes and credentials, the health answer and the
 * discovery file. Pure functions: the coordinator applies them, the CLI and the SPA use the same validators.
 */
import { isIsoTime, isRecord, parseJsonStrict } from './json.ts';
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
export const HTTP_CAPABILITIES = ['auth.challenge', 'auth.exchange', 'events.sse', 'state'] as const;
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

// ---------------------------------------------------------------------------------------------------------
// The control handshake (section 5.6, item 1): the CLI proves it holds the control secret, and the coordinator
// proves it holds it too, without the secret ever being sent. Like host protocol v1 (section 5.1):
//   1. CLI → POST /api/auth/challenge {clientNonce}
//   2. coordinator → {serverNonce, proof: HMAC(control, input('coordinator', clientNonce, serverNonce, port))}
//      The CLI checks the proof, in constant time, before it sends anything else: a process squatting a stale
//      port can't produce it.
//   3. CLI → POST /api/auth/launch-code {clientNonce, serverNonce, proof: HMAC(control, input('cli', serverNonce,
//      clientNonce, port)), launcher?}. The server nonce is single use and lives 30 s.
// The server nonce is stateless: `<issued-at ms, 12 hex><random, 16 hex><HMAC(control, input('nonce', t‖r,
// clientNonce, port)), 64 hex>`.
// The coordinator keeps nothing per challenge, so a flood of challenges can't push out a real one; it remembers
// only the nonces of CLI proofs that were valid, until they expire.

export const CONTROL_PROTOCOL = 'agent-hangar/coordinator/v1';
export const NONCE_PATTERN = /^[0-9a-f]{64}$/;
export const SERVER_NONCE_PATTERN = /^[0-9a-f]{92}$/;
export const PROOF_PATTERN = /^[0-9a-f]{64}$/;
export const CONTROL_LIMITS = { challengeTtlMs: 30_000 } as const;

/** The HMAC input of each side's proof; the role and the nonce order keep the two from being swapped. */
/** What a CLI proof authorizes: `cli` mints a launch code, `cli-stop` stops the coordinator. */
export type ControlRole = 'coordinator' | 'cli' | 'cli-stop' | 'nonce';

export function controlProofInput(role: ControlRole, first: string, second: string, port: number): string {
  return `${CONTROL_PROTOCOL}\0${role}\0${first}\0${second}\0${port}`;
}

export function parseChallengeRequest(body: unknown): { clientNonce: string } | undefined {
  if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body['clientNonce'] !== 'string' || !NONCE_PATTERN.test(body['clientNonce'])) return undefined;
  return { clientNonce: body['clientNonce'] };
}

export interface ChallengeResponse {
  serverNonce: string;
  proof: string;
}

export function parseChallengeResponse(value: unknown): ChallengeResponse | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 2) return undefined;
  const { serverNonce, proof } = value;
  if (typeof serverNonce !== 'string' || !SERVER_NONCE_PATTERN.test(serverNonce) || typeof proof !== 'string' || !PROOF_PATTERN.test(proof)) return undefined;
  return { serverNonce, proof };
}

export function parseExchangeRequest(body: unknown): { code: string } | undefined {
  if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body['code'] !== 'string') return undefined;
  return LAUNCH_CODE_PATTERN.test(body['code']) ? { code: body['code'] } : undefined;
}

/** The launcher page the CLI writes into the runtime directory (section 5.6, item 2). */
export const LAUNCHER_FILE_PATTERN = /^open-[0-9a-f]{32}\.html$/;

export interface LaunchCodeRequest {
  clientNonce: string;
  serverNonce: string;
  proof: string;
  /** The launcher page to delete once the code is used or expires. */
  launcher?: string;
}

/** `POST /api/auth/launch-code`: the CLI's half of the control handshake, and optionally a launcher page. */
export function parseLaunchCodeRequest(body: unknown): LaunchCodeRequest | undefined {
  if (!isRecord(body)) return undefined;
  for (const key of Object.keys(body)) if (!['clientNonce', 'serverNonce', 'proof', 'launcher'].includes(key)) return undefined;
  const { clientNonce, serverNonce, proof, launcher } = body;
  if (typeof clientNonce !== 'string' || !NONCE_PATTERN.test(clientNonce) || typeof serverNonce !== 'string' || !SERVER_NONCE_PATTERN.test(serverNonce)) return undefined;
  if (typeof proof !== 'string' || !PROOF_PATTERN.test(proof)) return undefined;
  if (launcher !== undefined && (typeof launcher !== 'string' || !LAUNCHER_FILE_PATTERN.test(launcher))) return undefined;
  return { clientNonce, serverNonce, proof, ...(launcher !== undefined && { launcher }) };
}

/** `POST /api/control/stop`: the CLI's control handshake, and whether to revoke every dashboard credential. */
export interface StopRequest {
  clientNonce: string;
  serverNonce: string;
  proof: string;
  logout: boolean;
}

export function parseStopRequest(body: unknown): StopRequest | undefined {
  if (!isRecord(body)) return undefined;
  for (const key of Object.keys(body)) if (!['clientNonce', 'serverNonce', 'proof', 'logout'].includes(key)) return undefined;
  const { clientNonce, serverNonce, proof, logout } = body;
  if (typeof clientNonce !== 'string' || !NONCE_PATTERN.test(clientNonce) || typeof serverNonce !== 'string' || !SERVER_NONCE_PATTERN.test(serverNonce)) return undefined;
  if (typeof proof !== 'string' || !PROOF_PATTERN.test(proof) || (logout !== undefined && typeof logout !== 'boolean')) return undefined;
  return { clientNonce, serverNonce, proof, logout: logout === true };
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

/**
 * `GET /api/health` needs no credential, so it says only that a coordinator speaking this API answers. Nothing
 * that identifies the instance: a squatter could otherwise copy it. The CLI identifies the coordinator by the
 * control handshake; the dashboard reads the instance and capabilities from `/api/state`.
 */
export interface HealthResponse {
  ok: true;
  /** HTTP_API_VERSION. */
  protocol: number;
}

export function parseHealthResponse(value: unknown): HealthResponse | undefined {
  if (!isRecord(value) || value['ok'] !== true) return undefined;
  const { protocol } = value;
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) return undefined;
  return { ok: true, protocol };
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
  /** The coordinator's process identity (src/platform/lock.ts), when the platform has one. */
  identity?: string;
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
  const identity = v['identity'];
  if (identity !== undefined && (typeof identity !== 'string' || identity.length > 200)) return undefined;
  return { schemaVersion: DISCOVERY_SCHEMA_VERSION, instanceId, pid, host, port, protocol, version, startedAt, ...(identity !== undefined && { identity }) };
}

/** The dashboard URL for a discovery file, with no code in it. */
export function dashboardUrl(discovery: Pick<DiscoveryFile, 'host' | 'port'>): string {
  return `http://${discovery.host === '::1' ? '[::1]' : discovery.host}:${discovery.port}/`;
}

export { HTTP_API_VERSION };

// ---------------------------------------------------------------------------------------------------------
// Dashboard server proof (section 5.6): the SPA sends its credential only to a server that proves it holds the
// credential's hash. Whatever answers on the tab's origin may not be our coordinator (it moved to another port
// and something else bound this one).

export const SPA_PROOF_PROTOCOL = 'agent-hangar/spa/v1';
export const SPA_ID_PATTERN = /^[0-9a-f]{64}$/;
export const SPA_NONCE_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

/**
 * Names the credential without revealing anything usable: `id = hex(SHA-256(hex(SHA-256(credential))))`. The
 * proof key is the raw inner hash, which the coordinator stores and a squatter never sees.
 * `proof = HMAC(SHA-256(credential), SPA_PROOF_PROTOCOL ‖ id ‖ nonce ‖ port)`, port being the coordinator's own.
 */
export function spaProofInput(id: string, nonce: string, port: number): string {
  return `${SPA_PROOF_PROTOCOL}\0${id}\0${nonce}\0${port}`;
}

export function parseSpaChallenge(body: unknown): { id: string; nonce: string } | undefined {
  if (!isRecord(body) || Object.keys(body).length !== 2) return undefined;
  const { id, nonce } = body;
  if (typeof id !== 'string' || !SPA_ID_PATTERN.test(id) || typeof nonce !== 'string' || !SPA_NONCE_PATTERN.test(nonce)) return undefined;
  return { id, nonce };
}
