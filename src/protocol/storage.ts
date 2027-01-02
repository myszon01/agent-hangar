/**
 * Persisted file envelopes and sanitisers (docs/architecture.md, section 8.2). Pure: the coordinator reads
 * the file, passes the text here, and on a refusal keeps a `<file>.corrupt-<time>` backup and starts from
 * defaults. Unknown keys are dropped and wrong types replaced by defaults.
 */

import { cleanLabel, isIsoTime, isRecord, parseJsonStrict } from './json.ts';
import { isGroupId, isHostId, isSessionId } from './ids.ts';
import { sanitizeInboxItem, shortenInboxDetail, type InboxItem, type LifecycleState } from './inbox.ts';
import { sanitizeGroupModelDetailed, type GroupModel } from './groups.ts';
import { sanitizeSettingsLayer, type SettingsLayer } from './settings.ts';
import {
  SESSION_LIMITS,
  isAgentKind,
  isModelName,
  isSessionColour,
  isSessionStatus,
  type SessionRecord,
} from './session.ts';
import { utf8ByteLength } from './terminal.ts';
import { sanitizeAccountRef } from './usage.ts';
import { PACK_LIMITS, sanitizePackChoice } from './packs.ts';

export const STORAGE_LIMITS = {
  /** Files above this are refused on read. */
  maxFileBytes: 5 * 1024 * 1024,
  /** inbox.json is fitted below this before every write (fitInboxFile), so it always loads back. */
  maxInboxWriteBytes: 4 * 1024 * 1024,
  /** sessions.json is fitted to these before every write (fitSessionRecords), so it always loads back. */
  maxSessions: 1000,
  maxSessionsWriteBytes: 4 * 1024 * 1024,
  maxInboxItems: 10_000,
} as const;

/** Current schema version of each file. A file with a higher version is refused, never downgraded. */
export const SCHEMA_VERSIONS = { sessions: 1, groups: 1, settings: 1, inbox: 1 } as const;
export type StoredFile = keyof typeof SCHEMA_VERSIONS;

export type LoadResult<T> =
  | { ok: true; value: T; dropped: number }
  | { ok: false; reason: LoadRefusal };

export type LoadRefusal = 'too_large' | 'not_json' | 'forbidden_key' | 'not_object' | 'future_schema' | 'bad_schema';

export interface SessionsFile {
  schemaVersion: 1;
  sessions: SessionRecord[];
}
export interface GroupsFile extends GroupModel {
  schemaVersion: 1;
  /** Loaded only, never written: per group, whether its name was stored clean (uniqueGroupNames prefers it). */
  cleanNames?: boolean[];
}
export interface SettingsFile extends SettingsLayer {
  schemaVersion: 1;
}
export interface InboxFile {
  schemaVersion: 1;
  /** Lifecycle state per session, so attention survives a coordinator restart. */
  lifecycle: Record<string, LifecycleState>;
  items: InboxItem[];
}

/**
 * Size, JSON and schema checks shared by every file. `schemaVersion` must be an integer from 1 to the current
 * version. Only settings.json may omit it, because people write that file by hand; it then counts as current.
 */
function envelope(raw: string, file: StoredFile): { ok: true; body: Record<string, unknown> } | { ok: false; reason: LoadRefusal } {
  if (raw.length > STORAGE_LIMITS.maxFileBytes || utf8ByteLength(raw) > STORAGE_LIMITS.maxFileBytes) return { ok: false, reason: 'too_large' };
  const parsed = parseJsonStrict(raw);
  if (!parsed.ok) return parsed;
  if (!isRecord(parsed.value)) return { ok: false, reason: 'not_object' };
  const version = parsed.value.schemaVersion;
  if (version === undefined) {
    if (file !== 'settings') return { ok: false, reason: 'bad_schema' };
  } else if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, reason: 'bad_schema' };
  } else if (version > SCHEMA_VERSIONS[file]) return { ok: false, reason: 'future_schema' };
  return { ok: true, body: parsed.value };
}

function isCanonicalAbsolute(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > SESSION_LIMITS.maxPathChars || path.includes('\0')) return false;
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path);
}

export function sanitizeSessionRecord(raw: unknown): SessionRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isSessionId(raw.id) || !isAgentKind(raw.kind) || !isCanonicalAbsolute(raw.cwd) || !isIsoTime(raw.createdAt)) return undefined;
  if (typeof raw.bucketKey !== 'string' || !/^(git|dir):./.test(raw.bucketKey) || raw.bucketKey.length > SESSION_LIMITS.maxPathChars + 4) return undefined;
  const record: SessionRecord = {
    id: raw.id,
    kind: raw.kind,
    cwd: raw.cwd,
    bucketKey: raw.bucketKey,
    name: cleanLabel(raw.name, SESSION_LIMITS.maxNameChars) ?? raw.kind,
    // A session read back from disk is not known to be running until the host confirms it (re-adoption).
    status: isSessionStatus(raw.status) && raw.status !== 'running' && raw.status !== 'starting' ? raw.status : 'lost',
    createdAt: raw.createdAt,
  };
  if (isGroupId(raw.groupId)) record.groupId = raw.groupId;
  if (isSessionColour(raw.colour)) record.colour = raw.colour;
  if (isSessionId(raw.recreatedFromId)) record.recreatedFromId = raw.recreatedFromId;
  if (raw.hooksSilent === true) record.hooksSilent = true;
  if (raw.hidden === true) record.hidden = true;
  if (raw.startupQueriesPending === true) record.startupQueriesPending = true;
  if (isModelName(raw.model)) record.model = raw.model;
  const account = sanitizeAccountRef(raw.account, record.kind);
  if (account !== undefined) record.account = account;
  if (typeof raw.agentVersion === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(raw.agentVersion)) record.agentVersion = raw.agentVersion;
  if (Array.isArray(raw.packs) && raw.packs.length > 0 && raw.packs.length <= PACK_LIMITS.maxRequires) {
    const packs = raw.packs.map((p) => sanitizePackChoice(p, SESSION_LIMITS.maxPathChars));
    if (packs.every((p) => p !== undefined) && new Set(packs.map((p) => p.name)).size === packs.length) record.packs = packs;
  }
  const micro = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (isRecord(raw.spend) && micro(raw.spend.microUsd) && micro(raw.spend.earlierRunsMicroUsd) && raw.spend.earlierRunsMicroUsd <= raw.spend.microUsd) {
    record.spend = { microUsd: raw.spend.microUsd, earlierRunsMicroUsd: raw.spend.earlierRunsMicroUsd };
  }
  const cap = raw.spendCap;
  if (isRecord(cap) && micro(cap.microUsd) && cap.microUsd > 0 && micro(cap.basisMicroUsd)) {
    record.spendCap = { microUsd: cap.microUsd, basisMicroUsd: cap.basisMicroUsd, ...(cap.reached === true && { reached: true as const }) };
  }
  const major = isRecord(raw.hostTarget) ? raw.hostTarget.hostMajor : undefined;
  if (isRecord(raw.hostTarget) && raw.hostTarget.backend === 'pty' && isHostId(raw.hostTarget.hostId) && typeof major === 'number' && Number.isInteger(major) && major >= 1 && major <= 99) {
    record.hostTarget = { backend: 'pty', hostId: raw.hostTarget.hostId, hostMajor: major };
  }
  // The conversation reference is only shape-checked here; adapters validate it again at resume time (6.11).
  if (isRecord(raw.conversationRef) && isAgentKind(raw.conversationRef.kind) && typeof raw.conversationRef.value === 'string' && raw.conversationRef.value.length > 0 && raw.conversationRef.value.length <= SESSION_LIMITS.maxPathChars && !raw.conversationRef.value.startsWith('-')) {
    record.conversationRef = { kind: raw.conversationRef.kind, value: raw.conversationRef.value };
  }
  if (isRecord(raw.exit)) {
    const exit: NonNullable<SessionRecord['exit']> = {};
    if (typeof raw.exit.code === 'number' && Number.isInteger(raw.exit.code)) exit.code = raw.exit.code;
    if (typeof raw.exit.signal === 'string' && /^SIG[A-Z0-9]{1,10}$/.test(raw.exit.signal)) exit.signal = raw.exit.signal;
    if (raw.exit.stoppedByHangar === true) exit.stoppedByHangar = true;
    if (Object.keys(exit).length > 0) record.exit = exit;
  }
  return record;
}

/**
 * Whether a session can be forgotten to keep sessions.json within its limits: it has ended for good. A running
 * or starting session, and a lost one whose host target is kept (it may be found again when the host
 * reconnects), are never forgotten.
 */
function isForgettable(record: SessionRecord): boolean {
  return record.status === 'exited' || record.status === 'crashed' || (record.status === 'lost' && record.hostTarget === undefined);
}

/** An upper bound of a record's bytes in serializeStoredFile's output (two-space indent, nested 4 deep). */
function recordBytesInFile(record: SessionRecord): number {
  const text = JSON.stringify(record, null, 2);
  let newlines = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) newlines++;
  return utf8ByteLength(text) + 4 * (newlines + 1) + 2;
}

/**
 * Fits session records to at most `maxCount` records and about `maxBytes` of file, by forgetting the oldest
 * ended sessions (by creation time) first. Records that can't be forgotten are always kept, even over the limits.
 */
export function fitSessionRecords(
  records: readonly SessionRecord[],
  limits: { maxCount: number; maxBytes: number } = { maxCount: STORAGE_LIMITS.maxSessions, maxBytes: STORAGE_LIMITS.maxSessionsWriteBytes },
): { kept: SessionRecord[]; evicted: SessionRecord[]; over: { count: boolean; bytes: boolean } } {
  let count = records.length;
  let bytes = 64;
  const sizes = new Map<SessionRecord, number>();
  for (const r of records) {
    const size = recordBytesInFile(r);
    sizes.set(r, size);
    bytes += size;
  }
  const over = { count: count > limits.maxCount, bytes: bytes > limits.maxBytes };
  if (!over.count && !over.bytes) return { kept: [...records], evicted: [], over };
  const candidates = records.filter(isForgettable).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  const evicted = new Set<SessionRecord>();
  for (const r of candidates) {
    if (count <= limits.maxCount && bytes <= limits.maxBytes) break;
    evicted.add(r);
    count--;
    bytes -= sizes.get(r) ?? 0;
  }
  return { kept: records.filter((r) => !evicted.has(r)), evicted: [...evicted], over };
}

/**
 * Loads sessions.json. Every entry is read (the file is at most maxFileBytes); fitting a list over the count
 * is the caller's (fitSessionRecords), so a running session is never dropped for being late in the file.
 */
export function loadSessionsFile(raw: string): LoadResult<SessionsFile> {
  const env = envelope(raw, 'sessions');
  if (!env.ok) return env;
  const list = Array.isArray(env.body.sessions) ? env.body.sessions : [];
  const sessions: SessionRecord[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const entry of list) {
    const record = sanitizeSessionRecord(entry);
    if (record === undefined || seen.has(record.id)) dropped++;
    else {
      seen.add(record.id);
      sessions.push(record);
    }
  }
  return { ok: true, value: { schemaVersion: 1, sessions }, dropped };
}

export function loadGroupsFile(raw: string): LoadResult<GroupsFile> {
  const env = envelope(raw, 'groups');
  if (!env.ok) return env;
  const before = Array.isArray(env.body.groups) ? env.body.groups.length : 0;
  const { model, clean } = sanitizeGroupModelDetailed(env.body);
  return { ok: true, value: { schemaVersion: 1, ...model, cleanNames: clean }, dropped: before - model.groups.length };
}

export function loadSettingsFile(raw: string): LoadResult<SettingsFile> {
  const env = envelope(raw, 'settings');
  if (!env.ok) return env;
  return { ok: true, value: { schemaVersion: 1, ...sanitizeSettingsLayer(env.body) }, dropped: 0 };
}

const LIFECYCLE: readonly LifecycleState[] = ['unknown', 'idle', 'running', 'error'];

export function loadInboxFile(raw: string): LoadResult<InboxFile> {
  const env = envelope(raw, 'inbox');
  if (!env.ok) return env;
  const list = Array.isArray(env.body.items) ? env.body.items : [];
  const items: InboxItem[] = [];
  const seen = new Set<string>();
  let dropped = Math.max(0, list.length - STORAGE_LIMITS.maxInboxItems);
  for (const entry of list.slice(0, STORAGE_LIMITS.maxInboxItems)) {
    const item = sanitizeInboxItem(entry);
    if (item === undefined || seen.has(item.id)) dropped++;
    else {
      seen.add(item.id);
      items.push(item);
    }
  }
  const lifecycle: Record<string, LifecycleState> = {};
  if (isRecord(env.body.lifecycle)) {
    for (const [id, state] of Object.entries(env.body.lifecycle)) {
      // `running` is not trusted across a restart; the next hook sets it again.
      if (isSessionId(id) && (LIFECYCLE as readonly unknown[]).includes(state)) lifecycle[id] = state === 'running' ? 'unknown' : (state as LifecycleState);
    }
  }
  return { ok: true, value: { schemaVersion: 1, lifecycle, items }, dropped };
}

export interface FitInboxResult {
  file: InboxFile;
  droppedResolved: number;
  /** Open items whose detail was shortened (they are marked `detail.truncated`). */
  shortened: number;
  /** Open items dropped. When this is above zero the coordinator logs it and emits a `warning` SSE event. */
  droppedOpen: number;
  /** False if the file is still above the limit: every remaining item is protected (see below). */
  fits: boolean;
}

/**
 * Fits inbox.json under maxInboxWriteBytes before a write, so it always loads back on the next start:
 *
 * 1. drop the oldest resolved items;
 * 2. shorten the detail of open items to 512 characters, marking them `truncated`;
 * 3. as a last resort, drop open items, oldest first, from the session with the most open items, but never a
 *    session's only open permission (the one thing an agent is blocked on).
 *
 * The per-session caps in inbox.ts make step 3 need about 30 full sessions, so it is rare.
 */
export function fitInboxFile(file: InboxFile, maxBytes: number = STORAGE_LIMITS.maxInboxWriteBytes): FitInboxResult {
  // Sizes are computed from each item's serialised size, measured once, so fitting a large file costs one pass
  // over it rather than a full serialisation per step (inboxFileBytes matches serializeStoredFile exactly).
  const cache = new Map<string, number>();
  const sizeOf = (i: InboxItem) => {
    let bytes = cache.get(i.id);
    if (bytes === undefined) {
      bytes = itemBytesInFile(i);
      cache.set(i.id, bytes);
    }
    return bytes;
  };
  const base = utf8ByteLength(serializeStoredFile({ ...file, items: [] }));
  let items = file.items.slice();
  const size = () => inboxBytesFrom(base, items, sizeOf);
  const result = { droppedResolved: 0, shortened: 0, droppedOpen: 0 };
  const fits = () => size() <= maxBytes;
  const done = (): FitInboxResult => ({ file: { ...file, items }, ...result, fits: fits() });
  if (fits()) return done();

  const age = (i: InboxItem) => i.resolution?.at ?? i.createdAt;
  const byAge = (a: InboxItem, b: InboxItem) => (age(a) < age(b) ? -1 : age(a) > age(b) ? 1 : 0);

  // 1. Resolved items, in chunks with a re-measure, so a large file costs a few serialisations.
  while (!fits()) {
    const resolved = items.filter((i) => i.resolution !== undefined).sort(byAge);
    if (resolved.length === 0) break;
    const chunk = new Set(resolved.slice(0, Math.max(1, Math.ceil(resolved.length / 8))).map((i) => i.id));
    items = items.filter((i) => !chunk.has(i.id));
    result.droppedResolved += chunk.size;
  }
  if (fits()) return done();

  // 2. Shorten open details.
  items = items.map((i) => {
    const detail = shortenInboxDetail(i.detail, 512);
    if (detail === undefined) return i;
    if (detail.truncated === true && i.detail?.truncated !== true) result.shortened++;
    cache.delete(i.id);
    return { ...i, detail };
  });

  // 3. Open items from the fullest session, never a session's only open permission. Each item is measured once
  // and victims are picked in batches until their estimated size covers the excess, then the file is measured
  // again: a few serialisations in all, not one per dropped item.
  for (;;) {
    let excess = size() - maxBytes;
    if (excess <= 0) break;
    const bySession = new Map<string, InboxItem[]>();
    for (const item of items) {
      if (item.resolution === undefined) bySession.set(item.sessionId, [...(bySession.get(item.sessionId) ?? []), item]);
    }
    // Per session: the droppable items, oldest first, and how many open items it still has.
    const queues = [...bySession.entries()].map(([sessionId, list]) => {
      const onlyPermission = list.filter((i) => i.kind === 'permission').length === 1;
      return { sessionId, open: list.length, droppable: list.filter((i) => !(onlyPermission && i.kind === 'permission')).sort(byAge) };
    });
    const victims = new Set<string>();
    while (excess > 0) {
      let fullest: (typeof queues)[number] | undefined;
      for (const q of queues) {
        if (q.droppable.length === 0) continue;
        if (fullest === undefined || q.open > fullest.open || (q.open === fullest.open && q.sessionId < fullest.sessionId)) fullest = q;
      }
      if (fullest === undefined) break;
      const victim = fullest.droppable.shift()!;
      fullest.open--;
      victims.add(victim.id);
      excess -= sizeOf(victim) + 2;
    }
    if (victims.size === 0) break;
    items = items.filter((i) => !victims.has(i.id));
    result.droppedOpen += victims.size;
  }
  return done();
}

/** Bytes an item takes inside inbox.json's `items` array: its own lines, indented by four more spaces. */
function itemBytesInFile(item: InboxItem): number {
  const text = JSON.stringify(item, null, 2);
  let newlines = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) newlines++;
  return utf8ByteLength(text) + 4 * (newlines + 1);
}

/**
 * The size serializeStoredFile gives an inbox file with these items, from the size with `items: []` and each
 * item's size: `[]` becomes `[\n`, the items joined by `,\n`, and `\n  ]`.
 */
function inboxBytesFrom(base: number, items: readonly InboxItem[], sizeOf: (i: InboxItem) => number): number {
  if (items.length === 0) return base;
  let total = base + 4; // "[]" (2 bytes) becomes "[\n" + "\n  ]" (6 bytes)
  for (const item of items) total += sizeOf(item);
  return total + 2 * (items.length - 1);
}

/** Exact size of an inbox file as serializeStoredFile writes it, in UTF-8 bytes (exported for tests). */
export function inboxFileBytes(file: InboxFile): number {
  return inboxBytesFrom(utf8ByteLength(serializeStoredFile({ ...file, items: [] })), file.items, itemBytesInFile);
}

/** Serialises a file for an atomic write. Stable key order keeps diffs of the state directory readable. */
export function serializeStoredFile(value: SessionsFile | GroupsFile | SettingsFile | InboxFile): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
