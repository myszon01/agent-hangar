/**
 * Project groups (docs/architecture.md, section 2.2): automatic buckets plus durable custom groups.
 * Pure model functions shared with the dashboard, so keyboard moves and drag-and-drop follow the same rules.
 *
 * Paths given here are already canonical (the coordinator resolves them with realpath and
 * `git rev-parse --path-format=absolute --git-common-dir`).
 */

import { isRecord } from './json.ts';
import { isGroupId } from './ids.ts';
import { SESSION_LIMITS, isSessionColour, type AgentKind, type SessionColour } from './session.ts';

export const GROUP_LIMITS = { maxGroups: 100, maxNameChars: 60 } as const;

export interface CustomGroup {
  id: string;
  name: string;
  colour?: SessionColour;
  collapsed?: boolean;
}

/** groups.json and the body of `PUT /api/groups`. */
export interface GroupModel {
  revision: number;
  /** Custom groups in display order. */
  groups: CustomGroup[];
  /** Automatic bucket keys the user collapsed in the sidebar. */
  collapsedBuckets: string[];
}

export const EMPTY_GROUP_MODEL: GroupModel = { revision: 0, groups: [], collapsedBuckets: [] };

function trimSeparators(path: string): string {
  const slashed = path.replace(/\\/g, '/');
  if (/^[A-Za-z]:\/?$/.test(slashed) || slashed === '/') return slashed;
  return slashed.replace(/\/+$/, '');
}

/**
 * Automatic bucket key: the repository's git common dir when the cwd is in a repository (so a repo and its
 * worktrees share one bucket), otherwise the canonical cwd. Windows paths compare case-insensitively.
 */
export function bucketKeyFor(input: { cwd: string; gitCommonDir?: string | null; platform?: string }): string {
  const fold = (p: string) => (input.platform === 'win32' ? p.toLowerCase() : p);
  if (typeof input.gitCommonDir === 'string' && input.gitCommonDir !== '') return `git:${fold(trimSeparators(input.gitCommonDir))}`;
  return `dir:${fold(trimSeparators(input.cwd))}`;
}

/** Bucket IDs are stable strings derived from the key, so they can't collide with `g_…` custom group IDs. */
export function bucketId(key: string): string {
  return `auto:${key}`;
}

export function isBucketId(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('auto:git:') || value.startsWith('auto:dir:'));
}

/** Display label: the repository folder (`app` for `/src/app/.git` or `/src/app.git`) or the cwd's folder. */
export function bucketLabel(key: string): string {
  const path = key.replace(/^(git|dir):/, '');
  const parts = path.split('/').filter((p) => p !== '');
  let last = parts[parts.length - 1] ?? path;
  if (key.startsWith('git:')) {
    if (last === '.git' && parts.length >= 2) last = parts[parts.length - 2]!;
    else if (last.endsWith('.git') && last.length > 4) last = last.slice(0, -4);
  }
  return last === '' ? path : last;
}

export interface GroupedSession {
  id: string;
  bucketKey: string;
  groupId?: string;
  createdAt: string;
}

export interface SidebarGroup {
  id: string;
  kind: 'custom' | 'auto';
  name: string;
  colour: SessionColour | null;
  collapsed: boolean;
  sessionIds: string[];
}

/** The group a session shows in: its custom group if that still exists, else its automatic bucket. */
export function effectiveGroupId(session: GroupedSession, model: GroupModel): string {
  if (session.groupId !== undefined && model.groups.some((g) => g.id === session.groupId)) return session.groupId;
  return bucketId(session.bucketKey);
}

/**
 * Sidebar order: custom groups in model order (empty ones included, so they can be drop targets), then
 * automatic buckets that have sessions, by label. Sessions within a group keep creation order, so the list
 * never reorders under the pointer when attention changes.
 */
export function layoutGroups(sessions: readonly GroupedSession[], model: GroupModel): SidebarGroup[] {
  const byGroup = new Map<string, GroupedSession[]>();
  for (const session of sessions) {
    const id = effectiveGroupId(session, model);
    const list = byGroup.get(id) ?? [];
    list.push(session);
    byGroup.set(id, list);
  }
  const order = (list: GroupedSession[] | undefined) =>
    (list ?? []).slice().sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1)).map((s) => s.id);

  const custom: SidebarGroup[] = model.groups.map((g) => ({
    id: g.id,
    kind: 'custom',
    name: g.name,
    colour: g.colour ?? null,
    collapsed: g.collapsed === true,
    sessionIds: order(byGroup.get(g.id)),
  }));
  const collapsed = new Set(model.collapsedBuckets);
  const auto: SidebarGroup[] = [];
  for (const [id, list] of byGroup) {
    if (!isBucketId(id)) continue;
    const key = id.slice('auto:'.length);
    auto.push({ id, kind: 'auto', name: bucketLabel(key), colour: null, collapsed: collapsed.has(key), sessionIds: order(list) });
  }
  auto.sort((a, b) => a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : 1));
  return [...custom, ...auto];
}

export type MoveTarget = { ok: true; groupId: string | undefined } | { ok: false; error: 'unknown_group' };

/**
 * Validates a group move (`PATCH /api/sessions/:id {groupId}`): a custom group that exists, or `null` / the
 * session's own bucket ID to return it to its automatic bucket. Moving into another repository's bucket is refused.
 */
export function resolveMoveTarget(session: GroupedSession, target: unknown, model: GroupModel): MoveTarget {
  if (target === null || target === bucketId(session.bucketKey)) return { ok: true, groupId: undefined };
  if (isGroupId(target) && model.groups.some((g) => g.id === target)) return { ok: true, groupId: target };
  return { ok: false, error: 'unknown_group' };
}

export type RevisionCheck = { ok: true } | { ok: false; error: 'missing_revision' | 'stale_revision'; current: number };

/** `If-Match: <revision>` on `PUT /api/groups`: a stale revision gets 409 instead of overwriting another window. */
/** The strong ETag of a group model's revision, as `GET`/`PUT /api/groups` send it. */
export function revisionTag(model: GroupModel): string {
  return `"${model.revision}"`;
}

export function checkRevision(current: GroupModel, ifMatch: string | undefined): RevisionCheck {
  if (ifMatch === undefined) return { ok: false, error: 'missing_revision', current: current.revision };
  // Strong comparison (RFC 9110 13.1.1): a weak tag (W/"n") never matches.
  const value = ifMatch.trim().replace(/^"(.*)"$/, '$1');
  if (!/^(0|[1-9][0-9]{0,15})$/.test(value) || Number(value) !== current.revision) {
    return { ok: false, error: 'stale_revision', current: current.revision };
  }
  return { ok: true };
}

/**
 * A name read back from groups.json (or kept by a PUT that left it unchanged): what checkGroupName would refuse
 * is dropped character by character and the rest kept to 60 code points, so an old or hand-edited file still
 * loads; undefined when nothing visible is left. New and renamed names go through checkGroupName instead.
 */
function storedGroupName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // Bounded first (a hand-edited file can hold anything), then cleaned in a few linear passes.
  let chars = [...normalGroupName(raw.slice(0, MAX_RAW_UNITS).replace(/[\p{Cc}\u2028\u2029]+/gu, ' '))];
  for (let pass = 0; pass < 3; pass++) {
    const refused = refusedMask(chars);
    chars = chars.filter((_, i) => !refused[i]);
  }
  const name = normalGroupName(chars.join(''));
  const clipped = [...name].slice(0, GROUP_LIMITS.maxNameChars).join('').trim();
  return clipped === '' ? undefined : clipped;
}

/**
 * Gives groups whose names count as the same (groupNameKey) names that don't: the first keeps its name, later
 * ones get " (2)", " (3)"... (shortened to fit 60 characters). For a groups.json from before the name rule, or
 * edited by hand, where "Focus" and "Focus" + U+200D would otherwise look like two groups of one name.
 */
export function uniqueGroupNames(groups: readonly CustomGroup[], clean: readonly boolean[] = []): { groups: CustomGroup[]; renamed: { from: string; to: string }[] } {
  // One of each kind of name stays as it is, wherever it is in the list: the first whose stored name was
  // already clean (`clean[i]`: nothing had to be taken out of it), else the first. Only the others change, so
  // the person's own "Focus" keeps its name when a "Focus" + U+200D written by hand comes before it.
  const keeper = new Map<string, number>();
  groups.forEach((g, i) => {
    const key = groupNameKey(g.name);
    const kept = keeper.get(key);
    if (kept === undefined || (clean[i] === true && clean[kept] !== true)) keeper.set(key, i);
  });
  const firsts = new Set(keeper.values());
  const taken = new Set(keeper.keys());
  const renamed: { from: string; to: string }[] = [];
  const out = groups.map((g, i) => {
    if (firsts.has(i)) return g;
    for (let n = 2; ; n++) {
      const suffix = ` (${n})`;
      const base = [...g.name].slice(0, GROUP_LIMITS.maxNameChars - suffix.length).join('').trimEnd();
      const name = `${base}${suffix}`;
      if (taken.has(groupNameKey(name))) continue;
      taken.add(groupNameKey(name));
      renamed.push({ from: g.name, to: name });
      return { ...g, name };
    }
  });
  return { groups: out, renamed };
}

/**
 * Sanitises a group model from groups.json or a PUT body: unknown keys dropped, invalid groups dropped,
 * duplicate IDs keep the first, names bounded. The revision is taken from `revision` when valid.
 */
export function sanitizeGroupModel(raw: unknown): GroupModel {
  return sanitizeGroupModelDetailed(raw).model;
}

/** sanitizeGroupModel, also saying for each kept group whether its stored name was already clean (unchanged). */
export function sanitizeGroupModelDetailed(raw: unknown): { model: GroupModel; clean: boolean[] } {
  const clean: boolean[] = [];
  if (!isRecord(raw)) return { model: { ...EMPTY_GROUP_MODEL, groups: [], collapsedBuckets: [] }, clean };
  const revision = typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  const groups: CustomGroup[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.groups)) {
    for (const g of raw.groups) {
      if (groups.length >= GROUP_LIMITS.maxGroups) break;
      if (!isRecord(g) || !isGroupId(g.id) || seen.has(g.id)) continue;
      const name = storedGroupName(g.name);
      if (name === undefined) continue;
      seen.add(g.id);
      const group: CustomGroup = { id: g.id, name };
      if (isSessionColour(g.colour)) group.colour = g.colour;
      if (g.collapsed === true) group.collapsed = true;
      groups.push(group);
      clean.push(g.name === name);
    }
  }
  const collapsedBuckets = Array.isArray(raw.collapsedBuckets)
    ? [...new Set(raw.collapsedBuckets.filter((k): k is string => typeof k === 'string' && /^(git|dir):./.test(k) && k.length <= 4100))].slice(0, 500)
    : [];
  return { model: { revision, groups, collapsedBuckets }, clean };
}

/** Applies a validated PUT: the new content with the next revision. */
export function replaceGroupModel(current: GroupModel, next: GroupModel): GroupModel {
  return { revision: current.revision + 1, groups: next.groups, collapsedBuckets: next.collapsedBuckets };
}

// ---------------------------------------------------------------------------------------------------------
// Editing (section 2.2): each returns the next content for `PUT /api/groups`; the coordinator bumps the
// revision. The dashboard and the coordinator share these, so the rules are the same on both sides.

/** What the dashboard says when there are as many custom groups as Hangar keeps. */
export const GROUP_LIMIT_TEXT = `You have ${GROUP_LIMITS.maxGroups} groups, the most Hangar keeps. Delete one to add another.`;

// Letters that render as nothing or as a box (Hangul fillers, the combining grapheme joiner, Khmer inherent
// vowels, the blank Braille pattern, the object and replacement characters). The
// general rule below refuses format characters (Cf) and controls; these are letters or marks it would let by.
const NAME_FILLERS = new Set([0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xfffc, 0xfffd, 0xffa0]);
const ZWJ = 0x200d;
const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
const EMOJI = /^\p{Emoji}$/u;
const MODIFIER = /^\p{Emoji_Modifier}$/u;
const MARK = /^\p{M}$/u;
const FORMAT = /^\p{Cf}$/u;
const VARIATION = /^\p{Variation_Selector}$/u;
const isTag = (code: number) => code >= 0xe0020 && code <= 0xe007f;
const BLACK_FLAG = 0x1f3f4;
// Runs of spaces of any kind (no-break, ideographic, en, em...) become one plain space.
const SPACES = /\p{Zs}+/gu;
const REFUSED = 'Use visible characters only: no control, invisible or direction-changing ones.';

/** The emoji a joiner or selector follows: the base before any skin-tone modifier or selector. */
function baseBefore(chars: readonly string[], i: number): string | undefined {
  let j = i - 1;
  while (j >= 0 && (MODIFIER.test(chars[j]!) || VARIATION.test(chars[j]!))) j--;
  return j >= 0 ? chars[j] : undefined;
}

/** The most combining marks one letter may carry (Devanagari and Vietnamese need two or three). */
const MAX_MARKS = 4;
/** Longer than any 60-character name can be in UTF-16 (even 60 flags with their tags): refused before any scan. */
const MAX_RAW_UNITS = 600;

/**
 * Which characters of a name (already NFC with spaces collapsed) the name rule refuses, in one pass.
 * Refused: controls and line or paragraph separators; format characters (bidi controls and marks, zero-width
 * space, word joiner, soft hyphen, invisible operators, BOM, tags...) except a joiner between two emoji, a
 * non-joiner between two letters and the tags of a flag (U+1F3F4, tags, U+E007F); a variation selector not
 * right after an emoji; a combining mark at the start, after a space, on an emoji or beyond MAX_MARKS on one
 * letter; and the fillers above.
 */
function refusedMask(chars: readonly string[]): boolean[] {
  const codes = chars.map((c) => c.codePointAt(0)!);
  const out = new Array<boolean>(chars.length).fill(false);
  let marks = 0;
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    const code = codes[i]!;
    if (isTag(code)) {
      let k = i;
      while (k + 1 < chars.length && isTag(codes[k + 1]!)) k++;
      const flag = i > 0 && codes[i - 1] === BLACK_FLAG && k > i && codes[k] === 0xe007f && !codes.slice(i, k).includes(0xe007f);
      for (let t = i; t <= k; t++) out[t] = !flag;
      i = k;
      marks = 0;
      continue;
    }
    const isMark = MARK.test(char) && !VARIATION.test(char);
    marks = isMark ? marks + 1 : 0;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0) || code === 0x2028 || code === 0x2029 || NAME_FILLERS.has(code) || (code >= 0xd800 && code <= 0xdfff)) out[i] = true;
    else if (code === ZWJ) {
      const before = baseBefore(chars, i);
      const after = chars[i + 1];
      out[i] = !(before !== undefined && PICTOGRAPHIC.test(before) && after !== undefined && PICTOGRAPHIC.test(after));
    } else if (code === 0x200c) {
      // ZWNJ between two letters is part of writing Persian and several Indic scripts; groupNameKey ignores it.
      out[i] = !(i > 0 && /^[\p{L}\p{M}]$/u.test(chars[i - 1]!) && i + 1 < chars.length && /^\p{L}$/u.test(chars[i + 1]!));
    } else if (FORMAT.test(char)) out[i] = true;
    else if (VARIATION.test(char)) {
      const before = chars[i - 1];
      out[i] = before === undefined || !EMOJI.test(before);
    } else if (isMark) {
      const before = chars[i - marks];
      out[i] = before === undefined || before === ' ' || PICTOGRAPHIC.test(before) || marks > MAX_MARKS;
    }
  }
  return out;
}

/** A name as stored and compared: NFC, runs of spaces collapsed to one, trimmed. */
export function normalGroupName(name: string): string {
  return name.normalize('NFC').replace(SPACES, ' ').trim();
}

/**
 * The form names are compared in, so lookalikes count as the same name: the stored form, lower case without a
 * locale's special rules, with format characters, variation selectors and tags taken out.
 */
export function groupNameKey(name: string): string {
  return [...normalGroupName(name).toLocaleLowerCase('und')].filter((c) => !FORMAT.test(c) && !VARIATION.test(c) && !isTag(c.codePointAt(0)!)).join('');
}

export type GroupNameCheck = { ok: true; name: string } | { ok: false; error: string };

/**
 * The one rule for a group name, applied by the dashboard as you type and by the coordinator on every write:
 * NFC, spaces collapsed, trimmed; 1-60 characters counted as code points (what the counter shows); none of the
 * characters `refusedMask` refuses; and unique among `others` by groupNameKey (case and invisible differences ignored).
 */
export function checkGroupName(raw: unknown, others: readonly { name: string }[] = []): GroupNameCheck {
  const check = checkDisplayName(raw, GROUP_LIMITS.maxNameChars, 'A group needs a name.');
  if (!check.ok) return check;
  const key = groupNameKey(check.name);
  if (others.some((g) => groupNameKey(g.name) === key)) return { ok: false, error: 'Another group has this name.' };
  return check;
}

/**
 * The character rules of a name people read in the sidebar, for groups and sessions alike: normalised (NFC,
 * collapsed spaces), at most `maxChars` code points, nothing invisible or format-changing outside emoji (the
 * mask above), and something visible left. Uniqueness is the caller's (groups need it; sessions don't).
 */
export function checkDisplayName(raw: unknown, maxChars: number, emptyError: string): GroupNameCheck {
  if (typeof raw !== 'string') return { ok: false, error: emptyError };
  const tooLong = { ok: false, error: `At most ${maxChars} characters.` } as const;
  // Lengths first, so no scan below ever runs on more than a name's worth of text.
  if (raw.length > Math.max(MAX_RAW_UNITS, maxChars * 10)) return tooLong;
  // Line breaks and tabs are refused before spaces are collapsed, so they never quietly become a space.
  if (/[\p{Cc}\u2028\u2029]/u.test(raw)) return { ok: false, error: REFUSED };
  const name = normalGroupName(raw);
  if (name === '') return { ok: false, error: emptyError };
  const chars = [...name];
  if (chars.length > maxChars) return tooLong;
  if (refusedMask(chars).includes(true)) return { ok: false, error: REFUSED };
  if (groupNameKey(name) === '') return { ok: false, error: REFUSED };
  return { ok: true, name };
}

/**
 * A name made from text nobody typed as a name (a folder's): what the display-name rules refuse is dropped
 * rather than refused, cut to `maxChars`; `fallback` when nothing visible is left.
 */
/**
 * The longest start of `text` of at most `maxChars` code points that ends between two graphemes: a cut never
 * splits a family emoji (joined with ZWJ), a flag's pair of regional indicators or a letter from its accents.
 */
export function cutAtGraphemes(text: string, maxChars: number): string {
  let out = '';
  let count = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
    const n = [...segment].length;
    if (count + n > maxChars) break;
    out += segment;
    count += n;
  }
  return out;
}

export function cleanDisplayName(raw: string, maxChars: number, fallback: string): string {
  const spaced = raw.slice(0, MAX_RAW_UNITS).replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
  const chars = [...normalGroupName(spaced)];
  const refused = refusedMask(chars);
  const kept = cutAtGraphemes(normalGroupName(chars.filter((_, i) => !refused[i]).join('')), maxChars).trim();
  const check = checkDisplayName(kept, maxChars, '');
  return check.ok ? check.name : fallback;
}

/** Default display name from the cwd's last segment and the agent kind, e.g. `agent-hangar · claude`. */
export function defaultSessionName(cwd: string, kind: AgentKind): string {
  const parts = cwd.replace(/\\/g, '/').split('/').filter((p) => p !== '');
  const folder = cleanDisplayName(parts[parts.length - 1] ?? cwd, SESSION_LIMITS.maxNameChars - kind.length - 3, 'session');
  return `${folder} · ${kind}`;
}

/** A session's name (the launcher's Name, a rename): the display-name rules, 80 characters, duplicates allowed. */
export function checkSessionName(raw: unknown): GroupNameCheck {
  return checkDisplayName(raw, SESSION_LIMITS.maxNameChars, 'A session needs a name.');
}

/** Why a group name can't be used, or undefined when it can (checkGroupName against the model's other groups). */
export function groupNameError(name: string, model: GroupModel, exceptId?: string): string | undefined {
  const check = checkGroupName(name, model.groups.filter((g) => g.id !== exceptId));
  return check.ok ? undefined : check.error;
}

/** How many characters the counter shows for a name being typed (code points of its stored form). */
export function groupNameLength(name: string): number {
  return [...normalGroupName(name)].length;
}

/**
 * The coordinator's check of a `PUT /api/groups` body against the model it replaces: no more groups than Hangar
 * keeps, and every new or renamed group's name valid and unique (names already stored are left as they are).
 * Undefined when the write may go ahead; sanitizeGroupModel then builds the model.
 */
export function groupWriteError(current: GroupModel, raw: unknown): string | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.groups)) return undefined;
  const groups = raw.groups.filter((g): g is Record<string, unknown> => isRecord(g) && isGroupId(g.id));
  if (groups.length > GROUP_LIMITS.maxGroups && groups.length > current.groups.length) return GROUP_LIMIT_TEXT;
  const before = new Map(current.groups.map((g) => [g.id, g.name]));
  for (const [i, g] of groups.entries()) {
    if (typeof g.name === 'string' && before.get(g.id as string) === g.name) continue;
    const others = groups.filter((_, j) => j !== i).map((o) => ({ name: typeof o.name === 'string' ? o.name : '' }));
    const check = checkGroupName(g.name, others);
    if (!check.ok) return `${typeof g.name === 'string' && g.name.trim() !== '' ? `"${normalGroupName(g.name).slice(0, 80)}": ` : ''}${check.error}`;
  }
  return undefined;
}

function contentOf(model: GroupModel, groups: CustomGroup[], collapsedBuckets = model.collapsedBuckets): GroupModel {
  return { revision: model.revision, groups, collapsedBuckets };
}

/** A new custom group at the end. Throws on a bad name (check groupNameError first) or when there are too many. */
export function createGroup(model: GroupModel, id: string, name: string, colour?: SessionColour): GroupModel {
  if (!isGroupId(id) || model.groups.some((g) => g.id === id)) throw new RangeError('a new group needs a new g_ ID');
  if (model.groups.length >= GROUP_LIMITS.maxGroups) throw new RangeError(GROUP_LIMIT_TEXT);
  const error = groupNameError(name, model);
  if (error !== undefined) throw new RangeError(error);
  return contentOf(model, [...model.groups, { id, name: normalGroupName(name), ...(colour !== undefined && { colour }) }]);
}

export function renameGroup(model: GroupModel, id: string, name: string): GroupModel {
  const error = groupNameError(name, model, id);
  if (error !== undefined) throw new RangeError(error);
  return contentOf(model, model.groups.map((g) => (g.id === id ? { ...g, name: normalGroupName(name) } : g)));
}

/** Deletes a custom group; its sessions show in their automatic buckets again (effectiveGroupId). */
export function deleteGroup(model: GroupModel, id: string): GroupModel {
  return contentOf(model, model.groups.filter((g) => g.id !== id));
}

export function setGroupColour(model: GroupModel, id: string, colour: SessionColour | null): GroupModel {
  return contentOf(
    model,
    model.groups.map((g) => {
      if (g.id !== id) return g;
      const next: CustomGroup = { ...g };
      if (colour === null) delete next.colour;
      else next.colour = colour;
      return next;
    }),
  );
}

/** Collapses or expands a custom group or an automatic bucket (by its `auto:` ID). */
export function setGroupCollapsed(model: GroupModel, id: string, collapsed: boolean): GroupModel {
  if (isBucketId(id)) {
    const key = id.slice('auto:'.length);
    const rest = model.collapsedBuckets.filter((k) => k !== key);
    return contentOf(model, model.groups, collapsed ? [...rest, key] : rest);
  }
  return contentOf(
    model,
    model.groups.map((g) => {
      if (g.id !== id) return g;
      const next: CustomGroup = { ...g };
      if (collapsed) next.collapsed = true;
      else delete next.collapsed;
      return next;
    }),
  );
}

/** Moves a custom group to `index` (clamped) among the custom groups; automatic buckets keep their own order. */
export function moveGroup(model: GroupModel, id: string, index: number): GroupModel {
  const from = model.groups.findIndex((g) => g.id === id);
  if (from < 0) return contentOf(model, model.groups);
  const groups = model.groups.slice();
  const [group] = groups.splice(from, 1);
  groups.splice(Math.max(0, Math.min(index, groups.length)), 0, group!);
  return contentOf(model, groups);
}

/**
 * Where a session can be moved, in sidebar order: every custom group (they span repositories), then its own
 * automatic bucket. Another repository's bucket is never a target (resolveMoveTarget refuses it).
 */
export function moveTargets(session: GroupedSession, model: GroupModel): string[] {
  return [...model.groups.map((g) => g.id), bucketId(session.bucketKey)];
}

/** The target one step up (-1) or down (+1) from where the session shows now, or undefined at either end. */
export function stepMoveTarget(session: GroupedSession, model: GroupModel, step: -1 | 1): string | undefined {
  const targets = moveTargets(session, model);
  const at = targets.indexOf(effectiveGroupId(session, model));
  return targets[at + step];
}
