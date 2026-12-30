import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  STORAGE_LIMITS,
  loadGroupsFile,
  loadInboxFile,
  loadSessionsFile,
  loadSettingsFile,
  sanitizeSessionRecord,
  serializeStoredFile,
} from '../../src/protocol/storage.ts';

const S1 = 's_01JH0000000000000000000001';
const S2 = 's_01JH0000000000000000000002';
const session = {
  id: S1,
  name: 'app · claude',
  kind: 'claude',
  cwd: '/home/u/app',
  bucketKey: 'git:/home/u/app/.git',
  status: 'exited',
  createdAt: '2026-12-30T10:00:00.000Z',
  conversationRef: { kind: 'claude', value: '0b1c2d3e-0000-4000-8000-000000000000' },
};

describe('envelope', () => {
  it('refuses oversized, malformed, polluted and future files', () => {
    assert.deepEqual(loadSessionsFile(' '.repeat(STORAGE_LIMITS.maxFileBytes + 1)), { ok: false, reason: 'too_large' });
    assert.deepEqual(loadSessionsFile('{'), { ok: false, reason: 'not_json' });
    assert.deepEqual(loadSessionsFile('[]'), { ok: false, reason: 'not_object' });
    assert.deepEqual(loadSessionsFile('{"sessions":[{"__proto__":{"x":1}}]}'), { ok: false, reason: 'forbidden_key' });
    assert.deepEqual(loadSessionsFile('{"schemaVersion":2,"sessions":[]}'), { ok: false, reason: 'future_schema' });
  });

  it('counts multi-byte characters against the limit', () => {
    const raw = `{"x":"${'é'.repeat(STORAGE_LIMITS.maxFileBytes / 2)}"}`;
    assert.equal(raw.length < STORAGE_LIMITS.maxFileBytes, true);
    assert.deepEqual(loadSettingsFile(raw), { ok: false, reason: 'too_large' });
  });
});

describe('sessions.json', () => {
  it('keeps valid records, drops invalid and duplicate ones', () => {
    const result = loadSessionsFile(JSON.stringify({
      schemaVersion: 1,
      sessions: [session, session, { ...session, id: S2, cwd: 'relative/path' }, { ...session, id: 'nope' }, 'x'],
    }));
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.value.sessions.length, 1);
    assert.equal(result.dropped, 4);
  });

  it('reads a running session back as lost until the host confirms it', () => {
    assert.equal(sanitizeSessionRecord({ ...session, status: 'running' })?.status, 'lost');
    assert.equal(sanitizeSessionRecord({ ...session, status: 'crashed' })?.status, 'crashed');
    assert.equal(sanitizeSessionRecord({ ...session, status: 'zombie' })?.status, 'lost');
  });

  it('drops unsafe optional fields', () => {
    const record = sanitizeSessionRecord({
      ...session,
      name: '\u001b]0;pwned\u0007',
      colour: 'chartreuse',
      groupId: 'g_x',
      conversationRef: { kind: 'claude', value: '--dangerously-skip-permissions' },
      hostTarget: { backend: 'tmux', socket: '/tmp/x' },
      exit: { code: 1.5, signal: 'SIGTERM; rm' },
      hookToken: 'secret',
    });
    assert.ok(record);
    assert.equal(record.name, ']0;pwned');
    for (const key of ['colour', 'groupId', 'conversationRef', 'hostTarget', 'exit', 'hookToken']) assert.ok(!(key in record), key);
  });

  it('accepts Windows and UNC cwd paths', () => {
    assert.ok(sanitizeSessionRecord({ ...session, cwd: 'C:\\work\\app' }));
    assert.ok(sanitizeSessionRecord({ ...session, cwd: '\\\\server\\share\\app' }));
  });

  it('round-trips through serializeStoredFile', () => {
    const first = loadSessionsFile(JSON.stringify({ schemaVersion: 1, sessions: [session] }));
    assert.ok(first.ok);
    if (!first.ok) return;
    const again = loadSessionsFile(serializeStoredFile(first.value));
    assert.deepEqual(again, { ok: true, value: first.value, dropped: 0 });
  });
});

describe('other files', () => {
  it('groups.json uses the group sanitiser', () => {
    const result = loadGroupsFile(JSON.stringify({ schemaVersion: 1, revision: 4, groups: [{ id: 'bad', name: 'x' }] }));
    assert.deepEqual(result, { ok: true, value: { schemaVersion: 1, revision: 4, groups: [], collapsedBuckets: [] }, dropped: 1 });
  });

  it('settings.json keeps only known valid keys', () => {
    assert.deepEqual(loadSettingsFile('{"schemaVersion":1,"bind":{"host":"0.0.0.0","port":5000},"auth":false}'), {
      ok: true,
      value: { schemaVersion: 1, bind: { port: 5000 } },
      dropped: 0,
    });
  });

  it('inbox.json keeps valid items and does not trust a persisted running state', () => {
    const item = { id: 'i_01JH0000000000000000000000', sessionId: S1, kind: 'question', title: 'q', risk: 'unknown', confidence: 'hook', createdAt: '2026-12-30T10:00:00.000Z', stale: false };
    const result = loadInboxFile(JSON.stringify({ schemaVersion: 1, lifecycle: { [S1]: 'running', [S2]: 'idle', bogus: 'idle' }, items: [item, item, { id: 'x' }] }));
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.value.items.length, 1);
    assert.equal(result.dropped, 2);
    assert.deepEqual(result.value.lifecycle, { [S1]: 'unknown', [S2]: 'idle' });
  });
});
