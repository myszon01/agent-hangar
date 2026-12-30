/**
 * Host protocol v1: coordinator ⇄ session host (docs/architecture.md, section 5.1).
 *
 * Framing, the challenge-response handshake messages, and validators for every message that crosses the
 * socket in either direction. Pure: no Node APIs (the HMAC itself is computed by the caller with node:crypto;
 * this module only fixes what is signed).
 */
import { isHostId } from './ids.ts';
import { isRecord, parseJsonStrict } from './json.ts';
import { HOST_PROTOCOL } from './version.ts';

export const HOST_FRAME = { json: 0x01, output: 0x02 } as const;
export type HostFrameType = (typeof HOST_FRAME)[keyof typeof HOST_FRAME];

export const HOST_LIMITS = {
  /** Largest frame payload either side accepts (section 5.1). */
  maxFrameBytes: 1024 * 1024,
  /** Output is sent in chunks of at most this many bytes, well under maxFrameBytes. */
  maxOutputChunkBytes: 64 * 1024,
  handshakeTimeoutMs: 2000,
  nonceBytes: 32,
  maxArgv: 256,
  maxArgBytes: 32 * 1024,
  maxEnvEntries: 512,
  maxEnvValueBytes: 32 * 1024,
  maxPathChars: 4096,
  maxWriteChars: 64 * 1024,
  minCols: 2,
  maxCols: 500,
  minRows: 1,
  maxRows: 200,
  /** Per-subscriber socket buffer above which the PTY is paused, and below which it resumes. */
  highWaterBytes: 1024 * 1024,
  lowWaterBytes: 256 * 1024,
  /** A subscriber that stays above the high-water mark this long is dropped and must re-attach. */
  slowSubscriberMs: 10_000,
} as const;

// ---------------------------------------------------------------------------------------------------------
// Framing: 4-byte big-endian length, 1-byte type, payload. The length counts the payload only.

export function encodeFrame(type: HostFrameType, payload: Uint8Array): Uint8Array {
  if (payload.length > HOST_LIMITS.maxFrameBytes) throw new RangeError(`frame payload of ${payload.length} bytes is too large`);
  const frame = new Uint8Array(5 + payload.length);
  new DataView(frame.buffer).setUint32(0, payload.length);
  frame[4] = type;
  frame.set(payload, 5);
  return frame;
}

export interface HostFrame {
  type: HostFrameType;
  payload: Uint8Array;
}

export type FrameDecodeError = 'too_large' | 'unknown_type';

/**
 * Incremental decoder. `push` returns the complete frames so far, or an error after which the connection must
 * be closed (the stream can't be resynchronised).
 */
export class FrameDecoder {
  #buffer = new Uint8Array(0);

  push(chunk: Uint8Array): { ok: true; frames: HostFrame[] } | { ok: false; error: FrameDecodeError } {
    const joined = new Uint8Array(this.#buffer.length + chunk.length);
    joined.set(this.#buffer);
    joined.set(chunk, this.#buffer.length);
    const frames: HostFrame[] = [];
    let at = 0;
    while (joined.length - at >= 5) {
      const view = new DataView(joined.buffer, joined.byteOffset + at);
      const length = view.getUint32(0);
      const type = joined[at + 4]!;
      if (length > HOST_LIMITS.maxFrameBytes) return { ok: false, error: 'too_large' };
      if (type !== HOST_FRAME.json && type !== HOST_FRAME.output) return { ok: false, error: 'unknown_type' };
      if (joined.length - at - 5 < length) break;
      frames.push({ type, payload: joined.slice(at + 5, at + 5 + length) });
      at += 5 + length;
    }
    this.#buffer = joined.slice(at);
    return { ok: true, frames };
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeJsonFrame(message: HostMessage): Uint8Array {
  return encodeFrame(HOST_FRAME.json, encoder.encode(JSON.stringify(message)));
}

// ---------------------------------------------------------------------------------------------------------
// Output frames: 1-byte host ID length, host ID (ASCII), 8-byte big-endian offset, data.

export interface OutputChunk {
  hostId: string;
  /** Byte offset of the first byte of `data` in the session's output stream. */
  offset: number;
  data: Uint8Array;
}

export function encodeHostOutputFrame({ hostId, offset, data }: OutputChunk): Uint8Array {
  if (!isHostId(hostId)) throw new TypeError('bad host ID');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('bad offset');
  const id = encoder.encode(hostId);
  const payload = new Uint8Array(1 + id.length + 8 + data.length);
  payload[0] = id.length;
  payload.set(id, 1);
  new DataView(payload.buffer).setBigUint64(1 + id.length, BigInt(offset));
  payload.set(data, 1 + id.length + 8);
  return encodeFrame(HOST_FRAME.output, payload);
}

export function decodeHostOutputFrame(payload: Uint8Array): OutputChunk | undefined {
  if (payload.length < 1) return undefined;
  const idLength = payload[0]!;
  if (payload.length < 1 + idLength + 8) return undefined;
  let hostId: string;
  try {
    hostId = decoder.decode(payload.subarray(1, 1 + idLength));
  } catch {
    return undefined;
  }
  if (!isHostId(hostId)) return undefined;
  const offset = new DataView(payload.buffer, payload.byteOffset).getBigUint64(1 + idLength);
  if (offset > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return { hostId, offset: Number(offset), data: payload.slice(1 + idLength + 8) };
}

// ---------------------------------------------------------------------------------------------------------
// Handshake

export type HostRole = 'coordinator' | 'host';

const HEX_NONCE = /^[0-9a-f]{64}$/;

/**
 * The bytes each side signs with HMAC-SHA-256 under the host secret. Both nonces and the role are bound, and
 * the protocol name separates v1 proofs from any later version's, so a proof can't be replayed, reflected or
 * reused across versions.
 */
export function handshakeProofInput(role: HostRole, hostNonce: string, clientNonce: string): string {
  return `${HOST_PROTOCOL}\u0000${role}\u0000${hostNonce}\u0000${clientNonce}`;
}

export const isNonce = (value: unknown): value is string => typeof value === 'string' && HEX_NONCE.test(value);
const isProof = isNonce; // HMAC-SHA-256 in hex is also 64 hex characters

// ---------------------------------------------------------------------------------------------------------
// Messages

export interface SpawnRequest {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export type HostRequest =
  | ({ op: 'spawn' } & SpawnRequest)
  | { op: 'list' }
  | { op: 'write'; hostId: string; data: string }
  | { op: 'resize'; hostId: string; cols: number; rows: number }
  | { op: 'kill'; hostId: string }
  | { op: 'attach'; hostId: string; fromOffset: number }
  | { op: 'detach'; hostId: string }
  | { op: 'forget'; hostId: string };

export type HostOp = HostRequest['op'];

export interface HostSessionInfo {
  hostId: string;
  pid: number;
  argv: string[];
  cwd: string;
  cols: number;
  rows: number;
  startedAt: string;
  /** Offset one past the last output byte so far. */
  endOffset: number;
  running: boolean;
  exitCode?: number;
  signal?: number;
}

export interface AttachResult {
  /** The first offset that will be replayed; above `fromOffset` if the ring buffer no longer holds it. */
  startOffset: number;
  endOffset: number;
  gap: boolean;
}

export type HostErrorCode =
  | 'bad_request'
  | 'unknown_session'
  | 'not_running'
  | 'spawn_failed'
  | 'draining'
  | 'too_many_sessions'
  | 'backend_unavailable'
  | 'internal';

export type HostMessage =
  | { t: 'challenge'; protocol: string; hostNonce: string }
  | { t: 'hello'; role: 'coordinator'; clientNonce: string; proof: string }
  | { t: 'welcome'; hostInstanceId: string; proof: string }
  | ({ t: 'req'; id: number } & HostRequest)
  | { t: 'res'; id: number; ok: true; result: unknown }
  | { t: 'res'; id: number; ok: false; error: { code: HostErrorCode; message: string } }
  | { t: 'exit'; hostId: string; exitCode: number; signal?: number }
  | { t: 'dropped'; hostId: string; reason: 'slow' };

export type ParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((k) => allowed.includes(k));
}

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isRequestId = (v: unknown): v is number => isInt(v, 1, Number.MAX_SAFE_INTEGER);
const hasNul = (s: string) => s.includes('\u0000');

function parsePayload(payload: Uint8Array): ParseResult<Record<string, unknown>> {
  let text: string;
  try {
    text = decoder.decode(payload);
  } catch {
    return { ok: false, reason: 'not_utf8' };
  }
  const parsed = parseJsonStrict(text); // the frame is already at most maxFrameBytes
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (!isRecord(parsed.value)) return { ok: false, reason: 'not_object' };
  return { ok: true, value: parsed.value };
}

/** Byte length of a string in UTF-8, counted without allocating. */
function utf8Bytes(s: string): number {
  return encoder.encode(s).length;
}

function parseSpawn(r: Record<string, unknown>): ParseResult<SpawnRequest> {
  if (!exactKeys(r, ['t', 'id', 'op', 'argv', 'cwd', 'env', 'cols', 'rows'])) return { ok: false, reason: 'unexpected_keys' };
  const { argv, cwd, env, cols, rows } = r;
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > HOST_LIMITS.maxArgv) return { ok: false, reason: 'bad_argv' };
  for (const arg of argv) {
    if (typeof arg !== 'string' || hasNul(arg) || utf8Bytes(arg) > HOST_LIMITS.maxArgBytes) return { ok: false, reason: 'bad_argv' };
  }
  if ((argv[0] as string) === '') return { ok: false, reason: 'bad_argv' };
  if (typeof cwd !== 'string' || cwd === '' || hasNul(cwd) || cwd.length > HOST_LIMITS.maxPathChars) return { ok: false, reason: 'bad_cwd' };
  // Absolute only: the host never resolves a cwd against its own working directory.
  if (!(cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\[^\\]+\\[^\\]+/.test(cwd))) return { ok: false, reason: 'bad_cwd' };
  if (!isRecord(env)) return { ok: false, reason: 'bad_env' };
  const entries = Object.entries(env);
  if (entries.length > HOST_LIMITS.maxEnvEntries) return { ok: false, reason: 'bad_env' };
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!/^[^=]{1,256}$/.test(key) || hasNul(key) || typeof value !== 'string' || hasNul(value) || utf8Bytes(value) > HOST_LIMITS.maxEnvValueBytes) {
      return { ok: false, reason: 'bad_env' };
    }
    cleanEnv[key] = value;
  }
  if (!isInt(cols, HOST_LIMITS.minCols, HOST_LIMITS.maxCols) || !isInt(rows, HOST_LIMITS.minRows, HOST_LIMITS.maxRows)) return { ok: false, reason: 'bad_size' };
  return { ok: true, value: { argv: argv as string[], cwd, env: cleanEnv, cols, rows } };
}

/** Validates a request frame from the coordinator. Anything unexpected is refused; the host answers bad_request. */
export function parseHostRequest(payload: Uint8Array): ParseResult<{ id: number; request: HostRequest }> {
  const parsed = parsePayload(payload);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  if (r['t'] !== 'req') return { ok: false, reason: 'not_request' };
  const id = r['id'];
  if (!isRequestId(id)) return { ok: false, reason: 'bad_id' };
  const op = r['op'];
  const hostId = r['hostId'];
  const withHost = (keys: readonly string[]) => exactKeys(r, ['t', 'id', 'op', 'hostId', ...keys]) && isHostId(hostId);
  switch (op) {
    case 'spawn': {
      const spawn = parseSpawn(r);
      return spawn.ok ? { ok: true, value: { id, request: { op, ...spawn.value } } } : spawn;
    }
    case 'list':
      return exactKeys(r, ['t', 'id', 'op']) ? { ok: true, value: { id, request: { op } } } : { ok: false, reason: 'unexpected_keys' };
    case 'write': {
      const data = r['data'];
      if (!withHost(['data']) || typeof data !== 'string' || data.length > HOST_LIMITS.maxWriteChars) return { ok: false, reason: 'bad_write' };
      return { ok: true, value: { id, request: { op, hostId: hostId as string, data } } };
    }
    case 'resize': {
      const { cols, rows } = r;
      if (!withHost(['cols', 'rows']) || !isInt(cols, HOST_LIMITS.minCols, HOST_LIMITS.maxCols) || !isInt(rows, HOST_LIMITS.minRows, HOST_LIMITS.maxRows)) {
        return { ok: false, reason: 'bad_resize' };
      }
      return { ok: true, value: { id, request: { op, hostId: hostId as string, cols, rows } } };
    }
    case 'attach': {
      const fromOffset = r['fromOffset'];
      if (!withHost(['fromOffset']) || !isInt(fromOffset, 0, Number.MAX_SAFE_INTEGER)) return { ok: false, reason: 'bad_attach' };
      return { ok: true, value: { id, request: { op, hostId: hostId as string, fromOffset } } };
    }
    case 'kill':
    case 'detach':
    case 'forget':
      if (!withHost([])) return { ok: false, reason: 'bad_host_id' };
      return { ok: true, value: { id, request: { op, hostId: hostId as string } } };
    default:
      return { ok: false, reason: 'unknown_op' };
  }
}

/** The first message from the host. */
export function parseChallenge(payload: Uint8Array): ParseResult<{ protocol: string; hostNonce: string }> {
  const parsed = parsePayload(payload);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  if (r['t'] !== 'challenge' || !exactKeys(r, ['t', 'protocol', 'hostNonce'])) return { ok: false, reason: 'not_challenge' };
  if (typeof r['protocol'] !== 'string' || r['protocol'].length > 64) return { ok: false, reason: 'bad_protocol' };
  if (!isNonce(r['hostNonce'])) return { ok: false, reason: 'bad_nonce' };
  return { ok: true, value: { protocol: r['protocol'], hostNonce: r['hostNonce'] } };
}

/** The client's answer to the challenge. */
export function parseHello(payload: Uint8Array): ParseResult<{ clientNonce: string; proof: string }> {
  const parsed = parsePayload(payload);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  if (r['t'] !== 'hello' || !exactKeys(r, ['t', 'role', 'clientNonce', 'proof']) || r['role'] !== 'coordinator') return { ok: false, reason: 'not_hello' };
  if (!isNonce(r['clientNonce']) || !isProof(r['proof'])) return { ok: false, reason: 'bad_hello' };
  return { ok: true, value: { clientNonce: r['clientNonce'], proof: r['proof'] } };
}

export function parseWelcome(payload: Uint8Array): ParseResult<{ hostInstanceId: string; proof: string }> {
  const parsed = parsePayload(payload);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  if (r['t'] !== 'welcome' || !exactKeys(r, ['t', 'hostInstanceId', 'proof'])) return { ok: false, reason: 'not_welcome' };
  if (typeof r['hostInstanceId'] !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(r['hostInstanceId']) || !isProof(r['proof'])) return { ok: false, reason: 'bad_welcome' };
  return { ok: true, value: { hostInstanceId: r['hostInstanceId'], proof: r['proof'] } };
}

const HOST_ERROR_CODES: readonly HostErrorCode[] = ['bad_request', 'unknown_session', 'not_running', 'spawn_failed', 'draining', 'too_many_sessions', 'backend_unavailable', 'internal'];

/** Messages from the host after the handshake: responses and events. */
export type HostServerMessage =
  | { t: 'res'; id: number; ok: true; result: unknown }
  | { t: 'res'; id: number; ok: false; error: { code: HostErrorCode; message: string } }
  | { t: 'exit'; hostId: string; exitCode: number; signal?: number }
  | { t: 'dropped'; hostId: string; reason: 'slow' };

export function parseHostServerMessage(payload: Uint8Array): ParseResult<HostServerMessage> {
  const parsed = parsePayload(payload);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  switch (r['t']) {
    case 'res': {
      if (!isRequestId(r['id'])) return { ok: false, reason: 'bad_id' };
      if (r['ok'] === true && exactKeys(r, ['t', 'id', 'ok', 'result'])) return { ok: true, value: { t: 'res', id: r['id'], ok: true, result: r['result'] } };
      const error = r['error'];
      if (r['ok'] === false && exactKeys(r, ['t', 'id', 'ok', 'error']) && isRecord(error) && HOST_ERROR_CODES.includes(error['code'] as HostErrorCode) && typeof error['message'] === 'string') {
        return { ok: true, value: { t: 'res', id: r['id'], ok: false, error: { code: error['code'] as HostErrorCode, message: error['message'].slice(0, 1000) } } };
      }
      return { ok: false, reason: 'bad_response' };
    }
    case 'exit': {
      if (!exactKeys(r, ['t', 'hostId', 'exitCode', 'signal']) || !isHostId(r['hostId']) || !isInt(r['exitCode'], -(2 ** 31), 2 ** 32)) return { ok: false, reason: 'bad_exit' };
      if (r['signal'] !== undefined && !isInt(r['signal'], 0, 255)) return { ok: false, reason: 'bad_exit' };
      return { ok: true, value: { t: 'exit', hostId: r['hostId'], exitCode: r['exitCode'], ...(r['signal'] !== undefined && { signal: r['signal'] as number }) } };
    }
    case 'dropped':
      if (!exactKeys(r, ['t', 'hostId', 'reason']) || !isHostId(r['hostId']) || r['reason'] !== 'slow') return { ok: false, reason: 'bad_dropped' };
      return { ok: true, value: { t: 'dropped', hostId: r['hostId'], reason: 'slow' } };
    default:
      return { ok: false, reason: 'unknown_message' };
  }
}

/** Validates the `list` result the client receives. */
export function parseSessionInfoList(value: unknown): HostSessionInfo[] | undefined {
  if (!Array.isArray(value) || value.length > 10_000) return undefined;
  const out: HostSessionInfo[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || !isHostId(raw['hostId']) || !isInt(raw['pid'], 0, 2 ** 32) || !Array.isArray(raw['argv']) || !raw['argv'].every((a) => typeof a === 'string')) return undefined;
    if (typeof raw['cwd'] !== 'string' || !isInt(raw['cols'], 0, 10_000) || !isInt(raw['rows'], 0, 10_000) || typeof raw['startedAt'] !== 'string') return undefined;
    if (!isInt(raw['endOffset'], 0, Number.MAX_SAFE_INTEGER) || typeof raw['running'] !== 'boolean') return undefined;
    const info: HostSessionInfo = {
      hostId: raw['hostId'], pid: raw['pid'], argv: raw['argv'] as string[], cwd: raw['cwd'], cols: raw['cols'], rows: raw['rows'],
      startedAt: raw['startedAt'], endOffset: raw['endOffset'], running: raw['running'],
    };
    if (isInt(raw['exitCode'], -(2 ** 31), 2 ** 32)) info.exitCode = raw['exitCode'];
    if (isInt(raw['signal'], 0, 255)) info.signal = raw['signal'];
    out.push(info);
  }
  return out;
}

export function parseAttachResult(value: unknown): AttachResult | undefined {
  if (!isRecord(value) || !isInt(value['startOffset'], 0, Number.MAX_SAFE_INTEGER) || !isInt(value['endOffset'], 0, Number.MAX_SAFE_INTEGER) || typeof value['gap'] !== 'boolean') return undefined;
  return { startOffset: value['startOffset'], endOffset: value['endOffset'], gap: value['gap'] };
}
