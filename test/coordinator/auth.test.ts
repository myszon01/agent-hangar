import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ControlChallenges, CredentialStore, LAUNCH_TOKEN_TTL_MS, LaunchCodes, LaunchTokens, controlProof } from '../../src/coordinator/auth.ts';
import { EventLog } from '../../src/coordinator/events.ts';
import { CONTROL_LIMITS, HTTP_LIMITS } from '../../src/protocol/http.ts';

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
    store.bindPort(4317);
    const { credential } = await store.issue();
    await store.flush();
    const text = readFileSync(f, 'utf8');
    assert.ok(!text.includes(credential), 'the credential itself is never written');
    if (process.platform !== 'win32') assert.equal(statSync(f).mode & 0o777, 0o600);
    const again = new CredentialStore(f);
    again.bindPort(4317);
    again.load();
    assert.equal(again.verify(credential), true);
    assert.equal(again.verify('A'.repeat(43)), false);
  });

  it('expire when idle for 12 h, and after 7 days however used', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const store = new CredentialStore(file(), () => now);
    store.bindPort(4317);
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
    store.bindPort(4317);
    const { credential } = await store.issue();
    await store.revokeAll();
    assert.equal(store.verify(credential), false);
    const again = new CredentialStore(f);
    again.bindPort(4317);
    again.load();
    assert.equal(again.size, 0);
  });

  it('work only on the port they were issued on; listening on another revokes them', async () => {
    const f = file();
    const store = new CredentialStore(f);
    store.bindPort(4317);
    const { credential } = await store.issue();
    await store.flush();
    // The coordinator comes back on 4318 (4317 was taken): the 4317 credential is refused and revoked, so it
    // also fails when Hangar later returns to 4317 (whatever held 4317 meanwhile may have read it).
    const moved = new CredentialStore(f);
    moved.load();
    assert.equal(moved.bindPort(4318), 1);
    assert.equal(moved.verify(credential), false);
    await moved.flush();
    const back = new CredentialStore(f);
    back.load();
    back.bindPort(4317);
    assert.equal(back.verify(credential), false, 'revoked for good');
    assert.equal(back.size, 0);
  });

  it('are issued only once the port is known', async () => {
    await assert.rejects(new CredentialStore(file()).issue(), /bindPort/);
  });

  it('a damaged file is ignored', async () => {
    const f = file();
    const store = new CredentialStore(f);
    store.bindPort(4317);
    await store.issue();
    await store.flush();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(f, '{"schemaVersion":1,"credentials":[{"hash":"nope"}]}');
    const again = new CredentialStore(f);
    again.bindPort(4317);
    again.load();
    assert.equal(again.size, 0);
  });
});

describe('the control handshake', () => {
  const secret = Buffer.alloc(32, 7);
  const nonce = (c: string) => c.repeat(64);

  it('the coordinator proves the secret; the CLI proof is accepted once', () => {
    const challenges = new ControlChallenges(secret);
    const { serverNonce, proof } = challenges.answer(nonce('a'), 4317);
    assert.equal(proof, controlProof(secret, 'coordinator', nonce('a'), serverNonce, 4317));
    const cli = controlProof(secret, 'cli', serverNonce, nonce('a'), 4317);
    assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce, proof: cli }, 4317), true);
    assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce, proof: cli }, 4317), false, 'replayed');
  });

  it('refuses a wrong secret, a swapped role, another port, another client nonce, and a wrong attempt does not redeem the nonce', () => {
    const challenges = new ControlChallenges(secret);
    const attempt = (make: (serverNonce: string) => { clientNonce: string; proof: string }, port = 4317) => {
      const { serverNonce } = challenges.answer(nonce('a'), 4317);
      const redeemed = challenges.size;
      const { clientNonce, proof } = make(serverNonce);
      const result = challenges.accept({ clientNonce, serverNonce, proof }, port);
      // Only a valid proof redeems a nonce (so a flood of wrong ones holds no state); the right one still works.
      assert.equal(challenges.size, redeemed);
      assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce, proof: controlProof(secret, 'cli', serverNonce, nonce('a'), 4317) }, 4317), true);
      return result;
    };
    assert.equal(attempt((s) => ({ clientNonce: nonce('a'), proof: controlProof(Buffer.alloc(32, 8), 'cli', s, nonce('a'), 4317) })), false);
    assert.equal(attempt((s) => ({ clientNonce: nonce('a'), proof: controlProof(secret, 'coordinator', nonce('a'), s, 4317) })), false, "the coordinator's own proof");
    assert.equal(attempt((s) => ({ clientNonce: nonce('a'), proof: controlProof(secret, 'cli', s, nonce('a'), 4318) })), false);
    assert.equal(attempt((s) => ({ clientNonce: nonce('b'), proof: controlProof(secret, 'cli', s, nonce('b'), 4317) })), false);
  });

  it('challenges expire; a flood of them holds no state and does not void an open one', () => {
    let now = 1_000_000;
    const challenges = new ControlChallenges(secret, () => now);
    const late = challenges.answer(nonce('a'), 1);
    now += CONTROL_LIMITS.challengeTtlMs;
    assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce: late.serverNonce, proof: controlProof(secret, 'cli', late.serverNonce, nonce('a'), 1) }, 1), false, 'expired');

    const real = challenges.answer(nonce('a'), 1);
    for (let i = 0; i < 100_000; i++) challenges.answer(nonce('c'), 1);
    assert.equal(challenges.size, 0, 'answering challenges stores nothing');
    assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce: real.serverNonce, proof: controlProof(secret, 'cli', real.serverNonce, nonce('a'), 1) }, 1), true);
    assert.equal(challenges.size, 1, 'only a redeemed nonce is remembered');
    now += CONTROL_LIMITS.challengeTtlMs;
    challenges.accept({ clientNonce: nonce('a'), serverNonce: real.serverNonce, proof: '0'.repeat(64) }, 1);
    challenges.answer(nonce('a'), 1);
    const again = challenges.answer(nonce('a'), 1);
    assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce: again.serverNonce, proof: controlProof(secret, 'cli', again.serverNonce, nonce('a'), 1) }, 1), true);
    assert.equal(challenges.size, 1, 'redeemed nonces are forgotten once expired');
  });

  it('refuses a server nonce it did not issue, or with its time changed', () => {
    let now = 1_000_000;
    const challenges = new ControlChallenges(secret, () => now);
    const { serverNonce } = challenges.answer(nonce('a'), 1);
    const forged = (now + 5).toString(16).padStart(12, '0') + serverNonce.slice(12);
    const other = new ControlChallenges(Buffer.alloc(32, 9), () => now).answer(nonce('a'), 1).serverNonce;
    for (const candidate of [forged, other, '0'.repeat(92)])
      assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce: candidate, proof: controlProof(secret, 'cli', candidate, nonce('a'), 1) }, 1), false);
    now -= 1;
    assert.equal(challenges.accept({ clientNonce: nonce('a'), serverNonce, proof: controlProof(secret, 'cli', serverNonce, nonce('a'), 1) }, 1), false, 'issued in the future');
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

describe('LaunchTokens', () => {
  it('a token works once, for its session, until it expires; a new one replaces the old', () => {
    let now = 1_000;
    const tokens = new LaunchTokens(() => now);
    const a = tokens.issue('s_A');
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(tokens.consume('s_B', a), false, 'another session');
    assert.equal(tokens.consume('s_A', 'x'.repeat(43)), false, 'a wrong one');
    assert.equal(tokens.consume('s_A', a), true);
    assert.equal(tokens.consume('s_A', a), false, 'used once');
    const b = tokens.issue('s_A');
    const c = tokens.issue('s_A');
    assert.equal(tokens.consume('s_A', b), false, 'replaced');
    now += LAUNCH_TOKEN_TTL_MS + 1;
    assert.equal(tokens.consume('s_A', c), false, 'expired');
    const d = tokens.issue('s_A');
    now += LAUNCH_TOKEN_TTL_MS;
    assert.equal(tokens.consume('s_A', d), true, 'until the end of its life');
  });
});
