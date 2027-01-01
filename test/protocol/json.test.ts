import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanLabel, cleanText, isIsoTime, parseJsonStrict, showText, topLevelStringField } from '../../src/protocol/json.ts';

describe('parseJsonStrict', () => {
  it('parses JSON and refuses prototype keys at any depth', () => {
    assert.deepEqual(parseJsonStrict('{"a":[1,{"b":2}]}'), { ok: true, value: { a: [1, { b: 2 }] } });
    assert.deepEqual(parseJsonStrict('{"a":{"__proto__":{}}}'), { ok: false, reason: 'forbidden_key' });
    assert.deepEqual(parseJsonStrict('[{"constructor":1}]'), { ok: false, reason: 'forbidden_key' });
    assert.deepEqual(parseJsonStrict('{'), { ok: false, reason: 'not_json' });
  });
});

describe('topLevelStringField (an ID from a cut payload)', () => {
  it('reads the top-level key only, from cut or invalid text', () => {
    assert.equal(topLevelStringField('{"a":1,"tool_use_id":"toolu_1","tool_response":{"x":"' + 'y'.repeat(100), 'tool_use_id'), 'toolu_1');
    assert.equal(topLevelStringField('{"tool_use_id" : "t2"', 'tool_use_id'), 't2');
    // Inside a nested value, or inside a string: never.
    assert.equal(topLevelStringField('{"tool_input":{"tool_use_id":"forged"},"x":1', 'tool_use_id'), undefined);
    assert.equal(topLevelStringField('{"content":"\\"tool_use_id\\":\\"forged\\"","x', 'tool_use_id'), undefined);
    assert.equal(topLevelStringField('{"list":["tool_use_id","x"]', 'tool_use_id'), undefined);
    assert.equal(topLevelStringField('["tool_use_id"]', 'tool_use_id'), undefined);
    // After the cut, or an escaped or oversized value: unknown.
    assert.equal(topLevelStringField('{"tool_response":"' + 'y'.repeat(50), 'tool_use_id'), undefined);
    assert.equal(topLevelStringField('{"tool_use_id":"a\\"b"}', 'tool_use_id'), undefined);
    assert.equal(topLevelStringField(`{"tool_use_id":"${'a'.repeat(300)}"}`, 'tool_use_id', 128), undefined);
  });
});

describe('showText (command previews)', () => {
  it('shows hidden characters as <U+XXXX> instead of dropping them', () => {
    assert.equal(showText('rm -rf \u202e/ \u200b', 100), 'rm -rf <U+202E>/ <U+200B>');
    assert.equal(showText('a\u001b[2Jb\r', 100), 'a<U+001B>[2Jb<U+000D>');
    assert.equal(showText('line1\nline2\tx', 100, { multiline: true }), 'line1\nline2\tx');
    assert.equal(showText('a\nb', 100), 'a<U+000A>b');
    assert.equal(showText('\ud800x', 100), '<U+D800>x', 'a lone surrogate');
    assert.equal(showText('😀', 100), '😀');
  });

  it('caps without splitting a pair or a marker', () => {
    assert.equal(showText('ab\u202e', 5), 'ab');
    assert.equal(showText('a😀', 2), 'a');
    assert.equal(showText('abcdef', 3), 'abc');
  });
});

describe('cleanText', () => {
  it('removes control, bidi and lone surrogate characters', () => {
    assert.equal(cleanText('a\u0000b\u001b[31mc\u009bd', 100), 'ab[31mcd');
    assert.equal(cleanText('x\u202ey\u2066z', 100), 'xyz');
    assert.equal(cleanText('a\u200bb\u2060c\ufeffd\u200ee\u200ff\u061cg', 100), 'abcdefg', 'zero-width space, word joiner, BOM and bidi marks');
    assert.equal(cleanText('\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', 100), '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', 'a Persian word keeps its ZWNJ');
    assert.equal(cleanText('\u{1F469}\u200d\u{1F4BB}', 100), '\u{1F469}\u200d\u{1F4BB}', 'a ZWJ emoji sequence survives');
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
    assert.equal(cleanLabel('abcdefghijkl', 5), 'abcd…', 'a cut is visible, within the limit');
    assert.equal(cleanLabel('abcde', 5), 'abcde', 'text that fits is not marked');
    assert.equal(cleanLabel('a\tb\nc\r\nd', 20), 'a b c  d', 'tabs and line breaks separate words');
    assert.equal(cleanLabel(`${'x'.repeat(3)}😀`, 4), 'xxx…', 'no half of a pair');
  });

  it('isIsoTime accepts Date#toISOString output only', () => {
    assert.ok(isIsoTime(new Date(0).toISOString()));
    assert.ok(isIsoTime('2026-12-30T10:00:00Z'));
    assert.ok(!isIsoTime('2026-12-30'));
    assert.ok(!isIsoTime('2026-13-45T10:00:00Z'));
    assert.ok(!isIsoTime('2026-12-30T10:00:00+01:00'));
  });
});
