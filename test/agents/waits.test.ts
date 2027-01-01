/**
 * Each agent's waits reach the inbox as section 6.1 says: the agent's own event (or, for Codex, its terminal
 * notification) makes an open item that needs the person, and the agent moving on resolves it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HookResult } from '../../src/agents/adapter.ts';
import { parseClaudeHook } from '../../src/agents/claude.ts';
import { parseCodexHook } from '../../src/agents/codex.ts';
import { parseOpencodeHook } from '../../src/agents/opencode.ts';
import { parsePiHook } from '../../src/agents/pi.ts';
import { makeId } from '../../src/protocol/ids.ts';
import { applySignal, deriveSessionAttention, isOpen, openInbox, type AttentionSignal, type SessionInboxState } from '../../src/protocol/inbox.ts';

const SID = 's_01JH0000000000000000000000';

function run(steps: (HookResult | AttentionSignal[])[]): SessionInboxState[] {
  let state: SessionInboxState = { lifecycle: 'idle', items: [] };
  let now = Date.parse('2027-01-01T12:00:00Z');
  let n = 0;
  const states: SessionInboxState[] = [];
  for (const step of steps) {
    for (const signal of Array.isArray(step) ? step : step.signals) {
      // Seconds apart, past the 2 s window in which a hook's item and a fallback are the same event.
      now += 5_000;
      state = applySignal(SID, state, signal, { now, newId: (kind) => makeId(kind, now, new Uint8Array(10).fill(++n)) }).state;
    }
    states.push(state);
  }
  return states;
}

const attention = (s: SessionInboxState) => deriveSessionAttention(s.items, s.lifecycle);

describe('agent waits in the inbox (section 6.1)', () => {
  it('Claude Code: a permission prompt needs you; the tool call ending resolves it', () => {
    const [, waiting, done] = run([
      parseClaudeHook('tool-start', { tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'ls' } }),
      [{ type: 'permission', title: 'Claude needs your permission to use Bash', agentRequestId: 'toolu_1' }],
      parseClaudeHook('tool-end', { tool_use_id: 'toolu_1' }),
    ]);
    assert.equal(attention(waiting!), 'needs-you');
    assert.deepEqual(openInbox(waiting!.items).map((i) => [i.kind, i.confidence]), [['permission', 'hook']]);
    assert.equal(attention(done!), 'running');
    assert.equal(done!.items[0]!.resolution?.outcome, 'superseded');
    // And idle after asking is a question.
    const [asked] = run([parseClaudeHook('idle', { message: 'Claude is waiting for your input' })]);
    assert.deepEqual(openInbox(asked!.items).map((i) => i.kind), ['question']);
  });

  it('OpenCode: a permission ask needs you; its reply resolves it by ID', () => {
    const [waiting, done] = run([
      parseOpencodeHook('permission', { permission: 'bash', patterns: ['git push'], id: 'per_1' }),
      parseOpencodeHook('permission-replied', { id: 'per_1' }),
    ]);
    assert.equal(attention(waiting!), 'needs-you');
    assert.deepEqual(openInbox(waiting!.items).map((i) => [i.kind, i.title, i.agentRequestId]), [['permission', 'OpenCode asks to use bash', 'per_1']]);
    assert.equal(done!.items.filter(isOpen).length, 0);
  });

  it('pi: a question needs you; its answer resolves it by ID', () => {
    const [waiting, done] = run([parsePiHook('question', { text: 'Which branch?', id: 'q1' }), parsePiHook('answered', { id: 'q1' })]);
    assert.equal(attention(waiting!), 'needs-you');
    assert.deepEqual(openInbox(waiting!.items).map((i) => [i.kind, i.agentRequestId]), [['question', 'q1']]);
    assert.equal(done!.items.filter(isOpen).length, 0);
  });

  it('Codex: an approval notification in its terminal needs you (fallback confidence); the finished turn resolves it', () => {
    // No hook reports Codex's waits: its OSC 9 notification becomes a fallback item (6.4, 6.7).
    const [waiting, done] = run([
      [{ type: 'fallback', title: 'Approval requested: git push origin main' }],
      parseCodexHook('turn-complete', { type: 'agent-turn-complete', 'thread-id': '0199a213-81c0-7800-8aa1-bbab2a035a53', 'last-assistant-message': 'Pushed.' }),
    ]);
    assert.equal(attention(waiting!), 'needs-you');
    assert.deepEqual(openInbox(waiting!.items).map((i) => [i.kind, i.confidence, i.risk]), [['question', 'fallback', 'unknown']]);
    assert.equal(attention(done!), 'review');
    assert.equal(openInbox(done!.items).length, 0);
  });
});
