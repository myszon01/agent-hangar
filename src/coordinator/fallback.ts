/**
 * The fallback attention detector (docs/architecture.md, section 6.7). It reads a session's output as the host
 * streams it and reports the terminal's own "look at me" signals: BEL outside any string, OSC 9 notifications
 * (`ESC ] 9 ; text BEL|ST`) and OSC 777 notifications (`ESC ] 777 ; notify ; title ; body BEL|ST`). The host
 * only streams bytes: what they mean is decided here, so a change in it never restarts the process that keeps
 * sessions alive.
 *
 * A small state machine, not regexes over text, that knows where sequences start and end. It follows xterm's
 * parser where that matters: C0 controls such as BEL act inside CSI and escape sequences, BEL or ST ends an OSC,
 * any other ESC ends a string and starts a new sequence, CAN and SUB cancel, and the C1 controls sent as UTF-8
 * (C2 80 to C2 9F) act like their ESC forms. It is not a terminal emulator: no screen is kept.
 *
 * A program that believes it runs in tmux (TMUX set in the environment Hangar was started from) wraps its
 * notification in tmux's passthrough, `ESC P tmux; <sequence, each ESC doubled> ESC \`: that is unwrapped and read.
 */

export type FallbackSignal = { kind: 'bell' } | { kind: 'notify'; text: string };

/** OSC payloads longer than this are not notifications we read (an OSC 52 clipboard write, say): skipped. */
export const MAX_OSC_BYTES = 4096;

const STATE = {
  ground: 0,
  escape: 1,
  escapeIntermediate: 2,
  csi: 3,
  osc: 4,
  /** DCS, SOS, PM, APC: until ST. BEL doesn't end them and doesn't ring. */
  string: 5,
  /** ESC seen inside an OSC or a string: `\` ends it (ST). */
  stringEscape: 6,
} as const;
type State = (typeof STATE)[keyof typeof STATE];

/** `tmux;`, the start of a tmux passthrough DCS. */
const PASSTHROUGH = [0x74, 0x6d, 0x75, 0x78, 0x3b];
/** `notify;` after `777;`. */
const NOTIFY = [0x6e, 0x6f, 0x74, 0x69, 0x66, 0x79, 0x3b];

const decoder = new TextDecoder();

/**
 * Feeds bytes in stream order and says what they signalled: per `feed`, at most one signal, the latest
 * notification's text, else a bell. The work is linear in the bytes, with no allocation per sequence, so a flood
 * of forged notifications costs what reading its bytes costs.
 */
export class FallbackDetector {
  #state: State = STATE.ground;
  /** The state the ESC in stringEscape came from (an OSC is read when it ends; a string isn't). */
  #inOsc = false;
  readonly #osc = new Uint8Array(MAX_OSC_BYTES);
  #oscLength = 0;
  #oscTooLong = false;
  /** The previous byte was C2, the lead byte of a UTF-8 C1 control (U+0080 to U+009F). */
  #c2 = false;
  /** A DCS that may be a tmux passthrough: its bytes after `tmux;`, while it may still be one. */
  #dcs = false;
  readonly #dcsBytes = new Uint8Array(PASSTHROUGH.length + MAX_OSC_BYTES);
  #dcsLength = 0;
  /** What the bytes fed so far signalled, since the last `feed` returned. */
  #bell = false;
  readonly #notify = new Uint8Array(MAX_OSC_BYTES);
  /** The latest notification: its bytes in #notify, and whether it was OSC 777 (title ; body). */
  #notifyLength = -1;
  #notify777 = false;
  /** Reads a tmux passthrough's contents; made when the first one is seen. */
  #inner: FallbackDetector | undefined;

  feed(data: Uint8Array): FallbackSignal | undefined {
    for (let i = 0; i < data.length; i++) this.#byte(data[i]!);
    return this.#take();
  }

  /** Output was skipped (a gap): whatever sequence was open is gone. */
  reset(): void {
    this.#state = STATE.ground;
    this.#oscLength = 0;
    this.#oscTooLong = false;
    this.#inOsc = false;
    this.#c2 = false;
    this.#dcs = false;
  }

  #take(): FallbackSignal | undefined {
    const bell = this.#bell;
    const length = this.#notifyLength;
    this.#bell = false;
    this.#notifyLength = -1;
    if (length >= 0) {
      const payload = decoder.decode(this.#notify.subarray(0, length));
      let text = payload;
      if (this.#notify777) {
        const semi = payload.indexOf(';');
        const title = semi < 0 ? payload : payload.slice(0, semi);
        const body = semi < 0 ? '' : payload.slice(semi + 1);
        text = body.trim() || title;
      }
      if (text.trim() !== '') return { kind: 'notify', text: text.trim() };
    }
    return bell ? { kind: 'bell' } : undefined;
  }

  #byte(b: number): void {
    if (this.#c2) {
      this.#c2 = false;
      if (b >= 0x80 && b <= 0x9f) {
        // The C2 already went into an OSC payload as text: take it back, then act on the control.
        if (this.#state === STATE.osc && this.#oscLength > 0 && this.#osc[this.#oscLength - 1] === 0xc2) this.#oscLength--;
        this.#c1(b);
        return;
      }
    }
    if (b === 0xc2) this.#c2 = true;
    // CAN and SUB cancel any sequence.
    if (b === 0x18 || b === 0x1a) {
      this.#state = STATE.ground;
      return;
    }
    switch (this.#state) {
      case STATE.ground:
        if (b === 0x07) this.#bell = true;
        else if (b === 0x1b) this.#state = STATE.escape;
        return;
      case STATE.escape:
        if (b === 0x5b) this.#state = STATE.csi; // [
        else if (b === 0x5d) this.#startOsc(); // ]
        else if (b === 0x50) this.#startString(true); // P: DCS
        else if (b === 0x58 || b === 0x5e || b === 0x5f) this.#startString(false); // X ^ _
        else if (b >= 0x20 && b <= 0x2f) this.#state = STATE.escapeIntermediate;
        else if (b === 0x07) this.#bell = true; // C0 controls are executed here
        else if (b === 0x1b) this.#state = STATE.escape;
        else if (b >= 0x30) this.#state = STATE.ground; // a final byte: done
        return;
      case STATE.escapeIntermediate:
        if (b === 0x07) this.#bell = true;
        else if (b === 0x1b) this.#state = STATE.escape;
        else if (b >= 0x30 && b <= 0x7e) this.#state = STATE.ground;
        return;
      case STATE.csi:
        if (b === 0x07) this.#bell = true; // executed inside CSI without ending it, as xterm does
        else if (b === 0x1b) this.#state = STATE.escape;
        else if (b >= 0x40 && b <= 0x7e) this.#state = STATE.ground;
        return;
      case STATE.osc:
        if (b === 0x07) this.#endOsc();
        else if (b === 0x1b) {
          this.#inOsc = true;
          this.#state = STATE.stringEscape;
        } else if (this.#oscLength < MAX_OSC_BYTES) this.#osc[this.#oscLength++] = b;
        else this.#oscTooLong = true;
        return;
      case STATE.string:
        if (b === 0x1b) {
          this.#inOsc = false;
          this.#state = STATE.stringEscape;
        } else this.#dcsByte(b);
        return;
      case STATE.stringEscape:
        if (b === 0x5c) {
          if (this.#inOsc) this.#endOsc();
          else this.#endDcs();
          this.#state = STATE.ground;
        } else if (b === 0x1b && !this.#inOsc && this.#isPassthrough()) {
          // A doubled ESC inside tmux's passthrough is one ESC of the wrapped sequence.
          this.#dcsByte(0x1b);
          this.#state = STATE.string;
        } else {
          // Any other ESC sequence ends the string unread and starts a new one (xterm does the same).
          this.#state = STATE.escape;
          this.#byte(b);
        }
        return;
    }
  }

  /** A C1 control (sent as UTF-8): like its ESC form, in any state, as xterm.js and the host's VT tracker do. */
  #c1(b: number): void {
    if (b === 0x9c) {
      // ST
      if (this.#state === STATE.osc) this.#endOsc();
      else if (this.#state === STATE.string) this.#endDcs();
      this.#state = STATE.ground;
    } else if (b === 0x9b) this.#state = STATE.csi;
    else if (b === 0x9d) this.#startOsc();
    else if (b === 0x90) this.#startString(true);
    else if (b === 0x98 || b === 0x9e || b === 0x9f) this.#startString(false);
    else this.#state = STATE.ground; // any other: a complete ESC sequence, which ends a string unread
  }

  #startOsc(): void {
    this.#state = STATE.osc;
    this.#oscLength = 0;
    this.#oscTooLong = false;
  }

  #startString(dcs: boolean): void {
    this.#state = STATE.string;
    this.#dcs = dcs;
    this.#dcsLength = 0;
  }

  #dcsByte(b: number): void {
    if (!this.#dcs) return;
    const n = this.#dcsLength;
    if (n >= this.#dcsBytes.length || (n < PASSTHROUGH.length && b !== PASSTHROUGH[n])) {
      this.#dcs = false; // not a passthrough, or too long to be a notification: skipped
      return;
    }
    this.#dcsBytes[this.#dcsLength++] = b;
  }

  #isPassthrough(): boolean {
    return this.#dcs && this.#dcsLength >= PASSTHROUGH.length;
  }

  #endDcs(): void {
    if (!this.#isPassthrough()) return;
    this.#dcs = false;
    // The wrapped sequence on its own: what it starts or leaves open doesn't carry into the outer stream.
    const inner = (this.#inner ??= new FallbackDetector());
    inner.reset();
    const signal = inner.feed(this.#dcsBytes.subarray(PASSTHROUGH.length, this.#dcsLength));
    if (signal?.kind === 'bell') this.#bell = true;
    else if (signal !== undefined) {
      const bytes = new TextEncoder().encode(signal.text).subarray(0, MAX_OSC_BYTES);
      this.#notify.set(bytes);
      this.#notifyLength = bytes.length;
      this.#notify777 = false;
    }
  }

  #endOsc(): void {
    this.#state = STATE.ground;
    if (this.#oscTooLong) return;
    const osc = this.#osc;
    const n = this.#oscLength;
    let start: number;
    let is777 = false;
    if (n >= 2 && osc[0] === 0x39 && osc[1] === 0x3b) {
      // OSC 9. ConEmu's commands (9;4;… progress, 9;9;… cwd, …) start with a number: not notifications.
      start = 2;
      let i = start;
      while (i < n && osc[i]! >= 0x30 && osc[i]! <= 0x39) i++;
      if (i > start && (i === n || osc[i] === 0x3b)) return;
    } else if (n >= 4 + NOTIFY.length && osc[0] === 0x37 && osc[1] === 0x37 && osc[2] === 0x37 && osc[3] === 0x3b && NOTIFY.every((c, k) => osc[4 + k] === c)) {
      start = 4 + NOTIFY.length;
      is777 = true;
    } else return;
    let blank = true;
    for (let i = start; i < n && blank; i++) if (osc[i]! > 0x20) blank = false;
    if (blank) return;
    this.#notify.set(osc.subarray(start, n));
    this.#notifyLength = n - start;
    this.#notify777 = is777;
  }
}
