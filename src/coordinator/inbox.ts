/**
 * The coordinator's attention inbox (docs/architecture.md, section 6.1): per session, the latest lifecycle
 * state and its items. Every change goes through the pure transitions of src/protocol/inbox.ts; this class adds
 * the clock, the ID factory, persistence (inbox.json, fitted before every write so it always loads back) and the
 * SSE events.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFileBounded, writeFileAtomic } from '../platform/files.ts';
import { makeId } from '../protocol/ids.ts';
import {
  LOCAL_OWNER,
  acknowledgeReview,
  applySignal,
  deriveSessionAttention,
  openInbox,
  readyForReview,
  reopenItem,
  resolveItem,
  restartSession,
  snoozeItem,
  type AttentionSignal,
  type InboxItem,
  type ReopenError,
  type ResolveError,
  type ResolveRequest,
  type SnoozeError,
  type SnoozeRequest,
  type SessionAttention,
  type SessionInboxState,
  type TransitionResult,
} from '../protocol/inbox.ts';
import { STORAGE_LIMITS, fitInboxFile, loadInboxFile, serializeStoredFile, type InboxFile } from '../protocol/storage.ts';
import type { EventLog } from './events.ts';

export interface InboxOptions {
  state: string;
  events: EventLog;
  log: (line: string) => void;
  now?: () => number;
}

export class InboxError extends Error {
  override name = 'InboxError';
  readonly code: ResolveError | SnoozeError | ReopenError;
  constructor(code: ResolveError | SnoozeError | ReopenError, message: string) {
    super(message);
    this.code = code;
  }
}

export class InboxManager {
  readonly #o: InboxOptions;
  readonly #now: () => number;
  readonly #sessions = new Map<string, SessionInboxState>();
  #writing: Promise<void> = Promise.resolve();
  /** For undo (in memory: the window is seconds): the order of each session's latest signal and of each resolve. */
  #seq = 0;
  readonly #lastSignal = new Map<string, number>();
  readonly #resolvedSeq = new Map<string, number>();
  #dirty = false;

  constructor(options: InboxOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  get #file(): string {
    return path.join(this.#o.state, 'inbox.json');
  }

  /** Reads inbox.json; one that doesn't load is logged and the inbox starts empty (its sessions show `unknown`). */
  load(): void {
    const read = readFileBounded(this.#file, STORAGE_LIMITS.maxFileBytes);
    if (!read.ok) {
      if (read.reason !== 'missing') this.#o.log(`WARNING: inbox.json could not be read (${read.reason}); starting with an empty inbox`);
      return;
    }
    const loaded = loadInboxFile(read.text);
    if (!loaded.ok) {
      this.#o.log(`WARNING: inbox.json could not be loaded (${loaded.reason}); starting with an empty inbox`);
      return;
    }
    for (const item of loaded.value.items) this.#state(item.sessionId).items.push(item);
    for (const [id, lifecycle] of Object.entries(loaded.value.lifecycle)) this.#state(id).lifecycle = lifecycle;
  }

  #state(sessionId: string): SessionInboxState {
    let state = this.#sessions.get(sessionId);
    if (state === undefined) {
      state = { lifecycle: 'unknown', items: [] };
      this.#sessions.set(sessionId, state);
    }
    return state;
  }

  attention(sessionId: string): SessionAttention {
    const state = this.#sessions.get(sessionId);
    return state === undefined ? 'unknown' : deriveSessionAttention(state.items, state.lifecycle);
  }

  /** Whether any hook has reached this session since it was (re)started. */
  hasLifecycle(sessionId: string): boolean {
    return (this.#sessions.get(sessionId)?.lifecycle ?? 'unknown') !== 'unknown';
  }

  #all(): InboxItem[] {
    return [...this.#sessions.values()].flatMap((s) => s.items);
  }

  /** Open items blocked on a person, oldest first. */
  inbox(): InboxItem[] {
    return openInbox(this.#all());
  }

  /** Open review items (finished turns), oldest first. */
  review(): InboxItem[] {
    return readyForReview(this.#all());
  }

  apply(sessionId: string, signals: readonly AttentionSignal[]): void {
    if (signals.length > 0) this.#lastSignal.set(sessionId, ++this.#seq);
    for (const signal of signals) {
      const before = this.attention(sessionId);
      const result = applySignal(sessionId, this.#state(sessionId), signal, { now: this.#now(), newId: (kind) => makeId(kind, this.#now(), randomBytes(10)) });
      this.#commit(sessionId, result, before);
    }
  }

  /** A session was started again (launch or resume): nothing is known about it until its first hook. */
  restarted(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (state === undefined) return;
    const before = this.attention(sessionId);
    this.#commit(sessionId, restartSession(state, LOCAL_OWNER, this.#now()), before);
  }

  acknowledge(sessionId: string): void {
    const state = this.#sessions.get(sessionId);
    if (state === undefined) return;
    const before = this.attention(sessionId);
    this.#commit(sessionId, acknowledgeReview(state, LOCAL_OWNER, this.#now()), before);
  }

  resolve(itemId: string, request: ResolveRequest): InboxItem {
    const item = this.#change(itemId, (state) => resolveItem(state, itemId, request, LOCAL_OWNER, this.#now()), "the item can't be resolved");
    this.#resolvedSeq.set(itemId, ++this.#seq);
    // Only the latest few are kept: an undo is for the last seconds.
    if (this.#resolvedSeq.size > 64) this.#resolvedSeq.delete(this.#resolvedSeq.keys().next().value!);
    return item;
  }

  /** Snoozes an open inbox item, or ends its snooze (section 6.1). */
  snooze(itemId: string, request: SnoozeRequest): InboxItem {
    return this.#change(itemId, (state) => snoozeItem(state, itemId, request, this.#now()), "the item can't be snoozed");
  }

  /** Undoes a Dismiss or Review from the dashboard, within its undo window. */
  reopen(itemId: string): InboxItem {
    const resolved = this.#resolvedSeq.get(itemId);
    const sessionId = [...this.#sessions].find(([, s]) => s.items.some((i) => i.id === itemId))?.[0];
    // The agent reported anything since (the call ended, a new turn): the item is no longer what it was.
    if (sessionId !== undefined && resolved !== undefined && (this.#lastSignal.get(sessionId) ?? 0) > resolved) {
      throw new InboxError('moved_on', "can't undo: the agent has moved on");
    }
    if (sessionId !== undefined && resolved === undefined) throw new InboxError('undo_expired', "the item can't be reopened: undo expired");
    const item = this.#change(itemId, (state) => reopenItem(state, itemId, LOCAL_OWNER, this.#now()), "the item can't be reopened");
    this.#resolvedSeq.delete(itemId);
    return item;
  }

  #change<E extends ResolveError | SnoozeError | ReopenError>(
    itemId: string,
    transition: (state: SessionInboxState) => { ok: true; result: TransitionResult } | { ok: false; error: E },
    what: string,
  ): InboxItem {
    for (const [sessionId, state] of this.#sessions) {
      if (!state.items.some((i) => i.id === itemId)) continue;
      const before = this.attention(sessionId);
      const result = transition(state);
      if (!result.ok) throw new InboxError(result.error, `${what}: ${result.error.replace(/_/g, ' ')}`);
      this.#commit(sessionId, result.result, before);
      return result.result.updated[0]!;
    }
    throw new InboxError('not_found', `no inbox item ${itemId}`);
  }

  /** Close & remove: the session's items go with it. */
  removeSession(sessionId: string): void {
    if (!this.#sessions.delete(sessionId)) return;
    this.#persist();
  }

  #commit(sessionId: string, result: TransitionResult, before: SessionAttention): void {
    const previous = this.#sessions.get(sessionId);
    this.#sessions.set(sessionId, result.state);
    // Nothing changed (a tool call while already running, Claude Code's hooks report every one): no write, no event.
    if (previous !== undefined && previous.lifecycle === result.state.lifecycle && result.created.length === 0 && result.updated.length === 0 && result.removed.length === 0) return;
    for (const item of result.created) this.#o.events.publish('inbox.created', { item });
    for (const item of result.updated) this.#o.events.publish('inbox.updated', { item });
    const after = this.attention(sessionId);
    if (after !== before) this.#o.events.publish('attention.changed', { sessionId, attention: after });
    this.#persist();
  }

  #persist(): void {
    this.#dirty = true;
    this.#writing = this.#writing
      .then(async () => {
        if (!this.#dirty) return;
        this.#dirty = false;
        const lifecycle: InboxFile['lifecycle'] = {};
        for (const [id, state] of this.#sessions) lifecycle[id] = state.lifecycle;
        const fitted = fitInboxFile({ schemaVersion: 1, lifecycle, items: this.#all() });
        if (fitted.droppedOpen > 0) {
          this.#o.log(`WARNING: dropped ${fitted.droppedOpen} open inbox item(s) to keep inbox.json within its limit`);
          this.#o.events.publish('warning', { code: 'inbox_trimmed', droppedOpen: fitted.droppedOpen });
        }
        await writeFileAtomic(this.#file, serializeStoredFile(fitted.file), { ensureDir: true });
      })
      .catch((error: unknown) => this.#o.log(`could not save the inbox: ${error instanceof Error ? error.message : String(error)}`));
  }

  flush(): Promise<void> {
    return this.#writing;
  }
}
