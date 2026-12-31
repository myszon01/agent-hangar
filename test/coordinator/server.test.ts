import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { CredentialStore, LaunchCodes } from '../../src/coordinator/auth.ts';
import { EventLog } from '../../src/coordinator/events.ts';
import { CoordinatorServer } from '../../src/coordinator/server.ts';
import { HTTP_LIMITS } from '../../src/protocol/http.ts';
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
const controlToken = control.toString('base64url');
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
  });
  port = await server.listen('127.0.0.1', 0);
});
afterEach(() => server.close());

const origin = () => `http://127.0.0.1:${port}`;
const json = { 'Content-Type': 'application/json' };

async function mint(body: unknown = {}): Promise<string> {
  const res = await raw(port, { method: 'POST', path: '/api/auth/launch-code', headers: { ...json, Authorization: `Bearer ${controlToken}` }, body: JSON.stringify(body) });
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
  it('health needs no credential and reports the API version and capabilities', async () => {
    const res = await raw(port, { path: '/api/health' });
    assert.equal(res.status, 200);
    const body = res.json() as Record<string, unknown>;
    assert.equal(body['ok'], true);
    assert.equal(body['protocol'], 1);
    assert.equal(body['instanceId'], 'inst1');
    assert.ok(Array.isArray(body['capabilities']));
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
    const { connect } = await import('node:net');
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

  it('unknown routes are 404, and dashboard routes need a credential', async () => {
    assert.equal((await raw(port, { path: '/api/nope' })).status, 404);
    assert.equal((await raw(port, { path: '/' })).status, 404);
    assert.equal((await raw(port, { path: '/api/state' })).status, 401);
    assert.equal((await raw(port, { path: '/api/state', headers: { Authorization: `Bearer ${'A'.repeat(43)}` } })).status, 401);
    assert.equal((await raw(port, { path: '/api/events' })).status, 401);
  });
});

describe('coordinator HTTP: launch codes and credentials', () => {
  it('launch codes need the control secret and no Origin', async () => {
    const post = (headers: Record<string, string>, body = '{}') => raw(port, { method: 'POST', path: '/api/auth/launch-code', headers: { ...json, ...headers }, body });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ Authorization: `Bearer ${randomBytes(32).toString('base64url')}` })).status, 401);
    assert.equal((await post({ Authorization: `Bearer ${controlToken}`, Origin: origin() })).status, 403, 'never from a browser');
    assert.equal((await post({ Authorization: `Bearer ${controlToken}` }, '{"launcher":"../x"}')).status, 400);
    assert.equal((await post({ Authorization: `Bearer ${controlToken}` })).status, 200);
  });

  it('a dashboard credential is not the control secret', async () => {
    const cred = await credential();
    const res = await raw(port, { method: 'POST', path: '/api/auth/launch-code', headers: { ...json, Authorization: `Bearer ${cred}` }, body: '{}' });
    assert.equal(res.status, 401);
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
