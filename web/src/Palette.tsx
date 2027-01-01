/**
 * The command palette (Ctrl+K, docs/architecture.md section 6.14): find a session by name, group or folder and
 * open it; `>` lists the commands; Tab on a session lists its actions. Every entry shows its shortcut. An action
 * that ends or removes a session never runs from here: it takes you to the session's own control (Stop, or Close
 * & remove's confirmation), so the confirmation is the same as with the mouse. Names are text, rendered as text.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { composing } from './key-guard.ts';

export interface PaletteEntry {
  id: string;
  label: string;
  /** Shown beside the label, e.g. the shortcut or the session's status. */
  hint?: string;
  run: () => void;
}

export interface PaletteSession {
  id: string;
  name: string;
  /** Searched too: its group and folder. */
  detail: string;
  status: string;
}

export interface PaletteProps {
  sessions: PaletteSession[];
  commands: PaletteEntry[];
  /** A session's actions, Open first. */
  actionsFor: (sessionId: string) => PaletteEntry[];
  /** Closes the palette; `ran` when an entry ran (it moves focus itself), else focus goes back where it was. */
  onClose: (ran: boolean) => void;
}

const MAX_SHOWN = 50;

function matches(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== '')
    .every((w) => hay.includes(w));
}

export function Palette(props: PaletteProps) {
  const [query, setQuery] = useState('');
  const [actionsOf, setActionsOf] = useState<string | undefined>();
  const [index, setIndex] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (d !== null && !d.open) d.showModal();
  }, []);

  const session = actionsOf === undefined ? undefined : props.sessions.find((s) => s.id === actionsOf);
  const commandMode = actionsOf === undefined && query.startsWith('>');
  const entries: (PaletteEntry & { session?: string })[] = useMemo(() => {
    if (session !== undefined) return props.actionsFor(session.id).filter((a) => matches(a.label, query));
    if (commandMode) return props.commands.filter((c) => matches(c.label, query.slice(1)));
    return props.sessions
      .filter((s) => matches(`${s.name} ${s.detail}`, query))
      .map((s) => ({ id: `session:${s.id}`, session: s.id, label: s.name, hint: s.status, run: () => props.actionsFor(s.id)[0]?.run() }));
  }, [props, session, commandMode, query]);
  const shown = entries.slice(0, MAX_SHOWN);
  const active = Math.min(index, Math.max(shown.length - 1, 0));

  const run = (entry: PaletteEntry | undefined) => {
    if (entry === undefined) return;
    dialog.current?.close();
    props.onClose(true);
    entry.run();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Committing IME text (Enter, Tab) is typing, not a choice.
    if (composing(e.nativeEvent)) return;
    const selected = shown[active];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length > 0) setIndex((active + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length);
    } else if (e.key === 'Home' || e.key === 'End') {
      if (shown.length === 0) return;
      e.preventDefault();
      setIndex(e.key === 'Home' ? 0 : shown.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(selected);
    } else if (e.key === 'Tab') {
      // Tab: a session's actions; Shift+Tab (or Backspace in an empty field): back to the sessions.
      e.preventDefault();
      if (e.shiftKey) {
        if (actionsOf !== undefined) back();
      } else if (selected?.session !== undefined) {
        setActionsOf(selected.session);
        setQuery('');
        setIndex(0);
      }
    } else if (e.key === 'Backspace' && query === '' && actionsOf !== undefined) {
      e.preventDefault();
      back();
    }
  };
  const back = () => {
    setQuery('');
    setActionsOf(undefined);
    setIndex(0);
  };

  const label = session !== undefined ? `Actions for ${session.name}` : commandMode ? 'Commands' : 'Sessions';
  const activeId = shown[active] !== undefined ? `palette-option-${active}` : undefined;
  return (
    <dialog
      ref={dialog}
      className="palette-dialog"
      aria-label="Command palette"
      onCancel={(e) => {
        e.preventDefault();
        dialog.current?.close();
        props.onClose(false);
      }}
    >
      <div className="palette">
        <label className="visually-hidden" htmlFor="palette-input">
          {session !== undefined ? `Filter the actions for ${session.name}` : 'Find a session, or type > for commands'}
        </label>
        <input
          id="palette-input"
          ref={input}
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={activeId}
          aria-describedby="palette-help"
          autoComplete="off"
          spellCheck={false}
          placeholder={session !== undefined ? `Actions for ${session.name}` : 'Find a session, or type > for commands'}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={onKeyDown}
        />
        <p className="note" id="palette-help">
          {session !== undefined
            ? 'Enter runs the action. Shift+Tab goes back to the sessions. Esc closes.'
            : commandMode
              ? 'Enter runs the command. Esc closes.'
              : 'Enter opens the session; Tab lists its actions; > lists the commands. Esc closes.'}
        </p>
        <ul id="palette-list" role="listbox" aria-label={label} className="palette-list">
          {shown.map((entry, i) => (
            <li
              key={entry.id}
              id={`palette-option-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'active' : undefined}
              onMouseMove={() => setIndex(i)}
              onClick={() => run(entry)}
            >
              <span className="palette-label">{entry.label}</span>
              {entry.hint !== undefined && <span className="palette-hint">{entry.hint}</span>}
            </li>
          ))}
          {shown.length === 0 && (
            <li role="option" aria-selected="false" aria-disabled="true" className="note">
              {commandMode ? 'No command matches.' : session !== undefined ? 'No action matches.' : 'No session matches. Type > for commands.'}
            </li>
          )}
        </ul>
        {entries.length > MAX_SHOWN && <p className="note">{entries.length - MAX_SHOWN} more: type to narrow them down.</p>}
      </div>
    </dialog>
  );
}

/** The keyboard shortcuts, grouped by where they work (a modal dialog; Esc closes it). */
export function ShortcutsDialog(props: { shortcuts: readonly { keys: string; what: string; where: string }[]; rule: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (d !== null && !d.open) d.showModal();
  }, []);
  const groups = [...new Set(props.shortcuts.map((s) => s.where))];
  const close = () => {
    dialog.current?.close();
    props.onClose();
  };
  return (
    <dialog
      ref={dialog}
      className="palette-dialog"
      aria-labelledby="shortcuts-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="palette shortcuts">
        <h2 id="shortcuts-title">Keyboard shortcuts</h2>
        <p className="note">{props.rule}</p>
        {groups.map((where) => (
          <section key={where} aria-labelledby={`keys-${where.replace(/\W+/g, '-')}`}>
            <h3 id={`keys-${where.replace(/\W+/g, '-')}`}>{where[0]!.toUpperCase() + where.slice(1)}</h3>
            <dl>
              {props.shortcuts
                .filter((s) => s.where === where)
                .map((s) => (
                  <div key={`${s.keys}-${s.what}`} className="shortcut">
                    <dt>
                      <kbd>{s.keys}</kbd>
                    </dt>
                    <dd>{s.what}</dd>
                  </div>
                ))}
            </dl>
          </section>
        ))}
        <div className="row">
          <button type="button" autoFocus onClick={close}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
