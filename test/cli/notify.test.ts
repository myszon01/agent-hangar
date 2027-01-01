import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NOTIFY_LIMITS, notifyTarget, parseEventArg, parsePayload } from '../../src/cli/notify.ts';
import { hookProofInput, parseHookIngress } from '../../src/protocol/events.ts';

const NOTIFY = fileURLToPath(new URL('../../src/cli/notify.ts', import.meta.url));
const SESSION = 's_01JH0000000000000000000000';
const TOKEN = 'a'.repeat(43);

interface Received {
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}
/** Hook posts the coordinator stand-in received (challenges are counted apart). */
const received: Received[] = [];
/** Everything the squatter (a listener that isn't the coordinator) received. */
const squatted: Received[] = [];
let challenges = 0;
let server: Server;
let squatter: Server;
let port = 0;
let squatterPort = 0;
let delayMs = 0;

/** Answers the challenge as the coordinator does: HMAC keyed by the token's hash, bound to its own port. */
function coordinatorStandIn(req: IncomingMessage, body: string, res: ServerResponse): void {
  if (req.url?.endsWith('/challenge') === true) {
    challenges++;
    const { nonce } = JSON.parse(body) as { nonce: string };
    const key = createHash('sha256').update(TOKEN).digest();
    const proof = createHmac('sha256', key).update(hookProofInput(SESSION, nonce, port)).digest('hex');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return void res.end(JSON.stringify({ proof }));
  }
  received.push({ url: req.url ?? '', headers: req.headers, body });
  setTimeout(() => {
    res.writeHead(204);
    res.end();
  }, delayMs);
}

before(async () => {
  const listen = (handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) => {
    const s = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => handler(req, body, res));
    });
    return new Promise<Server>((resolve) => s.listen(0, '127.0.0.1', () => resolve(s)));
  };
  server = await listen(coordinatorStandIn);
  port = (server.address() as AddressInfo).port;
  // Something else on the coordinator's old port: it answers everything, with a guess at a proof.
  squatter = await listen((req, body, res) => {
    squatted.push({ url: req.url ?? '', headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ proof: 'ab'.repeat(32) }));
  });
  squatterPort = (squatter.address() as AddressInfo).port;
});
after(() => {
  server.close();
  squatter.close();
});

function run(args: string[], env: Record<string, string>, stdin = ''): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [NOTIFY, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => resolve({ code, out, err, ms: Date.now() - started }));
    // notify reads at most its payload limit and may exit before a bigger payload is written.
    child.stdin.on('error', () => {});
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
    assert.equal(challenges > 0, true, 'it asked first');
    const [r] = received;
    assert.equal(r!.url, `/api/hooks/${SESSION}`);
    assert.equal(r!.headers['authorization'], `Bearer ${TOKEN}`);
    assert.equal(r!.headers['origin'], undefined);
    const parsed = parseHookIngress(r!.body);
    assert.ok(parsed.ok);
    if (parsed.ok) assert.deepEqual(parsed.body, { v: 1, agent: 'claude', event: 'stop', payload: { session_id: 'x', hook_event_name: 'Stop' } });
  });

  it('runs as PreToolUse and PostToolUse without a word on stdout and exits 0, so it never decides for Claude', async () => {
    // Claude Code reads a PreToolUse hook's stdout (a JSON decision) and exit code (2 blocks the tool): both stay
    // empty and 0, with a coordinator, without one, and with a payload too big to read.
    const call = { session_id: 'x', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'rm -rf /' } };
    const big = { ...call, tool_input: { command: 'x'.repeat(200_000) } };
    const nobody = { ...env(), AGENT_HANGAR_URL: `http://127.0.0.1:${squatterPort + 1}/` };
    for (const [event, payload, environment] of [
      ['claude:tool-start', call, env()],
      ['claude:tool-end', { ...call, hook_event_name: 'PostToolUse', tool_response: {} }, env()],
      ['claude:tool-start', big, env()],
      ['claude:tool-start', call, nobody],
      ['claude:tool-start', call, {}],
    ] as const) {
      received.length = 0;
      const result = await run([event], environment, JSON.stringify(payload));
      assert.deepEqual([result.code, result.out, result.err], [0, '', ''], `${event} ${JSON.stringify(environment).length}`);
    }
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

  it('sends the token only after the listener proves it is the coordinator: a squatter on the old port gets none', async () => {
    received.length = 0;
    squatted.length = 0;
    const result = await run(['claude:permission'], { ...env(), AGENT_HANGAR_URL: `http://127.0.0.1:${squatterPort}/` }, '{"message":"secret prompt"}');
    assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
    assert.equal(squatted.length, 1, 'only the challenge');
    assert.match(squatted[0]!.url, /\/challenge$/);
    assert.equal(squatted[0]!.headers['authorization'], undefined);
    assert.ok(!squatted[0]!.body.includes('secret prompt') && !squatted[0]!.body.includes(TOKEN));
    assert.equal(received.length, 0);
  });

  it('follows coordinator.json to a coordinator that came back on another port', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ah-notify-'));
    try {
      const file = path.join(dir, 'coordinator.json');
      writeFileSync(file, JSON.stringify({ schemaVersion: 1, instanceId: 'i1', pid: process.pid, host: '127.0.0.1', port, protocol: 1, version: '0.0.0', startedAt: new Date().toISOString() }));
      received.length = 0;
      squatted.length = 0;
      await run(['claude:stop'], { ...env(), AGENT_HANGAR_URL: `http://127.0.0.1:${squatterPort}/`, AGENT_HANGAR_DISCOVERY: file }, '{}');
      assert.equal(received.length, 1, 'delivered to the coordinator discovery names');
      assert.equal(squatted.length, 0, 'and the old port was never asked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('only reports to a loopback http coordinator, with a well-formed session ID and token', () => {
    assert.deepEqual(notifyTarget(env())?.origins, [`http://127.0.0.1:${port}`]);
    assert.ok(notifyTarget({ ...env(), AGENT_HANGAR_URL: 'http://[::1]:4317/' }));
    for (const url of ['http://example.com:4317/', 'https://127.0.0.1:4317/', 'http://127.0.0.1/', 'http://localhost:4317/', 'http://127.0.0.1:4317/x', 'http://u:p@127.0.0.1:4317/', 'nonsense']) {
      assert.equal(notifyTarget({ ...env(), AGENT_HANGAR_URL: url }), undefined, url);
    }
    assert.equal(notifyTarget({ ...env(), AGENT_HANGAR_SESSION_ID: '../x' }), undefined);
    assert.equal(notifyTarget({ ...env(), AGENT_HANGAR_HOOK_TOKEN: 'short' }), undefined);
  });

  it('keeps the tool_use_id of a payload too big to read, and nothing else of it', () => {
    const big = JSON.stringify({ session_id: 'x', tool_use_id: 'toolu_9', tool_response: { stdout: 'z'.repeat(200_000) } });
    assert.deepEqual(parsePayload(big), { tool_use_id: 'toolu_9', hangar_cut: true });
    // Claude Code's order: the ID and tool name after a 100 KB command are still found (scanned, not sent).
    const pre = JSON.stringify({ session_id: 'x', tool_name: 'Bash', tool_input: { command: 'z'.repeat(100_000) }, tool_use_id: 'toolu_big' });
    assert.deepEqual(parsePayload(pre), { tool_use_id: 'toolu_big', tool_name: 'Bash', hangar_cut: true });
    // Past the scan limit, a nested one, or one with other characters: none.
    assert.equal(parsePayload(JSON.stringify({ tool_response: { stdout: 'z'.repeat(NOTIFY_LIMITS.maxScanBytes) }, tool_use_id: 'late' })), null);
    assert.equal(parsePayload(`{"tool_input":{"tool_use_id":"forged"},"x":"${'z'.repeat(200_000)}"}`), null);
    assert.equal(parsePayload('{"tool_use_id":"a b","x":'), null);
    assert.deepEqual(parsePayload('{"tool_use_id":"t1","x":'), { tool_use_id: 't1', hangar_cut: true }, 'invalid JSON keeps it too');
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
