import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FrameDecoder,
  HOST_FRAME,
  HOST_LIMITS,
  decodeHostOutputFrame,
  encodeFrame,
  encodeHostOutputFrame,
  encodeJsonFrame,
  handshakeProofInput,
  parseAttachResult,
  parseTailResult,
  parseChallenge,
  parseHello,
  parseHostRequest,
  parseHostInfo,
  parseHostServerMessage,
  parseSessionInfoList,
  parseWelcome,
} from '../../src/protocol/index.ts';

const HID = 'h_01JH0000000000000000000000';
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const nonce = 'ab'.repeat(32);

describe('host frames', () => {
  it('decodes frames split across and joined within chunks', () => {
    const a = encodeFrame(HOST_FRAME.json, json({ t: 'x' }));
    const b = encodeFrame(HOST_FRAME.output, new Uint8Array([1, 2, 3]));
    const stream = new Uint8Array([...a, ...b]);
    const decoder = new FrameDecoder();
    const frames = [];
    for (let i = 0; i < stream.length; i += 3) {
      const r = decoder.push(stream.subarray(i, i + 3));
      assert.ok(r.ok);
      frames.push(...r.frames);
    }
    assert.equal(frames.length, 2);
    assert.equal(frames[0]!.type, HOST_FRAME.json);
    assert.deepEqual([...frames[1]!.payload], [1, 2, 3]);
  });

  it('refuses oversized and unknown frames before buffering them', () => {
    const big = new Uint8Array(5);
    new DataView(big.buffer).setUint32(0, HOST_LIMITS.maxFrameBytes + 1);
    big[4] = HOST_FRAME.json;
    assert.deepEqual(new FrameDecoder().push(big), { ok: false, error: 'too_large' });
    assert.deepEqual(new FrameDecoder().push(new Uint8Array([0, 0, 0, 0, 9])), { ok: false, error: 'unknown_type' });
    assert.throws(() => encodeFrame(HOST_FRAME.json, new Uint8Array(HOST_LIMITS.maxFrameBytes + 1)));
  });

  it('round-trips output frames, and rejects malformed ones', () => {
    const frame = encodeHostOutputFrame({ hostId: HID, offset: 2 ** 40 + 5, data: new Uint8Array([104, 105]) });
    const decoded = new FrameDecoder().push(frame);
    assert.ok(decoded.ok);
    assert.deepEqual(decodeHostOutputFrame(decoded.frames[0]!.payload), { hostId: HID, offset: 2 ** 40 + 5, data: new Uint8Array([104, 105]) });
    assert.equal(decodeHostOutputFrame(new Uint8Array([3, 1, 2])), undefined);
    assert.equal(decodeHostOutputFrame(new Uint8Array([2, 0x68, 0x5f, 0, 0, 0, 0, 0, 0, 0, 0])), undefined, 'bad host ID');
    assert.throws(() => encodeHostOutputFrame({ hostId: 'nope', offset: 0, data: new Uint8Array() }));
  });
});

describe('handshake messages', () => {
  it('binds the protocol, role and both nonces', () => {
    const a = handshakeProofInput('coordinator', nonce, 'cd'.repeat(32));
    assert.notEqual(a, handshakeProofInput('host', nonce, 'cd'.repeat(32)));
    assert.notEqual(a, handshakeProofInput('coordinator', 'cd'.repeat(32), nonce));
    assert.ok(a.startsWith('agent-hangar.host.v1\u0000'));
  });

  it('parses challenge, hello and welcome strictly', () => {
    assert.ok(parseChallenge(json({ t: 'challenge', protocol: 'agent-hangar.host.v1', hostNonce: nonce })).ok);
    assert.equal(parseChallenge(json({ t: 'challenge', protocol: 'p', hostNonce: 'short' })).ok, false);
    assert.ok(parseHello(json({ t: 'hello', role: 'coordinator', clientNonce: nonce, proof: nonce })).ok);
    assert.equal(parseHello(json({ t: 'hello', role: 'host', clientNonce: nonce, proof: nonce })).ok, false, 'only coordinators say hello');
    assert.equal(parseHello(json({ t: 'hello', role: 'coordinator', clientNonce: nonce, proof: nonce, extra: 1 })).ok, false);
    assert.equal(parseHello(json({ t: 'hello', role: 'coordinator', clientNonce: nonce, proof: 'AB'.repeat(32) })).ok, false, 'lower-case hex only');
    assert.ok(parseWelcome(json({ t: 'welcome', hostInstanceId: 'abc_-1', proof: nonce })).ok);
    assert.equal(parseWelcome(json({ t: 'welcome', hostInstanceId: 'a b', proof: nonce })).ok, false);
    assert.equal(parseHello(new Uint8Array([0xff, 0xfe])).ok, false, 'invalid UTF-8');
    assert.equal(parseHello(json({ t: 'hello', role: 'coordinator', clientNonce: nonce, proof: nonce, __proto__: 1 })).ok, true, 'JSON.stringify drops __proto__');
    assert.equal(parseHello(new TextEncoder().encode('{"t":"hello","__proto__":{}}')).ok, false);
  });
});

describe('parseHostRequest', () => {
  const spawn = { t: 'req', id: 1, op: 'spawn', argv: ['/bin/sh', '-c', 'echo hi'], cwd: '/tmp', env: { TERM: 'xterm' }, cols: 80, rows: 24 };
  const ok = (value: unknown) => {
    const r = parseHostRequest(json(value));
    assert.ok(r.ok, JSON.stringify(r));
    return r.value;
  };
  const bad = (value: unknown, reason?: string) => {
    const r = parseHostRequest(json(value));
    assert.equal(r.ok, false, JSON.stringify(value));
    if (reason !== undefined && !r.ok) assert.equal(r.reason, reason);
  };

  it('accepts each operation', () => {
    assert.deepEqual(ok(spawn).request, { op: 'spawn', argv: spawn.argv, cwd: '/tmp', env: { TERM: 'xterm' }, cols: 80, rows: 24 });
    assert.deepEqual(ok({ ...spawn, cwd: 'C:\\Users\\me' }).request.op, 'spawn');
    assert.deepEqual(ok({ t: 'req', id: 2, op: 'list' }).request, { op: 'list' });
    assert.deepEqual(ok({ t: 'req', id: 3, op: 'write', hostId: HID, data: 'ls\r' }).request, { op: 'write', hostId: HID, data: 'ls\r' });
    assert.deepEqual(ok({ t: 'req', id: 4, op: 'resize', hostId: HID, cols: 100, rows: 30 }).request, { op: 'resize', hostId: HID, cols: 100, rows: 30 });
    assert.deepEqual(ok({ t: 'req', id: 5, op: 'attach', hostId: HID, fromOffset: 42 }).request, { op: 'attach', hostId: HID, fromOffset: 42 });
    for (const op of ['kill', 'detach', 'forget']) assert.deepEqual(ok({ t: 'req', id: 6, op, hostId: HID }).request, { op, hostId: HID });    assert.deepEqual(ok({ t: 'req', id: 7, op: 'da1', hostId: HID, answer: true, fromOffset: 0, toOffset: 9 }).request, { op: 'da1', hostId: HID, answer: true, fromOffset: 0, toOffset: 9 });
    for (const extra of [{ answer: 'yes', fromOffset: 0, toOffset: 0 }, { answer: true, fromOffset: -1, toOffset: 0 }, { answer: true, fromOffset: 0 }, { answer: false, fromOffset: 0, toOffset: 0, more: 1 }]) {
      bad({ t: 'req', id: 8, op: 'da1', hostId: HID, ...extra }, 'bad_da1');
    }
  });

  it('refuses malformed requests', () => {
    bad({ ...spawn, id: 0 }, 'bad_id');
    bad({ ...spawn, id: 1.5 }, 'bad_id');
    bad({ ...spawn, op: 'exec' }, 'unknown_op');
    bad({ ...spawn, extra: true }, 'unexpected_keys');
    bad({ ...spawn, argv: [] }, 'bad_argv');
    bad({ ...spawn, argv: [''] }, 'bad_argv');
    bad({ ...spawn, argv: ['/bin/sh', 'a\u0000b'] }, 'bad_argv');
    bad({ ...spawn, argv: '/bin/sh -c x' }, 'bad_argv', );
    bad({ ...spawn, argv: Array(HOST_LIMITS.maxArgv + 1).fill('x') }, 'bad_argv');
    bad({ ...spawn, cwd: 'relative/dir' }, 'bad_cwd');
    bad({ ...spawn, cwd: 'C:relative' }, 'bad_cwd');
    bad({ ...spawn, env: { 'A=B': 'x' } }, 'bad_env');
    bad({ ...spawn, env: { A: 1 } }, 'bad_env');
    bad({ ...spawn, env: { A: 'x\u0000y' } }, 'bad_env');
    bad({ ...spawn, cols: 1 }, 'bad_size');
    bad({ ...spawn, rows: 201 }, 'bad_size');
    bad({ t: 'req', id: 2, op: 'list', x: 1 }, 'unexpected_keys');
    bad({ t: 'req', id: 3, op: 'write', hostId: 'h_bad', data: 'x' }, 'bad_write');
    bad({ t: 'req', id: 3, op: 'write', hostId: HID, data: 'x'.repeat(HOST_LIMITS.maxWriteChars + 1) }, 'bad_write');
    bad({ t: 'req', id: 5, op: 'attach', hostId: HID, fromOffset: -1 }, 'bad_attach');
    bad({ t: 'req', id: 6, op: 'kill', hostId: HID, signal: 9 }, 'bad_host_id');
    bad({ t: 'res', id: 1, ok: true, result: null }, 'not_request');
    assert.equal(parseHostRequest(new TextEncoder().encode('{"t":"req","id":1,"op":"list","constructor":{}}')).ok, false);
  });
});

describe('host server messages', () => {
  it('parses responses and events', () => {
    assert.deepEqual(parseHostServerMessage(json({ t: 'res', id: 1, ok: true, result: [1] })), { ok: true, value: { t: 'res', id: 1, ok: true, result: [1] } });
    const err = parseHostServerMessage(json({ t: 'res', id: 2, ok: false, error: { code: 'unknown_session', message: 'm' } }));
    assert.ok(err.ok && err.value.t === 'res' && !err.value.ok && err.value.error.code === 'unknown_session');
    assert.equal(parseHostServerMessage(json({ t: 'res', id: 2, ok: false, error: { code: 'pwned', message: 'm' } })).ok, false);
    assert.deepEqual(parseHostServerMessage(json({ t: 'exit', hostId: HID, exitCode: 0 })), { ok: true, value: { t: 'exit', hostId: HID, exitCode: 0 } });
    assert.deepEqual(parseHostServerMessage(json({ t: 'exit', hostId: HID, exitCode: 0, signal: 15 })), { ok: true, value: { t: 'exit', hostId: HID, exitCode: 0, signal: 15 } });
    assert.ok(parseHostServerMessage(json({ t: 'dropped', hostId: HID, reason: 'slow' })).ok);
    assert.equal(parseHostServerMessage(json({ t: 'welcome', hostInstanceId: 'x', proof: nonce })).ok, false);
    assert.ok(parseHostServerMessage(encodeJsonFrame({ t: 'exit', hostId: HID, exitCode: 1 }).subarray(5)).ok);
  });

  it('validates list and attach results', () => {
    const info = { hostId: HID, pid: 5, cols: 80, rows: 24, startedAt: '2026-12-30T00:00:00.000Z', endOffset: 3, running: false, exitCode: 2 };
    assert.deepEqual(parseSessionInfoList([info]), [info]);
    // argv and cwd are not part of a session's info (security review of PR #4: a full list must fit a frame).
    assert.deepEqual(parseSessionInfoList([{ ...info, argv: ['a'], cwd: '/x' }]), [info]);
    assert.equal(parseSessionInfoList([{ ...info, pid: -1 }]), undefined);
    assert.equal(parseSessionInfoList({}), undefined);
    assert.deepEqual(parseAttachResult({ startOffset: 1, endOffset: 4, gap: true }), { startOffset: 1, endOffset: 4, gap: true });
    assert.equal(parseAttachResult({ startOffset: 1 }), undefined);
    // A gap's mode preamble: only private-mode sets pass; anything else (a title, a clear, text) is refused.
    assert.deepEqual(parseAttachResult({ startOffset: 1, endOffset: 4, gap: true, preamble: '\x1b[?1049h\x1b[?25l' }), { startOffset: 1, endOffset: 4, gap: true, preamble: '\x1b[?1049h\x1b[?25l' });
    for (const preamble of ['\x1b]0;evil\x07', '\x1b[2J', 'text', '\x1b[?1049h'.repeat(17), 5]) {
      assert.equal(parseAttachResult({ startOffset: 1, endOffset: 4, gap: true, preamble }), undefined, JSON.stringify(preamble));
    }
  });
});

describe('limits from the security review of PR #4', () => {
  const spawn = { t: 'req', id: 1, op: 'spawn', argv: ['/bin/agent'], cwd: '/tmp', env: {}, cols: 80, rows: 24 };
  const parse = (v: unknown) => parseHostRequest(new TextEncoder().encode(JSON.stringify(v)));

  it('refuses a spawn whose argv, cwd and env together pass maxSpawnBytes', () => {
    const arg = 'a'.repeat(30 * 1024);
    assert.equal(parse({ ...spawn, argv: ['/bin/agent', arg, arg, arg] }).ok, true);
    const r = parse({ ...spawn, argv: ['/bin/agent', arg, arg, arg, arg, arg] });
    assert.deepEqual(r, { ok: false, reason: 'spawn_too_large' });
    const env = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`V${i}`, arg]));
    assert.deepEqual(parse({ ...spawn, env }), { ok: false, reason: 'spawn_too_large' });
  });

  it('the decoder honours a lowered limit and is linear for a frame sent a byte at a time', () => {
    const d = new FrameDecoder(HOST_LIMITS.maxHandshakeFrameBytes);
    assert.deepEqual(d.push(encodeFrame(HOST_FRAME.json, new Uint8Array(HOST_LIMITS.maxHandshakeFrameBytes + 1)).subarray(0, 5)), { ok: false, error: 'too_large' });

    const big = new FrameDecoder();
    const frame = encodeFrame(HOST_FRAME.output, new Uint8Array(512 * 1024).fill(7));
    // CPU time, not wall time: on a shared runner, time spent waiting for the CPU isn't the decoder's. A quadratic
    // decoder copies ~10^11 bytes here, far past the limit either way.
    const started = process.cpuUsage();
    let frames = 0;
    for (let i = 0; i < frame.length; i++) {
      const r = big.push(frame.subarray(i, i + 1));
      assert.ok(r.ok);
      frames += r.frames.length;
    }
    assert.equal(frames, 1);
    assert.equal(big.bufferedBytes, 0);
    const cpu = process.cpuUsage(started);
    const ms = (cpu.user + cpu.system) / 1000;
    assert.ok(ms < 2000, `${ms} ms of CPU`);
  });

  it('decodes frames split across and packed into chunks', () => {
    const a = encodeFrame(HOST_FRAME.json, new TextEncoder().encode('{"a":1}'));
    const b = encodeFrame(HOST_FRAME.json, new TextEncoder().encode('{"b":22}'));
    const all = new Uint8Array([...a, ...b]);
    for (let cut = 1; cut < all.length; cut++) {
      const d = new FrameDecoder();
      const r1 = d.push(all.subarray(0, cut));
      const r2 = d.push(all.subarray(cut));
      assert.ok(r1.ok && r2.ok);
      const got = [...r1.frames, ...r2.frames].map((f) => new TextDecoder().decode(f.payload));
      assert.deepEqual(got, ['{"a":1}', '{"b":22}']);
    }
  });
});

describe('tail', () => {
  it('parses a bounded request and a checked result', () => {
    const req = (r: Record<string, unknown>) => parseHostRequest(new TextEncoder().encode(JSON.stringify({ t: 'req', id: 1, ...r })));
    assert.deepEqual(req({ op: 'tail', hostId: HID, bytes: 10 }), { ok: true, value: { id: 1, request: { op: 'tail', hostId: HID, bytes: 10 } } });
    for (const bytes of [0, -1, HOST_LIMITS.maxTailBytes + 1, 1.5, '10']) assert.equal(req({ op: 'tail', hostId: HID, bytes }).ok, false, String(bytes));
    assert.deepEqual(parseTailResult({ startOffset: 2, endOffset: 5, data: 'YWJj', preamble: '\x1b[?2004h' }), { startOffset: 2, endOffset: 5, data: 'YWJj', preamble: '\x1b[?2004h' });
    for (const bad of [
      { startOffset: 6, endOffset: 5, data: '' },
      { startOffset: 0, endOffset: 5, data: 'not base64!' },
      { startOffset: 0, endOffset: 5, data: 'YWJ' },
      { startOffset: 0, endOffset: 5, data: '', preamble: '\x1b]0;t\x07' },
      { startOffset: 0, endOffset: 5, data: 'A'.repeat(Math.ceil(HOST_LIMITS.maxTailBytes / 3) * 4 + 4) },
    ]) assert.equal(parseTailResult(bad), undefined, JSON.stringify(bad).slice(0, 60));
  });
});

describe('info and drain', () => {
  it('parse as requests with no arguments', () => {
    for (const op of ['info', 'drain']) {
      const ok = parseHostRequest(new TextEncoder().encode(JSON.stringify({ t: 'req', id: 1, op })));
      assert.deepEqual(ok, { ok: true, value: { id: 1, request: { op } } });
      assert.equal(parseHostRequest(new TextEncoder().encode(JSON.stringify({ t: 'req', id: 1, op, hostId: 'x' }))).ok, false);
    }
  });

  it('parseHostInfo takes exactly the reported fields', () => {
    const info = { protocol: 'agent-hangar.host.v1', versionId: '0.1.0-0123456789abcdef', instanceId: 'abc_DEF-1', pid: 42, draining: false, sessions: 2, running: 1 };
    assert.deepEqual(parseHostInfo(info), info);
    assert.equal(parseHostInfo({ ...info, extra: 1 }), undefined);
    assert.equal(parseHostInfo({ ...info, versionId: '../x' }), undefined);
    assert.equal(parseHostInfo({ ...info, pid: 0 }), undefined);
    assert.equal(parseHostInfo({ ...info, draining: 'no' }), undefined);
  });
});
