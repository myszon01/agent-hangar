import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FallbackDetector, MAX_OSC_BYTES } from '../../src/coordinator/fallback.ts';

const bytes = (s: string) => new TextEncoder().encode(s);
const scan = (...chunks: string[]) => {
  const d = new FallbackDetector();
  return chunks.flatMap((c) => d.feed(bytes(c)));
};

describe('fallback detector (section 6.7)', () => {
  it('reports a bell outside strings, and OSC 9 and OSC 777 notifications ended by BEL or ST', () => {
    assert.deepEqual(scan('hi\x07'), [{ kind: 'bell' }]);
    assert.deepEqual(scan('\x1b]9;Approval requested: npm test\x07'), [{ kind: 'notify', text: 'Approval requested: npm test' }]);
    assert.deepEqual(scan('\x1b]9;done\x1b\\'), [{ kind: 'notify', text: 'done' }]);
    assert.deepEqual(scan('\x1b]777;notify;Codex;Codex wants to edit 2 files\x1b\\'), [{ kind: 'notify', text: 'Codex wants to edit 2 files' }]);
    assert.deepEqual(scan('\x1b]777;notify;Only a title\x07'), [{ kind: 'notify', text: 'Only a title' }]);
    assert.deepEqual(scan('\x1b]9;Zażółć ✓\x07'), [{ kind: 'notify', text: 'Zażółć ✓' }], 'UTF-8 text');
  });

  it('follows sequences across reads', () => {
    assert.deepEqual(scan('\x1b', ']9;spl', 'it\x1b', '\\'), [{ kind: 'notify', text: 'split' }]);
    assert.deepEqual(scan('\x1b]0;title', '\x07'), [], 'the BEL that ends an OSC title is no bell');
  });

  it('is not fooled by look-alikes', () => {
    assert.deepEqual(scan('\x1b]0;window title\x07\x1b]2;x\x1b\\'), [], 'window titles');
    assert.deepEqual(scan('\x1b]9;4;1;50\x07\x1b]9;9;C:\\x\x07\x1b]9;\x07'), [], 'ConEmu progress and cwd commands, an empty OSC 9');
    assert.deepEqual(scan('\x1b]777;preexec\x07'), [], 'other OSC 777 commands');
    assert.deepEqual(scan('\x1bPq#0\x07;1\x1b\\'), [], 'BEL inside a DCS string');
    assert.deepEqual(scan('\x1b_ apc \x07 \x1b\\'), [], 'or an APC');
    assert.deepEqual(scan(`\x1b]52;c;${'A'.repeat(MAX_OSC_BYTES + 10)}\x07`), [], 'a long OSC (a clipboard write) is skipped');
    assert.deepEqual(scan('\x1b]9;cancelled\x18\x07'), [{ kind: 'bell' }], 'CAN cancels the OSC; the BEL after it rings');
    assert.deepEqual(scan('ESC]9;text in plain text\x1b[31mred\x1b[0m'), []);
  });

  it('acts like xterm on C0 controls inside sequences, and on C1 controls sent as UTF-8', () => {
    assert.deepEqual(scan('\x1b[3\x07m'), [{ kind: 'bell' }], 'BEL is executed inside CSI');
    assert.deepEqual(scan('\u009d9;C1 form\u009c'), [{ kind: 'notify', text: 'C1 form' }], 'OSC and ST as U+009D, U+009C');
    assert.deepEqual(scan('\x1b]9;a\x1b[c'), [], 'another ESC sequence ends the OSC unread');
    assert.deepEqual(scan('\x1b]9;caf\u00e9 \u00c2\x07'), [{ kind: 'notify', text: 'caf\u00e9 \u00c2' }], 'Â (C3 82) and other C2/C3 text is text');
  });

  it('unwraps tmux passthrough, and nothing else in a DCS', () => {
    assert.deepEqual(scan('\x1bPtmux;\x1b\x1b]9;via tmux\x07\x1b\\'), [{ kind: 'notify', text: 'via tmux' }]);
    assert.deepEqual(scan('\x1bPtmux;\x1b\x1b]777;notify;Codex;ST in tmux\x1b\x1b\\', '\x1b\\'), [{ kind: 'notify', text: 'ST in tmux' }]);
    assert.deepEqual(scan('\x1bPtmux;\x07\x1b\\'), [{ kind: 'bell' }], 'a bell passed through');
    assert.deepEqual(scan('\x1bPtmuX;\x07;\x1b\\'), [], 'another DCS: its BEL is no bell');
    assert.deepEqual(scan('\x1bPq\x1b\x1b]9;real\x07'), [{ kind: 'notify', text: 'real' }], 'there, an ESC ends the DCS (as in xterm) and the OSC after it is real');
    assert.deepEqual(scan('\x1bPtmux;\x1b\x1b]9;open', '\x1b\\after\x07'), [{ kind: 'bell' }], 'an unended wrapped OSC stays inside');
  });

  it('starts afresh after a gap', () => {
    const d = new FallbackDetector();
    d.feed(bytes('\x1b]9;half'));
    d.reset();
    assert.deepEqual(d.feed(bytes(' rest\x07')), [{ kind: 'bell' }]);
  });
});
