import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHECKPOINT_EVERY_BYTES, VtTracker, modePreamble } from '../../src/host/vt.ts';
import { PREAMBLE_PATTERN } from '../../src/protocol/terminal.ts';

const bytes = (s: string) => new TextEncoder().encode(s);
const filler = (n: number) => 'x'.repeat(n);

describe('VtTracker (replay checkpoints, section 7)', () => {
  it('checkpoints only between sequences and characters, about every 4 KiB', () => {
    const vt = new VtTracker();
    // A long run of text with sequences and multi-byte characters throughout.
    let stream = '';
    for (let i = 0; i < 400; i++) stream += `\x1b[${i % 30};1H\x1b[38;5;${i % 255}m line ${i} é✓😀 \x1b]0;title ${i}\x07${filler(i % 50)}`;
    const data = bytes(stream);
    // Fed in awkward pieces: splits inside sequences and characters must not matter.
    for (let at = 0; at < data.length; at += 7) vt.feed(data.subarray(at, at + 7));
    assert.equal(vt.offset, data.length);
    const points = vt.checkpoints;
    assert.ok(points.length >= Math.floor(data.length / CHECKPOINT_EVERY_BYTES) - 1, `${points.length} checkpoints`);
    for (const { offset } of points) {
      if (offset === 0) continue;
      // The byte before is not an escape introducer or inside a sequence, and the next is not a continuation.
      const next = data[offset];
      assert.ok(next === undefined || (next & 0xc0) !== 0x80, `checkpoint ${offset} is not inside a character`);
      const before = new TextDecoder().decode(data.subarray(Math.max(0, offset - 40), offset));
      const lastEsc = before.lastIndexOf('\x1b');
      if (lastEsc >= 0) {
        const tail = before.slice(lastEsc);
        // eslint-disable-next-line no-control-regex -- matching escape sequences
        assert.match(tail, /^\x1b(\[[0-9;?]*[@-~]|\][^\x07]*\x07)/, `checkpoint ${offset} is not inside ${JSON.stringify(tail)}`);
      }
    }
  });

  it('tracks the alternate screen and the input modes, and puts them back with a preamble', () => {
    const vt = new VtTracker();
    vt.feed(bytes('\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?25l\x1b[?1000;1006h'));
    assert.deepEqual(vt.modes(), { altScreen: true, set: [1, 25, 1000, 1006, 2004] });
    const preamble = modePreamble(vt.modes());
    assert.equal(preamble, '\x1b[?1049h\x1b[?1h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h');
    assert.match(preamble, PREAMBLE_PATTERN, 'the protocol accepts what the host sends');
    vt.feed(bytes('\x1b[?1049l\x1b[?25h\x1b[?1000l'));
    assert.deepEqual(vt.modes(), { altScreen: false, set: [1, 1006, 2004] });
    assert.equal(modePreamble({ altScreen: false, set: [] }), '');
  });

  it('does not take mode-like text inside strings for modes, and survives unterminated or cancelled sequences', () => {
    const vt = new VtTracker();
    vt.feed(bytes('\x1b]0;[?1049h is just a title\x07'));
    vt.feed(bytes('\x1bP+q[?2004h\x1b\\'));
    assert.deepEqual(vt.modes(), { altScreen: false, set: [] }, 'OSC and DCS contents are not executed');
    // As in xterm, an ESC inside a string ends it, and what follows is a sequence of its own.
    vt.feed(bytes('\x1b]0;title\x1b[?2004h'));
    assert.deepEqual(vt.modes(), { altScreen: false, set: [2004] });
    vt.feed(bytes('\x1b[?2004l'));
    vt.feed(bytes('\x1b[?1049')); // cut off...
    vt.feed(bytes('\x18')); // ...and cancelled (CAN)
    vt.feed(bytes(filler(CHECKPOINT_EVERY_BYTES + 10)));
    assert.ok(vt.checkpoints.length >= 2, 'back in the ground state after CAN');
    assert.deepEqual(vt.modes(), { altScreen: false, set: [] });
  });

  it('acts on C1 controls sent as UTF-8 as xterm does, and drops bytes that cannot start a character', () => {
    // U+009B is CSI and U+009D OSC (C2 9B, C2 9D): an agent can switch modes or open a string with them.
    const vt = new VtTracker();
    vt.feed(bytes('\u009b?1049h\u009b?2004h'));
    assert.deepEqual(vt.modes(), { altScreen: true, set: [2004] });
    // A C1 OSC hides mode-like text until ST (U+009C)...
    vt.feed(bytes('\u009d0;[?1h\u009c'));
    assert.deepEqual(vt.modes().set, [2004]);
    // ...and a C1 CSI inside a string ends the string and acts.
    vt.feed(bytes('\u009d0;title\u009b?1h'));
    assert.deepEqual(vt.modes().set, [1, 2004]);
    // A raw 0x9B is not UTF-8: xterm drops it, so what follows is text.
    const raw = new VtTracker();
    raw.feed(new Uint8Array([0x9b, ...bytes('?1049h')]));
    assert.equal(raw.modes().altScreen, false);

    // Overlong forms, surrogates and code points past U+10FFFF are dropped, as xterm.js drops them: an overlong
    // CSI (E0 82 9B, F0 80 82 9B) switches nothing on.
    for (const probe of [[0xe0, 0x82, 0x9b, ...bytes('?1000h')], [0xf0, 0x80, 0x82, 0x9b, ...bytes('?1049h')], [0xed, 0xa0, 0x80, 0x1b, ...bytes('[?2004h')], [0xf4, 0x90, 0x80, 0x80]]) {
      const vt = new VtTracker();
      vt.feed(new Uint8Array(probe));
      const expected = probe[0] === 0xed ? [2004] : []; // after a dropped surrogate, the ESC sequence still counts
      assert.deepEqual(vt.modes(), { altScreen: false, set: expected }, probe.map((x) => x.toString(16)).join(' '));
    }

    // No checkpoint inside a C1 string, whatever the split.
    const c1 = new VtTracker();
    const data = bytes(filler(CHECKPOINT_EVERY_BYTES - 3) + '\u009d0;' + filler(200) + '\u009c' + filler(10));
    for (let at = 0; at < data.length; at += 3) c1.feed(data.subarray(at, at + 3));
    const start = CHECKPOINT_EVERY_BYTES - 3;
    const end = start + 2 + 2 + 200 + 2;
    for (const { offset } of c1.checkpoints) assert.ok(offset <= start || offset >= end, `checkpoint ${offset} is not inside the string`);
    assert.ok(c1.checkpoints.some((p) => p.offset >= end), 'checkpoints after the string');
  });

  it('reports DA1 queries (CSI c, CSI 0 c) and nothing like them', () => {
    let seen = 0;
    const vt = new VtTracker({ onPrimaryDeviceAttributes: () => seen++ });
    vt.feed(bytes('\x1b[c\x1b[0c\u009bc'));
    assert.equal(seen, 3, 'ESC [ c, ESC [ 0 c and the C1 CSI form');
    vt.feed(bytes('\x1b[>c\x1b[=0c\x1b[1c\x1b[ c\x1b]0;[c title\x07c plain text c'));
    assert.equal(seen, 3, 'not DA2, DA3, CSI 1 c, an intermediate, inside an OSC string, or text');
  });

  it('finds the first checkpoint at or after an offset, with the modes in force there', () => {
    const vt = new VtTracker();
    vt.feed(bytes(filler(CHECKPOINT_EVERY_BYTES)));
    vt.feed(bytes('\x1b[?1049h'));
    vt.feed(bytes(filler(CHECKPOINT_EVERY_BYTES)));
    const from = vt.checkpointFrom(10);
    assert.ok(from !== undefined && from.offset >= 10);
    const later = vt.checkpointFrom(CHECKPOINT_EVERY_BYTES + 1);
    assert.equal(later?.modes.altScreen, true);
    assert.equal(vt.checkpointFrom(vt.offset + 1), undefined);
  });
});
