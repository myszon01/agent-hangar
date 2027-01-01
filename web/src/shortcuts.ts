/**
 * Every keyboard shortcut of the dashboard, in one place (docs/architecture.md, section 6.14): the help dialog,
 * the palette and docs/try-it.md list these, and a test checks try-it lists every one.
 *
 * The rule: while the terminal has focus, every key goes to the agent except F6 and Shift+F6, which leave it.
 * Readline and the agents use Ctrl+N, Ctrl+K, Ctrl+P and the rest, so no Hangar shortcut ever takes a key there.
 * Outside the terminal, the global shortcuts work unless focus is in a text field (then the field gets the key)
 * or a dialog is open (it keeps the keys). Browsers keep Ctrl+N (Cmd+N) for a new window in a normal tab, so
 * New session is Alt+N, with Ctrl+N as well where the browser passes it on (an installed app window).
 */

import { composing } from './key-guard.ts';

export type ShortcutId = 'palette' | 'next-pane' | 'new-session' | 'focus-mode' | 'help' | 'leave-terminal' | 'to-session-row' | 'move-session' | 'inbox-next' | 'inbox-previous' | 'inbox-open' | 'inbox-dismiss' | 'inbox-leave' | 'close-dialog';

export interface Shortcut {
  id: ShortcutId;
  /** As shown to people, e.g. "Alt+N". */
  keys: string;
  what: string;
  where: 'anywhere outside the terminal' | 'in the terminal' | 'in the sidebar' | 'in the inbox' | 'in a dialog';
}

export const SHORTCUTS: readonly Shortcut[] = [
  { id: 'palette', keys: 'Ctrl+K (⌘K on a Mac)', what: 'Open the command palette', where: 'anywhere outside the terminal' },
  { id: 'new-session', keys: 'Alt+N (also Ctrl+N where the browser allows it)', what: 'New session', where: 'anywhere outside the terminal' },
  { id: 'focus-mode', keys: 'Alt+Z', what: 'Focus mode: hide or show the sidebar and the inbox', where: 'anywhere outside the terminal' },
  { id: 'help', keys: '?', what: 'Show the keyboard shortcuts', where: 'anywhere outside the terminal' },
  { id: 'next-pane', keys: 'F6', what: 'Next pane: the sessions, the terminal, the inbox (Shift+F6 goes back)', where: 'anywhere outside the terminal' },
  { id: 'leave-terminal', keys: 'F6', what: 'Leave the terminal (to the session\'s buttons)', where: 'in the terminal' },
  { id: 'to-session-row', keys: 'Shift+F6', what: "Leave the terminal for the session's row in the sidebar", where: 'in the terminal' },
  { id: 'move-session', keys: 'Alt+↑ / Alt+↓', what: 'Move the session to the group above or below', where: 'in the sidebar' },
  { id: 'inbox-next', keys: ']', what: 'Next item', where: 'in the inbox' },
  { id: 'inbox-previous', keys: '[', what: 'Previous item', where: 'in the inbox' },
  { id: 'inbox-open', keys: 'Enter', what: "Open the item's session", where: 'in the inbox' },
  { id: 'inbox-dismiss', keys: 'd', what: 'Dismiss the item', where: 'in the inbox' },
  { id: 'inbox-leave', keys: 'Esc', what: 'Back to the terminal', where: 'in the inbox' },
  { id: 'close-dialog', keys: 'Esc', what: 'Close the dialog; focus goes back where it was', where: 'in a dialog' },
];

export function shortcutKeys(id: ShortcutId): string {
  return SHORTCUTS.find((s) => s.id === id)!.keys;
}

export type GlobalAction = 'palette' | 'new-session' | 'focus-mode' | 'help' | 'next-pane' | 'previous-pane';

interface KeyLike {
  isComposing?: boolean;
  keyCode?: number;
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/**
 * The global action a key press asks for, or undefined. `e.code` for the Alt shortcuts: on a Mac, Alt+N types a
 * character, and `e.key` is that character.
 */
export function globalAction(e: KeyLike): GlobalAction | undefined {
  // Part of an IME composition: typing, never a shortcut.
  if (composing(e)) return undefined;
  const mod = e.ctrlKey !== e.metaKey; // exactly one of them
  if (mod && !e.altKey && !e.shiftKey && e.code === 'KeyK') return 'palette';
  if (mod && !e.altKey && !e.shiftKey && e.code === 'KeyN') return 'new-session';
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyN') return 'new-session';
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyZ') return 'focus-mode';
  if (e.key === '?' && !e.altKey && !e.ctrlKey && !e.metaKey) return 'help';
  if (e.key === 'F6' && !e.altKey && !e.ctrlKey && !e.metaKey) return e.shiftKey ? 'previous-pane' : 'next-pane';
  return undefined;
}

/**
 * Whether a global shortcut may act with focus on `target`: never in the terminal (its own F6 handler leaves it)
 * or a dialog; in a text field only F6, which types nothing.
 */
export function shortcutsAllowedAt(target: Element | null, action?: GlobalAction): boolean {
  if (target === null) return true;
  const pane = action === 'next-pane' || action === 'previous-pane';
  if (target.closest('[data-testid="terminal"], .xterm') !== null) return false;
  if (!pane && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null) return false;
  if (target.closest('dialog[open], [role="dialog"], [role="menu"]') !== null) return false;
  return true;
}
