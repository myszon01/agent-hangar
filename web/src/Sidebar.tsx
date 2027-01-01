/**
 * The session sidebar with project groups (docs/architecture.md, sections 2.2 and 4.3): automatic buckets by
 * repository plus custom groups, which can be created, renamed, recoloured, collapsed, reordered and deleted,
 * and sessions moved between them by drag, by the row's ⋯ menu or with Alt+↑/↓.
 *
 * Every rule comes from src/protocol/groups.ts, which the coordinator applies too. A group edit is a
 * `PUT /api/groups` naming the revision this tab last saw: when another window changed the groups first, the
 * coordinator refuses it (409), and the sidebar says so and shows theirs instead of overwriting them.
 */

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  GROUP_LIMITS,
  GROUP_LIMIT_TEXT,
  bucketLabel,
  checkSessionName,
  createGroup,
  deleteGroup,
  groupNameError,
  groupNameLength,
  isBucketId,
  moveGroup,
  renameGroup,
  setGroupCollapsed,
  setGroupColour,
  stepMoveTarget,
  type GroupModel,
  type SidebarGroup,
} from '../../src/protocol/groups.ts';
import { makeId } from '../../src/protocol/ids.ts';
import { SESSION_COLOURS, SESSION_LIMITS, type SessionColour, type SessionView } from '../../src/protocol/session.ts';
import { ApiError, api } from './api.ts';
import { AGENT_TAG, groupSummaryForms, monogram, statusForms } from './group-labels.ts';

/** A fresh `g_…` ID; the coordinator checks the shape and that it is new. */
export function newGroupId(): string {
  return makeId('group', Date.now(), crypto.getRandomValues(new Uint8Array(10)));
}

/** Saves a group edit made against `model`, naming its revision so a change from another window isn't lost. */
export async function saveGroups(next: GroupModel): Promise<GroupModel> {
  const res = await api<{ groups: GroupModel }>('PUT', '/api/groups', { groups: next.groups, collapsedBuckets: next.collapsedBuckets }, { 'If-Match': `"${next.revision}"` });
  return res.groups;
}

export const STALE_GROUPS = 'The groups were changed in another window, so that change was not saved. This list now shows theirs; try again.';
/** The same refusal, until this tab shows the reloaded groups. */
export const LOADING_THEIRS = 'Another window changed the groups; loading their version…';

interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
}

/** A menu button's popup: arrow keys, Home/End, Esc (back to the button) and Tab or a click outside close it. */
function Menu(props: { label: string; items: MenuItem[]; onClose: (refocus: boolean) => void }) {
  const ref = useRef<HTMLUListElement>(null);
  // The first item when the menu opens (a new page of it is a new Menu); a re-render while it is open (a session
  // update) keeps focus where it is: items are keyed by label, so React keeps the focused one.
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, []);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (ref.current !== null && !ref.current.contains(e.target as Node)) props.onClose(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  });
  const onKey = (e: KeyboardEvent) => {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Escape') props.onClose(true);
    else if (e.key === 'Tab') return props.onClose(false);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <ul className="menu" role="menu" aria-label={props.label} ref={ref} onKeyDown={onKey}>
      {props.items.map((item) => (
        <li key={item.label} role="none">
          <button type="button" role="menuitem" tabIndex={-1} className={item.danger === true ? 'danger' : undefined} onClick={item.onSelect}>
            {item.label}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** A group name field: the counter, and the reason a name can't be used, as the person types. */
/** A session's name in its row: Enter or leaving the field saves it (as the group name field does), Esc keeps the old one. */
function SessionNameField(props: { label: string; initial: string; onSave: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(props.initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  // The coordinator's rules (checkSessionName): said as you type; Enter on a name they refuse does nothing.
  const check = checkSessionName(value);
  const clean = check.ok ? check.name : undefined;
  const id = useRef(`session-name-${Math.random().toString(36).slice(2)}`).current;
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save && clean !== undefined && clean !== props.initial) props.onSave(clean);
    else props.onCancel();
  };
  return (
    <div className="name-field">
      <input
        ref={ref}
        aria-label={props.label}
        value={value}
        maxLength={SESSION_LIMITS.maxNameChars * 2}
        aria-invalid={!check.ok}
        aria-describedby={id}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (clean !== undefined) finish(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finish(false);
          }
        }}
        onBlur={() => finish(true)}
      />
      <p id={id} className={`note${check.ok ? '' : ' warn'}`}>
        {check.ok ? 'Enter saves, Esc keeps the old name.' : check.error}
      </p>
    </div>
  );
}

function NameField(props: { label: string; initial: string; draft?: string; model: GroupModel; exceptId?: string; onSave: (name: string) => void; onCancel: () => void }) {
  // `draft`: what the person typed before a save was refused because another window changed the groups.
  const [value, setValue] = useState(props.draft ?? props.initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const error = groupNameError(value, props.model, props.exceptId);
  const length = groupNameLength(value);
  const id = useRef(`name-${Math.random().toString(36).slice(2)}`).current;
  const done = useRef(false);
  // Enter on an empty field says why nothing happened, and the field stays; leaving it empty (Esc, a click away)
  // cancels.
  const [askedEmpty, setAskedEmpty] = useState(false);
  const empty = value.trim() === '';
  const shown = error !== undefined && (!empty || askedEmpty);
  const save = (enter: boolean) => {
    if (done.current) return;
    if (empty && enter) return setAskedEmpty(true);
    if (error === undefined && value.trim() !== props.initial) {
      done.current = true;
      props.onSave(value.trim());
    } else if (error === undefined || value.trim() === props.initial || empty) {
      done.current = true;
      props.onCancel();
    }
  };
  return (
    <div className="name-field">
      <input
        ref={ref}
        aria-label={props.label}
        value={value}
        maxLength={GROUP_LIMITS.maxNameChars * 2}
        aria-invalid={shown}
        aria-describedby={id}
        onChange={(e) => {
          setValue(e.target.value);
          setAskedEmpty(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            save(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            done.current = true;
            props.onCancel();
          }
        }}
        onBlur={() => save(false)}
      />
      <span id={id} className={`note${shown ? ' warn' : ''}`} {...(askedEmpty && { role: 'alert' })}>
        {shown ? `${error} ` : ''}
        {length}/{GROUP_LIMITS.maxNameChars} · Enter saves, Esc cancels
      </span>
    </div>
  );
}

/**
 * Text that never ends in an ellipsis mid-word: the first of `forms` that fits is shown (they get shorter), and
 * the first is what a screen reader reads and the tooltip shows. It doesn't shrink; it steps down a form while
 * the row overflows or the name beside it is cut, so the name keeps the room. Measured before paint, and again
 * when the row's width changes.
 */
function FitText(props: { forms: readonly string[]; className: string }) {
  const [level, setLevel] = useState(0);
  const ref = useRef<HTMLSpanElement>(null);
  const key = props.forms.join('\u0000');
  const measured = useRef(key);
  if (measured.current !== key) {
    measured.current = key;
    if (level !== 0) setLevel(0);
  }
  useLayoutEffect(() => {
    const el = ref.current;
    const row = el?.parentElement;
    if (el === null || row === null || row === undefined || level >= props.forms.length - 1) return;
    const name = row.querySelector<HTMLElement>('.session-name, .group-name');
    const cut = (e: HTMLElement) => e.scrollWidth > e.clientWidth;
    if (cut(el) || cut(row) || (name !== null && cut(name))) setLevel(level + 1);
  });
  useEffect(() => {
    const parent = ref.current?.parentElement;
    if (parent === null || parent === undefined) return;
    let width = parent.clientWidth;
    const observer = new ResizeObserver(() => {
      if (parent.clientWidth === width) return;
      width = parent.clientWidth;
      setLevel(0);
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  const shown = props.forms[Math.min(level, props.forms.length - 1)];
  return (
    <span ref={ref} className={`fit ${props.className}`} title={props.forms[0]} data-full={props.forms[0]}>
      <span className="visually-hidden">{props.forms[0]}</span>
      <span aria-hidden="true">{shown}</span>
    </span>
  );
}

type Drag = { kind: 'session'; id: string; bucketId: string } | { kind: 'group'; id: string };

export function Sidebar(props: {
  sidebar: SidebarGroup[];
  model: GroupModel;
  sessions: Map<string, SessionView>;
  selected: string | undefined;
  statusText: (s: SessionView) => string;
  onSelect: (id: string) => void;
  /** Reloads the list; false when that failed. */
  onChanged: () => Promise<boolean | void>;
  children?: ReactNode;
}) {
  const { sidebar, model, sessions } = props;
  const [note, setNote] = useState<string | undefined>();
  const [announce, setAnnounce] = useState('');
  const [menu, setMenu] = useState<{ for: string; page: 'main' | 'colour' | 'remove' } | undefined>();
  // A session being renamed in its row, and whether hidden sessions are listed (dimmed) for now.
  const [renamingSession, setRenamingSession] = useState<string | undefined>();
  const [showHidden, setShowHidden] = useState(false);
  // `reopened` counts reopenings after a refusal, so each one is a fresh field (one that saved stays closed).
  const [renaming, setRenaming] = useState<{ id: string; draft?: string; reopened?: number } | undefined>();
  // A new group being named: from "+ New group", or from a session's "Move to → New group…" (then it moves there).
  const [creating, setCreating] = useState<{ moving?: string; draft?: string; reopened?: number } | undefined>();
  const reopenings = useRef(0);
  const [confirmDelete, setConfirmDelete] = useState<string | undefined>();
  const [dropTarget, setDropTarget] = useState<string | undefined>();
  const drag = useRef<Drag | undefined>(undefined);
  // Moving a row re-creates it in its new group: focus follows it there once the list shows the move.
  const refocus = useRef<string | undefined>(undefined);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const selector = refocus.current;
    if (selector === undefined) return;
    const el = root.current?.querySelector<HTMLElement>(selector);
    if (el !== null && el !== undefined) {
      el.focus();
      refocus.current = undefined;
    }
  });

  const say = (text: string) => setAnnounce((prev) => (prev === text ? `${text}\u00a0` : text));
  const nameOf = (groupId: string) => sidebar.find((g) => g.id === groupId)?.name ?? (isBucketId(groupId) ? bucketLabel(groupId.slice(5)) : 'the group');

  // Edits run one at a time, each on the model the last one saved: two quick ones (Alt+↓ twice) would otherwise
  // both name the same revision, and the second would be refused as if another window had changed the groups.
  const latest = useRef(model);
  if (model.revision > latest.current.revision) latest.current = model;
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // A refusal because another window changed the groups drops every edit still waiting behind it (they were
  // meant for the groups as this tab showed them): `epoch` counts refusals, and a step from before one is skipped.
  const epoch = useRef(0);
  // Name fields to reopen if a refusal drops the edit that would have saved them.
  const waitingStale = useRef(new Set<() => void>());
  // After such a refusal, new edits wait for nothing: they are refused until this tab shows the reloaded groups
  // (`blocked` is the revision it must show), since anything pressed before then was meant for the old ones.
  const blocked = useRef<number | undefined>(undefined);
  if (blocked.current !== undefined && model.revision >= blocked.current) blocked.current = undefined;
  const renderedRevision = useRef(model.revision);
  renderedRevision.current = model.revision;
  // A reload after a refusal that fails is retried (0.5, 1, 2 s), then left to the Reload button.
  const [reload, setReload] = useState<'retrying' | 'failed' | undefined>();
  const recovering = useRef<{ restart: boolean } | undefined>(undefined);
  const recover = async (): Promise<void> => {
    // Already retrying: start its tries over, since there is something new to load.
    if (recovering.current !== undefined) {
      recovering.current.restart = true;
      return;
    }
    const run = { restart: false };
    recovering.current = run;
    let ok = false;
    try {
      const waits = [0, 500, 1000, 2000];
      for (let i = 0; i < waits.length; i++) {
        const wait = waits[i]!;
        // The list caught up some other way (an event's refresh): nothing left to do.
        if (blocked.current === undefined) break;
        if (wait > 0) {
          setReload('retrying');
          await new Promise((r) => setTimeout(r, wait));
        }
        const reloaded = await api<{ groups: GroupModel }>('GET', '/api/groups').catch(() => undefined);
        if (reloaded !== undefined) {
          if (reloaded.groups.revision > latest.current.revision) latest.current = reloaded.groups;
          // Edits wait until this tab shows these groups (or newer ones).
          blocked.current = renderedRevision.current >= reloaded.groups.revision ? undefined : reloaded.groups.revision;
        }
        if (reloaded !== undefined && (await props.onChanged()) !== false) {
          ok = true;
          break;
        }
        if (run.restart) {
          run.restart = false;
          i = 0;
        }
      }
      setReload(ok || blocked.current === undefined ? undefined : 'failed');
    } finally {
      recovering.current = undefined;
    }
  };

  /** Saves a group edit; a refusal because another window changed them first reloads them and says so, then
   * calls `stale` (a name field reopens with what was typed). */
  const edit = (change: (current: GroupModel) => GroupModel, done?: string, onStale?: () => void): Promise<boolean> => {
    if (blocked.current !== undefined) {
      setNote(STALE_GROUPS);
      onStale?.();
      void recover();
      return Promise.resolve(false);
    }
    // Called once at most: right away when a refusal drops this edit (while it still waits in the queue), or
    // when its own turn comes and it is skipped or refused.
    let called = false;
    const stale = () => {
      waitingStale.current.delete(stale);
      if (called) return;
      called = true;
      onStale?.();
    };
    if (onStale !== undefined) waitingStale.current.add(stale);
    const mine = epoch.current;
    const step = queue.current.then(async () => {
      if (mine !== epoch.current || blocked.current !== undefined) {
        // Meant for the groups as they were: a name being saved reopens with what was typed.
        stale();
        return false;
      }
      setNote(undefined);
      let saved = false;
      let refused = false;
      try {
        latest.current = await saveGroups(change(latest.current));
        saved = true;
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          epoch.current++;
          refused = true;
          setNote(STALE_GROUPS);
          blocked.current = latest.current.revision + 1;
          // Every name being saved, this one and those queued behind it, reopens now with its text; Enter there
          // is refused until the reloaded groups are shown.
          for (const reopen of [...waitingStale.current]) reopen();
          await recover();
        } else setNote(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        // Said once the list shows it, so what is announced is what is on screen.
        if (!refused) await props.onChanged();
        if (saved && done !== undefined) say(done);
        if (refused) stale();
        waitingStale.current.delete(stale);
      }
    });
    queue.current = step;
    return step;
  };

  // Session moves run one at a time too. Each one's target is worked out when it is asked for, from where this
  // tab has already sent the session (`sent`), and recorded there at once: five Alt+↓ at key-repeat speed are
  // five steps, even before the list or the coordinator has caught up with the first.
  const moves = useRef<Promise<unknown>>(Promise.resolve());
  const sent = useRef(new Map<string, { groupId: string; inFlight: number }>());
  for (const [id, p] of sent.current) if (p.inFlight === 0 && sessions.get(id)?.groupId === p.groupId) sent.current.delete(id);
  const current = useRef(sessions);
  current.current = sessions;
  const groupOf = (s: SessionView) => sent.current.get(s.id)?.groupId ?? s.groupId;
  // The row a keyboard move is following: it is re-created in each group it passes through, and a key pressed
  // in between (focus briefly on the page) still moves it.
  const keyRow = useRef<string | undefined>(undefined);

  /** Moves a session to `groupId`; `name` is for a group made just now, which this render's list doesn't have yet. */
  const moveSession = (id: string, groupId: string, name?: string): Promise<void> => {
    const s = current.current.get(id);
    if (s === undefined || groupId === groupOf(s)) return Promise.resolve();
    const entry = sent.current.get(id) ?? { groupId, inFlight: 0 };
    entry.groupId = groupId;
    entry.inFlight++;
    sent.current.set(id, entry);
    const where = name ?? nameOf(groupId);
    const step = moves.current.then(async () => {
      setNote(undefined);
      let moved = false;
      try {
        await api('PATCH', `/api/sessions/${id}`, { groupId: groupId === s.bucketId ? null : groupId });
        moved = true;
      } catch (e) {
        // What the coordinator has is right again; later steps already queued go from where they were sent.
        if (entry.groupId === groupId) sent.current.delete(id);
        setNote(e instanceof ApiError && e.code === 'unknown_group' ? `${where} no longer exists; the list now shows the current groups.` : e instanceof Error ? e.message : String(e));
      } finally {
        entry.inFlight--;
      }
      if (keyRow.current !== id) refocus.current = `[data-group="${CSS.escape(groupId)}"] [data-session="${CSS.escape(id)}"]`;
      await props.onChanged();
      if (moved) say(`Moved ${s.name} to ${where}.`);
    });
    moves.current = step.catch(() => {});
    return step;
  };

  /** Alt+↑/↓ on a row: the next group up or down from where the session has been sent. */
  const keyMove = (id: string, up: boolean) => {
    const s = current.current.get(id);
    if (s === undefined) return;
    const from = groupOf(s);
    const target = stepMoveTarget({ id: s.id, bucketKey: s.bucketId.slice(5), ...(from !== s.bucketId && { groupId: from }), createdAt: s.createdAt }, latest.current, up ? -1 : 1);
    if (target === undefined) return say(`${s.name} is already in the ${up ? 'first' : 'last'} group it can go to.`);
    keyRow.current = id;
    void moveSession(id, target);
  };
  const keyMoveRef = useRef(keyMove);
  keyMoveRef.current = keyMove;
  useEffect(() => {
    // On the document, so a press is never lost while the row is being re-created in its next group.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      const active = document.activeElement;
      const row = active instanceof HTMLElement && root.current?.contains(active) ? active.closest<HTMLElement>('[data-session]') : null;
      const id = row !== null ? row.dataset['session'] : active === document.body || active === null ? keyRow.current : undefined;
      if (id === undefined) return;
      e.preventDefault();
      keyMoveRef.current(id, e.key === 'ArrowUp');
    };
    // Focus going anywhere but the moving row (or the page, while the row is re-created) ends the following.
    const onFocus = (e: FocusEvent) => {
      const id = keyRow.current;
      if (id === undefined || !(e.target instanceof HTMLElement)) return;
      if (e.target.closest('[data-session]')?.getAttribute('data-session') !== id) keyRow.current = undefined;
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocus);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocus);
    };
  }, []);
  // While a keyboard move is under way, focus stays on the row wherever the list shows it now.
  useEffect(() => {
    const id = keyRow.current;
    if (id === undefined) return;
    const el = root.current?.querySelector<HTMLElement>(`[data-session="${CSS.escape(id)}"]`);
    if (el !== null && el !== undefined && document.activeElement !== el && (document.activeElement === document.body || root.current?.contains(document.activeElement))) el.focus();
  });

  const create = async (name: string) => {
    const moving = creating?.moving;
    setCreating(undefined);
    const id = newGroupId();
    const stale = () => {
      refocus.current = undefined;
      setCreating({ ...(moving !== undefined && { moving }), draft: name, reopened: ++reopenings.current });
    };
    if (!(await edit((m) => createGroup(m, id, name), moving === undefined ? `Created group ${name}.` : undefined, stale))) return;
    if (moving !== undefined) await moveSession(moving, id, name);
    else refocus.current = `[data-group-toggle="${CSS.escape(id)}"]`;
  };

  const moveGroupBy = (group: SidebarGroup, step: -1 | 1) => {
    const at = latest.current.groups.findIndex((g) => g.id === group.id);
    if (at + step < 0 || at + step >= latest.current.groups.length) return say(`${group.name} is already ${step < 0 ? 'first' : 'last'}.`);
    refocus.current = `[data-group-toggle="${CSS.escape(group.id)}"]`;
    void edit((m) => moveGroup(m, group.id, m.groups.findIndex((g) => g.id === group.id) + step), `Moved group ${group.name} ${step < 0 ? 'up' : 'down'}.`);
  };

  const remove = (group: SidebarGroup) => {
    setConfirmDelete(undefined);
    const n = group.sessionIds.length;
    refocus.current = '[data-new-group]';
    void edit((m) => deleteGroup(m, group.id), n === 0 ? `Deleted group ${group.name}.` : `Deleted group ${group.name}; its ${n === 1 ? 'session is' : `${n} sessions are`} back in ${n === 1 ? 'its repository group' : 'their repository groups'}.`);
  };

  const groupMenu = (group: SidebarGroup): MenuItem[] => {
    const close = () => setMenu(undefined);
    if (menu?.page === 'colour') {
      return [
        ...SESSION_COLOURS.map((c: SessionColour) => ({ label: `${c[0]!.toUpperCase()}${c.slice(1)}${group.colour === c ? ' ✓' : ''}`, onSelect: () => (close(), void edit((m) => setGroupColour(m, group.id, c), `${group.name} is ${c} now.`)) })),
        { label: `No colour${group.colour === null ? ' ✓' : ''}`, onSelect: () => (close(), void edit((m) => setGroupColour(m, group.id, null), `${group.name} has no colour now.`)) },
      ];
    }
    const at = model.groups.findIndex((g) => g.id === group.id);
    return [
      { label: 'Rename (F2)', onSelect: () => (close(), setRenaming({ id: group.id })) },
      { label: 'Colour…', onSelect: () => setMenu({ for: group.id, page: 'colour' }) },
      ...(at > 0 ? [{ label: 'Move up (Alt+↑)', onSelect: () => (close(), moveGroupBy(group, -1)) }] : []),
      ...(at < model.groups.length - 1 ? [{ label: 'Move down (Alt+↓)', onSelect: () => (close(), moveGroupBy(group, 1)) }] : []),
      {
        label: group.sessionIds.length === 0 ? 'Delete group' : 'Delete group…',
        danger: true,
        onSelect: () => {
          close();
          if (group.sessionIds.length === 0) remove(group);
          else setConfirmDelete(group.id);
        },
      },
    ];
  };

  /** A session change from its row menu: said once the list shows it, or the error in the note. */
  const patchSession = async (s: SessionView, body: Record<string, unknown>, done: string): Promise<void> => {
    try {
      await api('PATCH', `/api/sessions/${s.id}`, body);
      setNote(undefined);
      await props.onChanged();
      say(done);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const removeSession = async (s: SessionView): Promise<void> => {
    say(s.status === 'running' ? `Stopping and removing ${s.name}…` : `Removing ${s.name}…`);
    try {
      await api('DELETE', `/api/sessions/${s.id}`);
      setNote(undefined);
      await props.onChanged();
      say(`Removed ${s.name}.`);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const hiddenCount = [...sessions.values()].filter((s) => s.hidden).length;

  const sessionMenu = (s: SessionView): MenuItem[] => {
    const close = () => setMenu(undefined);
    if (menu?.page === 'colour') {
      return [
        ...SESSION_COLOURS.map((c: SessionColour) => ({ label: `${c[0]!.toUpperCase()}${c.slice(1)}${s.colour === c ? ' ✓' : ''}`, onSelect: () => (close(), void patchSession(s, { colour: c }, `${s.name} is ${c} now.`)) })),
        { label: `No colour${s.colour === null ? ' ✓' : ''}`, onSelect: () => (close(), void patchSession(s, { colour: null }, `${s.name} has no colour now.`)) },
      ];
    }
    if (menu?.page === 'remove') {
      // The confirmation, as the menu's own page: the first item is the safe one.
      return [
        { label: 'Keep it', onSelect: () => setMenu({ for: s.id, page: 'main' }) },
        { label: s.status === 'running' ? `Stop and remove ${s.name}` : `Remove ${s.name}`, danger: true, onSelect: () => (close(), void removeSession(s)) },
      ];
    }
    const actions: MenuItem[] = [
      { label: 'Rename…', onSelect: () => (close(), setRenamingSession(s.id)) },
      { label: 'Colour…', onSelect: () => setMenu({ for: s.id, page: 'colour' }) },
    ];
    const targets: MenuItem[] = model.groups
      .filter((g) => g.id !== s.groupId)
      .map((g) => ({ label: `Move to ${g.name}`, onSelect: () => (close(), void moveSession(s.id, g.id)) }));
    if (s.groupId !== s.bucketId) targets.push({ label: `Back to ${nameOf(s.bucketId)}`, onSelect: () => (close(), void moveSession(s.id, s.bucketId)) });
    targets.push({
      label: 'Move to new group…',
      onSelect: () => {
        close();
        if (model.groups.length >= GROUP_LIMITS.maxGroups) setNote(GROUP_LIMIT_TEXT);
        else setCreating({ moving: s.id });
      },
    });
    return [
      ...actions,
      ...targets,
      s.hidden
        ? { label: 'Show in sidebar', onSelect: () => (close(), void patchSession(s, { hidden: false }, `${s.name} is shown in the sidebar again.`)) }
        : { label: 'Hide from sidebar', onSelect: () => (close(), void patchSession(s, { hidden: true }, `${s.name} is hidden from the sidebar; it keeps running.`)) },
      { label: 'Close & remove…', danger: true, onSelect: () => setMenu({ for: s.id, page: 'remove' }) },
    ];
  };

  const canDrop = (group: SidebarGroup): boolean => {
    const d = drag.current;
    if (d === undefined) return false;
    if (d.kind === 'group') return group.kind === 'custom' && group.id !== d.id;
    // A session goes into any custom group, or back to its own bucket; never another repository's.
    return (group.kind === 'custom' || group.id === d.bucketId) && sessions.get(d.id)?.groupId !== group.id;
  };

  const onDrop = (group: SidebarGroup) => {
    const d = drag.current;
    const allowed = canDrop(group);
    drag.current = undefined;
    setDropTarget(undefined);
    if (d === undefined || !allowed) return;
    if (d.kind === 'session') void moveSession(d.id, group.id);
    else {
      const name = sidebar.find((g) => g.id === d.id)?.name ?? 'the group';
      const from = model.groups.findIndex((g) => g.id === d.id);
      const to = model.groups.findIndex((g) => g.id === group.id);
      refocus.current = `[data-group-toggle="${CSS.escape(d.id)}"]`;
      // It takes the target's place: after it when dragged down, before it when dragged up.
      void edit((m) => moveGroup(m, d.id, m.groups.findIndex((g) => g.id === group.id)), `Moved group ${name} ${from < to ? 'after' : 'before'} ${group.name}.`);
    }
  };

  const toggle = (group: SidebarGroup) => {
    refocus.current = `[data-group-toggle="${CSS.escape(group.id)}"]`;
    const collapsedIn = (m: GroupModel) => (isBucketId(group.id) ? m.collapsedBuckets.includes(group.id.slice(5)) : m.groups.some((g) => g.id === group.id && g.collapsed === true));
    void edit((m) => setGroupCollapsed(m, group.id, !collapsedIn(m)), `${group.name} ${group.collapsed ? 'expanded' : 'collapsed'}.`);
  };
  // A click on a custom group's head waits a moment, so a double-click renames it instead of collapsing it twice.
  const clickTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(clickTimer.current), []);

  return (
    <nav className="groups" aria-label="Sessions" ref={root}>
      <div role="status" className="visually-hidden">
        {announce}
      </div>
      {note !== undefined && (
        <p className="note warn groups-note" role="alert">
          {note === STALE_GROUPS && blocked.current !== undefined ? LOADING_THEIRS : note}{' '}
          <button type="button" onClick={() => setNote(undefined)}>
            Dismiss
          </button>
        </p>
      )}
      {reload !== undefined && (
        <p className="note warn groups-note" role="status">
          {reload === 'retrying' ? "Couldn't reload the groups; retrying…" : "Couldn't reload the groups."}{' '}
          <button type="button" onClick={() => void recover()}>
            Reload
          </button>
        </p>
      )}
      {props.children}
      {sidebar.map((group) => {
        // Every session counts in the group's summary, hidden ones too; only the listed rows leave them out.
        const all = group.sessionIds.map((id) => sessions.get(id)).filter((s): s is SessionView => s !== undefined);
        const members = all.filter((s) => showHidden || !s.hidden);
        const custom = group.kind === 'custom';
        const menuOpen = menu?.for === group.id;
        return (
          <section
            key={group.id}
            className={`group${dropTarget === group.id ? ' drop-target' : ''}${group.colour !== null ? ` colour-${group.colour}` : ''}`}
            aria-label={group.name}
            data-group={group.id}
            onDragOver={(e) => {
              if (!canDrop(group)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (dropTarget !== group.id) setDropTarget(group.id);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropTarget === group.id) setDropTarget(undefined);
            }}
            onDrop={(e) => {
              e.preventDefault();
              onDrop(group);
            }}
          >
            <div className="group-head">
              {renaming?.id === group.id ? (
                <NameField
                  key={renaming.reopened ?? 0}
                  label={`Rename ${group.name}`}
                  initial={group.name}
                  {...(renaming.draft !== undefined && { draft: renaming.draft })}
                  model={model}
                  exceptId={group.id}
                  onCancel={() => {
                    setRenaming(undefined);
                    refocus.current = `[data-group-toggle="${CSS.escape(group.id)}"]`;
                  }}
                  onSave={(name) => {
                    setRenaming(undefined);
                    refocus.current = `[data-group-toggle="${CSS.escape(group.id)}"]`;
                    void edit((m) => renameGroup(m, group.id, name), `Renamed ${group.name} to ${name}.`, () => {
                      refocus.current = undefined;
                      setRenaming({ id: group.id, draft: name, reopened: ++reopenings.current });
                    });
                  }}
                />
              ) : (
                // A heading (level 2) holding the disclosure button: screen readers list the groups by heading, with
                // each one's name, summary and whether it is expanded (section 2.2 says why not a tree).
                <h2 className="group-heading">
                <button
                  type="button"
                  className="group-toggle"
                  aria-expanded={!group.collapsed}
                  data-group-toggle={group.id}
                  // A drag starts from the button itself (Chromium doesn't start one from a button in a draggable parent).
                  draggable={custom}
                  onDragStart={(e) => {
                    drag.current = { kind: 'group', id: group.id };
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', group.name);
                  }}
                  onDragEnd={() => {
                    drag.current = undefined;
                    setDropTarget(undefined);
                  }}
                  title={custom ? `${group.name}: F2 renames · Alt+↑/↓ moves · drag to reorder` : group.name}
                  onClick={(e) => {
                    clearTimeout(clickTimer.current);
                    // Enter and Space (detail 0) and a click on a bucket, which can't be renamed, act at once.
                    if (!custom || e.detail === 0) return toggle(group);
                    if (e.detail === 1) clickTimer.current = setTimeout(() => toggle(group), 250);
                  }}
                  onDoubleClick={(e) => {
                    if (!custom) return;
                    e.preventDefault();
                    clearTimeout(clickTimer.current);
                    setRenaming({ id: group.id });
                  }}
                  onKeyDown={(e) => {
                    if (!custom) return;
                    if (e.key === 'F2') {
                      e.preventDefault();
                      setRenaming({ id: group.id });
                    } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                      e.preventDefault();
                      moveGroupBy(group, e.key === 'ArrowUp' ? -1 : 1);
                    }
                  }}
                >
                  <span className="chevron" aria-hidden="true">
                    {group.collapsed ? '▸' : '▾'}
                  </span>
                  <span className="monogram" aria-hidden="true">
                    {monogram(group.name)}
                  </span>
                  <span className={`group-name${[...group.name].length <= 8 ? ' short' : ''}`}>{group.name}</span>
                  <span className="visually-hidden">, </span>
                  <FitText className="group-summary" forms={groupSummaryForms(all)} />
                </button>
                </h2>
              )}
              {custom && renaming?.id !== group.id && (
                <div className="menu-anchor">
                  <button
                    type="button"
                    className="icon"
                    aria-label={`Actions for group ${group.name}`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    data-group-menu={group.id}
                    onClick={() => setMenu(menuOpen ? undefined : { for: group.id, page: 'main' })}
                  >
                    ⋯
                  </button>
                  {menuOpen && (
                    <Menu
                      key={menu.page}
                      label={menu.page === 'colour' ? `Colour for ${group.name}` : `Actions for group ${group.name}`}
                      items={groupMenu(group)}
                      onClose={(back) => {
                        setMenu(undefined);
                        if (back) root.current?.querySelector<HTMLElement>(`[data-group-menu="${CSS.escape(group.id)}"]`)?.focus();
                      }}
                    />
                  )}
                </div>
              )}
            </div>
            {confirmDelete === group.id && (
              <div
                className="confirm"
                role="alertdialog"
                aria-label={`Delete group ${group.name}?`}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return;
                  e.preventDefault();
                  e.stopPropagation();
                  setConfirmDelete(undefined);
                  root.current?.querySelector<HTMLElement>(`[data-group-menu="${CSS.escape(group.id)}"]`)?.focus();
                }}
              >
                <p>
                  Delete {group.name}? Its {group.sessionIds.length === 1 ? 'session goes back to its repository group' : `${group.sessionIds.length} sessions go back to their repository groups`}; nothing is stopped.
                </p>
                <div className="actions">
                  <button type="button" className="danger" onClick={() => remove(group)}>
                    Delete group
                  </button>
                  <button
                    type="button"
                    autoFocus
                    onClick={() => {
                      setConfirmDelete(undefined);
                      root.current?.querySelector<HTMLElement>(`[data-group-menu="${CSS.escape(group.id)}"]`)?.focus();
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {!group.collapsed && (
              <ul>
                {all.length === 0 && custom && <li className="note empty">Drag a session here, or use its ⋯ menu.</li>}
                {members.map((s) => {
                  const rowMenu = menu?.for === s.id;
                  if (renamingSession === s.id) {
                    return (
                      <li key={s.id} className="session-row">
                        <SessionNameField
                          label={`Rename ${s.name}`}
                          initial={s.name}
                          onSave={(name) => {
                            setRenamingSession(undefined);
                            refocus.current = `[data-session="${CSS.escape(s.id)}"]`;
                            void patchSession(s, { name }, `Renamed to ${name}.`);
                          }}
                          onCancel={() => {
                            setRenamingSession(undefined);
                            refocus.current = `[data-session="${CSS.escape(s.id)}"]`;
                            setAnnounce('');
                          }}
                        />
                      </li>
                    );
                  }
                  return (
                    <li key={s.id} className={`session-row${s.hidden ? ' hidden-row' : ''}${s.colour !== null ? ` colour-${s.colour}` : ''}`}>
                      <button
                        type="button"
                        className={`session${s.id === props.selected ? ' selected' : ''}`}
                        aria-current={s.id === props.selected}
                        data-session={s.id}
                        draggable
                        onDragStart={(e) => {
                          drag.current = { kind: 'session', id: s.id, bucketId: s.bucketId };
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', s.name);
                        }}
                        onDragEnd={() => {
                          drag.current = undefined;
                          setDropTarget(undefined);
                        }}
                        title="Alt+↑/↓ moves it to the group above or below (from the terminal, Shift+F6 comes back here)"
                        onClick={() => props.onSelect(s.id)}
                      >
                        <span className={`session-name${[...s.name].length <= 8 ? ' short' : ''}`}>{s.name}</span>
                        {s.hidden && <span className="visually-hidden">, hidden</span>}
                        <span className="agent-tag">{AGENT_TAG[s.kind]}</span>
                        <FitText className={`badge attention-${s.status === 'running' ? s.attention : s.status}`} forms={statusForms(props.statusText(s))} />
                      </button>
                      <div className="menu-anchor">
                        <button
                          type="button"
                          className="icon"
                          aria-label={`Actions for ${s.name}`}
                          aria-haspopup="menu"
                          aria-expanded={rowMenu}
                          data-session-menu={s.id}
                          onClick={() => setMenu(rowMenu ? undefined : { for: s.id, page: 'main' })}
                        >
                          ⋯
                        </button>
                        {rowMenu && (
                          <Menu
                            key={menu.page}
                            label={menu.page === 'colour' ? `Colour for ${s.name}` : menu.page === 'remove' ? `Remove ${s.name}? Its inbox items go too` : `Actions for ${s.name}`}
                            items={sessionMenu(s)}
                            onClose={(back) => {
                              setMenu(undefined);
                              if (back) root.current?.querySelector<HTMLElement>(`[data-session-menu="${CSS.escape(s.id)}"]`)?.focus();
                            }}
                          />
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}
      {hiddenCount > 0 && (
        <button type="button" className="link show-hidden" aria-pressed={showHidden} onClick={() => setShowHidden(!showHidden)}>
          {showHidden ? 'Stop showing hidden sessions' : `Show ${hiddenCount} hidden session${hiddenCount === 1 ? '' : 's'}`}
        </button>
      )}
      {creating !== undefined ? (
        <div className="new-group">
          <NameField
            label={creating.moving === undefined ? 'New group name' : `New group for ${sessions.get(creating.moving)?.name ?? 'the session'}`}
            key={creating.reopened ?? 0}
            initial=""
            {...(creating.draft !== undefined && { draft: creating.draft })}
            model={model}
            onCancel={() => {
              const moving = creating.moving;
              setCreating(undefined);
              refocus.current = moving === undefined ? '[data-new-group]' : `[data-session-menu="${CSS.escape(moving)}"]`;
            }}
            onSave={(name) => void create(name)}
          />
        </div>
      ) : (
        <>
          <button
            type="button"
            className="new-group-button"
            data-new-group
            onClick={() => setCreating({})}
            disabled={model.groups.length >= GROUP_LIMITS.maxGroups}
            {...(model.groups.length >= GROUP_LIMITS.maxGroups && { 'aria-describedby': 'group-limit', title: GROUP_LIMIT_TEXT })}
          >
            + New group
          </button>
          {model.groups.length >= GROUP_LIMITS.maxGroups && (
            <p id="group-limit" className="note">
              {GROUP_LIMIT_TEXT}
            </p>
          )}
        </>
      )}
    </nav>
  );
}
