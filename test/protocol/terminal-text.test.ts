import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { terminalText } from '../../src/protocol/terminal-text.ts';

const text = (s: string) => terminalText(new TextEncoder().encode(s));

describe('terminalText: terminal output as a plain-text log', () => {
  it('drops escape sequences, OSC strings and controls, and keeps the words', () => {
    assert.equal(text('\x1b[31mred\x1b[0m and \x1b[1;32mgreen\x1b[m\r\n'), 'red and green\n');
    assert.equal(text('\x1b]0;title\x07a\x1b]8;;https://x\x1b\\link\x1b]8;;\x1b\\b'), 'alinkb');
    assert.equal(text('\x1bPq#0;2;0;0;0\x1b\\x\x1b(By\x1b=z'), 'xyz');
    assert.equal(text('\u009b2Ja\u009d0;t\u0007b\u0090dcs\u009cc'), 'abc');
    assert.equal(text('a\x00\x07\x0e\x7fb\tc'), 'ab\tc');
  });

  it('a carriage return starts its line over (progress bars), a backspace takes one back; CRLF ends a line', () => {
    assert.equal(text('10%\r50%\r100%\r\ndone\n'), '100%\ndone\n');
    assert.equal(text('abx\bc'), 'abc');
    assert.equal(text('one\r\ntwo'), 'one\ntwo');
    assert.equal(text('one\r\r\ntwo\r\r'), 'one\ntwo', 'a PTY can turn CR LF into CR CR LF');
  });

  it('writes bidi controls and invisible zero-width characters out, so the log cannot spoof; keeps ZWJ and ZWNJ', () => {
    assert.equal(text('\u202egnp.exe\u202c'), '<U+202E>gnp.exe<U+202C>');
    const invisible = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c, 0x200b, 0x2060, 0xfeff];
    for (const code of invisible) assert.equal(text(`a${String.fromCharCode(code)}b`), `a<U+${code.toString(16).toUpperCase().padStart(4, '0')}>b`);
    assert.equal(text('\u{1F468}\u200d\u{1F469}'), '\u{1F468}\u200d\u{1F469}', 'ZWJ stays');
    assert.equal(text('\u0645\u200c\u06cc'), '\u0645\u200c\u06cc', 'ZWNJ stays');
  });

  it('keeps any text, and survives cut sequences and bad UTF-8', () => {
    assert.equal(text('é ✓ 😀'), 'é ✓ 😀');
    assert.equal(text('ok\x1b[31'), 'ok');
    assert.equal(text('ok\x1b]0;never ends'), 'ok');
    assert.equal(terminalText(new Uint8Array([0x61, 0xff, 0x62])), 'a\ufffdb');
  });
});
