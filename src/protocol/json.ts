/**
 * Shared helpers for untrusted JSON and text (docs/architecture.md, sections 5 and 8.2).
 * Pure functions with no Node APIs.
 */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type JsonParseResult = { ok: true; value: unknown } | { ok: false; reason: 'not_json' | 'forbidden_key' };

/** JSON.parse that refuses prototype-polluting keys anywhere in the document. */
export function parseJsonStrict(raw: string): JsonParseResult {
  let forbidden = false;
  let value: unknown;
  try {
    value = JSON.parse(raw, (key, v: unknown) => {
      if (FORBIDDEN_KEYS.has(key)) forbidden = true;
      return v;
    });
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  return forbidden ? { ok: false, reason: 'forbidden_key' } : { ok: true, value };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Bidi controls (embeddings, overrides, isolates), bidi marks (LRM, RLM, ALM) and invisible zero-width characters
 * (zero-width space, word joiner, BOM): characters that can make text display as something it isn't. ZWNJ and ZWJ
 * (U+200C, U+200D) aren't among them: Persian and other scripts and emoji sequences need them.
 */
export function isInvisibleFormat(code: number): boolean {
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0x200e || code === 0x200f || code === 0x061c || code === 0x200b || code === 0x2060 || code === 0xfeff;
}

/**
 * Untrusted text for display: removes C0/C1 control characters (except, when allowed, newline and tab),
 * lone surrogates, bidi controls and marks, and zero-width space, word joiner and BOM, then caps the length in UTF-16 code units without splitting a pair.
 */
export function cleanText(value: string, maxChars: number, options: { multiline?: boolean } = {}): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (out.length + 2 > maxChars) break;
        out += value[i]! + value[i + 1]!;
        i++;
      }
      continue; // lone high surrogate
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue; // lone low surrogate
    const keepWhitespace = options.multiline === true && (code === 0x0a || code === 0x09);
    if (!keepWhitespace && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) continue;
    if (isInvisibleFormat(code)) continue;
    if (out.length + 1 > maxChars) break;
    out += value[i]!;
  }
  return out;
}

/**
 * The string value of `key` in the top-level object of JSON text that may be cut short or invalid (notify's
 * payload over its limit): a scan that tracks strings and nesting, so a key inside a nested value or inside a
 * string never matches. The first occurrence counts; a value with an escape, or longer than `maxChars`, gives
 * undefined.
 */
export function topLevelStringField(text: string, key: string, maxChars = 256): string | undefined {
  const n = text.length;
  let i = 0;
  while (i < n && /\s/.test(text[i]!)) i++;
  if (text[i] !== '{') return undefined;
  let depth = 0;
  let expectKey = false;
  const skipSpace = (k: number) => {
    while (k < n && /\s/.test(text[k]!)) k++;
    return k;
  };
  for (; i < n; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      let raw = '';
      for (; j < n; j++) {
        const d = text[j]!;
        if (d === '\\') {
          raw += text.slice(j, j + 2);
          j++;
          continue;
        }
        if (d === '"') break;
        raw += d;
      }
      if (j >= n) return undefined; // cut inside a string
      if (depth === 1 && expectKey && raw === key) {
        let k = skipSpace(j + 1);
        if (text[k] !== ':') return undefined;
        k = skipSpace(k + 1);
        if (text[k] !== '"') return undefined;
        const end = text.indexOf('"', k + 1);
        if (end < 0) return undefined;
        const value = text.slice(k + 1, end);
        return value.includes('\\') || value.length > maxChars ? undefined : value;
      }
      expectKey = false;
      i = j;
    } else if (c === '{' || c === '[') {
      depth++;
      expectKey = depth === 1;
    } else if (c === '}' || c === ']') {
      depth--;
      expectKey = false;
    } else if (c === ',') {
      expectKey = depth === 1;
    }
  }
  return undefined;
}

/**
 * Untrusted text shown as it is, for a command preview: what `cleanText` would remove (controls, lone surrogates,
 * bidi controls and marks, zero-width characters) is shown as `<U+XXXX>` instead, so nothing hides in it and two
 * different commands never look the same. Capped at `maxChars` without splitting a pair or a marker.
 */
export function showText(value: string, maxChars: number, options: { multiline?: boolean } = {}): string {
  let out = '';
  const add = (piece: string): boolean => {
    if (out.length + piece.length > maxChars) return false;
    out += piece;
    return true;
  };
  const marker = (code: number) => `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>`;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (!add(value[i]! + value[i + 1]!)) break;
        i++;
        continue;
      }
      if (!add(marker(code))) break;
      continue;
    }
    const keepWhitespace = options.multiline === true && (code === 0x0a || code === 0x09);
    const hidden = (code >= 0xdc00 && code <= 0xdfff) || (!keepWhitespace && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) || isInvisibleFormat(code);
    if (!add(hidden ? marker(code) : value[i]!)) break;
  }
  return out;
}

/**
 * `cleanText`, trimmed, cut visibly: text longer than `maxChars` ends in "…" (within the limit), so a cut message
 * is never shown as the whole of it.
 */
export function clipText(value: string, maxChars: number, options: { multiline?: boolean } = {}): string {
  const full = cleanText(value, maxChars + 1, options).trim();
  return full.length > maxChars ? `${cleanText(full, maxChars - 1, options).trimEnd()}…` : full;
}

/**
 * A bounded, trimmed, single-line string, or undefined when nothing printable is left. Tabs and line breaks
 * become spaces (they separate words), and a cut ends in "…".
 */
export function cleanLabel(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = clipText(value.replace(/[\t\n\r]/g, ' '), maxChars);
  return text.length > 0 ? text : undefined;
}

/** RFC 3339 timestamp in UTC as produced by Date#toISOString. */
export const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

export function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIME_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}
