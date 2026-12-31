import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import type { HostRequestError } from '../../src/host/client.ts';
import { HostClient, HostHandshakeError, isTransient } from '../../src/host/client.ts';
import { HostServer } from '../../src/host/server.ts';
import { BackendUnavailableError } from '../../src/host/backend.ts';
import { hostEndpoint } from '../../src/platform/ipc.ts';
import { FrameDecoder, encodeFrame, encodeJsonFrame, handshakeProofInput, HOST_FRAME, HOST_LIMITS, type OutputChunk } from '../../src/protocol/index.ts';
import { FakeBackend } from './fake-backend.ts';

const root = mkdtempSync(path.join(tmpdir(), 'ah-host-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;
const freshEndpoint = () => {
  const dir = path.join(root, String(counter++));
  return hostEndpoint({ state: path.join(dir, 'state'), runtime: path.join(dir, 'run'), config: path.join(dir, 'config') });
};
const CWD = process.platform === 'win32' ? 'C:\\' : '/';
const spawnReq = { argv: ['agent', '--flag'], cwd: CWD, env: { A: '1' }, cols: 80, rows: 24 };
const text = (chunks: OutputChunk[]) => chunks.map((c) => new TextDecoder().decode(c.data)).join('');
const tick = () => new Promise((r) => setTimeout(r, 20));

/** Runs the coordinator side of the handshake by hand and returns the raw socket. */
function rawHandshake(at: string, key: Buffer): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(at);
    const decoder = new FrameDecoder();
    const clientNonce = randomBytes(32).toString('hex');
    s.on('error', reject);
    s.on('data', (chunk) => {
      const r = decoder.push(chunk);
      if (!r.ok) return reject(new Error(r.error));
      for (const frame of r.frames) {
        const message = JSON.parse(new TextDecoder().decode(frame.payload)) as { t: string; hostNonce?: string };
        if (message.t === 'challenge') {
          const proof = createHmac('sha256', key).update(handshakeProofInput('coordinator', message.hostNonce!, clientNonce)).digest('hex');
          s.write(encodeJsonFrame({ t: 'hello', role: 'coordinator', clientNonce, proof }));
        } else if (message.t === 'welcome') {
          s.removeAllListeners('data');
          s.resume();
          resolve(s);
        }
      }
    });
  });
}

let backend: FakeBackend;
let server: HostServer;
let endpoint: string;
let secret: Buffer;
const clients: HostClient[] = [];
const client = async () => {
  const c = await HostClient.connect(endpoint, secret);
  clients.push(c);
  return c;
};

beforeEach(async () => {
  backend = new FakeBackend();
  secret = randomBytes(32);
  server = new HostServer({ backend, secret, ringBytes: 64, maxSessions: 3, killTimeouts: { hangupMs: 50, termMs: 50, killMs: 50 } });
  endpoint = freshEndpoint();
  await server.listen(endpoint);
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await server.close();
});

describe('handshake', () => {
  it('accepts a client with the secret and gives it the instance ID', async () => {
    const c = await client();
    assert.equal(c.hostInstanceId, server.instanceId);
  });

  it('closes on a client with the wrong secret', async () => {
    const started = Date.now();
    await assert.rejects(HostClient.connect(endpoint, randomBytes(32), { retryMs: 0 }), HostHandshakeError);
    assert.ok(Date.now() - started < 1500);
  });

  it('client refuses an impostor that cannot prove the secret', async () => {
    const impostor = new HostServer({ backend, secret: randomBytes(32) });
    const other = freshEndpoint();
    await impostor.listen(other);
    try {
      // The impostor closes us (our proof doesn't match its secret) before it could answer; either way we refuse.
      await assert.rejects(HostClient.connect(other, secret, { retryMs: 0 }));
    } finally {
      await impostor.close();
    }
  });

  it('closes a connection that sends a request before the handshake, or garbage', async () => {
    for (const bytes of [encodeJsonFrame({ t: 'req', id: 1, op: 'list' }), encodeFrame(HOST_FRAME.output, new Uint8Array(3)), new Uint8Array([255, 255, 255, 255, 1])]) {
      const closed = await new Promise<boolean>((resolve) => {
        const s = connect(endpoint);
        s.on('data', () => s.write(bytes));
        s.on('close', () => resolve(true));
        setTimeout(() => resolve(false), 1500);
      });
      assert.ok(closed);
    }
  });

  it('closes a client that never answers the challenge', async () => {
    const started = Date.now();
    await new Promise<void>((resolve) => {
      const s = connect(endpoint);
      s.resume(); // read (and ignore) the challenge, so the remote close is seen
      s.on('close', () => resolve());
    });
    assert.ok(Date.now() - started >= 1900);
  });
});

describe('sessions', () => {
  it('spawns, lists, writes and resizes', async () => {
    const c = await client();
    const info = await c.spawn(spawnReq);
    assert.match(info.hostId, /^h_/);
    assert.equal(info.running, true);
    const proc = backend.processes[0]!;
    assert.deepEqual([proc.options.file, proc.options.args, proc.options.cwd], ['agent', ['--flag'], CWD]);
    await c.write(info.hostId, 'hi\r');
    await c.resize(info.hostId, 100, 40);
    assert.deepEqual(proc.written, ['hi\r']);
    assert.deepEqual(proc.size, [100, 40]);
    const [listed] = await c.list();
    assert.equal(listed!.cols, 100);
  });

  it('answers DA1 only while told to; on the switch, the queries read since an offset first, in order', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    const proc = backend.processes[0]!;
    proc.emit('start\x1b[c'); // ends at 8
    proc.emit('\x1b[0c\x1b[>c\x1b[=c\x1b[1c'); // DA1 ends at 12; DA2, DA3 and CSI 1 c are not DA1
    assert.deepEqual(proc.written, [], 'a new session: not answering');
    assert.equal(await c.da1(hostId, true, 8, Number.MAX_SAFE_INTEGER), 24, 'the switch answers with the output offset');
    assert.deepEqual(proc.written, ['\x1b[?1;2c'], 'the query read after offset 8 only');
    proc.emit('\x1b[');
    proc.emit('c');
    assert.equal(proc.written.length, 2, 'then at once, also split across reads');
    assert.equal(await c.da1(hostId, false, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), 27);
    proc.emit('\x1b[c');
    assert.equal(proc.written.length, 2, 'not while a tab answers');
    assert.equal(await c.da1(hostId, true, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), 30);
    assert.equal(proc.written.length, 2, 'and not the queries the tab had');
    // Not answering, with a range: the queries in it are answered (a gap no tab saw), later ones kept for later.
    await c.da1(hostId, false, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    proc.emit('\x1b[c\x1b[c'); // end at 33 and 36
    assert.equal(await c.da1(hostId, false, 30, 33), 36);
    assert.equal(proc.written.length, 3, 'the one in (30, 33]');
    await c.da1(hostId, true, 33, Number.MAX_SAFE_INTEGER);
    assert.equal(proc.written.length, 4, 'then the one kept, once');
  });

  it('attaches with replay from an offset, then streams live output in order', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    const proc = backend.processes[0]!;
    proc.emit('hello ');
    proc.emit('world');
    const chunks: OutputChunk[] = [];
    c.on('data', (chunk) => chunks.push(chunk));
    assert.deepEqual(await c.attach(hostId, 6), { startOffset: 6, endOffset: 11, gap: false });
    proc.emit('!');
    await tick();
    assert.equal(text(chunks), 'world!');
    assert.deepEqual(chunks.map((ch) => ch.offset), [6, 11]);
    await c.detach(hostId);
    proc.emit('?');
    await tick();
    assert.equal(text(chunks), 'world!');
  });

  it('reports a gap when the offset was evicted', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    backend.processes[0]!.emit('x'.repeat(100)); // ring is 64 bytes
    const result = await c.attach(hostId, 0);
    assert.deepEqual(result, { startOffset: 36, endOffset: 100, gap: true });
  });

  it('after a gap, says which modes are in force where the replay starts (section 7)', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    // Full-screen program: the alternate screen and bracketed paste were switched on long before what the ring
    // still holds. (Checkpoints come every 4 KiB, more than this 64-byte ring holds, so the replay starts at the
    // ring with the modes now; test/host/vt.test.ts covers the checkpoints.)
    backend.processes[0]!.emit('\x1b[?1049h\x1b[?2004h' + 'x'.repeat(100));
    const result = await c.attach(hostId, 0);
    assert.deepEqual(result, { startOffset: 116 - 64, endOffset: 116, gap: true, preamble: '\x1b[?1049h\x1b[?2004h' });
  });

  it('tail: the last bytes of output, from the start when they fit, with the modes when they start later', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    backend.processes[0]!.emit('\x1b[?1049h' + 'y'.repeat(20));
    assert.deepEqual(await c.tail(hostId, 1000), { startOffset: 0, endOffset: 28, data: Buffer.from('\x1b[?1049h' + 'y'.repeat(20)).toString('base64') });
    const cut = await c.tail(hostId, 5);
    assert.deepEqual(cut, { startOffset: 23, endOffset: 28, data: Buffer.from('yyyyy').toString('base64'), preamble: '\x1b[?1049h' });
    // It works after the exit too: that is when the coordinator keeps it.
    backend.processes[0]!.exit({ exitCode: 0 });
    await tick();
    assert.equal((await c.tail(hostId, 5))?.endOffset, 28);
  });

  it('broadcasts exit to every client, keeps the record, and forgets it on request', async () => {
    const a = await client();
    const b = await client();
    const { hostId } = await a.spawn(spawnReq);
    const exits: unknown[] = [];
    b.on('exit', (e) => exits.push(e));
    backend.processes[0]!.exit({ exitCode: 3 });
    await tick();
    assert.deepEqual(exits, [{ hostId, exitCode: 3 }]);
    const [info] = await a.list();
    assert.deepEqual([info!.running, info!.exitCode], [false, 3]);
    await assert.rejects(a.write(hostId, 'x'), (e: HostRequestError) => e.code === 'not_running');
    await a.forget(hostId);
    assert.deepEqual(await a.list(), []);
  });

  it('refuses to forget a running session', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    await assert.rejects(c.forget(hostId), (e: HostRequestError) => e.code === 'not_running');
  });

  it('answers errors for unknown sessions, limits, draining and spawn failures', async () => {
    const c = await client();
    await assert.rejects(c.write('h_01JH0000000000000000000000', 'x'), (e: HostRequestError) => e.code === 'unknown_session');
    for (let i = 0; i < 3; i++) await c.spawn(spawnReq);
    await assert.rejects(c.spawn(spawnReq), (e: HostRequestError) => e.code === 'too_many_sessions');
    backend.processes[0]!.exit({ exitCode: 0 });
    await tick();
    backend.failNext = new Error('ENOENT: agent not found');
    await assert.rejects(c.spawn(spawnReq), (e: HostRequestError) => e.code === 'spawn_failed' && /ENOENT/.test(e.message));
    backend.failNext = new BackendUnavailableError('no pty here');
    await assert.rejects(c.spawn(spawnReq), (e: HostRequestError) => e.code === 'backend_unavailable');
    server.drain();
    await assert.rejects(c.spawn(spawnReq), (e: HostRequestError) => e.code === 'draining');
  });

  it('kill ends the session; the exit event follows', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    const exited = new Promise((resolve) => c.once('exit', resolve));
    await c.kill(hostId);
    // Unix sends SIGHUP first; Windows closes the console, which carries no signal.
    assert.deepEqual(await exited, { hostId, exitCode: 0, ...(process.platform !== 'win32' && { signal: 1 }) });
    // The fake process isn't a real group leader, so the host signalled the leader only.
    assert.equal(backend.processes[0]!.signals.length, 1);
  });

  it('answers a malformed request that has an ID with bad_request and keeps the connection', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    await c.attach(hostId, 0);
    const s = await rawHandshake(endpoint, secret);
    const decoder = new FrameDecoder();
    const answer = new Promise<unknown>((resolve) => {
      s.on('data', (d: Buffer) => {
        const r = decoder.push(d);
        if (r.ok && r.frames.length > 0) resolve(JSON.parse(new TextDecoder().decode(r.frames[0]!.payload)));
      });
    });
    s.write(encodeJsonFrame({ t: 'req', id: 7, op: 'spawn', argv: [''], cwd: CWD, env: {}, cols: 80, rows: 24 } as never));
    assert.deepEqual(await answer, { t: 'res', id: 7, ok: false, error: { code: 'bad_request', message: 'bad_argv' } });
    assert.equal(s.destroyed, false);
    // The typed client's spawn validation failure doesn't cost it its subscriptions either.
    await assert.rejects(c.spawn({ ...spawnReq, env: { 'A=B': 'x' } }), (e: HostRequestError) => e.code === 'bad_request');
    const chunks: OutputChunk[] = [];
    c.on('data', (chunk) => chunks.push(chunk));
    backend.processes[0]!.emit('still here');
    await tick();
    assert.equal(text(chunks), 'still here');
    s.destroy();
  });

  it('closes a connection that sends a request with no usable ID', async () => {
    const s = await rawHandshake(endpoint, secret);
    const closed = new Promise((resolve) => s.once('close', resolve));
    s.write(encodeJsonFrame({ t: 'req', op: 'list' } as never));
    await closed;
  });

  it('an exception while handling a connection closes that connection only', async () => {
    let throwOnce = true;
    const own = new HostServer({
      backend,
      secret,
      log: (line) => {
        if (throwOnce && line.startsWith('bad request')) {
          throwOnce = false;
          throw new Error('boom');
        }
      },
    });
    const at = freshEndpoint();
    await own.listen(at);
    try {
      const good = await HostClient.connect(at, secret);
      clients.push(good);
      const s = await rawHandshake(at, secret);
      const closed = new Promise((resolve) => s.once('close', resolve));
      s.write(encodeJsonFrame({ t: 'req', op: 'list' } as never)); // logs "bad request", which throws
      await closed;
      assert.deepEqual(await good.list(), [], 'the host keeps serving others');
    } finally {
      await own.close();
    }
  });

  it('info reports the copy, draining and counts; drain fires onDrained once the last session is forgotten', async () => {
    let drained = 0;
    const own = new HostServer({ backend, secret, versionId: '1.0.0-0123456789abcdef', onDrained: () => drained++ });
    const at = freshEndpoint();
    await own.listen(at);
    try {
      const c = await HostClient.connect(at, secret);
      clients.push(c);
      assert.deepEqual(await c.info(), { protocol: 'agent-hangar.host.v1', versionId: '1.0.0-0123456789abcdef', instanceId: own.instanceId, pid: process.pid, draining: false, sessions: 0, running: 0 });
      const { hostId } = await c.spawn(spawnReq);
      await c.drain();
      assert.deepEqual([(await c.info()).draining, (await c.info()).running], [true, 1]);
      backend.processes.at(-1)!.exit({ exitCode: 0 });
      await tick();
      assert.equal(drained, 0, 'an exited session not yet forgotten keeps the host');
      await c.forget(hostId);
      await tick();
      assert.equal(drained, 1);
      await c.drain();
      await tick();
      assert.equal(drained, 1, 'reported once');
    } finally {
      await own.close();
    }
  });

  it('draining works with the exited-session cap: evicted and forgotten sessions both count as gone', async () => {
    let drained = 0;
    const own = new HostServer({ backend, secret, maxSessions: 100, onDrained: () => drained++ });
    const at = freshEndpoint();
    await own.listen(at);
    try {
      const c = await HostClient.connect(at, secret);
      clients.push(c);
      const ids: string[] = [];
      for (let i = 0; i < HOST_LIMITS.maxExitedSessions + 8; i++) ids.push((await c.spawn(spawnReq)).hostId);
      await c.drain();
      for (const proc of backend.processes.slice(-ids.length)) proc.exit({ exitCode: 0 });
      await tick();
      const kept = await c.list();
      assert.equal(kept.length, HOST_LIMITS.maxExitedSessions, 'the oldest exited ones were evicted');
      assert.equal(drained, 0);
      for (const s of kept) await c.forget(s.hostId);
      await tick();
      assert.equal(drained, 1);
    } finally {
      await own.close();
    }
  });

  it('the endpoint is a lock: a second host cannot listen while the first is up', async () => {
    const second = new HostServer({ backend, secret });
    await assert.rejects(second.listen(endpoint));
  });
});

describe('limits from the security review of PR #4', () => {
  it('on Windows, refuses a .cmd or .bat argv with a cmd.exe metacharacter (defence in depth)', async () => {
    const own = new HostServer({ backend, secret, platform: 'win32' });
    const at = freshEndpoint();
    await own.listen(at);
    try {
      const d = await HostClient.connect(at, secret);
      clients.push(d);
      for (const arg of ['100%', 'a"b', 'hi!', 'x^y', 'a&b', 'a|b', 'a<b', 'a>b', 'a\nb']) {
        await assert.rejects(d.spawn({ ...spawnReq, argv: ['C:\\tools\\agent.cmd', arg] }), (e: HostRequestError) => e.code === 'spawn_failed', arg);
      }
      await d.spawn({ ...spawnReq, argv: ['C:\\tools\\agent.CMD', '--settings', 'C:\\x y\\s.json'] });
      await d.spawn({ ...spawnReq, argv: ['C:\\tools\\agent.exe', '100%'] });
    } finally {
      await own.close();
    }
  });

  it('the socket is owner-only', { skip: process.platform === 'win32' }, () => {
    assert.equal(statSync(endpoint).mode & 0o777, 0o600);
  });

  it('a response that cannot be encoded becomes an error response, and the host keeps serving', async () => {
    const c = await client();
    // A pid JSON can't encode (a BigInt) makes the spawn response, and then list, fail to encode.
    const bad = new FakeBackend();
    const own = new HostServer({ backend: bad, secret });
    const at = freshEndpoint();
    await own.listen(at);
    try {
      const d = await HostClient.connect(at, secret);
      clients.push(d);
      const original = bad.spawn.bind(bad);
      bad.spawn = (options) => {
        const proc = original(options);
        Object.defineProperty(proc, 'pid', { value: 10n });
        return proc;
      };
      await assert.rejects(d.spawn(spawnReq), (e: HostRequestError) => e.code === 'internal');
      await assert.rejects(d.list(), (e: HostRequestError) => e.code === 'internal');
    } finally {
      await own.close();
    }
    assert.deepEqual(await c.list(), []);
  });

  it('a full list fits in a frame: exited sessions are capped, the oldest evicted (a crash loop)', async () => {
    const c = await client();
    const ids: string[] = [];
    for (let i = 0; i < HOST_LIMITS.maxExitedSessions + 20; i++) {
      const { hostId } = await c.spawn(spawnReq);
      ids.push(hostId);
      backend.processes.at(-1)!.exit({ exitCode: 1 });
    }
    await tick();
    const listed = await c.list();
    assert.equal(listed.length, HOST_LIMITS.maxExitedSessions);
    assert.deepEqual(listed.map((s) => s.hostId), ids.slice(-HOST_LIMITS.maxExitedSessions), 'the newest are kept');
    await assert.rejects(c.attach(ids[0]!, 0), (e: HostRequestError) => e.code === 'unknown_session');
  });

  it('refuses a second attach of the same session on one connection', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    await c.attach(hostId, 0);
    await assert.rejects(c.attach(hostId, 0), (e: HostRequestError) => e.code === 'already_attached');
    await c.detach(hostId);
    await c.attach(hostId, 0);
  });

  it('caps connections still in the handshake by closing the oldest, so a real client gets in promptly', async () => {
    const closedAt: number[] = [];
    const idle = Array.from({ length: HOST_LIMITS.maxPendingHandshakes }, (_, i) =>
      connect(endpoint)
        .on('error', () => {})
        .on('close', () => (closedAt[i] = Date.now()))
        .resume(), // read, so the remote close is seen
    );
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    await client();
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    await tick();
    assert.ok(closedAt.some((t) => t !== undefined), 'a silent connection was closed to make room');
    for (const s of idle) s.destroy();
  });

  it('connect retries a transient socket error but not an endpoint nobody serves', async () => {
    const started = Date.now();
    await assert.rejects(HostClient.connect(freshEndpoint(), secret), (e: NodeJS.ErrnoException) => e.code === 'ENOENT' || e.code === 'ECONNREFUSED');
    assert.ok(Date.now() - started < 1000, 'no retry for a missing host');
    // A reset can't be forced on a Unix socket or pipe, so the classification is checked directly.
    for (const code of ['EAGAIN', 'EPIPE', 'ECONNRESET']) assert.equal(isTransient(Object.assign(new Error(code), { code })), true, code);
    for (const code of ['ENOENT', 'ECONNREFUSED', 'EACCES']) assert.equal(isTransient(Object.assign(new Error(code), { code })), false, code);
    assert.equal(isTransient(new HostHandshakeError('closed', true)), true);
    assert.equal(isTransient(new HostHandshakeError('the host failed to prove it holds the secret')), false);
  });

  it('the client times out a request the host never answers', async () => {
    // A host that completes the handshake and then ignores requests.
    const { createServer } = await import('node:net');
    const at = freshEndpoint();
    const silent = createServer((socket) => {
      const hostNonce = randomBytes(32).toString('hex');
      socket.write(encodeJsonFrame({ t: 'challenge', protocol: 'agent-hangar.host.v1', hostNonce }));
      const decoder = new FrameDecoder();
      socket.on('data', (d) => {
        const r = decoder.push(d);
        if (!r.ok) return;
        for (const f of r.frames) {
          const m = JSON.parse(new TextDecoder().decode(f.payload)) as { t: string; clientNonce?: string };
          if (m.t !== 'hello') continue;
          const proof = createHmac('sha256', secret).update(handshakeProofInput('host', hostNonce, m.clientNonce!)).digest('hex');
          socket.write(encodeJsonFrame({ t: 'welcome', hostInstanceId: 'silent', proof }));
        }
      });
    });
    await new Promise<void>((resolve) => silent.listen(at, resolve));
    try {
      const c = await HostClient.connect(at, secret, { requestTimeoutMs: 200 });
      clients.push(c);
      await assert.rejects(c.list(), /did not answer list/);
    } finally {
      for (const c of clients.splice(0)) c.close();
      await new Promise((r) => silent.close(r));
    }
  });

  it('closes a connection with a pre-handshake frame over the small limit', async () => {
    const closed = await new Promise<boolean>((resolve) => {
      const s = connect(endpoint);
      s.on('data', () => s.write(encodeFrame(HOST_FRAME.json, new Uint8Array(HOST_LIMITS.maxHandshakeFrameBytes + 1)).subarray(0, 5)));
      s.on('close', () => resolve(true));
      setTimeout(() => resolve(false), 1500);
    });
    assert.ok(closed);
  });

  it('pauses the PTY for a reader that is behind, resumes it once under the low-water mark', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    const proc = backend.processes[0]!;
    const raw = await rawHandshake(endpoint, secret);
    raw.pause(); // stop reading
    raw.write(encodeJsonFrame({ t: 'req', id: 1, op: 'attach', hostId, fromOffset: 0 }));
    await tick();
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    for (let i = 0; i < 64 && !proc.paused; i++) {
      proc.emit(chunk);
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(proc.paused, true, 'paused while the reader is behind');
    raw.resume();
    raw.on('data', () => {});
    for (let i = 0; i < 100 && proc.paused; i++) await tick();
    assert.equal(proc.paused, false, 'resumed once it caught up');
    raw.destroy();
  });

  it('drops a subscriber that stays behind, and resumes the PTY', async () => {
    const own = new HostServer({ backend, secret, slowSubscriberMs: 300 });
    const at = freshEndpoint();
    await own.listen(at);
    try {
      const c = await HostClient.connect(at, secret);
      clients.push(c);
      const { hostId } = await c.spawn(spawnReq);
      const proc = backend.processes.at(-1)!;
      const raw = await rawHandshake(at, secret);
      raw.pause();
      raw.write(encodeJsonFrame({ t: 'req', id: 1, op: 'attach', hostId, fromOffset: 0 }));
      await tick();
      const chunk = new Uint8Array(64 * 1024).fill(0x63);
      for (let i = 0; i < 48; i++) proc.emit(chunk); // ~3 MiB: over the high-water mark, under the hard cap
      assert.equal(proc.paused, true);
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(proc.paused, false, 'resumed once the slow subscriber was dropped');
      // The connection stays open and, once read, says it was dropped.
      const decoder = new FrameDecoder();
      const dropped = new Promise<unknown>((resolve) => {
        raw.on('data', (d: Buffer) => {
          const r = decoder.push(d);
          if (!r.ok) return;
          for (const f of r.frames) {
            if (f.type !== HOST_FRAME.json) continue;
            const m = JSON.parse(new TextDecoder().decode(f.payload)) as { t: string };
            if (m.t === 'dropped') resolve(m);
          }
        });
      });
      raw.resume();
      assert.deepEqual(await dropped, { t: 'dropped', hostId, reason: 'slow' });
      raw.destroy();
    } finally {
      await own.close();
    }
  });

  it('closes a connection whose unsent output passes the hard cap', async () => {
    const c = await client();
    const { hostId } = await c.spawn(spawnReq);
    const proc = backend.processes[0]!;
    const raw = await rawHandshake(endpoint, secret);
    raw.pause();
    const closed = new Promise<void>((resolve) => raw.once('close', () => resolve()));
    raw.write(encodeJsonFrame({ t: 'req', id: 1, op: 'attach', hostId, fromOffset: 0 }));
    await tick();
    // The fake ignores pause(), like a program writing faster than the PTY can be stopped.
    const chunk = new Uint8Array(64 * 1024).fill(0x62);
    for (let i = 0; i < 400; i++) proc.emit(chunk);
    // Now read: a paused socket wouldn't see the close. What arrives is cut off well before all 25 MiB.
    let received = 0;
    raw.on('data', (d: Buffer) => (received += d.length));
    raw.resume();
    await closed;
    assert.ok(received < HOST_LIMITS.maxConnectionBufferBytes + 2 * 1024 * 1024, `${received} bytes arrived`);
  });
});
