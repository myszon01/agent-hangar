/**
 * Client-to-server frames on the terminal WebSocket (docs/architecture.md, section 5.4).
 * Pure functions with no Node APIs, so the dashboard can share them.
 */

export const TERMINAL_LIMITS = {
  minCols: 2,
  maxCols: 500,
  minRows: 1,
  maxRows: 200,
  /** The PTY is never sized below this: a viewer narrower than it (a phone) scrolls instead of squeezing it. */
  usableCols: 40,
  usableRows: 10,
  maxInputBytes: 8192,
  /** Upper bound on the raw text frame, checked before JSON.parse. */
  maxFrameChars: 8192 * 6 + 64,
} as const;

export type TerminalClientFrame = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };

export type FrameResult =
  | { ok: true; frame: TerminalClientFrame }
  | { ok: false; reason: FrameRejection };

export type FrameRejection =
  | 'too_large'
  | 'not_json'
  | 'not_object'
  | 'forbidden_key'
  | 'unknown_type'
  | 'unexpected_keys'
  | 'bad_field';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ALLOWED_KEYS: Record<TerminalClientFrame['type'], readonly string[]> = {
  input: ['type', 'data'],
  resize: ['type', 'cols', 'rows'],
};

/** UTF-8 length without TextEncoder allocation of the whole string. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3; // lone high surrogate, encoded as U+FFFD
    } else bytes += 3;
  }
  return bytes;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Dashboard credentials are 256 random bits, base64url without padding (section 5.6). The protocol module only
 * checks the shape; the coordinator compares the value in constant time.
 */
export const CREDENTIAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * `launch`: the one-time launch token the launch or resume response gave the tab that asked (section 5.4), on its
 * first connection; it says this tab launched the run. Same shape as a credential.
 */
export type AuthFrameResult = { ok: true; credential: string; launch?: string } | { ok: false; reason: FrameRejection };

/**
 * Validates the first frame on a terminal WebSocket, which must be exactly {"type":"auth","credential":"..."}
 * (section 5.4). It is a separate function from parseTerminalClientFrame on purpose: an auth frame is never
 * valid after the first frame, and input or resize is never valid before it.
 */
export function parseTerminalAuthFrame(raw: string): AuthFrameResult {
  if (raw.length > 256) return { ok: false, reason: 'too_large' };
  let value: unknown;
  let sawForbiddenKey = false;
  try {
    value = JSON.parse(raw, function (key, val: unknown) {
      if (FORBIDDEN_KEYS.has(key)) sawForbiddenKey = true;
      return val;
    });
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  if (sawForbiddenKey) return { ok: false, reason: 'forbidden_key' };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, reason: 'not_object' };
  const record = value as Record<string, unknown>;
  if (record['type'] !== 'auth') return { ok: false, reason: 'unknown_type' };
  const keys = Object.keys(record);
  const withLaunch = keys.includes('launch');
  if (keys.length !== (withLaunch ? 3 : 2) || !keys.includes('credential')) return { ok: false, reason: 'unexpected_keys' };
  const credential = record['credential'];
  if (typeof credential !== 'string' || !CREDENTIAL_PATTERN.test(credential)) return { ok: false, reason: 'bad_field' };
  if (!withLaunch) return { ok: true, credential };
  const launch = record['launch'];
  if (typeof launch !== 'string' || !CREDENTIAL_PATTERN.test(launch)) return { ok: false, reason: 'bad_field' };
  return { ok: true, credential, launch };
}

/**
 * Parses and validates one text frame from the dashboard. Anything not exactly matching
 * a known frame shape is rejected; the caller closes the socket with code 1008.
 */
export function parseTerminalClientFrame(raw: string): FrameResult {
  if (raw.length > TERMINAL_LIMITS.maxFrameChars) return { ok: false, reason: 'too_large' };

  let value: unknown;
  let sawForbiddenKey = false;
  try {
    value = JSON.parse(raw, function (key, val: unknown) {
      if (FORBIDDEN_KEYS.has(key)) sawForbiddenKey = true;
      return val;
    });
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  if (sawForbiddenKey) return { ok: false, reason: 'forbidden_key' };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, reason: 'not_object' };

  const record = value as Record<string, unknown>;
  const type = record['type'];
  if (type !== 'input' && type !== 'resize') return { ok: false, reason: 'unknown_type' };

  const allowed = ALLOWED_KEYS[type];
  const keys = Object.keys(record);
  if (keys.length !== allowed.length || !keys.every((k) => allowed.includes(k))) {
    return { ok: false, reason: 'unexpected_keys' };
  }

  switch (type) {
    case 'input': {
      const data = record['data'];
      if (typeof data !== 'string' || data.length === 0 || utf8ByteLength(data) > TERMINAL_LIMITS.maxInputBytes) {
        return { ok: false, reason: 'bad_field' };
      }
      return { ok: true, frame: { type, data } };
    }
    case 'resize': {
      const { cols, rows } = record;
      if (
        !isIntInRange(cols, TERMINAL_LIMITS.minCols, TERMINAL_LIMITS.maxCols) ||
        !isIntInRange(rows, TERMINAL_LIMITS.minRows, TERMINAL_LIMITS.maxRows)
      ) {
        return { ok: false, reason: 'bad_field' };
      }
      return { ok: true, frame: { type, cols, rows } };
    }
  }
}

/**
 * Parses the `offset` query parameter of the terminal WebSocket upgrade URL (section 5.4): the last output
 * offset the client rendered. Absent means "first attach". Returns undefined for anything that is not a
 * canonical non-negative safe integer, so the caller rejects the upgrade with 400.
 */
export function parseResumeOffset(value: string | null): { offset: number | null } | undefined {
  if (value === null) return { offset: null };
  if (!/^(0|[1-9][0-9]{0,15})$/.test(value)) return undefined;
  const offset = Number(value);
  return Number.isSafeInteger(offset) ? { offset } : undefined;
}

/** Size of the binary output frame header: the stream offset of the first byte, as two big-endian uint32s. */
export const OUTPUT_HEADER_BYTES = 8;

/** Builds a server-to-client output frame: 8-byte offset header followed by the terminal bytes. */
export function encodeOutputFrame(offset: number, data: Uint8Array): Uint8Array {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('offset must be a non-negative safe integer');
  const frame = new Uint8Array(OUTPUT_HEADER_BYTES + data.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, Math.floor(offset / 2 ** 32));
  view.setUint32(4, offset >>> 0);
  frame.set(data, OUTPUT_HEADER_BYTES);
  return frame;
}

/** Splits a server-to-client output frame. Returns undefined for a frame too short to hold the header. */
export function decodeOutputFrame(frame: Uint8Array): { offset: number; data: Uint8Array } | undefined {
  if (frame.length < OUTPUT_HEADER_BYTES) return undefined;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const offset = view.getUint32(0) * 2 ** 32 + view.getUint32(4);
  if (!Number.isSafeInteger(offset)) return undefined;
  return { offset, data: frame.subarray(OUTPUT_HEADER_BYTES) };
}

/**
 * Splits input (e.g. a paste) into frames of at most maxInputBytes UTF-8 bytes (section 5.4). Cuts only on
 * code-point boundaries and never inside a bracketed-paste marker (ESC[200~ / ESC[201~).
 */
export function chunkInput(text: string, maxBytes: number = TERMINAL_LIMITS.maxInputBytes): string[] {
  const markers = ['\u001b[200~', '\u001b[201~'];
  if (maxBytes < 8) throw new RangeError('maxBytes must be at least 8');
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  let i = 0;
  while (i < text.length) {
    const marker = markers.find((m) => text.startsWith(m, i));
    let unit: string;
    if (marker !== undefined) unit = marker;
    else {
      const code = text.charCodeAt(i);
      const isPair =
        code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff;
      unit = isPair ? text.slice(i, i + 2) : text[i]!;
    }
    const unitBytes = utf8ByteLength(unit);
    if (currentBytes + unitBytes > maxBytes && current !== '') {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += unit;
    currentBytes += unitBytes;
    i += unit.length;
  }
  if (current !== '') chunks.push(current);
  return chunks;
}

/** Close codes beyond the standard ones (section 5.4). */
export const TERMINAL_CLOSE = {
  /** A wrong, late or missing auth frame, or any invalid frame. */
  policy: 1008,
  /** The host connection went away; reconnect with your offset. */
  restart: 1012,
  /** This viewer fell too far behind; reconnect with your offset. */
  tryAgain: 1013,
  /** No such session (sent only after a valid credential). */
  unknownSession: 4404,
} as const;

/** A mode preamble (`modePreamble` in src/host/vt.ts): only private-mode sets, a few of them. */
// eslint-disable-next-line no-control-regex -- the pattern is exactly an escape sequence
export const PREAMBLE_PATTERN = /^(?:\x1b\[\?\d{1,4}[hl]){0,16}$/;

/** Server-to-client JSON text frames. */
export type TerminalServerMessage =
  /**
   * `liveFrom`: output from here on is live for this tab, and it answers terminal queries in it while it owns the
   * terminal (section 5.4); below it, replay. `offset` unless the tab launched the run (`launched=1`): then from
   * where queries were last answered by the host, or 0.
   */
  | { type: 'hello'; offset: number; cols: number; rows: number; readOnly: boolean; sizeOwner: boolean; liveFrom?: number }
  | { type: 'replay-start'; from: number }
  | { type: 'replay-end'; offset: number }
  /**
   * Output from `from` to `to` is no longer available. The client resets its terminal, applies `preamble` (the
   * modes in force at `to`, section 7), and the replay from `to` follows; the program is then asked to repaint.
   */
  | { type: 'gap'; from: number; to: number; preamble?: string }
  | { type: 'mode'; readOnly: boolean }
  | { type: 'size'; cols: number; rows: number; sizeOwner: boolean }
  | { type: 'exit'; code: number | null; signal: string | null };
