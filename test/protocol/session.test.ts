import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SESSION_VIEW_FIELDS, defaultSessionName, projectSessionView, statusUnknown, type SessionRecord } from '../../src/protocol/session.ts';

const record: SessionRecord = {
  id: 's_01JH0000000000000000000000',
  name: 'app · claude',
  kind: 'claude',
  cwd: '/home/u/app',
  bucketKey: 'git:/home/u/app/.git',
  status: 'exited',
  createdAt: '2026-12-30T10:00:00.000Z',
  hostTarget: { backend: 'pty', hostId: 'h_01JH0000000000000000000000', hostMajor: 1 },
  conversationRef: { kind: 'claude', value: '0b1c2d3e-0000-4000-8000-000000000000' },
  exit: { code: 0, signal: 'SIGTERM' },
};

describe('projectSessionView', () => {
  it('copies only allowlisted fields', () => {
    const view = projectSessionView(record, 'idle', 'auto:git:/home/u/app/.git');
    assert.deepEqual(Object.keys(view).sort(), [...SESSION_VIEW_FIELDS].sort());
    const json = JSON.stringify(view);
    assert.equal(view.exitSignal, 'SIGTERM', 'the signal is shown (section 4.3)');
    for (const secret of ['h_01JH', 'p1', '0b1c2d3e', 'bucketKey', 'hostTarget', 'conversationRef']) {
      assert.ok(!json.includes(secret), `view leaks ${secret}`);
    }
  });

  it('does not leak a field added to the record later', () => {
    const extended = { ...record, hookToken: 'secret-token', pid: 4242, pipePath: '\\\\.\\pipe\\x' } as SessionRecord;
    const json = JSON.stringify(projectSessionView(extended, 'idle', 'g'));
    assert.ok(!json.includes('secret-token') && !json.includes('4242') && !json.includes('pipe'));
  });

  it('is resumable only with a conversation reference and not while running', () => {
    assert.equal(projectSessionView(record, 'idle', 'g').resumable, true);
    assert.equal(projectSessionView({ ...record, status: 'running' }, 'idle', 'g').resumable, false);
    const noRef: SessionRecord = { ...record };
    delete noRef.conversationRef;
    assert.equal(projectSessionView(noRef, 'idle', 'g').resumable, false);
  });

  it('fills nulls for absent optional fields', () => {
    const view = projectSessionView({ ...record, exit: { signal: 'SIGKILL' } }, 'error', 'g');
    assert.equal(view.colour, null);
    assert.equal(view.exitCode, null);
    assert.equal(view.recreatedFromId, null);
  });
});

describe('statusUnknown', () => {
  it('silent hooks make the status unknown, unless an open item says what the session needs', () => {
    for (const attention of ['running', 'idle', 'unknown'] as const) assert.equal(statusUnknown({ hooksSilent: true, attention }), true, attention);
    for (const attention of ['needs-you', 'review', 'error'] as const) assert.equal(statusUnknown({ hooksSilent: true, attention }), false, attention);
    assert.equal(statusUnknown({ hooksSilent: false, attention: 'idle' }), false);
  });
});

describe('defaultSessionName', () => {
  it('uses the last path segment', () => {
    assert.equal(defaultSessionName('/home/u/app/', 'codex'), 'app · codex');
    assert.equal(defaultSessionName('C:\\work\\api', 'pi'), 'api · pi');
    assert.ok(defaultSessionName(`/${'x'.repeat(200)}`, 'opencode').length <= 80);
  });
});
