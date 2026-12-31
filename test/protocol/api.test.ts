import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TERMINAL_SIZE, parseLaunchRequest, parseSessionPatch, sessionIdFromPath } from '../../src/protocol/api.ts';
import { parseStopRequest } from '../../src/protocol/http.ts';
import { sanitizeSessionRecord } from '../../src/protocol/storage.ts';

describe('session API bodies', () => {
  it('launch: kind allowlist, a path, optional name, group and size; nothing else', () => {
    assert.deepEqual(parseLaunchRequest({ kind: 'claude', cwd: '/w' }), { kind: 'claude', cwd: '/w', cols: TERMINAL_SIZE.defaultCols, rows: TERMINAL_SIZE.defaultRows });
    assert.deepEqual(parseLaunchRequest({ kind: 'pi', cwd: '/w', name: '  x\u0007y ', groupId: 'g_01JH0000000000000000000000', cols: 80, rows: 24 }), {
      kind: 'pi', cwd: '/w', name: 'xy', groupId: 'g_01JH0000000000000000000000', cols: 80, rows: 24,
    });
    for (const bad of [
      { kind: 'bash', cwd: '/w' },
      { kind: 'claude' },
      { kind: 'claude', cwd: '' },
      { kind: 'claude', cwd: '/w\0x' },
      { kind: 'claude', cwd: '/w', args: ['--x'] },
      { kind: 'claude', cwd: '/w', cols: 80 },
      { kind: 'claude', cwd: '/w', cols: 5, rows: 24 },
      { kind: 'claude', cwd: '/w', groupId: 'nope' },
      [],
      null,
    ]) assert.equal(parseLaunchRequest(bad), undefined, JSON.stringify(bad));
  });

  it('patch: at least one known key; null clears colour and group', () => {
    assert.deepEqual(parseSessionPatch({ colour: null, groupId: null }), { colour: null, groupId: null });
    assert.deepEqual(parseSessionPatch({ name: 'a', colour: 'teal', groupId: 'auto:dir:/w' }), { name: 'a', colour: 'teal', groupId: 'auto:dir:/w' });
    for (const bad of [{}, { name: '' }, { colour: 'mauve' }, { groupId: 'x' }, { name: 'a', other: 1 }]) assert.equal(parseSessionPatch(bad), undefined, JSON.stringify(bad));
  });

  it('session IDs in paths, and the stop body', () => {
    assert.equal(sessionIdFromPath('s_01JH0000000000000000000000'), 's_01JH0000000000000000000000');
    assert.equal(sessionIdFromPath('../x'), undefined);
    const handshake = { clientNonce: 'a'.repeat(64), serverNonce: 'b'.repeat(92), proof: 'c'.repeat(64) };
    assert.deepEqual(parseStopRequest(handshake), { ...handshake, logout: false });
    assert.deepEqual(parseStopRequest({ ...handshake, logout: true }), { ...handshake, logout: true });
    assert.equal(parseStopRequest({ ...handshake, logout: 'yes' }), undefined);
    assert.equal(parseStopRequest({ ...handshake, extra: 1 }), undefined);
  });

  it('a stored host target needs a host ID and a protocol major', () => {
    const base = { id: 's_01JH0000000000000000000000', kind: 'claude', cwd: '/w', bucketKey: 'dir:/w', createdAt: '2026-12-31T00:00:00.000Z', status: 'exited' };
    assert.deepEqual(sanitizeSessionRecord({ ...base, hostTarget: { backend: 'pty', hostId: 'h_01JH0000000000000000000000', hostMajor: 1 } })?.hostTarget, { backend: 'pty', hostId: 'h_01JH0000000000000000000000', hostMajor: 1 });
    assert.equal(sanitizeSessionRecord({ ...base, hostTarget: { backend: 'pty', hostId: 'h_01JH0000000000000000000000' } })?.hostTarget, undefined);
    assert.equal(sanitizeSessionRecord({ ...base, hostTarget: { backend: 'pty', hostId: 'h_01JH0000000000000000000000', hostMajor: 0 } })?.hostTarget, undefined);
  });
});
