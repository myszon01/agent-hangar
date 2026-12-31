import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanLabel, cleanText, isIsoTime, parseJsonStrict } from '../../src/protocol/json.ts';

describe('parseJsonStrict', () => {
  it('parses JSON and refuses prototype keys at any depth', () => {
    assert.deepEqual(parseJsonStrict('{"a":[1,{"b":2}]}'), { ok: true, value: { a: [1, { b: 2 }] } });
    assert.deepEqual(parseJsonStrict('{"a":{"__proto__":{}}}'), { ok: false, reason: 'forbidden_key' });
    assert.deepEqual(parseJsonStrict('[{"constructor":1}]'), { ok: false, reason: 'forbidden_key' });
    assert.deepEqual(parseJsonStrict('{'), { ok: false, reason: 'not_json' });
  });
});

describe('cleanText', () => {
  it('removes control, bidi and lone surrogate characters', () => {
    assert.equal(cleanText('a\u0000b\u001b[31mc\u009bd', 100), 'ab[31mcd');
    assert.equal(cleanText('x\u202ey\u2066z', 100), 'xyz');
    assert.equal(cleanText('a\u200bb\u200cc\u200dd\u2060e\ufefff\u200eg\u200fh\u061ci', 100), 'abcdefghi', 'zero-width characters and bidi marks');
    assert.equal(cleanText('a\ud800b\udc00c', 100), 'abc');
    assert.equal(cleanText('line1\nline2\tx', 100), 'line1line2x');
    assert.equal(cleanText('line1\nline2\tx', 100, { multiline: true }), 'line1\nline2\tx');
  });

  it('caps length without splitting a surrogate pair', () => {
    assert.equal(cleanText('ab😀', 3), 'ab');
    assert.equal(cleanText('ab😀', 4), 'ab😀');
  });

  it('cleanLabel trims and returns undefined when nothing is left', () => {
    assert.equal(cleanLabel('  hi  ', 10), 'hi');
    assert.equal(cleanLabel('\u0000\u0001  ', 10), undefined);
    assert.equal(cleanLabel(5, 10), undefined);
    assert.equal(cleanLabel('abcdefghijkl', 5), 'abcde');
  });

  it('isIsoTime accepts Date#toISOString output only', () => {
    assert.ok(isIsoTime(new Date(0).toISOString()));
    assert.ok(isIsoTime('2026-12-30T10:00:00Z'));
    assert.ok(!isIsoTime('2026-12-30'));
    assert.ok(!isIsoTime('2026-13-45T10:00:00Z'));
    assert.ok(!isIsoTime('2026-12-30T10:00:00+01:00'));
  });
});
