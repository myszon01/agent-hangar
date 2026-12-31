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

export class FallbackDetector {
  #state: State = STATE.ground;
  /** The state the ESC in stringEscape came from (an OSC is read when it ends; a string isn't). */
  #inOsc = false;
  #osc: number[] = [];
  #oscTooLong = false;
  /** The previous byte was C2, the lead byte of a UTF-8 C1 control (U+0080 to U+009F). */
  #c2 = false;
  /** The bytes of the DCS being read, while they may be a tmux passthrough; undefined in other strings. */
  #dcs: number[] | undefined;

  /** Feeds output bytes in stream order; returns the signals they complete. */
  feed(data: Uint8Array): FallbackSignal[] {
    const out: FallbackSignal[] = [];
    for (const b of data) this.#byte(b, out);
    return out;
  }

  /** Output was skipped (a gap): whatever sequence was open is gone. */
  reset(): void {
    this.#state = STATE.ground;
    this.#osc = [];
    this.#oscTooLong = false;
    this.#inOsc = false;
    this.#c2 = false;
    this.#dcs = undefined;
  }

  #byte(b: number, out: FallbackSignal[]): void {
    if (this.#c2) {
      this.#c2 = false;
      if (b >= 0x80 && b <= 0x9f) {
        // The C2 already went into an OSC payload as text: take it back, then act on the control.
        if (this.#state === STATE.osc && this.#osc.length > 0 && this.#osc[this.#osc.length - 1] === 0xc2) this.#osc.pop();
        this.#c1(b, out);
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
        if (b === 0x07) out.push({ kind: 'bell' });
        else if (b === 0x1b) this.#state = STATE.escape;
        return;
      case STATE.escape:
        if (b === 0x5b) this.#state = STATE.csi; // [
        else if (b === 0x5d) this.#startOsc(); // ]
        else if (b === 0x50) this.#startString(true); // P: DCS
        else if (b === 0x58 || b === 0x5e || b === 0x5f) this.#startString(); // X ^ _
        else if (b >= 0x20 && b <= 0x2f) this.#state = STATE.escapeIntermediate;
        else if (b === 0x07) out.push({ kind: 'bell' }); // C0 controls are executed here
        else if (b === 0x1b) this.#state = STATE.escape;
        else if (b >= 0x30) this.#state = STATE.ground; // a final byte: done
        return;
      case STATE.escapeIntermediate:
        if (b === 0x07) out.push({ kind: 'bell' });
        else if (b === 0x1b) this.#state = STATE.escape;
        else if (b >= 0x30 && b <= 0x7e) this.#state = STATE.ground;
        return;
      case STATE.csi:
        if (b === 0x07) out.push({ kind: 'bell' }); // executed inside CSI without ending it, as xterm does
        else if (b === 0x1b) this.#state = STATE.escape;
        else if (b >= 0x40 && b <= 0x7e) this.#state = STATE.ground;
        return;
      case STATE.osc:
        if (b === 0x07) this.#endOsc(out);
        else if (b === 0x1b) {
          this.#inOsc = true;
          this.#state = STATE.stringEscape;
        } else if (this.#osc.length < MAX_OSC_BYTES) this.#osc.push(b);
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
          if (this.#inOsc) this.#endOsc(out);
          else this.#endDcs(out);
          this.#state = STATE.ground;
        } else if (b === 0x1b && !this.#inOsc && this.#isPassthrough()) {
          // A doubled ESC inside tmux's passthrough is one ESC of the wrapped sequence.
          this.#dcsByte(0x1b);
          this.#state = STATE.string;
        } else {
          // Any other ESC sequence ends the string unread and starts a new one (xterm does the same).
          this.#state = STATE.escape;
          this.#byte(b, out);
        }
        return;
    }
  }

  #c1(b: number, out: FallbackSignal[]): void {
    if (b === 0x9c) {
      // ST
      if (this.#state === STATE.osc) this.#endOsc(out);
      this.#state = STATE.ground;
    } else if (b === 0x9b) this.#state = STATE.csi;
    else if (b === 0x9d) this.#startOsc();
    else if (b === 0x90) this.#startString(true);
    else if (b === 0x98 || b === 0x9e || b === 0x9f) this.#startString();
    else if (this.#state === STATE.osc || this.#state === STATE.string) return; // other C1 controls: ignored there
    else this.#state = STATE.ground;
  }

  #startOsc(): void {
    this.#state = STATE.osc;
    this.#osc = [];
    this.#oscTooLong = false;
  }

  #startString(dcs = false): void {
    this.#state = STATE.string;
    this.#dcs = dcs ? [] : undefined;
  }

  #dcsByte(b: number): void {
    const dcs = this.#dcs;
    if (dcs === undefined) return;
    if (dcs.length >= MAX_OSC_BYTES + PASSTHROUGH.length || (dcs.length < PASSTHROUGH.length && b !== PASSTHROUGH[dcs.length])) {
      this.#dcs = undefined; // not a passthrough, or too long to be a notification: skipped
      return;
    }
    dcs.push(b);
  }

  #isPassthrough(): boolean {
    return this.#dcs !== undefined && this.#dcs.length >= PASSTHROUGH.length;
  }

  #endDcs(out: FallbackSignal[]): void {
    const dcs = this.#dcs;
    this.#dcs = undefined;
    if (dcs === undefined || dcs.length < PASSTHROUGH.length) return;
    // The wrapped sequence on its own: what it starts or leaves open doesn't carry into the outer stream.
    out.push(...new FallbackDetector().feed(Uint8Array.from(dcs.slice(PASSTHROUGH.length))));
  }

  #endOsc(out: FallbackSignal[]): void {
    this.#state = STATE.ground;
    const bytes = this.#osc;
    this.#osc = [];
    if (this.#oscTooLong) return;
    const payload = new TextDecoder().decode(Uint8Array.from(bytes));
    const semi = payload.indexOf(';');
    const id = semi < 0 ? payload : payload.slice(0, semi);
    const rest = semi < 0 ? '' : payload.slice(semi + 1);
    if (id === '9') {
      // ConEmu's OSC 9 commands (9;4;… progress, 9;9;… cwd, …) start with a number: not notifications.
      if (/^\d+(;|$)/.test(rest) || rest.trim() === '') return;
      out.push({ kind: 'notify', text: rest });
    } else if (id === '777') {
      const [command, title, ...body] = rest.split(';');
      if (command !== 'notify') return;
      const text = body.join(';').trim() || (title ?? '').trim();
      if (text !== '') out.push({ kind: 'notify', text });
    }
  }
}
