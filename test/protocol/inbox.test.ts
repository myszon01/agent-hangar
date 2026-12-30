import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INBOX_LIMITS,
  acknowledgeReview,
  applySignal,
  deriveSessionAttention,
  openInbox,
  parseResolveRequest,
  pruneResolved,
  readyForReview,
  resolveItem,
  sanitizeInboxItem,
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
    assert.equal(updated[0]!.resolution?.outcome, 'accepted');
    assert.equal(updated[0]!.resolution?.resolvedBy.via, 'desktop');
    assert.equal(deriveSessionAttention(state.items, state.lifecycle), 'idle');
  });

  it('parseResolveRequest accepts only v0.1 outcomes, exactly', () => {
    assert.deepEqual(parseResolveRequest({ outcome: 'dismissed' }), { outcome: 'dismissed' });
    assert.deepEqual(parseResolveRequest({ outcome: 'accepted' }), { outcome: 'accepted' });
    for (const bad of [{ outcome: 'allowed' }, { outcome: 'denied' }, { outcome: 'dismissed', by: 'x' }, {}, null, 'dismissed']) {
      assert.equal(parseResolveRequest(bad), undefined);
    }
  });

  it('resolveItem refuses accepting a permission and resolving twice', () => {
    const h = harness();
    const id = h.apply({ type: 'permission', title: 'p' }).created[0]!.id;
    assert.deepEqual(resolveItem(h.state, id, { outcome: 'accepted' }, 'local-owner', h.now), { ok: false, error: 'outcome_not_allowed' });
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
