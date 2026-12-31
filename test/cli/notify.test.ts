import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NOTIFY_LIMITS, notifyTarget, parseEventArg, parsePayload } from '../../src/cli/notify.ts';
import { parseHookIngress } from '../../src/protocol/events.ts';

const NOTIFY = fileURLToPath(new URL('../../src/cli/notify.ts', import.meta.url));
const SESSION = 's_01JH0000000000000000000000';
const TOKEN = 'a'.repeat(43);

interface Received {
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}
const received: Received[] = [];
let server: Server;
let port = 0;
let delayMs = 0;
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      received.push({ url: req.url ?? '', headers: req.headers, body });
      setTimeout(() => {
        res.writeHead(204);
        res.end();
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());

function run(args: string[], env: Record<string, string>, stdin = ''): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [NOTIFY, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => resolve({ code, out, err, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

const env = () => ({ AGENT_HANGAR_SESSION_ID: SESSION, AGENT_HANGAR_URL: `http://127.0.0.1:${port}/`, AGENT_HANGAR_HOOK_TOKEN: TOKEN });

describe('notify', () => {
  it('posts the event once, with the payload from stdin, the hook token and no Origin; stays silent', async () => {
    received.length = 0;
    const result = await run(['claude:stop'], env(), JSON.stringify({ session_id: 'x', hook_event_name: 'Stop' }));
    assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
    assert.equal(received.length, 1);
    const [r] = received;
    assert.equal(r!.url, `/api/hooks/${SESSION}`);
    assert.equal(r!.headers['authorization'], `Bearer ${TOKEN}`);
    assert.equal(r!.headers['origin'], undefined);
    const parsed = parseHookIngress(r!.body);
    assert.ok(parsed.ok);
    if (parsed.ok) assert.deepEqual(parsed.body, { v: 1, agent: 'claude', event: 'stop', payload: { session_id: 'x', hook_event_name: 'Stop' } });
  });

  it('takes the payload from the last argument (Codex)', async () => {
    received.length = 0;
    await run(['codex:notify', '{"type":"agent-turn-complete"}'], env());
    assert.deepEqual((JSON.parse(received[0]!.body) as { payload: unknown }).payload, { type: 'agent-turn-complete' });
  });

  it('exits 0 at once, sending nothing, without its environment (a session Hangar did not start)', async () => {
    received.length = 0;
    for (const missing of ['AGENT_HANGAR_SESSION_ID', 'AGENT_HANGAR_URL', 'AGENT_HANGAR_HOOK_TOKEN']) {
      const partial: Record<string, string> = env();
      delete partial[missing];
      const result = await run(['claude:stop'], partial, '{}');
      assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
    }
    assert.equal(received.length, 0);
  });

  it('gives up silently within its time budget when the coordinator is slow', async () => {
    delayMs = 3000;
    try {
      const result = await run(['claude:stop'], env(), '{}');
      assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
      assert.ok(result.ms < NOTIFY_LIMITS.totalMs + 1500, `took ${result.ms} ms`);
    } finally {
      delayMs = 0;
    }
  });

  it('exits 0 silently when nothing listens, and says why only with AGENT_HANGAR_DEBUG=1', async () => {
    const closed = { ...env(), AGENT_HANGAR_URL: 'http://127.0.0.1:1/' };
    assert.deepEqual(await run(['claude:stop'], closed, '{}').then((r) => [r.code, r.out, r.err]), [0, '', '']);
    const debug = await run(['claude:stop'], { ...closed, AGENT_HANGAR_DEBUG: '1' }, '{}');
    assert.equal(debug.code, 0);
    assert.equal(debug.out, '');
    assert.match(debug.err, /^notify: /);
  });

  it('only reports to a loopback http coordinator, with a well-formed session ID and token', () => {
    assert.equal(notifyTarget(env())?.url, `http://127.0.0.1:${port}/api/hooks/${SESSION}`);
    assert.ok(notifyTarget({ ...env(), AGENT_HANGAR_URL: 'http://[::1]:4317/' }));
    for (const url of ['http://example.com:4317/', 'https://127.0.0.1:4317/', 'http://127.0.0.1/', 'http://localhost:4317/', 'http://127.0.0.1:4317/x', 'http://u:p@127.0.0.1:4317/', 'nonsense']) {
      assert.equal(notifyTarget({ ...env(), AGENT_HANGAR_URL: url }), undefined, url);
    }
    assert.equal(notifyTarget({ ...env(), AGENT_HANGAR_SESSION_ID: '../x' }), undefined);
    assert.equal(notifyTarget({ ...env(), AGENT_HANGAR_HOOK_TOKEN: 'short' }), undefined);
  });

  it('parses its arguments and payload strictly', () => {
    assert.deepEqual(parseEventArg('claude:permission'), { agent: 'claude', event: 'permission' });
    for (const bad of [undefined, 'claude', 'shell:stop', 'claude:Stop', 'claude:', 'claude:a b']) assert.equal(parseEventArg(bad), undefined, String(bad));
    assert.deepEqual(parsePayload('{"a":1}'), { a: 1 });
    assert.equal(parsePayload('not json'), null);
    assert.equal(parsePayload(''), null);
    assert.equal(parsePayload(JSON.stringify({ x: 'y'.repeat(NOTIFY_LIMITS.maxPayloadBytes) })), null, 'oversized: the event still counts, without its payload');
  });
});
