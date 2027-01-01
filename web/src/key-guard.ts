/**
 * Held keys never act where they didn't start (docs/architecture.md, section 6.14).
 *
 * A key held down repeats. If the first press ran something in Hangar that moved focus (a palette entry, a
 * shortcut, a button that opens a confirmation), the repeats land on whatever has focus now: the terminal, where
 * a held Enter would answer the agent's prompt, or a confirmation's button. So a repeat counts only on the element
 * where the key went down; anywhere else it is dropped, and so is that key's keyup (a button is pressed by
 * Space on keyup). A key the page never saw go down (held while a dialog opened, or before the tab had focus) is
 * treated the same way. The terminal keeps its own auto-repeat for a key pressed in it. Keys that only move focus
 * (Tab, the arrows, Home, End, Page Up/Down) may follow it, since moving is what they are for, except into the
 * terminal, where they are keys for the agent.
 *
 * Enter and Space never repeat outside the terminal, even where they went down: no Hangar control needs a held
 * Enter, and each repeat would press the button again (a held Enter in the launcher started a session per repeat
 * while the first launch was on its way). Space still repeats in a text field, where it types.
 *
 * One listener, on window in the capture phase, so it runs before React, xterm.js and the browser's own default
 * action (Enter on a button clicks it on keydown).
 */

interface Held {
  target: EventTarget | null;
  dropped: boolean;
}

/** Whether to drop a key event: a repeat, or the keyup, of a key that went down somewhere else. */
export class KeyGuard {
  readonly #held = new Map<string, Held>();
  readonly #mayFollow: (key: string, target: EventTarget | null) => boolean;
  readonly #mayRepeat: (key: string, target: EventTarget | null) => boolean;

  /**
   * `mayFollow`: whether a repeat of this key may act on a target other than where it went down. `mayRepeat`:
   * whether it may repeat at all where it went down (a repeat it refuses is dropped, but the key's keyup is not).
   */
  constructor(mayFollow: (key: string, target: EventTarget | null) => boolean = () => false, mayRepeat: (key: string, target: EventTarget | null) => boolean = () => true) {
    this.#mayFollow = mayFollow;
    this.#mayRepeat = mayRepeat;
  }

  /** Call for every keydown and keyup; true: drop it (prevent its default and stop it). */
  drop(type: 'keydown' | 'keyup', e: { code: string; key: string; repeat: boolean; target: EventTarget | null }): boolean {
    const id = e.code !== '' ? e.code : e.key;
    const held = this.#held.get(id);
    if (type === 'keyup') {
      this.#held.delete(id);
      return held === undefined ? false : held.dropped || held.target !== e.target;
    }
    if (!e.repeat) {
      this.#held.set(id, { target: e.target, dropped: false });
      return false;
    }
    if (held === undefined) {
      this.#held.set(id, { target: null, dropped: true });
      return true;
    }
    if (held.dropped) return true;
    if (held.target === e.target) return !this.#mayRepeat(e.key, e.target);
    if (this.#mayFollow(e.key, e.target)) {
      held.target = e.target;
      return false;
    }
    held.dropped = true;
    return true;
  }

  /** The window lost focus: keys released meanwhile send no keyup here. */
  reset(): void {
    this.#held.clear();
  }
}

const MOVES_FOCUS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/** Installs the guard on `win`; returns the function that removes it. */
const inTerminal = (target: EventTarget | null) => target instanceof Element && target.closest('.xterm, [data-testid="terminal"]') !== null;
const typesText = (target: EventTarget | null) => target instanceof Element && target.closest('textarea, input:not([type="button"], [type="submit"], [type="checkbox"], [type="radio"], [type="reset"]), [contenteditable="true"], [contenteditable=""]') !== null;

/** Whether a held key may repeat where it went down: Enter and Space only in the terminal (Space also in a text field). */
export function mayRepeat(key: string, target: EventTarget | null): boolean {
  if (key !== 'Enter' && key !== ' ') return true;
  return inTerminal(target) || (key === ' ' && typesText(target));
}

export function installKeyGuard(win: Window): () => void {
  const guard = new KeyGuard((key, target) => MOVES_FOCUS.has(key) && !inTerminal(target), mayRepeat);
  const on = (e: KeyboardEvent) => {
    if (!guard.drop(e.type === 'keyup' ? 'keyup' : 'keydown', e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const reset = () => guard.reset();
  win.addEventListener('keydown', on, true);
  win.addEventListener('keyup', on, true);
  win.addEventListener('blur', reset);
  return () => {
    win.removeEventListener('keydown', on, true);
    win.removeEventListener('keyup', on, true);
    win.removeEventListener('blur', reset);
  };
}

/**
 * A key event that is part of an IME composition (typing, or committing the composed text): never a command.
 * Browsers mark it in different ways: `isComposing`, key code 229, or the key "Process". The one check for the
 * global shortcuts, the palette and the inbox keys.
 */
export function composing(e: { isComposing?: boolean; keyCode?: number; key?: string }): boolean {
  return e.isComposing === true || e.keyCode === 229 || e.key === 'Process';
}
