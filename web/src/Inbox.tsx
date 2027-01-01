/**
 * The inbox and Ready for review (docs/architecture.md, section 6.1; step 8d): items blocked on you, oldest
 * first, with their previews; snooze; an undo toast after Dismiss and Review (the server keeps the undo window);
 * "N new" when items arrive out of view; and the inbox keys (`]` next, `[` previous, `⏎` open, `d` dismiss,
 * `Esc` back to the terminal).
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { INBOX_LIMITS, displayPath, isSnoozed, previewText, type InboxItem } from '../../src/protocol/inbox.ts';
import { riskReason } from '../../src/protocol/risk.ts';
import { usePending } from './pending.ts';
import type { SessionView } from '../../src/protocol/session.ts';
import { ApiError, api } from './api.ts';
import { composing } from './key-guard.ts';

const RISK_LABEL: Record<InboxItem['risk'], string> = {
  'read-only': 'Read-only',
  'writes-local': 'Writes locally',
  'touches-remote': 'Touches a remote',
  destructive: 'Destructive',
  unknown: 'Unknown risk',
};

const SNOOZE_CHOICES: { label: string; body: { minutes: number } | { nextTurn: true } }[] = [
  { label: '15 minutes', body: { minutes: 15 } },
  { label: '1 hour', body: { minutes: 60 } },
  { label: 'Until the next turn', body: { nextTurn: true } },
];

export interface InboxProps {
  /** Focus mode hides it (it keeps its state). */
  hidden?: boolean;
  inbox: InboxItem[];
  /** The inbox has loaded: only items that arrive after this count as new. */
  loaded: boolean;
  review: InboxItem[];
  sessions: Map<string, SessionView>;
  /** The clock the snoozes are read with; App ticks it when one ends. */
  now: number;
  /** Opens a session, as selecting it in the sidebar does (which accepts a running session's finished turn). */
  onOpen: (sessionId: string) => void;
  /** Shows a session without accepting anything: Review resolves its own item. */
  onShow: (sessionId: string) => void;
  onChanged: () => Promise<unknown>;
  onError: (message: string) => void;
  /** Focus goes here on Esc: the open session's terminal, if any. */
  onLeave: () => void;
  listRef: RefObject<HTMLElement | null>;
}

type Toast = { item: InboxItem; verb: 'Dismissed' | 'Reviewed' } | { message: string };

export function Inbox(props: InboxProps) {
  const { inbox, review, sessions, now } = props;
  const active = inbox.filter((i) => !isSnoozed(i, now));
  const snoozed = inbox.filter((i) => isSnoozed(i, now));
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [toast, setToast] = useState<Toast | undefined>();
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  // One request per item at a time: a second Dismiss or Snooze (a held key, a double click) waits for the first.
  const { pending, start } = usePending();
  const call = async (path: string, body: unknown): Promise<boolean> => {
    try {
      await api('POST', path, body);
      return true;
    } catch (e) {
      props.onError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      await props.onChanged();
    }
  };
  const once = (item: InboxItem, fn: () => Promise<unknown>) => start(item.id, fn);
  const resolve = (item: InboxItem, outcome: 'dismissed' | 'acknowledged') => once(item, async () => {
    if (outcome === 'acknowledged') props.onShow(item.sessionId);
    if (!(await call(`/api/inbox/${item.id}/resolve`, { outcome }))) return;
    clearTimeout(toastTimer.current);
    setToast({ item, verb: outcome === 'dismissed' ? 'Dismissed' : 'Reviewed' });
    // The server allows the undo for INBOX_LIMITS.undoMs; the toast goes a little before, so Undo still works.
    toastTimer.current = setTimeout(() => setToast(undefined), INBOX_LIMITS.undoMs - 500);
  });
  const undo = async (t: Extract<Toast, { item: InboxItem }>) => {
    clearTimeout(toastTimer.current);
    setToast(undefined);
    try {
      await api('POST', `/api/inbox/${t.item.id}/reopen`, {});
    } catch (e) {
      // The server refuses once the agent reported anything since, or the window is over: say so where Undo was.
      const moved = e instanceof ApiError && e.code === 'moved_on';
      const expired = e instanceof ApiError && e.code === 'undo_expired';
      if (moved || expired) {
        setToast({ message: moved ? "Can't undo: the agent has moved on." : "Can't undo any more." });
        toastTimer.current = setTimeout(() => setToast(undefined), 5000);
      } else props.onError(e instanceof Error ? e.message : String(e));
    } finally {
      await props.onChanged();
    }
  };

  // "N new": items that arrived after the inbox loaded and aren't in view in its scroll area. Items there at
  // load, and snoozed ones that wake, are not new.
  const seen = useRef<Set<string> | undefined>(undefined);
  const [unseen, setUnseen] = useState<{ ids: string[]; above: boolean } | undefined>();
  useLayoutEffect(() => {
    const list = props.listRef.current;
    if (!props.loaded || list === null) return;
    if (seen.current === undefined) {
      seen.current = new Set(inbox.map((i) => i.id));
      return;
    }
    const fresh = active.map((i) => i.id).filter((id) => !seen.current!.has(id));
    for (const i of inbox) seen.current.add(i.id);
    if (fresh.length === 0) return;
    const box = list.getBoundingClientRect();
    const out = fresh.filter((id) => {
      const el = list.querySelector(`[data-item="${id}"]`);
      if (el === null) return false;
      const r = el.getBoundingClientRect();
      return r.bottom <= box.top || r.top >= box.bottom;
    });
    if (out.length === 0) return;
    const first = list.querySelector(`[data-item="${out[0]}"]`)!.getBoundingClientRect();
    setUnseen((u) => ({ ids: [...(u?.ids ?? []), ...out], above: first.bottom <= box.top }));
  });
  // Scrolling an arrived item into view clears it.
  useEffect(() => {
    const list = props.listRef.current;
    if (list === null || unseen === undefined) return;
    const onScroll = () => {
      const box = list.getBoundingClientRect();
      const still = unseen.ids.filter((id) => {
        const r = list.querySelector(`[data-item="${id}"]`)?.getBoundingClientRect();
        return r !== undefined && (r.bottom <= box.top || r.top >= box.bottom);
      });
      if (still.length !== unseen.ids.length) setUnseen(still.length === 0 ? undefined : { ...unseen, ids: still });
    };
    list.addEventListener('scroll', onScroll, { passive: true });
    return () => list.removeEventListener('scroll', onScroll);
  }, [unseen, props.listRef]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || composing(e.nativeEvent)) return;
    const target = e.target as HTMLElement;
    if (target.closest('input, select, textarea, [contenteditable="true"]') !== null) return;
    const opens = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.item-open')];
    const at = opens.findIndex((b) => b === target || b.parentElement?.contains(target));
    if (e.key === ']' || e.key === '[') {
      if (opens.length === 0) return;
      e.preventDefault();
      const step = e.key === ']' ? 1 : -1;
      const next = at < 0 ? (step === 1 ? 0 : opens.length - 1) : (at + step + opens.length) % opens.length;
      opens[next]!.focus();
    } else if (e.key === 'd' && at >= 0) {
      const id = opens[at]!.closest('[data-item]')?.getAttribute('data-item');
      const item = active.find((i) => i.id === id);
      if (item === undefined) return;
      e.preventDefault();
      // Focus moves on to the next item, so d can be pressed again.
      const after = opens[at + 1] ?? opens[at - 1];
      void resolve(item, 'dismissed').then(() => after?.focus());
    } else if (e.key === 'Escape') {
      e.preventDefault();
      props.onLeave();
    }
  };

  return (
    <aside className="inbox" aria-label="Inbox" tabIndex={-1} ref={props.listRef} onKeyDown={onKeyDown} hidden={props.hidden}>
      <h2 id="inbox-heading">Inbox</h2>
      <p className="note keys" id="inbox-keys">
        Keys: <kbd>]</kbd> next, <kbd>[</kbd> previous, <kbd>⏎</kbd> open, <kbd>d</kbd> dismiss, <kbd>Esc</kbd> back to the terminal.
      </p>
      {unseen !== undefined && (
        <button
          type="button"
          className="new-items"
          onClick={() => {
            // The oldest new item: scrolled into view, then focused. The rest stay new until scrolled to.
            const oldest = [...unseen.ids].sort((a, b) => (active.find((i) => i.id === a)?.createdAt ?? '').localeCompare(active.find((i) => i.id === b)?.createdAt ?? ''))[0]!;
            const el = props.listRef.current?.querySelector<HTMLElement>(`[data-item="${oldest}"]`);
            el?.scrollIntoView({ block: 'nearest' });
            el?.querySelector<HTMLElement>('.item-open')?.focus({ preventScroll: true });
            const rest = unseen.ids.filter((id) => id !== oldest);
            setUnseen(rest.length === 0 ? undefined : { ...unseen, ids: rest });
          }}
        >
          {unseen.ids.length} new {unseen.above ? '↑' : '↓'}
        </button>
      )}
      {active.length === 0 ? (
        <p className="note">{snoozed.length === 0 ? 'Nothing needs you.' : 'Nothing needs you now.'}</p>
      ) : (
        <ul className="items" aria-labelledby="inbox-heading" aria-describedby="inbox-keys">
          {active.map((item) => (
            <Item key={item.id} item={item} sessions={sessions} onOpen={props.onOpen}>
              <button type="button" aria-disabled={pending(item.id) || undefined} onClick={() => void resolve(item, 'dismissed')}>
                Dismiss
              </button>
              <SnoozeMenu item={item} busy={pending(item.id)} onSnooze={(body) => void once(item, () => call(`/api/inbox/${item.id}/snooze`, body))} />
            </Item>
          ))}
        </ul>
      )}
      {snoozed.length > 0 && (
        <div className="snoozed">
          <button type="button" className="link" aria-expanded={showSnoozed} aria-controls="snoozed-items" onClick={() => setShowSnoozed(!showSnoozed)}>
            {snoozed.length} snoozed
          </button>
          {showSnoozed && (
            <ul className="items" id="snoozed-items" aria-label="Snoozed items">
              {snoozed.map((item) => (
                <Item key={item.id} item={item} sessions={sessions} onOpen={props.onOpen}>
                  <span className="note">{snoozeText(item)}</span>
                  <button type="button" aria-disabled={pending(item.id) || undefined} onClick={() => void once(item, () => call(`/api/inbox/${item.id}/snooze`, { off: true }))}>
                    Unsnooze
                  </button>
                </Item>
              ))}
            </ul>
          )}
        </div>
      )}
      <h2 id="review-heading">Ready for review</h2>
      {review.length === 0 ? (
        <p className="note">No finished turns.</p>
      ) : (
        <ul className="items" aria-labelledby="review-heading">
          {review.map((item) => (
            <Item key={item.id} item={item} sessions={sessions} onOpen={props.onOpen}>
              <button type="button" aria-disabled={pending(item.id) || undefined} onClick={() => void resolve(item, 'acknowledged')}>
                Review
              </button>
            </Item>
          ))}
        </ul>
      )}
      <div className="toast-slot" role="status" aria-live="polite">
        {toast !== undefined && 'message' in toast && <div className="toast">{toast.message}</div>}
        {toast !== undefined && 'item' in toast && (
          <div className="toast">
            {toast.verb}: {toast.item.title}{' '}
            <button type="button" onClick={() => void undo(toast)}>
              Undo
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}

function snoozeText(item: InboxItem): string {
  if (item.snooze === undefined) return '';
  if ('nextTurn' in item.snooze) return 'Snoozed until the next turn';
  return `Snoozed until ${new Date(item.snooze.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function SnoozeMenu(props: { item: InboxItem; busy: boolean; onSnooze: (body: { minutes: number } | { nextTurn: true }) => void }) {
  const [open, setOpen] = useState(false);
  const id = `snooze-${props.item.id}`;
  return (
    <span className="snooze">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} aria-label={`Snooze: ${props.item.title}`}>
        Snooze
      </button>
      {open && (
        <span className="snooze-choices" id={id} role="group" aria-label="Snooze for">
          {SNOOZE_CHOICES.map((c) => (
            <button
              key={c.label}
              type="button"
              aria-disabled={props.busy || undefined}
              onClick={() => {
                setOpen(false);
                props.onSnooze(c.body);
              }}
            >
              {c.label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

function Item(props: { item: InboxItem; sessions: Map<string, SessionView>; onOpen: (id: string) => void; children: ReactNode }) {
  const { item } = props;
  return (
    <li className={`item item-${item.kind}`} data-item={item.id}>
      <button type="button" className="item-open" onClick={() => props.onOpen(item.sessionId)}>
        <span className="item-title">
          {item.earlierRun === true && <span className="item-earlier">Previous run: </span>}
          {item.title}
        </span>
        {item.detail?.text !== undefined && item.detail.text !== item.title && (
          // The agent's own words (e.g. Codex's last message), shown as text, never as markup.
          <span className="item-detail">
            <span className="item-detail-label">{item.fromHangar === true ? 'Hangar: ' : item.kind === 'review' ? "Agent's last message: " : 'From the agent: '}</span>
            {item.detail.text}
            {item.detail.truncated === true && '…'}
          </span>
        )}
        {item.kind === 'permission' && <ToolPreview item={item} />}
        <span className="item-session">{props.sessions.get(item.sessionId)?.name ?? 'removed session'}</span>
      </button>
      <span className="item-actions">{props.children}</span>
    </li>
  );
}

/**
 * A permission item's preview (from the tool call before it, section 6.3): the command or file, where, and why
 * it is ranked as it is, from the classifier only. Read-only: the person answers in the terminal.
 */
function ToolPreview(props: { item: InboxItem }) {
  const { detail, risk } = props.item;
  const structured = detail?.tool !== undefined;
  const shown = detail?.command !== undefined ? previewText(detail.command, detail.commandChars) : undefined;
  return (
    <>
      {shown !== undefined && (
        <code className="item-command">
          {shown.text}
          {(shown.more > 0 || detail?.truncated === true) && '…'}
        </code>
      )}
      {shown !== undefined && shown.more > 0 && <span className="item-detail warn">… cut short ({shown.more} more characters): see the whole command in the terminal before you answer.</span>}
      {detail?.note === 'as-reported' && <span className="item-detail">As the agent reported it: it can leave parts out (such as a cd before it).</span>}
      {detail?.truncated === true && shown !== undefined && shown.more === 0 && <span className="item-detail warn">Cut short: see the whole command in the terminal before you answer.</span>}
      {detail?.truncated === true && detail.command === undefined && detail.path === undefined && structured && <span className="item-detail warn">Too long to show here: see it in the terminal before you answer.</span>}
      {structured && (
        <span className="item-context">
          {detail.tool}
          {detail.path !== undefined && <> · {displayPath(detail.path, detail.cwd)}</>}
          {detail.cwd !== undefined && <> · in {detail.cwd}</>}
        </span>
      )}
      <span className={`item-why risk-${risk}`}>
        <span className="item-detail-label">Why: </span>
        {RISK_LABEL[risk]}: {detail?.note === 'tool-config' ? "it changes tool configuration (git's or an agent's), which can make later commands run programs." : riskReason(risk, structured, detail?.command !== undefined)}
      </span>
    </>
  );
}
