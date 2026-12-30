/**
 * Client-to-server frames on the terminal WebSocket (docs/architecture.md, section 5.4).
 * Pure functions with no Node APIs, so the dashboard can share them.
 */

export const TERMINAL_LIMITS = {
  minCols: 2,
  maxCols: 500,
  minRows: 1,
  maxRows: 200,
  maxInputBytes: 8192,
  /** Upper bound on the raw text frame, checked before JSON.parse. */
  maxFrameChars: 8192 * 6 + 64,
} as const;

export type TerminalClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'resume'; offset: number };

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
  resume: ['type', 'offset'],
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
  if (type !== 'input' && type !== 'resize' && type !== 'resume') return { ok: false, reason: 'unknown_type' };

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
    case 'resume': {
      const offset = record['offset'];
      if (!isIntInRange(offset, 0, Number.MAX_SAFE_INTEGER)) return { ok: false, reason: 'bad_field' };
      return { ok: true, frame: { type, offset } };
    }
  }
}
