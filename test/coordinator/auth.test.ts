import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { CredentialStore, LaunchCodes, isControlSecret } from '../../src/coordinator/auth.ts';
import { EventLog } from '../../src/coordinator/events.ts';
import { HTTP_LIMITS } from '../../src/protocol/http.ts';

const root = mkdtempSync(path.join(tmpdir(), 'ah-auth-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const file = () => path.join(root, String(n++), 'credentials.json');

describe('launch codes', () => {
  it('are single use, expire, and run their cleanup exactly once', () => {
    let now = 1_000_000;
    const codes = new LaunchCodes(() => now);
    let done = 0;
    const a = codes.mint(() => done++);
    assert.match(a.code, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(codes.consume(a.code), true);
    assert.equal(codes.consume(a.code), false);
    assert.equal(done, 1);
    const b = codes.mint(() => done++);
    now += HTTP_LIMITS.launchCodeTtlMs + 1;
    assert.equal(codes.consume(b.code), false, 'expired');
    assert.equal(done, 2);
    assert.equal(codes.size, 0);
  });

  it('keep at most maxLaunchCodes, dropping the oldest', () => {
    const codes = new LaunchCodes();
    const first = codes.mint();
    for (let i = 0; i < HTTP_LIMITS.maxLaunchCodes; i++) codes.mint();
    assert.equal(codes.size, HTTP_LIMITS.maxLaunchCodes);
    assert.equal(codes.consume(first.code), false);
    codes.clear();
  });
});

describe('dashboard credentials', () => {
  it('survive a restart, stored only as hashes in a 0600 file', async () => {
    const f = file();
    const store = new CredentialStore(f);
    const { credential } = await store.issue();
    await store.flush();
    const text = readFileSync(f, 'utf8');
    assert.ok(!text.includes(credential), 'the credential itself is never written');
    if (process.platform !== 'win32') assert.equal(statSync(f).mode & 0o777, 0o600);
    const again = new CredentialStore(f);
    again.load();
    assert.equal(again.verify(credential), true);
    assert.equal(again.verify('A'.repeat(43)), false);
  });

  it('expire when idle for 12 h, and after 7 days however used', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const store = new CredentialStore(file(), () => now);
    const idle = (await store.issue()).credential;
    now += HTTP_LIMITS.credentialIdleMs + 1;
    assert.equal(store.verify(idle), false);

    const busy = (await store.issue()).credential;
    for (let t = 0; t < HTTP_LIMITS.credentialMaxAgeMs; t += HTTP_LIMITS.credentialIdleMs / 2) {
      now += HTTP_LIMITS.credentialIdleMs / 2;
      if (t + HTTP_LIMITS.credentialIdleMs / 2 < HTTP_LIMITS.credentialMaxAgeMs) assert.equal(store.verify(busy), true);
    }
    now += 1;
    assert.equal(store.verify(busy), false);
    await store.flush();
  });

  it('revokeAll logs every dashboard out', async () => {
    const f = file();
    const store = new CredentialStore(f);
    const { credential } = await store.issue();
    await store.revokeAll();
    assert.equal(store.verify(credential), false);
    const again = new CredentialStore(f);
    again.load();
    assert.equal(again.size, 0);
  });

  it('a damaged file is ignored', async () => {
    const f = file();
    const store = new CredentialStore(f);
    await store.issue();
    await store.flush();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(f, '{"schemaVersion":1,"credentials":[{"hash":"nope"}]}');
    const again = new CredentialStore(f);
    again.load();
    assert.equal(again.size, 0);
  });
});

describe('the control secret', () => {
  it('compares exactly', () => {
    const secret = Buffer.alloc(32, 7);
    assert.equal(isControlSecret(secret.toString('base64url'), secret), true);
    assert.equal(isControlSecret(Buffer.alloc(32, 8).toString('base64url'), secret), false);
    assert.equal(isControlSecret('short', secret), false);
  });
});

describe('the event log', () => {
  it('replays what a client missed, or resets', () => {
    const log = new EventLog('inst', 3);
    assert.deepEqual(log.since(undefined), []);
    for (let i = 0; i < 5; i++) log.publish('warning', { i });
    assert.deepEqual((log.since({ instanceId: 'inst', id: 3 }) as { id: number }[]).map((e) => e.id), [4, 5]);
    assert.deepEqual((log.since({ instanceId: 'inst', id: 2 }) as { id: number }[]).map((e) => e.id), [3, 4, 5]);
    assert.equal(log.since({ instanceId: 'inst', id: 1 }), 'reset', 'fell out of the buffer');
    assert.equal(log.since({ instanceId: 'inst', id: 9 }), 'reset', 'from the future');
    assert.equal(log.since({ instanceId: 'other', id: 5 }), 'reset');
    assert.deepEqual(log.since({ instanceId: 'inst', id: 5 }), []);
  });

  it('a throwing subscriber does not stop the others', () => {
    const log = new EventLog('inst');
    const seen: number[] = [];
    log.subscribe(() => {
      throw new Error('boom');
    });
    log.subscribe((e) => seen.push(e.id));
    log.publish('warning', {});
    assert.deepEqual(seen, [1]);
  });
});
