/**
 * Identities (docs/architecture.md, section 3): prefixed ULIDs.
 * Pure: the caller supplies the time and 10 random bytes (crypto.getRandomValues in the browser or
 * node:crypto in the coordinator), so this module needs no Node APIs.
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MAX_ULID_TIME = 2 ** 48 - 1;

export const ID_PREFIXES = { session: 's', inbox: 'i', group: 'g', host: 'h' } as const;
export type IdKind = keyof typeof ID_PREFIXES;

const ULID_BODY = '[0-7][0-9A-HJKMNP-TV-Z]{25}';
const ID_PATTERNS: Record<IdKind, RegExp> = {
  session: new RegExp(`^s_${ULID_BODY}$`),
  inbox: new RegExp(`^i_${ULID_BODY}$`),
  group: new RegExp(`^g_${ULID_BODY}$`),
  host: new RegExp(`^h_${ULID_BODY}$`),
};

export function encodeUlid(timeMs: number, random: Uint8Array): string {
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs > MAX_ULID_TIME) throw new RangeError('ULID time out of range');
  if (random.length !== 10) throw new RangeError('ULID needs exactly 10 random bytes');
  let time = '';
  let t = timeMs;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32]! + time;
    t = Math.floor(t / 32);
  }
  // 80 random bits as 16 base32 characters, 5 bits at a time.
  let bits = 0;
  let acc = 0;
  let rand = '';
  for (const byte of random) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      rand += CROCKFORD[(acc >> bits) & 31]!;
    }
    acc &= (1 << bits) - 1;
  }
  return time + rand;
}

export function makeId(kind: IdKind, timeMs: number, random: Uint8Array): string {
  return `${ID_PREFIXES[kind]}_${encodeUlid(timeMs, random)}`;
}

export function isId(kind: IdKind, value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERNS[kind].test(value);
}

export const isSessionId = (value: unknown): value is string => isId('session', value);
export const isInboxItemId = (value: unknown): value is string => isId('inbox', value);
export const isGroupId = (value: unknown): value is string => isId('group', value);
export const isHostId = (value: unknown): value is string => isId('host', value);

/** A factory the coordinator builds once from its clock and random source. */
export type IdFactory = (kind: IdKind) => string;
