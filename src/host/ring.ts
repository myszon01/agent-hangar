/**
 * Output ring buffer per session (docs/architecture.md, sections 2.3 and 7). Keeps the last `capacity` bytes of
 * output, addressed by absolute byte offsets from the start of the session's stream, so a reconnecting client
 * can ask for "everything from offset n".
 *
 * One circular byte array per session: an append is a copy of its bytes (at most two `set` calls) whatever the
 * chunk size, so a stream of 1-byte writes costs no more than one large write, and memory is the array alone.
 * The array starts small and doubles up to `capacity`, so a quiet session doesn't hold the full capacity.
 */
export interface RingRead {
  /** Offset of the first byte returned: `fromOffset`, or later if those bytes were evicted. */
  startOffset: number;
  endOffset: number;
  /** True if the requested offset was already evicted (the client must reset its terminal). */
  gap: boolean;
  /** Copies, safe to keep after later appends. */
  chunks: Uint8Array[];
}

const INITIAL_BYTES = 16 * 1024;

export class RingBuffer {
  readonly capacity: number;
  #buffer: Uint8Array;
  /** Index in #buffer of the byte at #start. */
  #head = 0;
  #size = 0;
  /** Offset of the first byte still held. */
  #start = 0;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('ring capacity must be a positive integer');
    this.capacity = capacity;
    this.#buffer = new Uint8Array(Math.min(capacity, INITIAL_BYTES));
  }

  get startOffset(): number {
    return this.#start;
  }

  get endOffset(): number {
    return this.#start + this.#size;
  }

  /** Bytes allocated for this buffer (at most `capacity`). */
  get allocatedBytes(): number {
    return this.#buffer.length;
  }

  /** Appends output and returns the offset of its first byte. */
  append(data: Uint8Array): number {
    const offset = this.endOffset;
    if (data.length === 0) return offset;
    if (data.length >= this.capacity) {
      // Only the tail fits.
      this.#grow(this.capacity);
      this.#buffer.set(data.subarray(data.length - this.capacity));
      this.#head = 0;
      this.#size = this.capacity;
      this.#start = offset + data.length - this.capacity;
      return offset;
    }
    if (this.#size + data.length > this.#buffer.length && this.#buffer.length < this.capacity) {
      let next = this.#buffer.length;
      while (next < this.#size + data.length && next < this.capacity) next *= 2;
      this.#grow(Math.min(next, this.capacity));
    }
    const length = this.#buffer.length;
    // Evict what the new bytes overwrite.
    const excess = this.#size + data.length - length;
    if (excess > 0) {
      this.#head = (this.#head + excess) % length;
      this.#size -= excess;
      this.#start += excess;
    }
    const tail = (this.#head + this.#size) % length;
    const first = Math.min(data.length, length - tail);
    this.#buffer.set(data.subarray(0, first), tail);
    if (first < data.length) this.#buffer.set(data.subarray(first), 0);
    this.#size += data.length;
    return offset;
  }

  /** Reallocates to `length` bytes with the held bytes in order from index 0. */
  #grow(length: number): void {
    if (length <= this.#buffer.length) return;
    const next = new Uint8Array(length);
    let at = 0;
    for (const part of this.#parts(0)) {
      next.set(part, at);
      at += part.length;
    }
    this.#buffer = next;
    this.#head = 0;
  }

  /** The held bytes after skipping `skip` of them, as at most two views into the buffer. */
  #parts(skip: number): Uint8Array[] {
    const length = this.#buffer.length;
    const count = this.#size - skip;
    if (count <= 0) return [];
    const from = (this.#head + skip) % length;
    const first = Math.min(count, length - from);
    const parts = [this.#buffer.subarray(from, from + first)];
    if (first < count) parts.push(this.#buffer.subarray(0, count - first));
    return parts;
  }

  /** The held bytes from `fromOffset` on. An offset beyond the end returns nothing (and no gap). */
  readFrom(fromOffset: number): RingRead {
    const end = this.endOffset;
    if (fromOffset >= end) return { startOffset: end, endOffset: end, gap: fromOffset > end, chunks: [] };
    const gap = fromOffset < this.#start;
    const skip = Math.max(0, fromOffset - this.#start);
    return { startOffset: gap ? this.#start : fromOffset, endOffset: end, gap, chunks: this.#parts(skip).map((p) => p.slice()) };
  }
}
