import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INBOX_LIMITS,
  LOCAL_OWNER,
  acknowledgeReview,
  applySignal,
  deriveSessionAttention,
  displayPath,
  previewText,
  isSnoozed,
  needsYou,
  needsYouText,
  openInbox,
  parseResolveRequest,
  parseSnoozeRequest,
  pruneResolved,
  readyForReview,
  reopenItem,
  resolveItem,
  sanitizeInboxItem,
  snoozeItem,
  type AttentionSignal,
  type SessionInboxState,
  type TransitionContext,
} from '../../src/protocol/inbox.ts';
import { makeId } from '../../src/protocol/ids.ts';

const SID = 's_01JH0000000000000000000000';
const T0 = Date.parse('2026-12-30T10:00:00.000Z');

function harness() {
  let counter = 0;
  let now = T0;
  let state: SessionInboxState = { lifecycle: 'unknown', items: [] };
  const ctx = (): TransitionContext => ({
    now,
    newId: (kind) => makeId(kind, now, new Uint8Array(10).fill(++counter)),
  });
  return {
    get state() {
      return state;
    },
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
    apply(signal: AttentionSignal) {
      const result = applySignal(SID, state, signal, ctx());
      state = result.state;
      return result;
    },
    set(next: SessionInboxState) {
      state = next;
    },
  };
}

describe('applySignal', () => {
  it('creates a permission item that needs you, classified by the risk classifier', () => {
    const h = harness();
    const { created } = h.apply({ type: 'permission', title: 'Run git push -f?', agentRequestId: 'toolu_1', request: { tool: 'Bash', command: 'git push -f' } });
    assert.equal(created.length, 1);
    assert.equal(created[0]!.kind, 'permission');
    assert.equal(created[0]!.risk, 'destructive');
    assert.equal(created[0]!.confidence, 'hook');
    assert.equal(created[0]!.createdAt, '2026-12-30T10:00:00.000Z');
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'needs-you');
  });

  it('a dismissed permission leaves the session idle, not running (it was waiting)', () => {
    const h = harness();
    h.apply({ type: 'prompt-submitted' });
    const { created } = h.apply({ type: 'permission', title: 'p' });
    const dismissed = resolveItem(h.state, created[0]!.id, { outcome: 'dismissed' }, 'local-owner', Date.parse('2026-12-30T10:00:01.000Z'));
    assert.ok(dismissed.ok);
    if (dismissed.ok) assert.equal(deriveSessionAttention(dismissed.result.state.items, dismissed.result.state.lifecycle), 'idle');
  });

  it('labels display-only events unknown', () => {
    const h = harness();
    const { created } = h.apply({ type: 'permission', title: 'Claude needs your permission to use Bash' });
    assert.equal(created[0]!.risk, 'unknown');
  });

  it('supersedes waiting items when the agent moves on', () => {
    const h = harness();
    h.apply({ type: 'permission', title: 'p', agentRequestId: 'toolu_1' });
    h.advance(1000);
    const { updated } = h.apply({ type: 'tool-finished', agentRequestId: 'toolu_1' });
    assert.equal(updated.length, 1);
    assert.deepEqual(updated[0]!.resolution, { outcome: 'superseded', resolvedBy: { principal: 'local-owner', via: 'terminal' }, at: '2026-12-30T10:00:01.000Z' });
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'running');
  });

  it('marks items stale instead of guessing when a tool event can’t be matched', () => {
    const h = harness();
    h.apply({ type: 'permission', title: 'p' });
    const first = h.apply({ type: 'tool-started' });
    assert.equal(first.updated[0]!.stale, true);
    assert.equal(first.updated[0]!.resolution, undefined);
    assert.equal(h.apply({ type: 'tool-started' }).updated.length, 0, 'already stale: no new update event');
    // A different request ID with both sides known leaves the item alone.
    h.apply({ type: 'permission', title: 'q', agentRequestId: 'toolu_2' });
    assert.equal(h.apply({ type: 'tool-finished', agentRequestId: 'toolu_3' }).updated.length, 0);
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'needs-you');
  });

  it('turns a finished turn into one Ready-for-review item and supersedes waiting ones', () => {
    const h = harness();
    h.apply({ type: 'prompt-submitted' });
    h.apply({ type: 'permission', title: 'p' });
    const done = h.apply({ type: 'turn-finished', text: 'All tests pass.' });
    assert.equal(done.created[0]!.kind, 'review');
    assert.equal(done.created[0]!.detail?.text, 'All tests pass.');
    assert.equal(done.updated[0]!.resolution?.outcome, 'superseded');
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'review');
    h.apply({ type: 'turn-finished' });
    assert.equal(readyForReview(h.state.items).length, 1, 'a newer turn replaces the older review item');
    assert.equal(openInbox(h.state.items).length, 0, 'review items are not in the inbox');
  });

  it('a new prompt accepts the open review via the terminal', () => {
    const h = harness();
    h.apply({ type: 'turn-finished' });
    const { updated } = h.apply({ type: 'prompt-submitted' });
    assert.equal(updated[0]!.resolution?.resolvedBy.via, 'terminal');
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'running');
  });

  it('fallback items are unknown risk and are superseded by a hook item within 2 s', () => {
    const h = harness();
    const fb = h.apply({ type: 'fallback', title: 'Bell' }).created[0]!;
    assert.equal(fb.confidence, 'fallback');
    assert.equal(fb.risk, 'unknown');
    h.advance(1500);
    const result = h.apply({ type: 'permission', title: 'p', request: { command: 'ls' } });
    assert.equal(result.updated[0]!.id, fb.id);
    assert.equal(result.updated[0]!.resolution?.outcome, 'superseded');
    assert.equal(openInbox(h.state.items).length, 1);
  });

  it('one open fallback item per session: a bell adds nothing to it, a notification replaces it', () => {
    const h = harness();
    const first = h.apply({ type: 'fallback', title: 'The agent rang the terminal bell', bare: true }).created[0]!;
    h.advance(10_000);
    assert.equal(h.apply({ type: 'fallback', title: 'The agent rang the terminal bell', bare: true }).created.length, 0, 'another bell says nothing new');
    const replaced = h.apply({ type: 'fallback', title: 'Approval requested: npm test' });
    assert.deepEqual(replaced.updated.map((i) => [i.id, i.resolution?.outcome]), [[first.id, 'superseded']]);
    assert.equal(replaced.created[0]!.title, 'Approval requested: npm test');
    assert.deepEqual(openInbox(h.state.items).map((i) => i.title), ['Approval requested: npm test']);
    h.apply({ type: 'turn-finished' });
    assert.equal(openInbox(h.state.items).length, 0, 'a finished turn ends the wait it signalled');
  });

  it('keeps an older fallback item', () => {
    const h = harness();
    h.apply({ type: 'fallback', title: 'Bell' });
    h.advance(INBOX_LIMITS.fallbackSupersedeMs + 1);
    assert.equal(h.apply({ type: 'permission', title: 'p' }).updated.length, 0);
    assert.equal(openInbox(h.state.items).length, 2);
  });

  it('errors set the lifecycle and add an error item', () => {
    const h = harness();
    h.apply({ type: 'error', title: 'API overloaded' });
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'error');
  });

  it('bounds and cleans untrusted fields', () => {
    const h = harness();
    const item = h.apply({
      type: 'question',
      title: `\u001b[2J${'x'.repeat(500)}`,
      agentRequestId: 'bad id with spaces',
      detail: { command: 'ls\u0007', text: 'a\nb\u0000' },
    }).created[0]!;
    assert.equal(item.title.length, INBOX_LIMITS.maxTitleChars);
    assert.ok(!item.title.includes('\u001b'));
    assert.equal(item.agentRequestId, undefined);
    assert.deepEqual(item.detail, { command: 'ls', text: 'a\nb' });
    assert.equal(h.apply({ type: 'question', title: '\u0000' }).created[0]!.title, 'Waiting for input');
  });

  it('caps open items per session so forged events can’t grow memory', () => {
    const h = harness();
    for (let i = 0; i < INBOX_LIMITS.maxOpenPerSession + 10; i++) h.apply({ type: 'question', title: `q${i}` });
    assert.equal(h.state.items.length, INBOX_LIMITS.maxOpenPerSession);
  });

  it('does not mutate the input state', () => {
    const h = harness();
    h.apply({ type: 'permission', title: 'p' });
    const before = h.state;
    const snapshot = JSON.stringify(before);
    applySignal(SID, before, { type: 'turn-finished' }, { now: T0 + 10, newId: () => 'i_01JH0000000000000000000009' });
    assert.equal(JSON.stringify(before), snapshot);
  });
});

describe('review fixes (PR #2)', () => {
  it('bounds resolved items under a permission → prompt flood, in linear time', () => {
    const h = harness();
    const started = performance.now();
    for (let i = 0; i < 20_000; i++) {
      h.apply({ type: 'permission', title: `p${i}`, detail: { text: 'x'.repeat(4000) } });
      h.apply({ type: 'prompt-submitted' });
    }
    const elapsed = performance.now() - started;
    assert.ok(h.state.items.length <= INBOX_LIMITS.maxResolvedPerSession + INBOX_LIMITS.maxOpenPerSession);
    assert.equal(h.state.items.filter((i) => i.resolution !== undefined).length, INBOX_LIMITS.maxResolvedPerSession);
    assert.ok(h.state.items.every((i) => (i.detail?.text?.length ?? 0) <= INBOX_LIMITS.maxResolvedDetailChars));
    assert.ok(JSON.stringify(h.state).length < 1024 * 1024, 'one session stays well under the file limit');
    assert.ok(elapsed < 20_000, `took ${Math.round(elapsed)} ms`);
  });

  it('reports items dropped by retention', () => {
    const h = harness();
    for (let i = 0; i < INBOX_LIMITS.maxResolvedPerSession; i++) {
      h.apply({ type: 'question', title: `q${i}` });
      h.apply({ type: 'prompt-submitted' });
      h.advance(1);
    }
    h.apply({ type: 'question', title: 'one more' });
    const result = h.apply({ type: 'prompt-submitted' }); // the 201st resolved item
    assert.equal(result.removed.length, 1);
    assert.ok(!result.updated.some((u) => u.id === result.removed[0]));
    assert.ok(!h.state.items.some((i) => i.id === result.removed[0]));
  });

  it('refuses a second open item with the same agent request ID', () => {
    const h = harness();
    const first = h.apply({ type: 'permission', title: 'real', agentRequestId: 'tu_1' }).created[0]!;
    assert.equal(h.apply({ type: 'permission', title: 'forged', agentRequestId: 'tu_1' }).created.length, 0);
    assert.deepEqual(openInbox(h.state.items).map((i) => i.id), [first.id]);
    h.apply({ type: 'tool-finished', agentRequestId: 'tu_1' });
    assert.equal(h.apply({ type: 'permission', title: 'again', agentRequestId: 'tu_1' }).created.length, 1, 'allowed once the first is resolved');
  });

  it('suppresses a fallback item within 2 s after a hook item', () => {
    const h = harness();
    h.apply({ type: 'permission', title: 'p', agentRequestId: 'tu_1' });
    h.advance(100);
    assert.equal(h.apply({ type: 'fallback', title: 'Bell' }).created.length, 0);
    h.apply({ type: 'tool-finished', agentRequestId: 'tu_1' });
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'running');
    h.advance(INBOX_LIMITS.fallbackSupersedeMs + 1);
    assert.equal(h.apply({ type: 'fallback', title: 'Bell' }).created.length, 1, 'a later bell is a new event');
  });

  it('a fallback adds nothing while a hook\'s wait is open, however long after', () => {
    const h = harness();
    h.apply({ type: 'permission', title: 'p', agentRequestId: 'tu_1' });
    h.advance(60_000);
    assert.equal(h.apply({ type: 'fallback', title: 'The agent rang the terminal bell', bare: true }).created.length, 0);
    h.apply({ type: 'tool-finished', agentRequestId: 'tu_1' });
    h.advance(INBOX_LIMITS.fallbackSupersedeMs + 1);
    assert.equal(h.apply({ type: 'fallback', title: 'Bell', bare: true }).created.length, 1, 'once it is answered, a bell counts');
  });

  it('only a hook\'s wait suppresses a fallback item; a review just before it does not', () => {
    const h = harness();
    h.apply({ type: 'turn-finished' });
    h.advance(500);
    const created = h.apply({ type: 'fallback', title: 'Approval requested: npm test' }).created;
    assert.deepEqual(created.map((i) => [i.kind, i.confidence]), [['question', 'fallback']], 'a stop, then an approval request');
  });

  it('a new prompt resolves the review as accepted, the waiting items as superseded', () => {
    const h = harness();
    h.apply({ type: 'turn-finished' });
    h.apply({ type: 'question', title: 'q' });
    const { updated } = h.apply({ type: 'prompt-submitted' });
    const byKind = Object.fromEntries(updated.map((u) => [u.kind, u.resolution?.outcome]));
    assert.deepEqual(byKind, { review: 'acknowledged', question: 'superseded' });
  });

  it('marks a detail cut to the length limit as truncated', () => {
    const h = harness();
    const long = h.apply({ type: 'permission', title: 'p', detail: { command: 'x'.repeat(INBOX_LIMITS.maxDetailChars + 10) } }).created[0]!;
    assert.equal(long.detail?.truncated, true);
    assert.equal(long.detail?.command?.length, INBOX_LIMITS.maxDetailChars);
    const short = h.apply({ type: 'question', title: 'q', detail: { text: 'fine' } }).created[0]!;
    assert.equal(short.detail?.truncated, undefined);
  });

  it('resolveItem refuses reserved kinds and expired items', () => {
    const base = { sessionId: SID, title: 't', risk: 'unknown' as const, confidence: 'hook' as const, createdAt: '2026-12-30T10:00:00.000Z', stale: false };
    const state: SessionInboxState = {
      lifecycle: 'idle',
      items: [
        { ...base, id: 'i_01JH0000000000000000000001', kind: 'decide' },
        { ...base, id: 'i_01JH0000000000000000000002', kind: 'question', expiresAt: '2026-12-30T10:00:05.000Z' },
      ],
    };
    assert.deepEqual(resolveItem(state, 'i_01JH0000000000000000000001', { outcome: 'dismissed' }, 'local-owner', T0), { ok: false, error: 'outcome_not_allowed' });
    assert.deepEqual(resolveItem(state, 'i_01JH0000000000000000000002', { outcome: 'dismissed' }, 'local-owner', T0 + 10_000), { ok: false, error: 'expired' });
    assert.ok(resolveItem(state, 'i_01JH0000000000000000000002', { outcome: 'dismissed' }, 'local-owner', T0 + 1_000).ok);
  });
});

describe('deriveSessionAttention', () => {
  it('falls back to the lifecycle state', () => {
    assert.equal(deriveSessionAttention([], 'unknown'), 'unknown');
    assert.equal(deriveSessionAttention([], 'idle'), 'idle');
    assert.equal(deriveSessionAttention([], 'error'), 'error');
  });
});

describe('dashboard resolution', () => {
  it('acknowledging accepts review items for the desktop principal', () => {
    const h = harness();
    h.apply({ type: 'turn-finished' });
    const { updated, state } = acknowledgeReview(h.state, 'local-owner', h.now);
    assert.equal(updated[0]!.resolution?.outcome, 'acknowledged');
    assert.equal(updated[0]!.resolution?.resolvedBy.via, 'desktop');
    assert.equal(deriveSessionAttention(state.items, state.lifecycle), 'idle');
  });

  it('parseResolveRequest accepts only v0.1 outcomes, exactly', () => {
    assert.deepEqual(parseResolveRequest({ outcome: 'dismissed' }), { outcome: 'dismissed' });
    assert.deepEqual(parseResolveRequest({ outcome: 'acknowledged' }), { outcome: 'acknowledged' });
    for (const bad of [{ outcome: 'allowed' }, { outcome: 'denied' }, { outcome: 'dismissed', by: 'x' }, {}, null, 'dismissed']) {
      assert.equal(parseResolveRequest(bad), undefined);
    }
  });

  it('resolveItem refuses accepting a permission and resolving twice', () => {
    const h = harness();
    const id = h.apply({ type: 'permission', title: 'p' }).created[0]!.id;
    assert.deepEqual(resolveItem(h.state, id, { outcome: 'acknowledged' }, 'local-owner', h.now), { ok: false, error: 'outcome_not_allowed' });
    const done = resolveItem(h.state, id, { outcome: 'dismissed' }, 'local-owner', h.now);
    assert.ok(done.ok);
    if (!done.ok) return;
    assert.deepEqual(resolveItem(done.result.state, id, { outcome: 'dismissed' }, 'local-owner', h.now), { ok: false, error: 'already_resolved' });
    assert.deepEqual(resolveItem(h.state, 'i_nope', { outcome: 'dismissed' }, 'local-owner', h.now), { ok: false, error: 'not_found' });
  });

  it('prunes items resolved more than seven days ago and keeps open ones', () => {
    const h = harness();
    h.apply({ type: 'question', title: 'open' });
    h.apply({ type: 'turn-finished' }); // supersedes the question
    h.apply({ type: 'question', title: 'still open' });
    const later = h.now + INBOX_LIMITS.retainResolvedMs + 1;
    const kept = pruneResolved(h.state.items, later);
    assert.deepEqual(kept.map((i) => i.title), ['Turn finished', 'still open']);
  });

  it('lists the inbox oldest first', () => {
    const h = harness();
    h.apply({ type: 'question', title: 'first' });
    h.advance(10);
    h.apply({ type: 'permission', title: 'second' });
    assert.deepEqual(openInbox([...h.state.items].reverse()).map((i) => i.title), ['first', 'second']);
  });
});

describe('sanitizeInboxItem', () => {
  const valid = {
    id: 'i_01JH0000000000000000000000',
    sessionId: SID,
    kind: 'permission',
    title: 'p',
    risk: 'read-only',
    confidence: 'hook',
    createdAt: '2026-12-30T10:00:00.000Z',
    stale: false,
    extra: 'dropped',
  };

  it('keeps valid fields and drops unknown keys', () => {
    const item = sanitizeInboxItem(valid);
    assert.ok(item);
    assert.ok(!('extra' in item));
    assert.equal(item.risk, 'read-only');
  });

  it('defaults wrong types to the safe value', () => {
    const item = sanitizeInboxItem({ ...valid, risk: 'safe', confidence: 'certain', stale: 'yes' });
    assert.equal(item?.risk, 'unknown');
    assert.equal(item?.confidence, 'fallback');
    assert.equal(item?.stale, false);
  });

  it('drops items with bad identities or resolutions', () => {
    assert.equal(sanitizeInboxItem({ ...valid, id: 'x' }), undefined);
    assert.equal(sanitizeInboxItem({ ...valid, kind: 'shell' }), undefined);
    assert.equal(sanitizeInboxItem({ ...valid, createdAt: 'yesterday' }), undefined);
    assert.equal(sanitizeInboxItem({ ...valid, resolution: { outcome: 'allowed', at: 'x', resolvedBy: {} } }), undefined);
    const resolved = sanitizeInboxItem({ ...valid, resolution: { outcome: 'dismissed', at: valid.createdAt, resolvedBy: { principal: 'local-owner', via: 'desktop' } } });
    assert.equal(resolved?.resolution?.outcome, 'dismissed');
  });
});

describe('snooze (section 6.1)', () => {
  it('parses only a whole number of minutes in range, nextTurn or off', () => {
    assert.deepEqual(parseSnoozeRequest({ minutes: 15 }), { minutes: 15 });
    assert.deepEqual(parseSnoozeRequest({ nextTurn: true }), { nextTurn: true });
    assert.deepEqual(parseSnoozeRequest({ off: true }), { off: true });
    for (const bad of [{}, { minutes: 0 }, { minutes: 1.5 }, { minutes: INBOX_LIMITS.maxSnoozeMinutes + 1 }, { minutes: '15' }, { nextTurn: false }, { minutes: 15, off: true }, null]) {
      assert.equal(parseSnoozeRequest(bad), undefined, JSON.stringify(bad));
    }
  });

  it('hides a wait from the count until its time, keeps the session Needs you, and ends', () => {
    const h = harness();
    const item = h.apply({ type: 'permission', title: 'Run it?' }).created[0]!;
    const sessions = [{ id: SID, hidden: true }];
    assert.deepEqual(needsYou(sessions, h.state.items, h.now), { count: 1, hidden: 1, snoozed: 0 });
    assert.equal(needsYouText({ count: 1, hidden: 1 }), '1 needs you (1 hidden)');
    const snoozed = snoozeItem(h.state, item.id, { minutes: 15 }, h.now);
    assert.ok(snoozed.ok);
    if (!snoozed.ok) return;
    h.set(snoozed.result.state);
    assert.deepEqual(needsYou(sessions, h.state.items, h.now), { count: 0, hidden: 0, snoozed: 1 });
    assert.equal(deriveSessionAttention(h.state.items, h.state.lifecycle), 'needs-you', 'the agent still waits');
    assert.equal(isSnoozed(h.state.items[0]!, h.now + 15 * 60_000 - 1), true);
    assert.equal(isSnoozed(h.state.items[0]!, h.now + 15 * 60_000), false, 'it ends at its time');
    // Off ends it at once; a review item or a resolved one can't be snoozed.
    const off = snoozeItem(h.state, item.id, { off: true }, h.now);
    assert.ok(off.ok && off.result.state.items[0]!.snooze === undefined);
  });

  it('"until the next turn" ends when a turn starts or ends, and survives a reload', () => {
    const h = harness();
    const error = h.apply({ type: 'error', title: 'Rate limited' }).created[0]!;
    const snoozed = snoozeItem(h.state, error.id, { nextTurn: true }, h.now);
    assert.ok(snoozed.ok);
    if (!snoozed.ok) return;
    h.set(snoozed.result.state);
    assert.deepEqual(sanitizeInboxItem(JSON.parse(JSON.stringify(h.state.items[0])))?.snooze, { nextTurn: true });
    h.advance(10_000);
    h.apply({ type: 'tool-started' });
    assert.equal(isSnoozed(h.state.items[0]!, h.now), true, 'a tool call is not a new turn');
    h.apply({ type: 'prompt-submitted' });
    assert.equal(h.state.items[0]!.snooze, undefined);
    assert.equal(openInbox(h.state.items).length, 1, 'still open: it shows again');
    const review = h.apply({ type: 'turn-finished' }).created[0]!;
    assert.deepEqual(snoozeItem(h.state, review.id, { minutes: 5 }, h.now), { ok: false, error: 'not_snoozable' });
  });
});

describe('reopen (the undo toast)', () => {
  it('undoes a Dismiss or Review from the dashboard within the window only', () => {
    const h = harness();
    const item = h.apply({ type: 'permission', title: 'Run it?' }).created[0]!;
    const dismissed = resolveItem(h.state, item.id, { outcome: 'dismissed' }, LOCAL_OWNER, h.now);
    assert.ok(dismissed.ok);
    if (!dismissed.ok) return;
    h.set(dismissed.result.state);
    assert.deepEqual(reopenItem(h.state, item.id, 'someone-else', h.now), { ok: false, error: 'not_undoable' });
    assert.deepEqual(reopenItem(h.state, item.id, LOCAL_OWNER, h.now + INBOX_LIMITS.undoMs + 1), { ok: false, error: 'undo_expired' });
    const reopened = reopenItem(h.state, item.id, LOCAL_OWNER, h.now + INBOX_LIMITS.undoMs);
    assert.ok(reopened.ok);
    if (!reopened.ok) return;
    assert.equal(reopened.result.updated[0]!.resolution, undefined);
    assert.equal(deriveSessionAttention(reopened.result.state.items, reopened.result.state.lifecycle), 'needs-you');
    assert.deepEqual(reopenItem(reopened.result.state, item.id, LOCAL_OWNER, h.now), { ok: false, error: 'not_resolved' });
  });

  it('never undoes what the agent or the terminal resolved, nor a review a newer turn replaced', () => {
    const h = harness();
    const wait = h.apply({ type: 'permission', title: 'Run it?' }).created[0]!;
    h.apply({ type: 'prompt-submitted' }); // superseded via the terminal
    assert.deepEqual(reopenItem(h.state, wait.id, LOCAL_OWNER, h.now), { ok: false, error: 'not_undoable' });
    const first = h.apply({ type: 'turn-finished' }).created[0]!;
    const reviewed = resolveItem(h.state, first.id, { outcome: 'acknowledged' }, LOCAL_OWNER, h.now);
    assert.ok(reviewed.ok);
    if (!reviewed.ok) return;
    h.set(reviewed.result.state);
    h.advance(1000);
    h.apply({ type: 'turn-finished' });
    assert.deepEqual(reopenItem(h.state, first.id, LOCAL_OWNER, h.now), { ok: false, error: 'replaced' });
  });
});

describe('displayPath (a preview\'s file)', () => {
  it('is relative inside the folder, as reported outside it', () => {
    assert.equal(displayPath('/work/repo/src/a.ts', '/work/repo'), 'src/a.ts');
    assert.equal(displayPath('/work/repo/src/a.ts', '/work/repo/'), 'src/a.ts');
    assert.equal(displayPath('/work/repo2/a.ts', '/work/repo'), '/work/repo2/a.ts');
    assert.equal(displayPath('/etc/passwd', '/work/repo'), '/etc/passwd');
    assert.equal(displayPath('/work/repo/../x', '/work/repo'), '/work/repo/../x');
    assert.equal(displayPath('C:\\Work\\repo\\a.ts', 'c:\\work\\repo'), 'a.ts');
    assert.equal(displayPath('a.ts', '/work/repo'), 'a.ts');
    assert.equal(displayPath('/work/repo/a.ts', undefined), '/work/repo/a.ts');
  });
});

describe('previewText (a long command)', () => {
  it('shows at most 2,000 characters or 20 lines, and counts the rest', () => {
    assert.deepEqual(previewText('ls -la'), { text: 'ls -la', more: 0 });
    const long = 'x'.repeat(20_000);
    assert.deepEqual(previewText(long), { text: 'x'.repeat(2000), more: 18_000 });
    // Counted from the whole command, not the stored (cut) copy.
    assert.deepEqual(previewText('x'.repeat(4096), 20_000), { text: 'x'.repeat(2000), more: 18_000 });
    const lines = Array.from({ length: 30 }, (_, i) => `echo ${i}`).join('\n');
    const shown = previewText(lines);
    assert.equal(shown.text.split('\n').length, 20);
    assert.equal(shown.more, lines.length - shown.text.length);
  });
});
