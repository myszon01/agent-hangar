import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeUlid, isGroupId, isInboxItemId, isSessionId, makeId } from '../../src/protocol/ids.ts';

describe('ULID ids', () => {
  it('encodes the time and randomness in Crockford base32', () => {
    assert.equal(encodeUlid(0, new Uint8Array(10)), '0'.repeat(26));
    assert.equal(encodeUlid(2 ** 48 - 1, new Uint8Array(10).fill(255)), '7' + 'Z'.repeat(25));
    // Known vector: 1469918176385 ms is 01ARYZ6S41.
    assert.equal(encodeUlid(1469918176385, new Uint8Array(10)).slice(0, 10), '01ARYZ6S41');
  });

  it('sorts by time', () => {
    const a = encodeUlid(1_000, new Uint8Array(10).fill(255));
    const b = encodeUlid(1_001, new Uint8Array(10));
    assert.ok(a < b);
  });

  it('refuses bad input', () => {
    assert.throws(() => encodeUlid(-1, new Uint8Array(10)), RangeError);
    assert.throws(() => encodeUlid(2 ** 48, new Uint8Array(10)), RangeError);
    assert.throws(() => encodeUlid(1.5, new Uint8Array(10)), RangeError);
    assert.throws(() => encodeUlid(0, new Uint8Array(9)), RangeError);
  });

  it('prefixes and validates each kind', () => {
    const random = crypto.getRandomValues(new Uint8Array(10));
    const s = makeId('session', Date.now(), random);
    assert.match(s, /^s_[0-9A-Z]{26}$/);
    assert.ok(isSessionId(s));
    assert.ok(!isInboxItemId(s));
    assert.ok(isInboxItemId(makeId('inbox', 0, random)));
    assert.ok(isGroupId(makeId('group', 0, random)));
    for (const bad of ['s_', 's_0123', `s_${'0'.repeat(25)}I`, `s_${'8'.repeat(26)}`, `S_${'0'.repeat(26)}`, ` s_${'0'.repeat(26)}`, 42, null]) {
      assert.ok(!isSessionId(bad), String(bad));
    }
  });
});
