import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RingBuffer } from '../../src/host/ring.ts';

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (chunks: Uint8Array[]) => chunks.map((c) => new TextDecoder().decode(c)).join('');

describe('RingBuffer', () => {
  it('returns offsets and replays from any held offset', () => {
    const ring = new RingBuffer(100);
    assert.equal(ring.append(bytes('hello ')), 0);
    assert.equal(ring.append(bytes('world')), 6);
    assert.equal(ring.endOffset, 11);
    assert.deepEqual({ ...ring.readFrom(0), chunks: text(ring.readFrom(0).chunks) }, { startOffset: 0, endOffset: 11, gap: false, chunks: 'hello world' });
    assert.equal(text(ring.readFrom(3).chunks), 'lo world');
    assert.equal(text(ring.readFrom(8).chunks), 'rld');
  });

  it('evicts the oldest bytes and reports a gap for evicted offsets', () => {
    const ring = new RingBuffer(8);
    ring.append(bytes('abcdef'));
    ring.append(bytes('ghij'));
    assert.equal(ring.startOffset, 2);
    assert.equal(ring.endOffset, 10);
    const read = ring.readFrom(0);
    assert.equal(read.gap, true);
    assert.equal(read.startOffset, 2);
    assert.equal(text(read.chunks), 'cdefghij');
    assert.equal(text(ring.readFrom(5).chunks), 'fghij');
  });

  it('keeps only the tail of a chunk larger than the buffer', () => {
    const ring = new RingBuffer(4);
    ring.append(bytes('ab'));
    assert.equal(ring.append(bytes('0123456789')), 2);
    assert.equal(ring.startOffset, 8);
    assert.equal(text(ring.readFrom(0).chunks), '6789');
  });

  it('returns nothing at or past the end, and flags an offset beyond it', () => {
    const ring = new RingBuffer(8);
    ring.append(bytes('abc'));
    assert.deepEqual(ring.readFrom(3), { startOffset: 3, endOffset: 3, gap: false, chunks: [] });
    assert.equal(ring.readFrom(99).gap, true);
  });

  it('is unaffected by later changes to an appended buffer', () => {
    const ring = new RingBuffer(8);
    const data = bytes('abc');
    ring.append(data);
    data[0] = 0x7a;
    assert.equal(text(ring.readFrom(0).chunks), 'abc');
  });

  it('stays bounded under many small appends', () => {
    const ring = new RingBuffer(1000);
    for (let i = 0; i < 10_000; i++) ring.append(bytes('x'.repeat(7)));
    assert.equal(ring.endOffset - ring.startOffset, 1000);
    assert.equal(ring.readFrom(0).chunks.reduce((n, c) => n + c.length, 0), 1000);
  });
});
