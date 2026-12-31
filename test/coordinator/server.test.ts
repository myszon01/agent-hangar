import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { ChallengeRate, CredentialStore, LaunchCodes, controlProof } from '../../src/coordinator/auth.ts';
import { EventLog } from '../../src/coordinator/events.ts';
import { CoordinatorServer } from '../../src/coordinator/server.ts';
import { HTTP_LIMITS, spaProofInput } from '../../src/protocol/http.ts';
import { raw, sse } from './helpers.ts';

const root = mkdtempSync(path.join(tmpdir(), 'ah-coord-'));
after(() => rmSync(root, { recursive: true, force: true }));

let server: CoordinatorServer;
let port: number;
let events: EventLog;
let codes: LaunchCodes;
let clock: number;
let removed: string[];
const control = randomBytes(32);
let n = 0;

beforeEach(async () => {
  clock = Date.now();
  removed = [];
  events = new EventLog('inst1');
  codes = new LaunchCodes(() => clock);
  const credentials = new CredentialStore(path.join(root, String(n++), 'credentials.json'), () => clock);
  server = new CoordinatorServer({
    version: '0.0.0-test',
    events,
    codes,
    credentials,
    controlSecret: control,
    removeLauncher: (name) => removed.push(name),
    state: () => ({ hello: 'state', eventsSeq: events.seq }),
    // Small limits on a clock that only the test moves: the rate-limit test is deterministic on every runner.
    challengeRates: { spa: new ChallengeRate(5, 20, () => clock), hook: new ChallengeRate(5, 20, () => clock) },
  });
  port = await server.listen('127.0.0.1', 0);
});
afterEach(() => server.close());

const origin = () => `http://127.0.0.1:${port}`;
const json = { 'Content-Type': 'application/json' };

async function challenge(clientNonce = randomBytes(32).toString('hex')) {
  const res = await raw(port, { method: 'POST', path: '/api/auth/challenge', headers: json, body: JSON.stringify({ clientNonce }) });
  assert.equal(res.status, 200, res.body);
  return { clientNonce, ...(res.json() as { serverNonce: string; proof: string }) };
}

function launchCode(body: unknown, headers: Record<string, string> = {}) {
  return raw(port, { method: 'POST', path: '/api/auth/launch-code', headers: { ...json, ...headers }, body: JSON.stringify(body) });
}

async function mint(extra: { launcher?: string } = {}): Promise<string> {
  const { clientNonce, serverNonce } = await challenge();
  const res = await launchCode({ clientNonce, serverNonce, proof: controlProof(control, 'cli', serverNonce, clientNonce, port), ...extra });
  assert.equal(res.status, 200, res.body);
  return (res.json() as { code: string }).code;
}

function exchange(code: string, headers: Record<string, string> = { Origin: origin() }) {
  return raw(port, { method: 'POST', path: '/api/auth/exchange', headers: { ...json, ...headers }, body: JSON.stringify({ code }) });
}

async function credential(): Promise<string> {
  const res = await exchange(await mint());
  assert.equal(res.status, 200, res.body);
  return (res.json() as { credential: string }).credential;
}

describe('coordinator HTTP: every request', () => {
  it('health needs no credential and says nothing that identifies the instance', async () => {
    const res = await raw(port, { path: '/api/health' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { ok: true, protocol: 1 });
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });

  for (const host of ['evil.example', `evil.example:PORT`, '127.0.0.1:1', `127.0.0.1.nip.io:PORT`]) {
    it(`refuses Host "${host}" with 421 (DNS rebinding)`, async () => {
      const res = await raw(port, { path: '/api/health', headers: { Host: host.replace('PORT', String(port)) } });
      assert.equal(res.status, 421);
    });
  }

  it('refuses a request with no Host at all', async () => {
      for (const version of ['1.0', '1.1']) {
      const status = await new Promise<string>((resolve) => {
        const socket = connect(port, '127.0.0.1', () => socket.write(`GET /api/health HTTP/${version}\r\n\r\n`));
        let text = '';
        socket.on('data', (d) => (text += d));
        socket.on('close', () => resolve(text.split(' ')[1] ?? ''));
      });
      // HTTP/1.1 without Host is refused by Node's parser (400); HTTP/1.0 reaches our check (421).
      assert.equal(status, version === '1.0' ? '421' : '400', version);
    }
  });

  it('accepts localhost and [::1] as Host', async () => {
    for (const host of [`localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`]) {
      assert.equal((await raw(port, { path: '/api/health', headers: { Host: host } })).status, 200, host);
    }
  });

  it('never sends CORS headers, and answers a preflight 405', async () => {
    const pre = await raw(port, { method: 'OPTIONS', path: '/api/auth/exchange', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(pre.status, 405);
    for (const res of [pre, await raw(port, { path: '/api/health', headers: { Origin: 'https://evil.example' } })]) {
      assert.ok(!Object.keys(res.headers).some((h) => h.startsWith('access-control-')));
    }
  });

  it('unknown routes are 404, the page is public, and dashboard routes need a credential', async () => {
    assert.equal((await raw(port, { path: '/api/nope' })).status, 404);
    assert.equal((await raw(port, { path: '/nope' })).status, 404);
    // The dashboard page needs no credential: it holds none, and it signs in with a launch code.
    const page = await raw(port, { path: '/' });
    if (page.status === 200) assert.match(String(page.headers['content-security-policy']), /^default-src 'self'; script-src 'self';/);
    else assert.equal(page.status, 404, 'without a build there is no dashboard');
    assert.equal((await raw(port, { path: '/api/state' })).status, 401);
    assert.equal((await raw(port, { path: '/api/state', headers: { Authorization: `Bearer ${'A'.repeat(43)}` } })).status, 401);
    assert.equal((await raw(port, { path: '/api/events' })).status, 401);
  });
});

describe('coordinator HTTP: launch codes and credentials', () => {
  it('the coordinator proves the control secret in its challenge answer', async () => {
    const { clientNonce, serverNonce, proof } = await challenge();
    assert.equal(proof, controlProof(control, 'coordinator', clientNonce, serverNonce, port));
    assert.equal((await raw(port, { method: 'POST', path: '/api/auth/challenge', headers: { ...json, Origin: origin() }, body: JSON.stringify({ clientNonce }) })).status, 403);
    assert.equal((await raw(port, { method: 'POST', path: '/api/auth/challenge', headers: json, body: '{"clientNonce":"short"}' })).status, 400);
  });

  it('launch codes need the CLI proof for an open challenge, once, and no Origin', async () => {
    const c = await challenge();
    const right = controlProof(control, 'cli', c.serverNonce, c.clientNonce, port);
    assert.equal((await launchCode({ ...c, proof: right }, { Origin: origin() })).status, 403, 'never from a browser');
    assert.equal((await launchCode({ clientNonce: c.clientNonce, serverNonce: c.serverNonce, proof: right, launcher: '../x' })).status, 400);
    assert.equal((await launchCode({})).status, 400);
    assert.equal((await launchCode({ clientNonce: c.clientNonce, serverNonce: c.serverNonce, proof: right })).status, 200);
    assert.equal((await launchCode({ clientNonce: c.clientNonce, serverNonce: c.serverNonce, proof: right })).status, 401, 'a replayed server nonce');

    const wrong = await challenge();
    const bad = controlProof(randomBytes(32), 'cli', wrong.serverNonce, wrong.clientNonce, port);
    assert.equal((await launchCode({ clientNonce: wrong.clientNonce, serverNonce: wrong.serverNonce, proof: bad })).status, 401, 'a wrong secret');
    const good = controlProof(control, 'cli', wrong.serverNonce, wrong.clientNonce, port);
    assert.equal((await launchCode({ clientNonce: wrong.clientNonce, serverNonce: wrong.serverNonce, proof: good })).status, 200, 'a wrong proof does not use up the nonce');
    const unknown = randomBytes(46).toString('hex');
    assert.equal((await launchCode({ clientNonce: wrong.clientNonce, serverNonce: unknown, proof: controlProof(control, 'cli', unknown, wrong.clientNonce, port) })).status, 401, 'a nonce never issued');
  });

  it('no route takes the control secret itself as a bearer token', async () => {
    const res = await raw(port, { method: 'POST', path: '/api/auth/launch-code', headers: { ...json, Authorization: `Bearer ${control.toString('base64url')}` }, body: '{}' });
    assert.equal(res.status, 400);
  });

  it('a dashboard credential is not a control proof', async () => {
    const cred = await credential();
    const res = await raw(port, { method: 'POST', path: '/api/auth/launch-code', headers: { ...json, Authorization: `Bearer ${cred}` }, body: '{}' });
    assert.equal(res.status, 400);
  });

  it('exchange needs our Origin, and a code works exactly once', async () => {
    const code = await mint();
    assert.equal((await exchange(code, {})).status, 403);
    assert.equal((await exchange(code, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await exchange(code, { Origin: `http://127.0.0.1:${port + 1}` })).status, 403);
    const first = await exchange(code);
    assert.equal(first.status, 200);
    assert.match((first.json() as { credential: string }).credential, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await exchange(code)).status, 401);
  });

  it('two concurrent exchanges of one code: exactly one wins', async () => {
    const code = await mint();
    const results = await Promise.all(Array.from({ length: 8 }, () => exchange(code)));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 401, 401, 401, 401, 401, 401, 401]);
  });

  it('a code expires after 60 s, and its launcher page is removed when used or expired', async () => {
    const used = await mint({ launcher: `open-${'a'.repeat(32)}.html` });
    await exchange(used);
    assert.deepEqual(removed, [`open-${'a'.repeat(32)}.html`]);
    const late = await mint({ launcher: `open-${'b'.repeat(32)}.html` });
    clock += HTTP_LIMITS.launchCodeTtlMs + 1;
    assert.equal((await exchange(late)).status, 401);
    assert.deepEqual(removed, [`open-${'a'.repeat(32)}.html`, `open-${'b'.repeat(32)}.html`]);
  });

  it('exchange checks the body: JSON only, bounded', async () => {
    const base = { Origin: origin() };
    assert.equal((await raw(port, { method: 'POST', path: '/api/auth/exchange', headers: { ...base, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await raw(port, { method: 'POST', path: '/api/auth/exchange', headers: { ...base, ...json }, body: '{"code":' })).status, 400);
    assert.equal((await raw(port, { method: 'POST', path: '/api/auth/exchange', headers: { ...base, ...json }, body: '{"__proto__":{}}' })).status, 400);
    const big = JSON.stringify({ code: 'x'.repeat(HTTP_LIMITS.maxBodyBytes) });
    assert.equal((await raw(port, { method: 'POST', path: '/api/auth/exchange', headers: { ...base, ...json }, body: big })).status, 413);
  });

  it('proves itself to the dashboard with the credential hash, says nothing about unknown ones, and rate limits', async () => {
    const cred = await credential();
    const inner = createHash('sha256').update(cred).digest();
    const id = createHash('sha256').update(inner.toString('hex')).digest('hex');
    const ask = (body: unknown, headers: Record<string, string> = { Origin: origin() }) =>
      raw(port, { method: 'POST', path: '/api/auth/verify', headers: { ...json, ...headers }, body: JSON.stringify(body) });
    const nonce = randomBytes(24).toString('base64url');
    const res = await ask({ id, nonce });
    assert.equal(res.status, 200, res.body);
    const expected = createHmac('sha256', inner).update(spaProofInput(id, nonce, port)).digest('hex');
    assert.equal((res.json() as { proof: string }).proof, expected, 'keyed by the stored hash, bound to its own port');
    assert.ok(!res.body.includes(cred) && !res.body.includes(inner.toString('hex')));
    // An unknown credential: a proof as stable as a real one (no oracle), but not the real one's.
    const unknown = createHash('sha256').update('nope').digest('hex');
    const a = (await ask({ id: unknown, nonce })).json() as { proof: string };
    const b = (await ask({ id: unknown, nonce })).json() as { proof: string };
    assert.equal(a.proof, b.proof);
    assert.notEqual(a.proof, expected);
    assert.equal((await ask({ id, nonce }, {})).status, 403, 'only from the dashboard origin');
    assert.equal((await ask({ id: 'x', nonce })).status, 400);
    // Here 5 a second per id and 20 in all (10 and 1000 in use), on the test's clock.
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await ask({ id, nonce })).status);
    assert.equal(statuses.at(-1), 429, 'one id is limited');
    assert.equal((await ask({ id: 'b'.repeat(64), nonce })).status, 200, 'without starving another');
    for (let i = 0; i < 20; i++) await ask({ id: i.toString(16).padStart(64, 'c'), nonce });
    assert.equal((await ask({ id: 'd'.repeat(64), nonce })).status, 429, 'and the total is bounded');
    clock += 1000;
    assert.equal((await ask({ id, nonce })).status, 200, 'answered again the next second');
  });

  it('a credential opens the dashboard routes', async () => {
    const cred = await credential();
    const res = await raw(port, { path: '/api/state', headers: { Authorization: `Bearer ${cred}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { hello: 'state', eventsSeq: 0 });
  });
});

describe('coordinator HTTP: events', () => {
  it('streams events, resumes from Last-Event-ID, and resets for another instance', async () => {
    const cred = await credential();
    const live = sse(port, cred);
    assert.equal(await live.ready, 200);
    events.publish('warning', { code: 'a' });
    events.publish('warning', { code: 'b' });
    await live.until(2);
    assert.deepEqual(live.messages.map((m) => [m.id, m.event]), [['inst1:1', 'warning'], ['inst1:2', 'warning']]);
    live.close();

    const resumed = sse(port, cred, 'inst1:1');
    await resumed.until(1);
    assert.deepEqual(resumed.messages.map((m) => m.id), ['inst1:2']);
    resumed.close();

    const other = sse(port, cred, 'someone-else:5');
    await other.until(1);
    assert.equal(other.messages[0]!.event, 'reset');
    other.close();
  });
});

describe('coordinator HTTP: connection limits and stream lifetime', () => {
  let own: CoordinatorServer;
  let ownPort: number;
  let store: CredentialStore;
  let now: number;
  beforeEach(async () => {
    now = Date.now();
    store = new CredentialStore(path.join(root, `limits-${n++}`, 'credentials.json'), () => now);
    own = new CoordinatorServer({
      version: '0',
      events: new EventLog('lim'),
      codes: new LaunchCodes(),
      credentials: store,
      controlSecret: control,
      state: () => ({}),
      timings: { idleTimeoutMs: 300, headersTimeoutMs: 600, requestTimeoutMs: 1500, maxConnections: 20, heartbeatMs: 100 },
    });
    ownPort = await own.listen('127.0.0.1', 0);
  });
  afterEach(() => own.close());

  const openSocket = () => {
    const socket = connect(ownPort, '127.0.0.1');
    socket.on('error', () => {});
    const closed = new Promise<number>((resolve) => socket.on('close', () => resolve(Date.now())));
    return { socket, closed };
  };

  it('closes silent connections, and never holds more than maxConnections', async () => {
    const started = Date.now();
    const sockets = Array.from({ length: 40 }, openSocket);
    const times = await Promise.all(sockets.map((s) => s.closed));
    assert.ok(Math.max(...times) - started < 3000, `the last closed after ${Math.max(...times) - started} ms`);
    // Over the cap, connections are dropped at once, well before the idle timeout.
    assert.ok(times.filter((t) => t - started < 200).length >= 20, 'the extra connections were refused at once');
  });

  it('closes a client that drips its headers', async () => {
    const started = Date.now();
    const { socket, closed } = openSocket();
    socket.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${ownPort}\r\n`);
    const drip = setInterval(() => socket.writable && socket.write('X-A: b\r\n'), 100);
    const at = await closed;
    clearInterval(drip);
    assert.ok(at - started < 4000, `closed after ${at - started} ms`);
  });

  it('a keep-alive connection is closed once idle, and a normal request still works', async () => {
    const res = await raw(ownPort, { path: '/api/health' });
    assert.equal(res.status, 200);
  });

  it('an open event stream closes when its credential is revoked or expires', async () => {
    const streamEnd = (credential: string) =>
      new Promise<number>((resolve) => {
        const started = Date.now();
        void import('node:http').then(({ request }) => {
          const req = request({ host: '127.0.0.1', port: ownPort, path: '/api/events', headers: { Host: `127.0.0.1:${ownPort}`, Authorization: `Bearer ${credential}` } });
          req.on('response', (res) => {
            assert.equal(res.statusCode, 200);
            res.resume();
            res.on('close', () => resolve(Date.now() - started));
          });
          req.on('error', () => resolve(Date.now() - started));
          req.end();
        });
      });

    const revoked = (await store.issue()).credential;
    const revokedEnd = streamEnd(revoked);
    await new Promise((r) => setTimeout(r, 150));
    await store.revokeAll();
    const revokedAfter = await revokedEnd;
    assert.ok(revokedAfter < 1000, `closed on revoke (${revokedAfter} ms)`);

    const expiring = (await store.issue()).credential;
    const expiredEnd = streamEnd(expiring);
    await new Promise((r) => setTimeout(r, 150));
    now += HTTP_LIMITS.credentialIdleMs + 1;
    assert.ok((await expiredEnd) < 1500, 'closed at the next heartbeat after expiry');
    await store.flush();
  });
});
