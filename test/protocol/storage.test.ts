import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  STORAGE_LIMITS,
  fitInboxFile,
  fitSessionRecords,
  inboxFileBytes,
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

  it('requires an integer schemaVersion, except in hand-written settings', () => {
    assert.deepEqual(loadSessionsFile('{"sessions":[]}'), { ok: false, reason: 'bad_schema' });
    assert.deepEqual(loadSessionsFile('{"schemaVersion":"1","sessions":[]}'), { ok: false, reason: 'bad_schema' });
    assert.deepEqual(loadGroupsFile('{"schemaVersion":0}'), { ok: false, reason: 'bad_schema' });
    assert.deepEqual(loadInboxFile('{"schemaVersion":1.5,"items":[]}'), { ok: false, reason: 'bad_schema' });
    assert.deepEqual(loadSettingsFile('{"maxSessions":10}'), { ok: true, value: { schemaVersion: 1, maxSessions: 10 }, dropped: 0 });
    assert.deepEqual(loadSettingsFile('{"schemaVersion":"x"}'), { ok: false, reason: 'bad_schema' });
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

  it('keeps a session\'s packs as data (name, version, source, content hash), and drops a list with anything off', () => {
    const hash = 'a'.repeat(64);
    const core = { name: 'crew-core', version: '0.1.0', source: { kind: 'npm', package: '@myszon01/crew-core', version: '0.1.0', integrity: '' }, contentHash: hash };
    const java = { name: 'crew-java', version: '0.1.0', source: { kind: 'development', folder: '/home/me/hangar-crew/packs/crew-java' }, contentHash: hash };
    assert.deepEqual(sanitizeSessionRecord({ ...session, packs: [core, java] })?.packs, [core, java]);
    for (const packs of [
      ['crew-core'],
      [{ ...core, name: '../x' }],
      [{ ...core, contentHash: 'xyz' }],
      [{ ...core, version: '^0.1.0' }],
      [{ ...core, source: { kind: 'git', url: 'x' } }],
      [{ ...core, source: { ...core.source, package: 'crew-core' } }],
      [core, core],
      'crew-core',
      [],
      Array.from({ length: 17 }, (_, i) => ({ ...core, name: `p${i}` })),
    ]) {
      assert.equal(sanitizeSessionRecord({ ...session, packs })?.packs, undefined, JSON.stringify(packs).slice(0, 80));
    }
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

  it('keeps a valid spend cap and the hidden flag; drops a malformed cap', () => {
    const kept = sanitizeSessionRecord({ ...session, hidden: true, spendCap: { microUsd: 2_500_000, basisMicroUsd: 1_020_000, reached: true } });
    assert.deepEqual(kept?.spendCap, { microUsd: 2_500_000, basisMicroUsd: 1_020_000, reached: true });
    assert.equal(kept?.hidden, true);
    for (const spendCap of [{ microUsd: 0, basisMicroUsd: 0 }, { microUsd: 1.5, basisMicroUsd: 0 }, { microUsd: 100, basisMicroUsd: -1 }, { microUsd: 100 }, 'lots']) {
      assert.equal(sanitizeSessionRecord({ ...session, spendCap })?.spendCap, undefined, JSON.stringify(spendCap));
    }
    assert.equal(sanitizeSessionRecord({ ...session, hidden: 'yes' })?.hidden, undefined);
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

describe('fitSessionRecords', () => {
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  const rec = (i: number, extra: Record<string, unknown> = {}) => sanitizeSessionRecord({ ...session, id: `s_01JH${String(i).padStart(22, '0')}`, createdAt: at(i), ...extra })!;

  it('keeps records that fit as they are', () => {
    const records = [rec(1), rec(2)];
    assert.deepEqual(fitSessionRecords(records), { kept: records, evicted: [], over: { count: false, bytes: false } });
  });

  it('forgets the oldest ended sessions first, by count', () => {
    const records = [rec(5), rec(1), rec(3), rec(2), rec(4)];
    const { kept, evicted } = fitSessionRecords(records, { maxCount: 3, maxBytes: 1e9 });
    assert.deepEqual(evicted.map((r) => r.createdAt), [at(1), at(2)]);
    assert.deepEqual(kept.map((r) => r.createdAt), [at(5), at(3), at(4)], 'file order is kept');
  });

  it('never forgets a running, starting or reconnectable session, even over the limits', () => {
    const target = { backend: 'pty', hostId: 'h_01JH0000000000000000000000', hostMajor: 1 };
    const live = [rec(1, { status: 'running', hostTarget: target }), { ...rec(2), status: 'starting' as const }, { ...rec(3, { hostTarget: target }), status: 'running' as const }];
    const lostForGood = { ...rec(4), status: 'lost' as const };
    const crashed = { ...rec(5), status: 'crashed' as const };
    const { kept, evicted } = fitSessionRecords([...live, lostForGood, crashed], { maxCount: 1, maxBytes: 1e9 });
    assert.deepEqual(evicted, [lostForGood, crashed]);
    assert.deepEqual(kept, live);
  });

  it('fits by bytes too, so the file always loads back', () => {
    const records = Array.from({ length: 50 }, (_, i) => rec(i, { name: 'x'.repeat(200) }));
    const { kept } = fitSessionRecords(records, { maxCount: 1000, maxBytes: 4000 });
    assert.ok(kept.length > 0 && kept.length < 50);
    assert.ok(Buffer.byteLength(serializeStoredFile({ schemaVersion: 1, sessions: kept })) <= 4000);
    assert.equal(STORAGE_LIMITS.maxSessionsWriteBytes < STORAGE_LIMITS.maxFileBytes, true);
  });

  it('loading reads every entry, so a session late in a long file is not dropped', () => {
    const many = Array.from({ length: STORAGE_LIMITS.maxSessions + 5 }, (_, i) => ({ ...session, id: `s_01JH${String(i).padStart(22, '0')}` }));
    const result = loadSessionsFile(JSON.stringify({ schemaVersion: 1, sessions: many }));
    assert.ok(result.ok);
    if (result.ok) assert.equal(result.value.sessions.length, STORAGE_LIMITS.maxSessions + 5);
  });
});

describe('fitInboxFile', () => {
  const item = (n: number, resolved: boolean) => ({
    id: `i_01JH${String(n).padStart(22, '0')}`,
    sessionId: S1,
    kind: 'question' as const,
    title: `q${n}`,
    detail: { text: 'x'.repeat(4000) },
    risk: 'unknown' as const,
    confidence: 'hook' as const,
    createdAt: new Date(Date.UTC(2026, 11, 30) + n * 1000).toISOString(),
    stale: false,
    ...(resolved && { resolution: { outcome: 'dismissed' as const, resolvedBy: { principal: 'local-owner', via: 'desktop' as const }, at: new Date(Date.UTC(2026, 11, 30) + n * 1000).toISOString() } }),
  });

  it('computes the serialised size exactly', () => {
    for (const items of [[], [item(1, false)], [item(1, false), item(2, true), { ...item(3, false), title: 'zażółć 🙂' }]]) {
      const file = { schemaVersion: 1 as const, lifecycle: { [S1]: 'idle' as const }, items };
      assert.equal(inboxFileBytes(file), Buffer.byteLength(serializeStoredFile(file)));
    }
  });

  it('keeps a file that fits as it is', () => {
    const file = { schemaVersion: 1 as const, lifecycle: {}, items: [item(1, false)] };
    assert.deepEqual(fitInboxFile(file), { file, droppedResolved: 0, shortened: 0, droppedOpen: 0, fits: true });
  });

  it('drops the oldest resolved items first, so the file always loads back', () => {
    const items = [...Array.from({ length: 1500 }, (_, n) => item(n, true)), item(9999, false)];
    const { file, droppedResolved, droppedOpen } = fitInboxFile({ schemaVersion: 1, lifecycle: {}, items });
    assert.ok(droppedResolved > 0);
    assert.equal(droppedOpen, 0);
    assert.ok(file.items.some((i) => i.title === 'q9999'), 'the open item survives');
    assert.ok(!file.items.some((i) => i.title === 'q0'), 'the oldest resolved item went first');
    const loaded = loadInboxFile(serializeStoredFile(file));
    assert.ok(loaded.ok);
  });

  it('shortens open details and marks them truncated before dropping any open item', () => {
    const items = Array.from({ length: 200 }, (_, n) => item(n, false));
    const { file, shortened, droppedOpen, fits } = fitInboxFile({ schemaVersion: 1, lifecycle: {}, items }, 200 * 1024);
    assert.equal(shortened, 200);
    assert.equal(droppedOpen, 0);
    assert.ok(fits);
    assert.ok(file.items.every((i) => i.detail?.truncated === true && i.detail.text?.length === 512));
    const loaded = loadInboxFile(serializeStoredFile(file));
    assert.ok(loaded.ok && loaded.value.items.every((i) => i.detail?.truncated === true), 'the flag survives a reload');
  });

  it('drops open items from the fullest session first, never a session\'s only open permission', () => {
    const S2 = 's_01JH000000000000000000000B';
    const S3 = 's_01JH000000000000000000000C';
    const items = [
      ...Array.from({ length: 300 }, (_, n) => ({ ...item(n, false), sessionId: S1 })),
      ...Array.from({ length: 20 }, (_, n) => ({ ...item(1000 + n, false), sessionId: S2 })),
      { ...item(5000, false), sessionId: S3, kind: 'permission' as const },
    ];
    const { file, droppedOpen, fits } = fitInboxFile({ schemaVersion: 1, lifecycle: {}, items }, 100 * 1024);
    assert.ok(fits);
    assert.ok(droppedOpen > 0);
    const count = (sid: string) => file.items.filter((i) => i.sessionId === sid).length;
    assert.equal(count(S2), 20, 'the smaller session keeps everything');
    assert.equal(count(S3), 1, 'the only permission stays');
    assert.ok(count(S1) < 300);
  });

  it('fits 200 sessions × 50 open items in well under a second', () => {
    const items = [];
    for (let s = 0; s < 200; s++) {
      for (let n = 0; n < 50; n++) {
        items.push({ ...item(s * 50 + n, false), sessionId: `s_01JH${String(s).padStart(22, '0')}`, kind: n === 0 ? ('permission' as const) : ('question' as const) });
      }
    }
    const started = performance.now();
    const { file, fits, droppedOpen } = fitInboxFile({ schemaVersion: 1, lifecycle: {}, items });
    const elapsed = performance.now() - started;
    assert.ok(fits);
    assert.ok(droppedOpen > 0);
    assert.ok(serializeStoredFile(file).length <= STORAGE_LIMITS.maxInboxWriteBytes);
    const perSession = new Map<string, number>();
    for (const i of file.items) perSession.set(i.sessionId, (perSession.get(i.sessionId) ?? 0) + 1);
    assert.equal(perSession.size, 200, 'every session keeps its permission');
    assert.ok(file.items.filter((i) => i.kind === 'permission').length === 200);
    assert.ok(elapsed < 1000, `took ${Math.round(elapsed)} ms`);
  });

  it('reports fits: false when only protected items are left', () => {
    const items = Array.from({ length: 30 }, (_, n) => ({ ...item(n, false), sessionId: `s_01JH${String(n).padStart(22, '0')}`, kind: 'permission' as const }));
    const result = fitInboxFile({ schemaVersion: 1, lifecycle: {}, items }, 1024);
    assert.equal(result.fits, false);
    assert.equal(result.file.items.length, 30);
  });
});

describe('other files', () => {
  it('groups.json uses the group sanitiser', () => {
    const result = loadGroupsFile(JSON.stringify({ schemaVersion: 1, revision: 4, groups: [{ id: 'bad', name: 'x' }] }));
    assert.deepEqual(result, { ok: true, value: { schemaVersion: 1, revision: 4, groups: [], collapsedBuckets: [], cleanNames: [] }, dropped: 1 });
    const kept = loadGroupsFile(JSON.stringify({ schemaVersion: 1, revision: 4, groups: [{ id: 'g_01JH0000000000000000000001', name: 'A  B' }, { id: 'g_01JH0000000000000000000002', name: 'C' }] }));
    assert.ok(kept.ok);
    assert.deepEqual(kept.value.cleanNames, [false, true], 'which names were stored clean, for uniqueGroupNames');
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
