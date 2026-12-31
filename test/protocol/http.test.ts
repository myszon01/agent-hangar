import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bearerToken,
  controlProofInput,
  dashboardUrl,
  isAllowedHost,
  isOwnOrigin,
  ownOrigins,
  parseDiscoveryFile,
  parseChallengeRequest,
  parseChallengeResponse,
  parseExchangeRequest,
  parseHealthResponse,
  parseLaunchCodeRequest,
} from '../../src/protocol/http.ts';
import { CREDENTIAL_PATTERN } from '../../src/protocol/terminal.ts';

describe('HTTP checks', () => {
  it('Host: loopback with our port only', () => {
    for (const ok of ['127.0.0.1:4317', 'localhost:4317', 'LocalHost:4317', '[::1]:4317']) assert.equal(isAllowedHost(ok, 4317), true, ok);
    for (const bad of [undefined, '', '127.0.0.1', '127.0.0.1:4318', 'evil.example:4317', '127.0.0.2:4317', 'localhost.:4317', '0.0.0.0:4317', `${'a'.repeat(70)}:4317`]) {
      assert.equal(isAllowedHost(bad, 4317), false, String(bad));
    }
  });

  it('Origin: our exact origins; the dev origin only in dev mode', () => {
    const origins = ownOrigins(4317);
    assert.equal(isOwnOrigin('http://127.0.0.1:4317', origins), true);
    assert.equal(isOwnOrigin('http://localhost:4317', origins), true);
    assert.equal(isOwnOrigin('http://127.0.0.1:4317/', origins), false);
    assert.equal(isOwnOrigin('https://127.0.0.1:4317', origins), false);
    assert.equal(isOwnOrigin('null', origins), false);
    assert.equal(isOwnOrigin(undefined, origins), false);
    assert.equal(isOwnOrigin('http://127.0.0.1:5173', origins), false);
    assert.equal(isOwnOrigin('http://127.0.0.1:5173', ownOrigins(4317, { dev: true })), true);
  });

  it('bearer tokens', () => {
    const token = 'A'.repeat(43);
    assert.equal(bearerToken(`Bearer ${token}`, CREDENTIAL_PATTERN), token);
    assert.equal(bearerToken(`bearer ${token}`, CREDENTIAL_PATTERN), undefined);
    assert.equal(bearerToken(`Bearer ${token}x`, CREDENTIAL_PATTERN), undefined);
    assert.equal(bearerToken(`Bearer  ${token}`, CREDENTIAL_PATTERN), undefined);
    assert.equal(bearerToken(undefined, CREDENTIAL_PATTERN), undefined);
  });

  it('request bodies', () => {
    assert.deepEqual(parseExchangeRequest({ code: 'A'.repeat(22) }), { code: 'A'.repeat(22) });
    assert.equal(parseExchangeRequest({ code: 'A'.repeat(22), extra: 1 }), undefined);
    assert.equal(parseExchangeRequest({ code: 'A'.repeat(21) }), undefined);
    const handshake = { clientNonce: 'a'.repeat(64), serverNonce: 'b'.repeat(64), proof: 'c'.repeat(64) };
    assert.deepEqual(parseLaunchCodeRequest(handshake), handshake);
    assert.deepEqual(parseLaunchCodeRequest({ ...handshake, launcher: `open-${'0'.repeat(32)}.html` }), { ...handshake, launcher: `open-${'0'.repeat(32)}.html` });
    assert.equal(parseLaunchCodeRequest({}), undefined, 'the handshake is required');
    assert.equal(parseLaunchCodeRequest({ ...handshake, launcher: '../../etc/passwd' }), undefined);
    assert.equal(parseLaunchCodeRequest({ ...handshake, proof: 'C'.repeat(64) }), undefined);
    assert.equal(parseLaunchCodeRequest({ ...handshake, extra: 1 }), undefined);
    assert.equal(parseLaunchCodeRequest([]), undefined);
    assert.deepEqual(parseChallengeRequest({ clientNonce: 'a'.repeat(64) }), { clientNonce: 'a'.repeat(64) });
    assert.equal(parseChallengeRequest({ clientNonce: 'a'.repeat(63) }), undefined);
    assert.deepEqual(parseChallengeResponse({ serverNonce: 'a'.repeat(64), proof: 'b'.repeat(64) }), { serverNonce: 'a'.repeat(64), proof: 'b'.repeat(64) });
    assert.equal(parseChallengeResponse({ serverNonce: 'a'.repeat(64), proof: 'b'.repeat(64), x: 1 }), undefined);
    assert.notEqual(controlProofInput('cli', 'x', 'y', 1), controlProofInput('coordinator', 'x', 'y', 1));
  });

  it('health and discovery', () => {
    assert.deepEqual(parseHealthResponse({ ok: true, protocol: 1 }), { ok: true, protocol: 1 });
    assert.equal(parseHealthResponse({ ok: false, protocol: 1 }), undefined);
    const good = { schemaVersion: 1, instanceId: 'abc', pid: 12, host: '127.0.0.1', port: 4317, protocol: 1, version: '0.1.0', startedAt: '2026-01-01T00:00:00.000Z' };
    assert.deepEqual(parseDiscoveryFile(JSON.stringify(good)), good);
    assert.deepEqual(parseDiscoveryFile(JSON.stringify({ ...good, identity: 'linux:42' })), { ...good, identity: 'linux:42' });
    assert.equal(parseDiscoveryFile(JSON.stringify({ ...good, identity: 42 })), undefined);
    for (const bad of [{ ...good, host: '0.0.0.0' }, { ...good, port: 0 }, { ...good, schemaVersion: 2 }, { ...good, pid: -1 }]) assert.equal(parseDiscoveryFile(JSON.stringify(bad)), undefined);
    assert.equal(parseDiscoveryFile('{"__proto__":{}}'), undefined);
    assert.equal(dashboardUrl({ host: '::1', port: 4317 }), 'http://[::1]:4317/');
  });
});
