/**
 * Inbox items and session attention (docs/architecture.md, section 6.1). Pure state transitions: the
 * coordinator supplies the clock and ID factory, persists the result and publishes the changes on SSE.
 */

import { cleanLabel, cleanText, isIsoTime, isRecord } from './json.ts';
import { isInboxItemId, isSessionId, type IdFactory } from './ids.ts';
import { classifyRisk, isRiskTier, type RiskRequest, type RiskTier } from './risk.ts';

export const INBOX_KINDS = ['permission', 'question', 'review', 'error', 'connector-write', 'decide'] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];
/** Kinds that hooks can create in v0.1; the last two are reserved for the v0.2 gateway and v0.3 plan board. */
export const V01_INBOX_KINDS: readonly InboxKind[] = ['permission', 'question', 'review', 'error'];

/**
 * `acknowledged`: seen (a review item marked Done, viewed, or the user carried on in the terminal). `accepted` is
 * kept for an explicit accept on the v0.3 Review screen, with its evidence; v0.1 never records it.
 */
export const RESOLUTION_OUTCOMES = ['allowed', 'denied', 'answered', 'accepted', 'acknowledged', 'changes-requested', 'dismissed', 'superseded'] as const;
export type ResolutionOutcome = (typeof RESOLUTION_OUTCOMES)[number];
export const RESOLVED_VIA = ['desktop', 'phone', 'terminal', 'agent'] as const;
export type ResolvedVia = (typeof RESOLVED_VIA)[number];

export interface InboxDetail {
  command?: string;
  cwd?: string;
  tool?: string;
  /** The file a file tool (Edit, Write, …) is about to change, as reported. */
  path?: string;
  text?: string;
  /**
   * Set when any field was cut to a length limit. A UI must say so, and an approval flow must never present a
   * truncated command as the whole command.
   */
  truncated?: true;
  /** The command's whole length as the agent reported it, when more than is kept. */
  commandChars?: number;
  /**
   * Hangar's own note on the rating, from a closed set (never agent text): `tool-config`, the file is tool
   * configuration; `as-reported`, the command is as the agent reported it, which can leave parts out.
   */
  note?: InboxNote;
}

export const INBOX_NOTES = ['tool-config', 'as-reported'] as const;
export type InboxNote = (typeof INBOX_NOTES)[number];

/** The closed-set, non-text fields of a detail, validated. */
function detailExtras(from: { commandChars?: unknown; note?: unknown }, out: InboxDetail): void {
  if (typeof from.commandChars === 'number' && Number.isInteger(from.commandChars) && from.commandChars > 0 && from.commandChars <= 1e9) out.commandChars = from.commandChars;
  if (typeof from.note === 'string' && (INBOX_NOTES as readonly string[]).includes(from.note)) out.note = from.note as InboxNote;
}

const DETAIL_TEXT_KEYS = ['command', 'cwd', 'tool', 'path', 'text'] as const;

/** Cuts each detail field to `max` characters, setting `truncated` if anything was cut. */
/** An item a hook raised because the agent waits for the person. */
function isHookWait(i: InboxItem): boolean {
  return i.confidence === 'hook' && (i.kind === 'permission' || i.kind === 'question');
}

export function shortenInboxDetail(detail: InboxDetail | undefined, max: number): InboxDetail | undefined {
  if (detail === undefined) return undefined;
  const out: InboxDetail = {};
  let cut = detail.truncated === true;
  for (const key of DETAIL_TEXT_KEYS) {
    const value = detail[key];
    if (value === undefined) continue;
    if (value.length > max) cut = true;
    out[key] = value.slice(0, max);
  }
  if (cut) out.truncated = true;
  return out;
}

export interface InboxResolution {
  outcome: ResolutionOutcome;
  resolvedBy: { principal: string; via: ResolvedVia };
  at: string;
}

export interface InboxItem {
  id: string;
  sessionId: string;
  kind: InboxKind;
  agentRequestId?: string;
  title: string;
  detail?: InboxDetail;
  risk: RiskTier;
  confidence: 'hook' | 'fallback';
  createdAt: string;
  expiresAt?: string;
  stale: boolean;
  /**
   * An error from a run before the current one, kept open until the user dismisses it. It is shown as the
   * previous run's, and doesn't make the session Failed: the run it came from is gone.
   */
  earlierRun?: true;
  /** Written by Hangar itself (the spend cap), not the agent: the UI labels its text as Hangar's. */
  fromHangar?: true;
  /**
   * A notice from Hangar (the account usage warning, section 6.13): a review item that a finished turn or a prompt
   * doesn't replace or accept; selecting the session or Done does.
   */
  notice?: true;
  /**
   * Snoozed by the person (section 6.1): left out of the inbox list and the "need you" count, shown under
   * "N snoozed", until the time, or until the session's next turn starts or ends. The session's attention is
   * unchanged: the agent still waits.
   */
  snooze?: InboxSnooze;
  resolution?: InboxResolution;
}

/**
 * A preview's file as shown: relative to the folder when it lies inside it (lexically; `/` or `\\` separators),
 * as reported otherwise. Display only: the risk check resolves paths on disk.
 */
export function displayPath(file: string, folder: string | undefined): string {
  if (folder === undefined || folder === '') return file;
  const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  const base = folder.endsWith(sep) ? folder : folder + sep;
  const windows = sep === '\\';
  const starts = windows ? file.toLowerCase().startsWith(base.toLowerCase()) : file.startsWith(base);
  if (!starts) return file;
  const rest = file.slice(base.length);
  return rest === '' || rest.split(/[\\/]/).includes('..') ? file : rest;
}

/** A preview shows at most this much of a command; the rest is in the terminal. */
export const PREVIEW_LIMITS = { maxChars: 2000, maxLines: 20 } as const;

/**
 * A command as a preview shows it: at most PREVIEW_LIMITS, and how many characters were left out, counted from
 * `total` (the whole command's length as reported) when the stored copy is itself cut.
 */
export function previewText(command: string, total = command.length): { text: string; more: number } {
  let text = command.length > PREVIEW_LIMITS.maxChars ? command.slice(0, PREVIEW_LIMITS.maxChars) : command;
  let breaks = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n' && ++breaks === PREVIEW_LIMITS.maxLines) {
      text = text.slice(0, i);
      break;
    }
  }
  return { text, more: Math.max(total, command.length) - text.length };
}

export type InboxSnooze = { until: string } | { nextTurn: true };

export const INBOX_LIMITS = {
  maxTitleChars: 200,
  maxDetailChars: 4096,
  maxRequestIdChars: 128,
  maxOpenPerSession: 50,
  /** Resolved items kept per session; the oldest are dropped first. Bounds memory, CPU and inbox.json. */
  maxResolvedPerSession: 200,
  /** Detail text kept on a resolved item. */
  maxResolvedDetailChars: 512,
  /** Resolved items are kept this long, then pruned. */
  retainResolvedMs: 7 * 24 * 60 * 60 * 1000,
  /** A hook item this soon after a fallback item for the same session supersedes it. */
  fallbackSupersedeMs: 2000,
  /** A Dismiss or Review from the dashboard can be undone for this long (server clock). */
  undoMs: 8000,
  /** A timed snooze: at least a minute, at most a week. */
  minSnoozeMinutes: 1,
  maxSnoozeMinutes: 7 * 24 * 60,
} as const;

export const LOCAL_OWNER = 'local-owner';

// ---------------------------------------------------------------------------------------------------------
// Session attention

export const ATTENTION_STATES = ['needs-you', 'review', 'error', 'running', 'idle', 'unknown'] as const;
export type SessionAttention = (typeof ATTENTION_STATES)[number];

/** The latest lifecycle signal for a session, kept by the coordinator next to its items. */
export type LifecycleState = 'unknown' | 'idle' | 'running' | 'error';

export function isOpen(item: InboxItem): boolean {
  return item.resolution === undefined;
}

/** An open item the person snoozed, and whose snooze hasn't ended. */
export function isSnoozed(item: Pick<InboxItem, 'snooze' | 'resolution'>, now: number): boolean {
  if (item.resolution !== undefined || item.snooze === undefined) return false;
  return 'nextTurn' in item.snooze || Date.parse(item.snooze.until) > now;
}

/** Kinds whose open item makes a session need the person. */
export function isWaitKind(kind: InboxKind): boolean {
  return kind === 'permission' || kind === 'question' || kind === 'decide' || kind === 'connector-write';
}

/**
 * The top bar's "N need you": sessions with an open item that needs the person and isn't snoozed, hidden
 * sessions included. A session whose only waits are snoozed still shows Needs you in the sidebar (the agent still
 * waits), but leaves the count; `snoozed` counts the snoozed items, shown as "N snoozed" in the inbox.
 */
export function needsYou(
  sessions: readonly { id: string; hidden: boolean }[],
  inbox: readonly Pick<InboxItem, 'sessionId' | 'kind' | 'snooze' | 'resolution'>[],
  now: number,
): { count: number; hidden: number; snoozed: number } {
  const waiting = new Set<string>();
  let snoozed = 0;
  for (const item of inbox) {
    if (item.resolution !== undefined) continue;
    if (isSnoozed(item, now)) snoozed++;
    else if (isWaitKind(item.kind)) waiting.add(item.sessionId);
  }
  const listed = sessions.filter((s) => waiting.has(s.id));
  return { count: listed.length, hidden: listed.filter((s) => s.hidden).length, snoozed };
}

export function needsYouText(n: { count: number; hidden: number }): string {
  const main = `${n.count} ${n.count === 1 ? 'needs' : 'need'} you`;
  return n.hidden > 0 ? `${main} (${n.hidden} hidden)` : main;
}

/**
 * Summary state for the sidebar, in priority order: open permission/question → needs-you, open review → review,
 * then the lifecycle state (an open error item counts as `error`).
 */
export function deriveSessionAttention(items: readonly InboxItem[], lifecycle: LifecycleState): SessionAttention {
  let review = false;
  let error = false;
  for (const item of items) {
    if (!isOpen(item)) continue;
    if (isWaitKind(item.kind)) return 'needs-you';
    if (item.kind === 'review') review = true;
    if (item.kind === 'error' && item.earlierRun !== true) error = true;
  }
  if (review) return 'review';
  if (error) return 'error';
  return lifecycle;
}

// ---------------------------------------------------------------------------------------------------------
// Signals from adapters (parseHook output) and the fallback detector

export interface ItemSignalFields {
  title: string;
  detail?: InboxDetail;
  agentRequestId?: string;
  /** Structured request for the risk classifier; absent for display-only events (Notification, OSC 9). */
  request?: RiskRequest;
}

/**
 * A tool call the agent is about to make (Claude Code's `PreToolUse`), as its adapter read it, bounded. The
 * coordinator keeps it in memory only, until the call ends or the turn does, to give a permission item that
 * follows it a preview (section 6.3); it is never stored.
 */
export interface ToolCall {
  agentRequestId?: string;
  tool?: string;
  command?: string;
  /** The file a file tool is about to change. */
  path?: string;
  /** The agent's working directory for the call, absolute. */
  cwd?: string;
  /** A field was cut or had characters removed: the call can be shown, but its risk is `unknown`. */
  inexact?: true;
  /** The command's whole length as reported, when it was cut. */
  commandChars?: number;
}

export type AttentionSignal =
  | { type: 'session-started' }
  | { type: 'prompt-submitted' }
  | { type: 'tool-started'; agentRequestId?: string }
  | { type: 'tool-finished'; agentRequestId?: string }
  /**
   * `forTool`: the tool the agent's prompt names, when its adapter can read it. A preview needs it to match the
   * open call's tool (a lost start can't lend its preview to another call's prompt). Not stored on the item.
   */
  | ({ type: 'permission'; forTool?: string } & ItemSignalFields)
  | ({ type: 'question' } & ItemSignalFields)
  | { type: 'turn-finished'; title?: string; text?: string; fromHangar?: true }
  | { type: 'error'; title: string; text?: string; fromHangar?: true }
  /** Hangar's own notice (the usage warning): never from an adapter; it changes nothing about the session's state. */
  | { type: 'usage-warning'; title: string; text?: string }
  /**
   * A terminal signal from the fallback detector (6.7): a bell (`bare`, it says nothing) or a notification's
   * text (OSC 9 / OSC 777).
   */
  | { type: 'fallback'; title: string; bare?: boolean };

export interface SessionInboxState {
  lifecycle: LifecycleState;
  /** All of this session's items, open and resolved, oldest first. */
  items: InboxItem[];
}

export interface TransitionContext {
  now: number;
  newId: IdFactory;
}

export interface TransitionResult {
  state: SessionInboxState;
  created: InboxItem[];
  updated: InboxItem[];
  /** IDs of resolved items dropped by retention (age or the per-session cap). */
  removed: string[];
}

const iso = (ms: number) => new Date(ms).toISOString();

function cleanDetail(detail: InboxDetail | undefined): InboxDetail | undefined {
  if (detail === undefined) return undefined;
  const out: InboxDetail = {};
  let cut = detail.truncated === true;
  for (const key of DETAIL_TEXT_KEYS) {
    const value = detail[key];
    if (typeof value !== 'string') continue;
    // Clean without a limit, then cut, so we know whether anything was lost.
    // A command keeps its line breaks, so a preview never joins two commands into one that looks different.
    const cleaned = key === 'text' || key === 'command' ? cleanText(value, value.length, { multiline: true }).trim() : cleanText(value, value.length);
    if (cleaned.length > INBOX_LIMITS.maxDetailChars) cut = true;
    const text = cleaned.slice(0, INBOX_LIMITS.maxDetailChars);
    if (text !== '') out[key] = text;
    if (key === 'command' && cleaned.length > text.length) out.commandChars = cleaned.length;
  }
  if (Object.keys(out).length === 0) return undefined;
  const extras: InboxDetail = {};
  detailExtras(detail, extras);
  if (extras.commandChars !== undefined && out.command !== undefined && extras.commandChars > (out.commandChars ?? out.command.length)) out.commandChars = extras.commandChars;
  if (extras.note !== undefined) out.note = extras.note;
  if (cut) out.truncated = true;
  return out;
}

function cleanRequestId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
}

function resolve(item: InboxItem, outcome: ResolutionOutcome, via: ResolvedVia, principal: string, now: number): InboxItem {
  const detail = shortenInboxDetail(item.detail, INBOX_LIMITS.maxResolvedDetailChars);
  const next: InboxItem = { ...item, stale: false, resolution: { outcome, resolvedBy: { principal, via }, at: iso(now) } };
  if (detail === undefined) delete next.detail;
  else next.detail = detail;
  return next;
}

/**
 * Retention, applied on every transition: drops items resolved more than seven days ago, then the oldest
 * resolved items beyond the per-session cap. Open items are never dropped here (they are capped on creation).
 */
function retain(items: InboxItem[], now: number): { items: InboxItem[]; removed: string[] } {
  const removed: string[] = [];
  let kept = items.filter((item) => {
    const keep = item.resolution === undefined || now - Date.parse(item.resolution.at) <= INBOX_LIMITS.retainResolvedMs;
    if (!keep) removed.push(item.id);
    return keep;
  });
  const resolved = kept.filter((i) => i.resolution !== undefined);
  if (resolved.length > INBOX_LIMITS.maxResolvedPerSession) {
    const drop = new Set(
      resolved
        .sort((a, b) => (a.resolution!.at < b.resolution!.at ? -1 : a.resolution!.at > b.resolution!.at ? 1 : 0))
        .slice(0, resolved.length - INBOX_LIMITS.maxResolvedPerSession)
        .map((i) => i.id),
    );
    kept = kept.filter((i) => !drop.has(i.id));
    removed.push(...drop);
  }
  return { items: kept, removed };
}

/**
 * Applies one signal to a session's inbox state. Rules (section 6.1):
 * - a signal that shows the agent moved on supersedes open permission/question items (via `terminal`);
 *   tool events match by agentRequestId, and when they can't tell, the items are marked stale instead;
 * - prompt-submitted also accepts open review items (the user carried on in the terminal);
 * - a hook item within 2 s of an open fallback item supersedes it;
 * - items are bounded and the risk comes from classifyRisk (fallback items are always `unknown`).
 */
export function applySignal(
  sessionId: string,
  state: SessionInboxState,
  signal: AttentionSignal,
  ctx: TransitionContext,
): TransitionResult {
  const created: InboxItem[] = [];
  const updated = new Map<string, InboxItem>();
  const before = retain(state.items.slice(), ctx.now);
  const items = before.items;
  let lifecycle = state.lifecycle;

  const update = (index: number, next: InboxItem) => {
    items[index] = next;
    updated.set(next.id, next);
  };
  const supersedeWaiting = (kinds: readonly InboxKind[], principal = LOCAL_OWNER) => {
    items.forEach((item, i) => {
      if (isOpen(item) && kinds.includes(item.kind) && item.notice !== true) update(i, resolve(item, 'superseded', 'terminal', principal, ctx.now));
    });
  };
  const addItem = (kind: InboxKind, fields: ItemSignalFields, confidence: 'hook' | 'fallback', fromHangar?: true, notice?: true) => {
    if (confidence === 'hook') {
      items.forEach((item, i) => {
        if (isOpen(item) && item.confidence === 'fallback' && ctx.now - Date.parse(item.createdAt) <= INBOX_LIMITS.fallbackSupersedeMs) {
          update(i, resolve(item, 'superseded', 'agent', LOCAL_OWNER, ctx.now));
        }
      });
    }
    const openCount = items.filter(isOpen).length;
    if (openCount >= INBOX_LIMITS.maxOpenPerSession) return; // a flood of forged events can't grow memory
    const detail = cleanDetail(fields.detail);
    const agentRequestId = cleanRequestId(fields.agentRequestId);
    // First wins: a second open item with the same agent request ID is refused, so a forged event can't
    // replace or shadow the item a later decision (6.9) would be matched against.
    if (agentRequestId !== undefined && items.some((i) => isOpen(i) && i.agentRequestId === agentRequestId)) return;
    const item: InboxItem = {
      id: ctx.newId('inbox'),
      sessionId,
      kind,
      title: cleanLabel(fields.title, INBOX_LIMITS.maxTitleChars) ?? defaultTitle(kind),
      risk: confidence === 'fallback' || fields.request === undefined ? 'unknown' : classifyRisk(fields.request),
      confidence,
      createdAt: iso(ctx.now),
      stale: false,
      ...(detail !== undefined && { detail }),
      ...(agentRequestId !== undefined && { agentRequestId }),
      ...(fromHangar === true && { fromHangar }),
      ...(notice === true && { notice }),
    };
    items.push(item);
    created.push(item);
  };

  // A snooze "until the next turn" ends when a turn starts or ends: what is still open shows again.
  if (signal.type === 'prompt-submitted' || signal.type === 'turn-finished') {
    items.forEach((item, i) => {
      if (isOpen(item) && item.snooze !== undefined && 'nextTurn' in item.snooze) {
        const rest = { ...item };
        delete rest.snooze;
        update(i, rest);
      }
    });
  }
  switch (signal.type) {
    case 'session-started':
      lifecycle = 'idle';
      break;
    case 'prompt-submitted':
      lifecycle = 'running';
      supersedeWaiting(['permission', 'question']);
      // The user carried on in the terminal: that accepts the finished turn (6.1).
      items.forEach((item, i) => {
        if (isOpen(item) && item.kind === 'review' && item.notice !== true) update(i, resolve(item, 'acknowledged', 'terminal', LOCAL_OWNER, ctx.now));
      });
      break;
    case 'tool-started':
    case 'tool-finished': {
      lifecycle = 'running';
      const requestId = cleanRequestId(signal.agentRequestId);
      items.forEach((item, i) => {
        if (!isOpen(item) || (item.kind !== 'permission' && item.kind !== 'question')) return;
        if (requestId !== undefined && item.agentRequestId === requestId) {
          update(i, resolve(item, 'superseded', 'terminal', LOCAL_OWNER, ctx.now));
        } else if ((requestId === undefined || item.agentRequestId === undefined) && !item.stale) {
          update(i, { ...item, stale: true });
        }
      });
      break;
    }
    case 'permission':
    case 'question':
      // The agent is waiting, not working: dismissing the item leaves it Idle, never "Running".
      lifecycle = 'idle';
      addItem(signal.type, signal, 'hook');
      break;
    case 'turn-finished':
      lifecycle = 'idle';
      supersedeWaiting(['permission', 'question']);
      // One open review item per session: a newer finished turn replaces the older one.
      supersedeWaiting(['review']);
      addItem('review', { title: signal.title ?? 'Turn finished', ...(signal.text !== undefined && { detail: { text: signal.text } }) }, 'hook', signal.fromHangar);
      break;
    case 'error':
      lifecycle = 'error';
      addItem('error', { title: signal.title, ...(signal.text !== undefined && { detail: { text: signal.text } }) }, 'hook', signal.fromHangar);
      break;
    case 'usage-warning':
      addItem('review', { title: signal.title, ...(signal.text !== undefined && { detail: { text: signal.text } }) }, 'hook', true, true);
      break;
    case 'fallback':
      // A bell or OSC 9 right after a hook's wait (a permission or a question) is the same event seen twice (6.7):
      // don't add a second item. Any other hook item (a finished turn's review, an error) is another event: a wait
      // the agent signals just after it still counts. While a hook's wait is open, the fallback adds nothing either:
      // the session already says it needs the person, with more than a bell can say.
      if (items.some((i) => isHookWait(i) && (isOpen(i) || ctx.now - Date.parse(i.createdAt) <= INBOX_LIMITS.fallbackSupersedeMs))) break;
      {
        const open = items.some((i) => isOpen(i) && i.confidence === 'fallback');
        // A bell says nothing new while a fallback item is open; a notification replaces it (the newest text wins).
        if (open && signal.bare === true) break;
        items.forEach((item, i) => {
          if (isOpen(item) && item.confidence === 'fallback') update(i, resolve(item, 'superseded', 'agent', LOCAL_OWNER, ctx.now));
        });
      }
      addItem('question', { title: signal.title }, 'fallback');
      break;
  }

  // Updated items that were also created in this call are reported once, as created.
  const createdIds = new Set(created.map((c) => c.id));
  const after = retain(items, ctx.now);
  const removedIds = new Set([...before.removed, ...after.removed]);
  return {
    state: { lifecycle, items: after.items },
    created,
    updated: [...updated.values()].filter((u) => !createdIds.has(u.id) && !removedIds.has(u.id)),
    removed: [...removedIds],
  };
}

function defaultTitle(kind: InboxKind): string {
  switch (kind) {
    case 'permission':
      return 'Permission requested';
    case 'question':
      return 'Waiting for input';
    case 'review':
      return 'Turn finished';
    case 'error':
      return 'Agent error';
    default:
      return 'Needs attention';
  }
}

/** Selecting the session or pressing Done accepts its open review items (desktop principal). */
export function acknowledgeReview(state: SessionInboxState, principal: string, now: number): TransitionResult {
  const updated: InboxItem[] = [];
  const items = state.items.map((item) => {
    if (!isOpen(item) || item.kind !== 'review') return item;
    const next = resolve(item, 'acknowledged', 'desktop', principal, now);
    updated.push(next);
    return next;
  });
  return { state: { lifecycle: state.lifecycle, items }, created: [], updated, removed: [] };
}

/**
 * The agent starts again (Resume): what its previous run left open no longer applies. A finished turn is
 * accepted (resuming carries on from it, as typing in the terminal does) and waits are superseded, since the
 * process they came from is gone. An error stays open, marked as the earlier run's, until the user dismisses it,
 * so what went wrong isn't lost; it no longer makes the session Failed. The lifecycle is unknown until the new
 * run's first hook.
 */
export function restartSession(state: SessionInboxState, principal: string, now: number): TransitionResult {
  const updated: InboxItem[] = [];
  const items = state.items.map((item) => {
    if (!isOpen(item)) return item;
    if (item.kind === 'error') {
      if (item.earlierRun === true) return item;
      const next: InboxItem = { ...item, earlierRun: true };
      updated.push(next);
      return next;
    }
    const next = item.kind === 'review' ? resolve(item, 'acknowledged', 'terminal', principal, now) : resolve(item, 'superseded', 'agent', principal, now);
    updated.push(next);
    return next;
  });
  return { state: { lifecycle: 'unknown', items }, created: [], updated, removed: [] };
}

/** The outcomes `POST /api/inbox/:id/resolve` accepts in v0.1 (deciding from Hangar is the 6.9 seam). */
export const V01_RESOLVE_OUTCOMES = ['acknowledged', 'dismissed'] as const;
export type ResolveRequest = { outcome: (typeof V01_RESOLVE_OUTCOMES)[number] };

export function parseResolveRequest(body: unknown): ResolveRequest | undefined {
  if (!isRecord(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'outcome') return undefined;
  const outcome = body.outcome;
  return outcome === 'acknowledged' || outcome === 'dismissed' ? { outcome } : undefined;
}

export type ResolveError = 'not_found' | 'already_resolved' | 'outcome_not_allowed' | 'expired';

/** Resolves one item by ID from the dashboard. `acknowledged` applies only to review items. */
export function resolveItem(
  state: SessionInboxState,
  itemId: string,
  request: ResolveRequest,
  principal: string,
  now: number,
): { ok: true; result: TransitionResult } | { ok: false; error: ResolveError } {
  const index = state.items.findIndex((i) => i.id === itemId);
  if (index < 0) return { ok: false, error: 'not_found' };
  const item = state.items[index]!;
  if (!isOpen(item)) return { ok: false, error: 'already_resolved' };
  // Reserved kinds (decide, connector-write) are resolved only by their own flows (6.9, v0.2), never here.
  if (!V01_INBOX_KINDS.includes(item.kind)) return { ok: false, error: 'outcome_not_allowed' };
  if (request.outcome === 'acknowledged' && item.kind !== 'review') return { ok: false, error: 'outcome_not_allowed' };
  // expiresAt is set by the v0.2 remote flows; v0.1 items have none.
  if (item.expiresAt !== undefined && now > Date.parse(item.expiresAt)) return { ok: false, error: 'expired' };
  const next = resolve(item, request.outcome, 'desktop', principal, now);
  const items = state.items.slice();
  items[index] = next;
  return { ok: true, result: { state: { lifecycle: state.lifecycle, items }, created: [], updated: [next], removed: [] } };
}

/** `POST /api/inbox/:id/snooze`: `{minutes}` (1 to a week), `{nextTurn: true}`, or `{off: true}`. */
export type SnoozeRequest = { minutes: number } | { nextTurn: true } | { off: true };

export function parseSnoozeRequest(body: unknown): SnoozeRequest | undefined {
  if (!isRecord(body)) return undefined;
  const keys = Object.keys(body);
  if (keys.length !== 1) return undefined;
  if (keys[0] === 'nextTurn' && body.nextTurn === true) return { nextTurn: true };
  if (keys[0] === 'off' && body.off === true) return { off: true };
  const minutes = body.minutes;
  if (keys[0] === 'minutes' && typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= INBOX_LIMITS.minSnoozeMinutes && minutes <= INBOX_LIMITS.maxSnoozeMinutes) return { minutes };
  return undefined;
}

export type SnoozeError = 'not_found' | 'already_resolved' | 'not_snoozable';

/** Snoozes an open inbox item (a wait or an error), or ends its snooze. Review items have their own list. */
export function snoozeItem(
  state: SessionInboxState,
  itemId: string,
  request: SnoozeRequest,
  now: number,
): { ok: true; result: TransitionResult } | { ok: false; error: SnoozeError } {
  const index = state.items.findIndex((i) => i.id === itemId);
  if (index < 0) return { ok: false, error: 'not_found' };
  const item = state.items[index]!;
  if (!isOpen(item)) return { ok: false, error: 'already_resolved' };
  if (item.kind === 'review' || !V01_INBOX_KINDS.includes(item.kind)) return { ok: false, error: 'not_snoozable' };
  const rest = { ...item };
  delete rest.snooze;
  const next: InboxItem =
    'off' in request ? rest : { ...rest, snooze: 'nextTurn' in request ? { nextTurn: true } : { until: iso(now + request.minutes * 60_000) } };
  const items = state.items.slice();
  items[index] = next;
  return { ok: true, result: { state: { lifecycle: state.lifecycle, items }, created: [], updated: [next], removed: [] } };
}

export type ReopenError = 'not_found' | 'not_resolved' | 'not_undoable' | 'undo_expired' | 'replaced' | 'too_many' | 'moved_on';

/**
 * Undo of a Dismiss or Review from the dashboard (the undo toast): within `INBOX_LIMITS.undoMs` of it, by the
 * server's clock, the item is open again as it was. Anything else that resolved it (the agent moved on, the
 * terminal, a later run) can't be undone, and neither can a review item a newer finished turn replaced.
 */
export function reopenItem(
  state: SessionInboxState,
  itemId: string,
  principal: string,
  now: number,
): { ok: true; result: TransitionResult } | { ok: false; error: ReopenError } {
  const index = state.items.findIndex((i) => i.id === itemId);
  if (index < 0) return { ok: false, error: 'not_found' };
  const item = state.items[index]!;
  const r = item.resolution;
  if (r === undefined) return { ok: false, error: 'not_resolved' };
  if (r.resolvedBy.via !== 'desktop' || r.resolvedBy.principal !== principal || (r.outcome !== 'dismissed' && r.outcome !== 'acknowledged')) return { ok: false, error: 'not_undoable' };
  const age = now - Date.parse(r.at);
  if (!(age >= 0 && age <= INBOX_LIMITS.undoMs)) return { ok: false, error: 'undo_expired' };
  const open = state.items.filter(isOpen);
  if (item.kind === 'review' && item.notice !== true && open.some((i) => i.kind === 'review' && i.notice !== true)) return { ok: false, error: 'replaced' };
  if (open.length >= INBOX_LIMITS.maxOpenPerSession) return { ok: false, error: 'too_many' };
  const next = { ...item };
  delete next.resolution;
  const items = state.items.slice();
  items[index] = next;
  return { ok: true, result: { state: { lifecycle: state.lifecycle, items }, created: [], updated: [next], removed: [] } };
}

/** Drops items resolved more than seven days ago. Open items are always kept. */
export function pruneResolved(items: readonly InboxItem[], now: number): InboxItem[] {
  return items.filter((item) => item.resolution === undefined || now - Date.parse(item.resolution.at) <= INBOX_LIMITS.retainResolvedMs);
}

/** The inbox: open items blocked on a person, oldest first. Review items go to Ready for review instead. */
export function openInbox(items: readonly InboxItem[]): InboxItem[] {
  return sortOldestFirst(items.filter((i) => isOpen(i) && i.kind !== 'review'));
}

export function readyForReview(items: readonly InboxItem[]): InboxItem[] {
  return sortOldestFirst(items.filter((i) => isOpen(i) && i.kind === 'review'));
}

function sortOldestFirst(items: InboxItem[]): InboxItem[] {
  return items.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ---------------------------------------------------------------------------------------------------------
// Persistence sanitiser (inbox.json; see storage.ts)

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

/** Rebuilds an item from untrusted JSON, or undefined when it can't be trusted. */
export function sanitizeInboxItem(raw: unknown): InboxItem | undefined {
  if (!isRecord(raw)) return undefined;
  if (!isInboxItemId(raw.id) || !isSessionId(raw.sessionId) || !isOneOf(INBOX_KINDS, raw.kind)) return undefined;
  if (!isIsoTime(raw.createdAt)) return undefined;
  const item: InboxItem = {
    id: raw.id,
    sessionId: raw.sessionId,
    kind: raw.kind,
    title: cleanLabel(raw.title, INBOX_LIMITS.maxTitleChars) ?? defaultTitle(raw.kind),
    risk: isRiskTier(raw.risk) ? raw.risk : 'unknown',
    confidence: raw.confidence === 'hook' ? 'hook' : 'fallback',
    createdAt: raw.createdAt,
    stale: raw.stale === true,
  };
  const agentRequestId = typeof raw.agentRequestId === 'string' ? cleanRequestId(raw.agentRequestId) : undefined;
  if (agentRequestId !== undefined) item.agentRequestId = agentRequestId;
  if (isRecord(raw.detail)) {
    const source: InboxDetail = {};
    for (const key of DETAIL_TEXT_KEYS) {
      const value = raw.detail[key];
      if (typeof value === 'string') source[key] = value;
    }
    if (raw.detail.truncated === true) source.truncated = true;
    detailExtras(raw.detail, source);
    const detail = cleanDetail(source);
    if (detail !== undefined) item.detail = detail;
  }
  if (isIsoTime(raw.expiresAt)) item.expiresAt = raw.expiresAt;
  if (raw.earlierRun === true) item.earlierRun = true;
  if (raw.fromHangar === true) item.fromHangar = true;
  if (raw.notice === true) item.notice = true;
  if (isRecord(raw.snooze)) {
    if (raw.snooze.nextTurn === true) item.snooze = { nextTurn: true };
    else if (isIsoTime(raw.snooze.until)) item.snooze = { until: raw.snooze.until };
  }
  if (raw.resolution !== undefined) {
    const r = raw.resolution;
    if (!isRecord(r) || !isOneOf(RESOLUTION_OUTCOMES, r.outcome) || !isIsoTime(r.at) || !isRecord(r.resolvedBy)) return undefined;
    const principal = cleanLabel(r.resolvedBy.principal, 128);
    if (principal === undefined || !isOneOf(RESOLVED_VIA, r.resolvedBy.via)) return undefined;
    item.resolution = { outcome: r.outcome, resolvedBy: { principal, via: r.resolvedBy.via }, at: r.at };
  }
  return item;
}
