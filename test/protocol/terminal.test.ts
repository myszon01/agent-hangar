import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  OUTPUT_HEADER_BYTES,
  TERMINAL_LIMITS,
  chunkInput,
  decodeOutputFrame,
  encodeOutputFrame,
  parseResumeOffset,
  parseTerminalAuthFrame,
  parseTerminalClientFrame,
  utf8ByteLength,
} from '../../src/protocol/terminal.ts';

const reject = (raw: string) => {
  const result = parseTerminalClientFrame(raw);
  assert.equal(result.ok, false, `expected rejection for ${raw.slice(0, 80)}`);
  return result.ok ? undefined : result.reason;
};

describe('parseTerminalClientFrame', () => {
  it('accepts input and resize frames', () => {
    assert.deepEqual(parseTerminalClientFrame('{"type":"input","data":"ls\\r"}'), {
      ok: true,
      frame: { type: 'input', data: 'ls\r' },
    });
    assert.deepEqual(parseTerminalClientFrame('{"type":"resize","cols":120,"rows":40}'), {
      ok: true,
      frame: { type: 'resize', cols: 120, rows: 40 },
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
    // The resume offset travels in the upgrade URL, not as a frame (section 5.4).
    assert.equal(reject('{"type":"resume","offset":0}'), 'unknown_type');
  });

  it('rejects oversized frames before parsing, and accepts a frame exactly at the limit', () => {
    assert.equal(reject(' '.repeat(TERMINAL_LIMITS.maxFrameChars + 1)), 'too_large');
    const frame = '{"type":"resize","cols":80,"rows":24}';
    const atLimit = frame + ' '.repeat(TERMINAL_LIMITS.maxFrameChars - frame.length);
    assert.equal(atLimit.length, TERMINAL_LIMITS.maxFrameChars);
    assert.ok(parseTerminalClientFrame(atLimit).ok);
  });
});

describe('utf8ByteLength', () => {
  it('matches Buffer.byteLength, including surrogate pairs and lone surrogates', () => {
    for (const text of ['', 'abc', 'zażółć', '€', '😀', 'a😀b', '\ud800', '\udc00x', '\ud83d']) {
      assert.equal(utf8ByteLength(text), Buffer.byteLength(text, 'utf8'), JSON.stringify(text));
    }
  });
});

describe('parseResumeOffset', () => {
  it('treats a missing parameter as a first attach', () => {
    assert.deepEqual(parseResumeOffset(null), { offset: null });
  });

  it('accepts canonical non-negative safe integers only', () => {
    assert.deepEqual(parseResumeOffset('0'), { offset: 0 });
    assert.deepEqual(parseResumeOffset('123456'), { offset: 123456 });
    assert.deepEqual(parseResumeOffset(String(Number.MAX_SAFE_INTEGER)), { offset: Number.MAX_SAFE_INTEGER });
    for (const bad of ['', '-1', '01', '1.5', '1e3', ' 1', '0x10', '9007199254740992', '99999999999999999']) {
      assert.equal(parseResumeOffset(bad), undefined, bad);
    }
  });
});

describe('output frames', () => {
  it('round-trips offsets above 2^32', () => {
    const data = new TextEncoder().encode('\u001b[31mhi');
    for (const offset of [0, 1, 2 ** 32 - 1, 2 ** 32, 2 ** 40 + 7, Number.MAX_SAFE_INTEGER]) {
      const frame = encodeOutputFrame(offset, data);
      assert.equal(frame.length, OUTPUT_HEADER_BYTES + data.length);
      const decoded = decodeOutputFrame(frame);
      assert.equal(decoded?.offset, offset);
      assert.deepEqual(decoded?.data, data);
    }
  });

  it('decodes frames that are views into a larger buffer', () => {
    const frame = encodeOutputFrame(42, new Uint8Array([1, 2, 3]));
    const padded = new Uint8Array(frame.length + 5);
    padded.set(frame, 5);
    assert.deepEqual(decodeOutputFrame(padded.subarray(5)), { offset: 42, data: new Uint8Array([1, 2, 3]) });
  });

  it('rejects short frames and bad offsets', () => {
    assert.equal(decodeOutputFrame(new Uint8Array(7)), undefined);
    assert.throws(() => encodeOutputFrame(-1, new Uint8Array()), RangeError);
    assert.throws(() => encodeOutputFrame(1.5, new Uint8Array()), RangeError);
  });
});

describe('chunkInput', () => {
  it('keeps every chunk within the byte limit and preserves the text', () => {
    const text = 'a'.repeat(20000) + '€😀'.repeat(3000);
    const chunks = chunkInput(text);
    assert.equal(chunks.join(''), text);
    for (const chunk of chunks) assert.ok(utf8ByteLength(chunk) <= TERMINAL_LIMITS.maxInputBytes);
    for (const chunk of chunks) assert.ok(parseTerminalClientFrame(JSON.stringify({ type: 'input', data: chunk })).ok);
  });

  it('never splits a surrogate pair or a bracketed-paste marker', () => {
    assert.deepEqual(chunkInput('abcdef😀g', 8), ['abcdef', '😀g']);
    const paste = 'xy\u001b[200~hello\u001b[201~';
    const pasteChunks = chunkInput(paste, 8);
    assert.equal(pasteChunks.join(''), paste);
    for (const chunk of pasteChunks) {
      const withoutMarkers = chunk.replaceAll('\u001b[200~', '').replaceAll('\u001b[201~', '');
      assert.ok(!withoutMarkers.includes('\u001b'), `partial marker in ${JSON.stringify(chunk)}`);
    }
  });

  it('refuses a limit too small to hold a marker', () => {
    assert.throws(() => chunkInput('abc', 5), RangeError);
  });

  it('returns no chunks for empty input', () => {
    assert.deepEqual(chunkInput(''), []);
  });
});

describe('parseTerminalAuthFrame', () => {
  const credential = 'A'.repeat(40) + '_-0';

  it('accepts exactly {type:"auth", credential}', () => {
    assert.deepEqual(parseTerminalAuthFrame(JSON.stringify({ type: 'auth', credential })), { ok: true, credential });
  });

  it('accepts a launch token beside it, of the same shape, and nothing else', () => {
    const launch = 'B'.repeat(43);
    assert.deepEqual(parseTerminalAuthFrame(JSON.stringify({ type: 'auth', credential, launch })), { ok: true, credential, launch });
    assert.equal(parseTerminalAuthFrame(JSON.stringify({ type: 'auth', credential, launch: 'short' })).ok, false);
    assert.equal(parseTerminalAuthFrame(JSON.stringify({ type: 'auth', credential, launch: true })).ok, false);
    assert.equal(parseTerminalAuthFrame(JSON.stringify({ type: 'auth', launch, extra: credential })).ok, false);
    assert.equal(parseTerminalAuthFrame(JSON.stringify({ type: 'auth', credential, launch, extra: 1 })).ok, false);
  });

  it('rejects malformed credentials and frames', () => {
    const reason = (raw: string) => {
      const r = parseTerminalAuthFrame(raw);
      return r.ok ? 'ok' : r.reason;
    };
    assert.equal(reason(JSON.stringify({ type: 'auth', credential: credential.slice(1) })), 'bad_field');
    assert.equal(reason(JSON.stringify({ type: 'auth', credential: credential.slice(1) + '=' })), 'bad_field');
    assert.equal(reason(JSON.stringify({ type: 'auth', credential: 42 })), 'bad_field');
    assert.equal(reason(JSON.stringify({ type: 'auth', credential, extra: 1 })), 'unexpected_keys');
    assert.equal(reason(JSON.stringify({ type: 'auth' })), 'unexpected_keys');
    assert.equal(reason(JSON.stringify({ type: 'input', data: 'x' })), 'unknown_type');
    assert.equal(reason(`{"type":"auth","credential":"${credential}","__proto__":{}}`), 'forbidden_key');
    assert.equal(reason('x'.repeat(257)), 'too_large');
    assert.equal(reason('nope'), 'not_json');
  });

  it('is never accepted as an ordinary client frame', () => {
    assert.equal(parseTerminalClientFrame(JSON.stringify({ type: 'auth', credential })).ok, false);
  });
});
