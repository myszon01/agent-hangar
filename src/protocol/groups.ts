/**
 * Project groups (docs/architecture.md, section 2.2): automatic buckets plus durable custom groups.
 * Pure model functions shared with the dashboard, so keyboard moves and drag-and-drop follow the same rules.
 *
 * Paths given here are already canonical (the coordinator resolves them with realpath and
 * `git rev-parse --path-format=absolute --git-common-dir`).
 */

import { cleanLabel, isRecord } from './json.ts';
import { isGroupId } from './ids.ts';
import { isSessionColour, type SessionColour } from './session.ts';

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
 * Sanitises a group model from groups.json or a PUT body: unknown keys dropped, invalid groups dropped,
 * duplicate IDs keep the first, names bounded. The revision is taken from `revision` when valid.
 */
export function sanitizeGroupModel(raw: unknown): GroupModel {
  if (!isRecord(raw)) return { ...EMPTY_GROUP_MODEL, groups: [], collapsedBuckets: [] };
  const revision = typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  const groups: CustomGroup[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.groups)) {
    for (const g of raw.groups) {
      if (groups.length >= GROUP_LIMITS.maxGroups) break;
      if (!isRecord(g) || !isGroupId(g.id) || seen.has(g.id)) continue;
      const name = cleanLabel(g.name, GROUP_LIMITS.maxNameChars);
      if (name === undefined) continue;
      seen.add(g.id);
      const group: CustomGroup = { id: g.id, name };
      if (isSessionColour(g.colour)) group.colour = g.colour;
      if (g.collapsed === true) group.collapsed = true;
      groups.push(group);
    }
  }
  const collapsedBuckets = Array.isArray(raw.collapsedBuckets)
    ? [...new Set(raw.collapsedBuckets.filter((k): k is string => typeof k === 'string' && /^(git|dir):./.test(k) && k.length <= 4100))].slice(0, 500)
    : [];
  return { revision, groups, collapsedBuckets };
}

/** Applies a validated PUT: the new content with the next revision. */
export function replaceGroupModel(current: GroupModel, next: GroupModel): GroupModel {
  return { revision: current.revision + 1, groups: next.groups, collapsedBuckets: next.collapsedBuckets };
}

// ---------------------------------------------------------------------------------------------------------
// Editing (section 2.2): each returns the next content for `PUT /api/groups`; the coordinator bumps the
// revision. The dashboard and the coordinator share these, so the rules are the same on both sides.

/** Why a group name can't be used, or undefined when it can: empty, too long, or another group's name. */
export function groupNameError(name: string, model: GroupModel, exceptId?: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return 'A group needs a name.';
  if ([...trimmed].length > GROUP_LIMITS.maxNameChars) return `At most ${GROUP_LIMITS.maxNameChars} characters.`;
  if (cleanLabel(trimmed, GROUP_LIMITS.maxNameChars) !== trimmed) return 'Use letters, digits and punctuation only.';
  const folded = trimmed.toLocaleLowerCase('en');
  if (model.groups.some((g) => g.id !== exceptId && g.name.toLocaleLowerCase('en') === folded)) return 'Another group has this name.';
  return undefined;
}

function contentOf(model: GroupModel, groups: CustomGroup[], collapsedBuckets = model.collapsedBuckets): GroupModel {
  return { revision: model.revision, groups, collapsedBuckets };
}

/** A new custom group at the end. Throws on a bad name (check groupNameError first) or when there are too many. */
export function createGroup(model: GroupModel, id: string, name: string, colour?: SessionColour): GroupModel {
  if (!isGroupId(id) || model.groups.some((g) => g.id === id)) throw new RangeError('a new group needs a new g_ ID');
  const error = groupNameError(name, model);
  if (error !== undefined) throw new RangeError(error);
  if (model.groups.length >= GROUP_LIMITS.maxGroups) throw new RangeError(`at most ${GROUP_LIMITS.maxGroups} groups`);
  return contentOf(model, [...model.groups, { id, name: name.trim(), ...(colour !== undefined && { colour }) }]);
}

export function renameGroup(model: GroupModel, id: string, name: string): GroupModel {
  const error = groupNameError(name, model, id);
  if (error !== undefined) throw new RangeError(error);
  return contentOf(model, model.groups.map((g) => (g.id === id ? { ...g, name: name.trim() } : g)));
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
