import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { KeyGuard, composing } from '../../web/src/key-guard.ts';
import { SHORTCUTS, globalAction } from '../../web/src/shortcuts.ts';

const key = (code: string, mods: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean } = {}, k = '') => ({
  code,
  key: k,
  altKey: mods.alt === true,
  ctrlKey: mods.ctrl === true,
  metaKey: mods.meta === true,
  shiftKey: mods.shift === true,
});

describe('keyboard shortcuts', () => {
  it('maps each global shortcut, by key position for Alt (a Mac types a character there)', () => {
    assert.equal(globalAction(key('KeyK', { ctrl: true })), 'palette');
    assert.equal(globalAction(key('KeyK', { meta: true })), 'palette');
    assert.equal(globalAction(key('KeyN', { alt: true }, '˜')), 'new-session');
    assert.equal(globalAction(key('KeyN', { ctrl: true })), 'new-session');
    assert.equal(globalAction(key('KeyZ', { alt: true }, 'Ω')), 'focus-mode');
    assert.equal(globalAction(key('Slash', { shift: true }, '?')), 'help');
  });

  it('takes nothing else: plain letters, Ctrl+P, Ctrl+Shift+K, AltGr (Ctrl+Alt) combinations', () => {
    for (const e of [key('KeyK', {}, 'k'), key('KeyN', {}, 'n'), key('KeyP', { ctrl: true }), key('KeyK', { ctrl: true, shift: true }), key('KeyN', { ctrl: true, alt: true }), key('KeyK', { ctrl: true, meta: true }), key('KeyZ', { alt: true, shift: true })]) {
      assert.equal(globalAction(e), undefined, JSON.stringify(e));
    }
  });

  it('try-it lists every shortcut', () => {
    const tryIt = readFileSync(new URL('../../docs/try-it.md', import.meta.url), 'utf8').replaceAll('**', '');
    for (const s of SHORTCUTS) {
      const first = s.keys.split(' (')[0]!;
      assert.ok(tryIt.includes(first), `try-it lists ${first} (${s.what})`);
    }
  });

  it('ignores a key that is part of an IME composition', () => {
    assert.equal(globalAction({ ...key('Slash', { shift: true }, '?'), isComposing: true }), undefined);
    assert.equal(globalAction({ ...key('KeyK', { ctrl: true }), keyCode: 229 }), undefined);
    assert.equal(composing({ isComposing: false, keyCode: 13 }), false);
    assert.equal(composing({ keyCode: 229 }), true);
    // Alt+N, Alt+Z and ? while composing, as some IMEs send them (key "Process"): no shortcut.
    assert.equal(globalAction({ ...key('KeyN', { alt: true }, 'Process') }), undefined);
    assert.equal(globalAction({ ...key('KeyZ', { alt: true }), isComposing: true }), undefined);
    assert.equal(globalAction({ ...key('KeyN', { ctrl: true }), isComposing: true }), undefined);
    assert.equal(globalAction({ ...key('Slash', { shift: true }, 'Process') }), undefined);
  });
});

describe('the held-key guard', () => {
  const palette = { name: 'palette' };
  const terminal = { name: 'terminal' };
  const remove = { name: 'Remove' };
  const down = (target: object, code = 'Enter', repeat = false) => ({ code, key: code, repeat, target: target as EventTarget });

  it('drops the repeats, and the keyup, of a key that went down somewhere else', () => {
    const guard = new KeyGuard();
    assert.equal(guard.drop('keydown', down(palette)), false, 'the press itself acts');
    // The palette ran its entry and focus moved into the terminal: the repeats land there.
    for (let i = 0; i < 5; i++) assert.equal(guard.drop('keydown', down(terminal, 'Enter', true)), true);
    assert.equal(guard.drop('keyup', down(terminal)), true);
    // A fresh press in the terminal is the person's own.
    assert.equal(guard.drop('keydown', down(terminal)), false);
    assert.equal(guard.drop('keydown', down(terminal, 'Enter', true)), false, 'repeats where it went down are kept');
    assert.equal(guard.drop('keyup', down(terminal)), false);
  });

  it('once dropped, stays dropped until the keyup, even back on the first element', () => {
    const guard = new KeyGuard();
    guard.drop('keydown', down(palette));
    assert.equal(guard.drop('keydown', down(remove, 'Enter', true)), true);
    assert.equal(guard.drop('keydown', down(palette, 'Enter', true)), true);
    assert.equal(guard.drop('keyup', down(palette)), true);
  });

  it('drops a repeat of a key it never saw go down, and forgets every key when the window loses focus', () => {
    const guard = new KeyGuard();
    assert.equal(guard.drop('keydown', down(remove, 'Space', true)), true);
    assert.equal(guard.drop('keyup', down(remove, 'Space')), true, 'Space would press the button on keyup');
    guard.drop('keydown', down(palette));
    guard.reset();
    assert.equal(guard.drop('keydown', down(palette, 'Enter', true)), true);
  });

  it('lets keys that only move focus follow it, where mayFollow says so', () => {
    const guard = new KeyGuard((k, target) => k === 'ArrowDown' && (target as object) !== terminal);
    guard.drop('keydown', down(palette, 'ArrowDown'));
    assert.equal(guard.drop('keydown', down(remove, 'ArrowDown', true)), false);
    assert.equal(guard.drop('keydown', down(terminal, 'ArrowDown', true)), true, 'never into the terminal');
    guard.drop('keydown', down(palette, 'Tab'));
    assert.equal(guard.drop('keydown', down(remove, 'Tab', true)), true, 'Tab is not allowed here');
  });

  it('never repeats Enter or Space where mayRepeat refuses, even where the key went down; its keyup still counts', () => {
    const button = { name: 'Start session' };
    const guard = new KeyGuard(() => false, (k) => k !== 'Enter' && k !== ' ');
    assert.equal(guard.drop('keydown', down(button)), false, 'the press itself acts once');
    for (let i = 0; i < 8; i++) assert.equal(guard.drop('keydown', down(button, 'Enter', true)), true, 'each repeat is dropped');
    assert.equal(guard.drop('keyup', down(button)), false);
    // Space: one press, held past the repeat delay, still presses the button once on its keyup.
    const space = (repeat = false) => ({ code: 'Space', key: ' ', repeat, target: button as unknown as EventTarget });
    assert.equal(guard.drop('keydown', space()), false);
    assert.equal(guard.drop('keydown', space(true)), true);
    assert.equal(guard.drop('keyup', space()), false, 'the keyup presses the button once');
    // Other keys repeat as before (Backspace held in a field).
    guard.drop('keydown', down(button, 'Backspace'));
    assert.equal(guard.drop('keydown', down(button, 'Backspace', true)), false);
  });
});
