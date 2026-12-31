/**
 * Replay boundaries (docs/architecture.md, section 7; docs/spikes/replay.md). Replay that starts in the middle of
 * the stream can begin inside an escape sequence or a UTF-8 character, and misses the modes the bytes before it
 * switched on (the alternate screen above all). The host runs every output byte through this small state machine,
 * which knows only where sequences start and end and a handful of modes, and keeps checkpoints: offsets where the
 * parser was in the ground state, each with the modes in force there. Replay from evicted history starts at a
 * checkpoint, prefixed with those modes, and the coordinator then asks the program to repaint.
 *
 * It is not a terminal emulator: no screen, no cursor, no colours. That is the point (section 7, option 2): the
 * cost is a few comparisons per byte and a few hundred bytes per session.
 */

/** Private modes (`CSI ? n h`/`l`) that change how the screen or input works and that a repaint doesn't restore. */
const TRACKED_MODES = [
  1, // application cursor keys
  25, // cursor visible (on by default)
  1000, // mouse: click
  1002, // mouse: drag
  1003, // mouse: any motion
  1004, // focus events
  1006, // mouse: SGR encoding
  2004, // bracketed paste
] as const;
/** The alternate screen modes; 1049 also saves the cursor. Tracked as one flag. */
const ALT_SCREEN_MODES = new Set([47, 1047, 1049]);

const STATE = {
  ground: 0,
  escape: 1,
  escapeIntermediate: 2,
  csi: 3,
  /** OSC: until BEL or ST. */
  osc: 4,
  /** DCS, SOS, PM, APC: until ST. */
  string: 5,
  /** ESC seen inside a string: a following `\` ends it (ST). */
  stringEscape: 6,
} as const;
type ParserState = (typeof STATE)[keyof typeof STATE];

export interface VtModes {
  altScreen: boolean;
  /** Tracked private modes that are not at their default (cursor visible is on by default). */
  set: number[];
}

export interface VtCheckpoint {
  offset: number;
  modes: VtModes;
}

/**
 * The answer to a primary device attributes query (DA1, `CSI c` or `CSI 0 c`): what xterm.js answers ("VT100
 * with advanced video"), so a program sees the same reply whether or not anyone watches. The host sends it
 * (section 5.4); the dashboard never does, so every DA1 gets exactly one answer.
 */
export const DA1_REPLY = '\x1b[?1;2c';

/** Distance between checkpoints: replay from evicted history starts at most about this many bytes late. */
export const CHECKPOINT_EVERY_BYTES = 4096;
/** Checkpoints kept per session; the oldest go first (their bytes are long evicted with a 2 MiB ring). */
const MAX_CHECKPOINTS = 2048;

export interface VtTrackerOptions {
  /** A primary device attributes query (DA1) was read. */
  onPrimaryDeviceAttributes?: () => void;
}

export class VtTracker {
  readonly #onDa1: (() => void) | undefined;
  #state: ParserState = STATE.ground;
  /** Continuation bytes still expected for the current UTF-8 character. */
  #utf8 = 0;
  /** The code point being decoded, and its length in bytes. */
  #codePoint = 0;
  #length = 0;
  /** Parameters of the CSI being read, as text (digits, `;`, `?`, ...). */
  #params = '';
  #altScreen = false;
  readonly #modes = new Map<number, boolean>();
  readonly #checkpoints: VtCheckpoint[] = [{ offset: 0, modes: { altScreen: false, set: [] } }];
  #offset = 0;

  constructor(options: VtTrackerOptions = {}) {
    this.#onDa1 = options.onPrimaryDeviceAttributes;
  }

  /** The checkpoints kept, oldest first. */
  get checkpoints(): readonly VtCheckpoint[] {
    return this.#checkpoints;
  }

  get offset(): number {
    return this.#offset;
  }

  /** Feeds output bytes that start at `this.offset`. */
  feed(data: Uint8Array): void {
    for (let i = 0; i < data.length; i++) {
      this.#byte(data[i]!);
      this.#offset++;
      if (this.#state === STATE.ground && this.#utf8 === 0) {
        const last = this.#checkpoints[this.#checkpoints.length - 1]!;
        if (this.#offset - last.offset >= CHECKPOINT_EVERY_BYTES) {
          this.#checkpoints.push({ offset: this.#offset, modes: this.modes() });
          if (this.#checkpoints.length > MAX_CHECKPOINTS) this.#checkpoints.shift();
        }
      }
    }
  }

  /** The tracked modes in force now. */
  modes(): VtModes {
    const set: number[] = [];
    for (const mode of TRACKED_MODES) {
      const on = this.#modes.get(mode) ?? mode === 25;
      if (on !== (mode === 25)) set.push(mode);
    }
    return { altScreen: this.#altScreen, set };
  }

  /** The latest checkpoint at or after `offset` (replay can't start before the ring's first byte). */
  checkpointFrom(offset: number): VtCheckpoint | undefined {
    for (const checkpoint of this.#checkpoints) if (checkpoint.offset >= offset) return checkpoint;
    return undefined;
  }

  /**
   * Decodes UTF-8 in every state, as xterm.js does before its parser sees anything: a C1 control sent as UTF-8
   * (U+009B is C2 9B) acts like its ESC form, and a byte that can't start a character is dropped.
   */
  #byte(b: number): void {
    if (this.#utf8 > 0) {
      if ((b & 0xc0) === 0x80) {
        this.#codePoint = (this.#codePoint << 6) | (b & 0x3f);
        if (--this.#utf8 === 0) {
          // xterm.js drops what isn't valid UTF-8: overlong forms (so C2 9B is the only way to send U+009B),
          // surrogates and anything past U+10FFFF. A dropped character is not acted on.
          const c = this.#codePoint;
          const min = this.#length === 2 ? 0x80 : this.#length === 3 ? 0x800 : 0x10000;
          if (c >= min && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff)) this.#char(c);
        }
        return;
      }
      this.#utf8 = 0; // malformed: drop what was started, and take this byte afresh
    }
    if (b < 0x80) this.#char(b);
    else if (b >= 0xc2 && b <= 0xdf) [this.#utf8, this.#length, this.#codePoint] = [1, 2, b & 0x1f];
    else if (b >= 0xe0 && b <= 0xef) [this.#utf8, this.#length, this.#codePoint] = [2, 3, b & 0x0f];
    else if (b >= 0xf0 && b <= 0xf4) [this.#utf8, this.#length, this.#codePoint] = [3, 4, b & 0x07];
    // Anything else (a lone 0x80-0xBF, 0xC0, 0xC1, 0xF5-0xFF) can't start a character: xterm drops it, and so do we.
  }

  #char(c: number): void {
    // CAN and SUB cancel anything.
    if (c === 0x18 || c === 0x1a) {
      this.#state = STATE.ground;
      return;
    }
    // C1 controls act in any state, like ESC followed by c - 0x40 (CSI, OSC, DCS, SOS, PM, APC); ST ends a string.
    if (c >= 0x80 && c <= 0x9f) {
      if (c === 0x9c) this.#state = STATE.ground;
      else {
        this.#state = STATE.escape;
        this.#char(c - 0x40);
      }
      return;
    }
    switch (this.#state) {
      case STATE.ground:
        if (c === 0x1b) this.#state = STATE.escape;
        return;
      case STATE.escape:
        if (c === 0x5b) this.#startCsi(); // [
        else if (c === 0x5d) this.#state = STATE.osc; // ]
        else if (c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) this.#state = STATE.string; // P X ^ _
        else if (c >= 0x20 && c <= 0x2f) this.#state = STATE.escapeIntermediate;
        else if (c === 0x1b) this.#state = STATE.escape;
        else this.#state = STATE.ground; // a final byte (or a C0 control, executed): done
        return;
      case STATE.escapeIntermediate:
        if (c >= 0x30 && c <= 0x7e) this.#state = STATE.ground;
        else if (c === 0x1b) this.#state = STATE.escape;
        return;
      case STATE.csi:
        // C0 controls other than ESC, CAN and SUB are executed inside CSI without ending it.
        if (c >= 0x40 && c <= 0x7e) {
          this.#endCsi(c);
          this.#state = STATE.ground;
        } else if (c === 0x1b) this.#state = STATE.escape;
        else if (c >= 0x20 && c <= 0x3f && this.#params.length < 64) this.#params += String.fromCharCode(c);
        return;
      case STATE.osc:
        if (c === 0x07) this.#state = STATE.ground;
        else if (c === 0x1b) this.#state = STATE.stringEscape;
        return;
      case STATE.string:
        if (c === 0x1b) this.#state = STATE.stringEscape;
        return;
      case STATE.stringEscape:
        // ST is ESC \; any other ESC sequence also ends the string (as xterm does) and starts a new one.
        if (c === 0x5c) this.#state = STATE.ground;
        else {
          this.#state = STATE.escape;
          this.#char(c);
        }
        return;
    }
  }

  #startCsi(): void {
    this.#state = STATE.csi;
    this.#params = '';
  }

  #endCsi(final: number): void {
    // DA1: no prefix, no intermediates, and no parameter other than 0 (`CSI > c` is DA2, `CSI = c` DA3).
    if (final === 0x63 && (this.#params === '' || this.#params === '0')) {
      this.#onDa1?.();
      return;
    }
    if ((final !== 0x68 && final !== 0x6c) || !this.#params.startsWith('?')) return; // h / l with ?
    const on = final === 0x68;
    for (const part of this.#params.slice(1).split(';')) {
      const mode = Number(part);
      if (!Number.isInteger(mode)) continue;
      if (ALT_SCREEN_MODES.has(mode)) this.#altScreen = on;
      else if ((TRACKED_MODES as readonly number[]).includes(mode)) this.#modes.set(mode, on);
    }
  }
}

/** The bytes that put a fresh terminal into `modes` before replay from a checkpoint. */
export function modePreamble(modes: VtModes): string {
  let out = modes.altScreen ? '\x1b[?1049h' : '';
  for (const mode of modes.set) out += mode === 25 ? '\x1b[?25l' : `\x1b[?${mode}h`;
  return out;
}
