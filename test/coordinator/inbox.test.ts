import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { EventLog } from '../../src/coordinator/events.ts';
import { InboxError, InboxManager } from '../../src/coordinator/inbox.ts';
import type { SseEvent } from '../../src/protocol/events.ts';

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const S1 = 's_01JH0000000000000000000001';
const S2 = 's_01JH0000000000000000000002';

function manager(state: string, lines: string[] = []): { inbox: InboxManager; events: SseEvent[] } {
  const log = new EventLog('test');
  const events: SseEvent[] = [];
  log.subscribe((e) => events.push(e));
  const inbox = new InboxManager({ state, events: log, log: (l) => lines.push(l) });
  inbox.load();
  return { inbox, events };
}

describe('InboxManager', () => {
  it('applies signals, publishes inbox and attention events, and survives a restart (but not as running)', async () => {
    const state = temp('ah-inbox-');
    const { inbox, events } = manager(state);
    assert.equal(inbox.attention(S1), 'unknown');
    inbox.apply(S1, [{ type: 'session-started' }, { type: 'prompt-submitted' }]);
    assert.equal(inbox.attention(S1), 'running');
    inbox.apply(S1, [{ type: 'permission', title: 'Needs your permission' }]);
    assert.equal(inbox.attention(S1), 'needs-you');
    assert.deepEqual(events.map((e) => e.type), ['attention.changed', 'attention.changed', 'inbox.created', 'attention.changed']);
    inbox.apply(S2, [{ type: 'session-started' }, { type: 'prompt-submitted' }]);
    await inbox.flush();

    const again = manager(state).inbox;
    assert.equal(again.inbox().length, 1, 'the open item is still there');
    assert.equal(again.inbox()[0]!.title, 'Needs your permission');
    again.resolve(again.inbox()[0]!.id, { outcome: 'dismissed' });
    assert.equal(again.attention(S1), 'idle', 'it was waiting on the permission, not working');
    assert.equal(again.attention(S2), 'unknown', 'running is not trusted across a restart');
    assert.throws(() => again.resolve('i_01JH0000000000000000000000', { outcome: 'dismissed' }), (e: unknown) => e instanceof InboxError && e.code === 'not_found');
  });

  it('a session started again is unknown until its first hook; removing it drops its items', async () => {
    const state = temp('ah-inbox-');
    const { inbox } = manager(state);
    inbox.apply(S1, [{ type: 'session-started' }, { type: 'turn-finished', title: 'Done' }, { type: 'error', title: 'Boom' }, { type: 'permission', title: 'May I?' }]);
    assert.equal(inbox.attention(S1), 'needs-you');
    inbox.restarted(S1);
    assert.equal(inbox.hasLifecycle(S1), false);
    assert.equal(inbox.attention(S1), 'unknown', 'a new run starts afresh: not the old run\'s review, error or wait');
    assert.equal(inbox.review().length, 0, 'resuming accepts the finished turn');
    const kept = inbox.inbox();
    assert.deepEqual(kept.map((i) => [i.kind, i.title, i.earlierRun]), [['error', 'Boom', true]], 'the wait is superseded; the error stays, as the previous run\'s');
    inbox.restarted(S1);
    inbox.apply(S1, [{ type: 'session-started' }]);
    assert.equal(inbox.attention(S1), 'idle', 'an earlier run\'s error doesn\'t make the session Failed');
    inbox.resolve(kept[0]!.id, { outcome: 'dismissed' });
    assert.equal(inbox.inbox().length, 0, 'until the user dismisses it');
    inbox.removeSession(S1);
    assert.equal(inbox.review().length, 0);
    await inbox.flush();
    assert.deepEqual((JSON.parse(readFileSync(path.join(state, 'inbox.json'), 'utf8')) as { items: unknown[] }).items, []);
  });

  it('writes nothing for a signal that changes nothing (tool calls while running)', async () => {
    const state = temp('ah-inbox-');
    const { inbox, events } = manager(state);
    inbox.apply(S1, [{ type: 'session-started' }, { type: 'prompt-submitted' }]);
    await inbox.flush();
    const file = path.join(state, 'inbox.json');
    rmSync(file);
    const seen = events.length;
    for (let i = 0; i < 20; i++) inbox.apply(S1, [{ type: 'tool-started', agentRequestId: `t${i}` }, { type: 'tool-finished', agentRequestId: `t${i}` }]);
    await inbox.flush();
    assert.equal(existsSync(file), false, 'no write');
    assert.equal(events.length, seen, 'no event');
    inbox.apply(S1, [{ type: 'turn-finished' }]);
    await inbox.flush();
    assert.equal(existsSync(file), true, 'a change is written');
  });

  it('undo is refused once the agent has moved on since the Dismiss', () => {
    const { inbox } = manager(temp('ah-inbox-'));
    inbox.apply(S1, [{ type: 'session-started' }, { type: 'permission', title: 'Run it?', agentRequestId: 't1' }]);
    const id = inbox.inbox()[0]!.id;
    inbox.resolve(id, { outcome: 'dismissed' });
    inbox.reopen(id);
    assert.equal(inbox.attention(S1), 'needs-you', 'nothing happened meanwhile: undone');
    inbox.resolve(id, { outcome: 'dismissed' });
    inbox.apply(S1, [{ type: 'tool-finished', agentRequestId: 't1' }]); // the call's end, after the Dismiss
    assert.throws(() => inbox.reopen(id), (e: unknown) => e instanceof InboxError && e.code === 'moved_on');
    assert.equal(inbox.attention(S1), 'running');
  });

  it('a damaged inbox.json is reported and the inbox starts empty', () => {
    const state = temp('ah-inbox-');
    writeFileSync(path.join(state, 'inbox.json'), '{not json');
    const lines: string[] = [];
    const { inbox } = manager(state, lines);
    assert.equal(inbox.inbox().length, 0);
    assert.match(lines.join('\n'), /^WARNING: inbox\.json could not be loaded/m);
  });
});
