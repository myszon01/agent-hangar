/**
 * Output ring buffer per session (docs/architecture.md, sections 2.3 and 7). Keeps the last `capacity` bytes of
 * output, addressed by absolute byte offsets from the start of the session's stream, so a reconnecting client
 * can ask for "everything from offset n".
 */
export interface RingRead {
  /** Offset of the first byte returned: `fromOffset`, or later if those bytes were evicted. */
  startOffset: number;
  endOffset: number;
  /** True if the requested offset was already evicted (the client must reset its terminal). */
  gap: boolean;
  chunks: Uint8Array[];
}

export class RingBuffer {
  readonly capacity: number;
  #chunks: Uint8Array[] = [];
  #size = 0;
  /** Offset of the first byte still held. */
  #start = 0;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('ring capacity must be a positive integer');
    this.capacity = capacity;
  }

  get startOffset(): number {
    return this.#start;
  }

  get endOffset(): number {
    return this.#start + this.#size;
  }

  /** Appends output and returns the offset of its first byte. */
  append(data: Uint8Array): number {
    const offset = this.endOffset;
    if (data.length === 0) return offset;
    if (data.length >= this.capacity) {
      // Only the tail fits.
      const tail = data.slice(data.length - this.capacity);
      this.#start = offset + data.length - this.capacity;
      this.#chunks = [tail];
      this.#size = tail.length;
      return offset;
    }
    this.#chunks.push(data.slice());
    this.#size += data.length;
    while (this.#size > this.capacity) {
      const first = this.#chunks[0]!;
      const excess = this.#size - this.capacity;
      if (first.length <= excess) {
        this.#chunks.shift();
        this.#size -= first.length;
        this.#start += first.length;
      } else {
        this.#chunks[0] = first.slice(excess);
        this.#size -= excess;
        this.#start += excess;
      }
    }
    return offset;
  }

  /** The held bytes from `fromOffset` on. An offset beyond the end returns nothing (and no gap). */
  readFrom(fromOffset: number): RingRead {
    const end = this.endOffset;
    if (fromOffset >= end) return { startOffset: end, endOffset: end, gap: fromOffset > end, chunks: [] };
    const gap = fromOffset < this.#start;
    let skip = Math.max(0, fromOffset - this.#start);
    const chunks: Uint8Array[] = [];
    for (const chunk of this.#chunks) {
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      chunks.push(skip > 0 ? chunk.subarray(skip) : chunk);
      skip = 0;
    }
    return { startOffset: gap ? this.#start : fromOffset, endOffset: end, gap, chunks };
  }
}
