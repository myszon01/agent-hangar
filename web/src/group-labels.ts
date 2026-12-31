/** What the sidebar shows for a group and a row: the monogram, the summary, the agent tag (pure, so tests run them). */

import type { SessionView } from '../../src/protocol/session.ts';

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (text: string) => [...GRAPHEMES.segment(text)].map((s) => s.segment);

/**
 * Two characters for the group's badge (the mock's monogram): its words' initials, else its first two, as
 * graphemes (an emoji built with ZWJ stays whole). Two groups can share one; the full name is always beside it.
 */
export function monogram(name: string): string {
  const words = name.split(/[\s\-_./·]+/u).filter((w) => w !== '');
  const letters = words.length >= 2 ? graphemes(words[0]!)[0]! + graphemes(words[1]!)[0]! : graphemes(words[0] ?? name).slice(0, 2).join('');
  return letters.toLocaleUpperCase();
}

/** Display names for the agent tag on each row (the mock's `claude`, `pi`…). */
export const AGENT_TAG: Record<SessionView['kind'], string> = { claude: 'claude', codex: 'codex', opencode: 'opencode', pi: 'pi' };

type Tally = 'needs-you' | 'running' | 'review' | 'error' | 'idle' | 'ended';
const TALLY_ORDER: Tally[] = ['needs-you', 'error', 'running', 'review', 'idle', 'ended'];
const TALLY_TEXT: Record<Tally, string> = { 'needs-you': '◆ {n} need you', error: '✕ {n} failed', running: '{n} working', review: '✓ {n} to review', idle: '{n} idle', ended: '{n} ended' };

function tallyOf(s: SessionView): Tally {
  if (s.status !== 'running' && s.status !== 'starting') return s.attention === 'review' ? 'review' : s.attention === 'error' ? 'error' : 'ended';
  if (s.attention === 'needs-you' || s.attention === 'review' || s.attention === 'error' || s.attention === 'idle') return s.attention;
  return 'running';
}

/** "◆ 1 need you · 2 working": what is in a group, most urgent first (shape and word, never colour alone). */
export function groupSummary(sessions: readonly SessionView[]): string {
  if (sessions.length === 0) return 'empty';
  const counts = new Map<Tally, number>();
  for (const s of sessions) counts.set(tallyOf(s), (counts.get(tallyOf(s)) ?? 0) + 1);
  return TALLY_ORDER.filter((t) => counts.has(t))
    .map((t) => TALLY_TEXT[t].replace('{n}', String(counts.get(t))))
    .join(' · ');
}
