import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import type { HostRequestError } from '../../src/host/client.ts';
import { HostClient, HostHandshakeError } from '../../src/host/client.ts';
import { HostServer } from '../../src/host/server.ts';
import { BackendUnavailableError } from '../../src/host/backend.ts';
import { hostEndpoint } from '../../src/platform/ipc.ts';
import { FrameDecoder, encodeFrame, encodeJsonFrame, handshakeProofInput, HOST_FRAME, type OutputChunk } from '../../src/protocol/index.ts';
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
    await assert.rejects(HostClient.connect(endpoint, randomBytes(32)), HostHandshakeError);
  });

  it('client refuses an impostor that cannot prove the secret', async () => {
    const impostor = new HostServer({ backend, secret: randomBytes(32) });
    const other = freshEndpoint();
    await impostor.listen(other);
    try {
      // The impostor closes us (our proof doesn't match its secret) before it could answer; either way we refuse.
      await assert.rejects(HostClient.connect(other, secret));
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

  it('closes a client that sends a malformed request after a valid handshake', async () => {
    const s = await rawHandshake(endpoint, secret);
    const closed = new Promise((resolve) => s.once('close', resolve));
    s.write(encodeJsonFrame({ t: 'req', id: 1, op: 'list', extra: true } as never));
    await closed;
  });

  it('the endpoint is a lock: a second host cannot listen while the first is up', async () => {
    const second = new HostServer({ backend, secret });
    await assert.rejects(second.listen(endpoint));
  });
});
