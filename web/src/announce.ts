/**
 * What the live region says (docs/architecture.md, section 6.14): only Hangar's own words. The current "N need
 * you" total, as the pill counts it, and the name of a session that has just started needing you or has a turn
 * ready for review, as the person named it (cleaned and capped). Never an item's title, command or Why: those
 * come from the agent, and a screen reader would read them out as if Hangar said them.
 */
import { cleanDisplayName } from '../../src/protocol/groups.ts';
import { isSnoozed, isWaitKind, needsYou, needsYouText, type InboxItem } from '../../src/protocol/inbox.ts';

/** How much of a session's name is read out. */
export const ANNOUNCE_NAME_CHARS = 40;

export interface AnnounceState {
  /** Sessions that needed you at the last look, and those with a review item. */
  waiting: ReadonlySet<string>;
  review: ReadonlySet<string>;
}

type Item = Pick<InboxItem, 'sessionId' | 'kind' | 'snooze' | 'resolution'>;

function sessionsWith(inbox: readonly Item[], now: number, test: (item: Item) => boolean): Set<string> {
  return new Set(inbox.filter((i) => i.resolution === undefined && !isSnoozed(i, now) && test(i)).map((i) => i.sessionId));
}

/**
 * The announcement for this state, given the last one's (undefined at first load: nothing is announced then,
 * since what the page shows when it loads is not news). `message` is undefined when nothing changed.
 */
export function announce(
  before: AnnounceState | undefined,
  sessions: readonly { id: string; name: string; hidden: boolean }[],
  inbox: readonly Item[],
  now: number,
): { state: AnnounceState; message: string | undefined } {
  const known = new Set(sessions.map((s) => s.id));
  const state: AnnounceState = {
    waiting: new Set([...sessionsWith(inbox, now, (i) => isWaitKind(i.kind))].filter((id) => known.has(id))),
    review: new Set([...sessionsWith(inbox, now, (i) => i.kind === 'review')].filter((id) => known.has(id))),
  };
  if (before === undefined) return { state, message: undefined };
  const name = (id: string) => cleanDisplayName(sessions.find((s) => s.id === id)?.name ?? '', ANNOUNCE_NAME_CHARS, 'A session');
  const newlyWaiting = [...state.waiting].filter((id) => !before.waiting.has(id));
  const newlyReview = [...state.review].filter((id) => !before.review.has(id) && !state.waiting.has(id));
  const changed = newlyWaiting.length > 0 || newlyReview.length > 0 || state.waiting.size !== before.waiting.size;
  if (!changed) return { state, message: undefined };
  const parts: string[] = [];
  if (newlyWaiting.length === 1) parts.push(`${name(newlyWaiting[0]!)} needs you.`);
  if (newlyReview.length === 1) parts.push(`${name(newlyReview[0]!)} is ready for review.`);
  else if (newlyReview.length > 1) parts.push(`${newlyReview.length} sessions are ready for review.`);
  const total = needsYou(sessions, inbox, now);
  parts.push(total.count === 0 ? 'Nothing needs you.' : `${needsYouText(total)}.`);
  return { state, message: parts.join(' ') };
}
