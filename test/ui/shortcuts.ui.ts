import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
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
});
