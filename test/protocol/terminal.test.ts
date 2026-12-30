import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TERMINAL_LIMITS, parseTerminalClientFrame, utf8ByteLength } from '../../src/protocol/terminal.ts';

const reject = (raw: string) => {
  const result = parseTerminalClientFrame(raw);
  assert.equal(result.ok, false, `expected rejection for ${raw.slice(0, 80)}`);
  return result.ok ? undefined : result.reason;
};

describe('parseTerminalClientFrame', () => {
  it('accepts input, resize and resume frames', () => {
    assert.deepEqual(parseTerminalClientFrame('{"type":"input","data":"ls\\r"}'), {
      ok: true,
      frame: { type: 'input', data: 'ls\r' },
    });
    assert.deepEqual(parseTerminalClientFrame('{"type":"resize","cols":120,"rows":40}'), {
      ok: true,
      frame: { type: 'resize', cols: 120, rows: 40 },
    });
    assert.deepEqual(parseTerminalClientFrame('{"type":"resume","offset":0}'), {
      ok: true,
      frame: { type: 'resume', offset: 0 },
    });
  });

  it('enforces resize bounds (cols 2-500, rows 1-200, integers)', () => {
    assert.ok(parseTerminalClientFrame('{"type":"resize","cols":2,"rows":1}').ok);
    assert.ok(parseTerminalClientFrame('{"type":"resize","cols":500,"rows":200}').ok);
    for (const [cols, rows] of [
      [1, 40],
      [501, 40],
      [80, 0],
      [80, 201],
      [80.5, 40],
      ['80', 40],
    ]) {
      assert.equal(reject(JSON.stringify({ type: 'resize', cols, rows })), 'bad_field');
    }
  });

  it('limits input to 8192 UTF-8 bytes, not characters', () => {
    assert.ok(parseTerminalClientFrame(JSON.stringify({ type: 'input', data: 'a'.repeat(8192) })).ok);
    assert.equal(reject(JSON.stringify({ type: 'input', data: 'a'.repeat(8193) })), 'bad_field');
    // 2731 x 3-byte characters = 8193 bytes
    assert.equal(reject(JSON.stringify({ type: 'input', data: '€'.repeat(2731) })), 'bad_field');
    assert.equal(reject('{"type":"input","data":""}'), 'bad_field');
  });

  it('rejects prototype keys at any depth', () => {
    assert.equal(reject('{"type":"input","data":"x","__proto__":{"polluted":true}}'), 'forbidden_key');
    assert.equal(reject('{"type":"input","data":{"constructor":1}}'), 'forbidden_key');
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('rejects unknown types, extra keys, non-objects and invalid JSON', () => {
    assert.equal(reject('{"type":"exec","cmd":"rm"}'), 'unknown_type');
    assert.equal(reject('{"type":"input","data":"x","extra":1}'), 'unexpected_keys');
    assert.equal(reject('{"type":"resize","cols":80}'), 'unexpected_keys');
    assert.equal(reject('[1,2]'), 'not_object');
    assert.equal(reject('null'), 'not_object');
    assert.equal(reject('{nope'), 'not_json');
    assert.equal(reject('{"type":"resume","offset":-1}'), 'bad_field');
  });

  it('rejects oversized frames before parsing', () => {
    assert.equal(reject(' '.repeat(TERMINAL_LIMITS.maxFrameChars + 1)), 'too_large');
  });
});

describe('utf8ByteLength', () => {
  it('matches Buffer.byteLength, including surrogate pairs and lone surrogates', () => {
    for (const text of ['', 'abc', 'zażółć', '€', '😀', 'a😀b', '\ud800', '\udc00x', '\ud83d']) {
      assert.equal(utf8ByteLength(text), Buffer.byteLength(text, 'utf8'), JSON.stringify(text));
    }
  });
});
