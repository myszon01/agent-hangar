/**
 * Request bodies of the dashboard's session and group routes (docs/architecture.md, sections 4.2, 4.3 and 5.2).
 * Pure: shared with the dashboard. Each parser takes an untrusted, already-parsed JSON body and returns the
 * request or undefined; unknown keys are refused rather than ignored, so a typo is an error, not a no-op.
 */

import { isRecord } from './json.ts';
import { isGroupId, isSessionId } from './ids.ts';
import { checkSessionName, isBucketId } from './groups.ts';
import { parseSpendCapUsd, type SpendFigure } from './spend.ts';
import { PACK_LIMITS, PACK_NAME } from './packs.ts';
import { SESSION_LIMITS, isAgentKind, isModelName, isSessionColour, type AgentKind, type SessionColour } from './session.ts';

export const TERMINAL_SIZE = { minCols: 10, maxCols: 1000, minRows: 3, maxRows: 500, defaultCols: 120, defaultRows: 32 } as const;

/** `POST /api/sessions`. The cwd is canonicalised by the coordinator; here it only has to look like a path. */
export interface LaunchRequest {
  kind: AgentKind;
  cwd: string;
  name?: string;
  /** A custom group (`g_…`); a bucket ID is accepted only if it is the session's own bucket. */
  groupId?: string;
  /** A new custom group to start the session in, created only if the session starts (checkGroupName). */
  newGroup?: string;
  /** For the agent's own model flag; checked here for shape, and by the adapter for whether it takes one. */
  model?: string;
  /** The spend cap (`spendCapUsd` in the body, in dollars), in micro-dollars; only for agents that take one. */
  spendCapMicroUsd?: number;
  /** Packs chosen in the launcher (section 9), by name; each brings the packs it requires. */
  packs?: string[];
  cols: number;
  rows: number;
}

const intIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every((k) => keys.includes(k));

/** `GET /api/agents`: what the launcher offers. Built by the coordinator from its adapters; display only. */
export interface AgentInfo {
  kind: AgentKind;
  label: string;
  installed: boolean;
  model: { placeholder: string; note: string; supported: boolean };
  /** Short notes for the launcher (at most a few, each a sentence). */
  notes: string[];
  /** What its spend figure is, whether it takes a cap, and the sentence saying where the figure comes from. */
  spend: { figure: SpendFigure; cap: boolean; source: string };
  /** Why an ended session of this agent has no Resume, shown next to its controls. */
  noResumeReason: string;
  /** Whether it takes packs for one session (section 9), and if not, why, for the launcher. */
  packs: { supported: true } | { supported: false; reason: string };
}

export function isPlausiblePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= SESSION_LIMITS.maxPathChars && !value.includes('\0');
}

/** `POST /api/sessions/:id/resume`'s optional body: a raised spend cap, for a session stopped at its cap. */
export function parseResumeRequest(body: unknown): { spendCapMicroUsd?: number } | undefined {
  if (body === undefined || body === null) return {};
  if (!isRecord(body) || !onlyKeys(body, ['spendCapUsd'])) return undefined;
  if (body['spendCapUsd'] === undefined) return {};
  const cap = parseSpendCapUsd(body['spendCapUsd']);
  return cap === undefined ? undefined : { spendCapMicroUsd: cap };
}

/**
 * Restart fresh takes no fields: it keeps the session's spend cap, which counts from $0 again (section 6.12). A
 * cap change there would be a second way to set one, so any field is refused rather than ignored.
 */
export function isEmptyActionBody(body: unknown): boolean {
  return body === undefined || body === null || (isRecord(body) && Object.keys(body).length === 0);
}

export function parseLaunchRequest(body: unknown): LaunchRequest | undefined {
  if (!isRecord(body) || !onlyKeys(body, ['kind', 'cwd', 'name', 'groupId', 'newGroup', 'model', 'spendCapUsd', 'packs', 'cols', 'rows'])) return undefined;
  const { kind, cwd, name, groupId, newGroup, model, spendCapUsd, packs, cols, rows } = body;
  if (!isAgentKind(kind) || !isPlausiblePath(cwd)) return undefined;
  const request: LaunchRequest = { kind, cwd, cols: TERMINAL_SIZE.defaultCols, rows: TERMINAL_SIZE.defaultRows };
  if (name !== undefined) {
    // The sidebar's name rules (groups.ts checkDisplayName); the coordinator says which one failed.
    const check = checkSessionName(name);
    if (!check.ok) return undefined;
    request.name = check.name;
  }
  if (groupId !== undefined) {
    if (!isGroupId(groupId) && !isBucketId(groupId)) return undefined;
    request.groupId = groupId;
  }
  if (newGroup !== undefined) {
    // Its rules are checked by the coordinator (a 422 that says which); here only that it is a bounded string.
    if (typeof newGroup !== 'string' || groupId !== undefined || newGroup.length > 1000) return undefined;
    request.newGroup = newGroup;
  }
  if (model !== undefined && model !== '') {
    if (!isModelName(model)) return undefined;
    request.model = model;
  }
  if (spendCapUsd !== undefined) {
    const cap = parseSpendCapUsd(spendCapUsd);
    if (cap === undefined) return undefined;
    request.spendCapMicroUsd = cap;
  }
  if (packs !== undefined) {
    if (!Array.isArray(packs) || packs.length > PACK_LIMITS.maxRequires || !packs.every((p): p is string => typeof p === 'string' && PACK_NAME.test(p) && p.length <= PACK_LIMITS.maxNameChars)) return undefined;
    if (new Set(packs).size !== packs.length) return undefined;
    if (packs.length > 0) request.packs = [...packs];
  }
  if (cols !== undefined || rows !== undefined) {
    if (!intIn(cols, TERMINAL_SIZE.minCols, TERMINAL_SIZE.maxCols) || !intIn(rows, TERMINAL_SIZE.minRows, TERMINAL_SIZE.maxRows)) return undefined;
    request.cols = cols;
    request.rows = rows;
  }
  return request;
}

/** `PATCH /api/sessions/:id`: rename, colour, group move, Hide. `null` clears the colour or the custom group. */
export interface SessionPatch {
  name?: string;
  colour?: SessionColour | null;
  groupId?: string | null;
  hidden?: boolean;
}

export function parseSessionPatch(body: unknown): SessionPatch | undefined {
  if (!isRecord(body) || Object.keys(body).length === 0 || !onlyKeys(body, ['name', 'colour', 'groupId', 'hidden'])) return undefined;
  const patch: SessionPatch = {};
  if ('name' in body) {
    const check = checkSessionName(body.name);
    if (!check.ok) return undefined;
    patch.name = check.name;
  }
  if ('colour' in body) {
    if (body.colour !== null && !isSessionColour(body.colour)) return undefined;
    patch.colour = body.colour;
  }
  if ('groupId' in body) {
    if (body.groupId !== null && !isGroupId(body.groupId) && !isBucketId(body.groupId)) return undefined;
    patch.groupId = body.groupId;
  }
  if ('hidden' in body) {
    if (typeof body.hidden !== 'boolean') return undefined;
    patch.hidden = body.hidden;
  }
  return patch;
}

/** Session IDs in route paths. */
export function sessionIdFromPath(segment: string | undefined): string | undefined {
  return isSessionId(segment) ? segment : undefined;
}

/** API error codes for sessions (section 4.2), with the HTTP status each maps to. */
export const SESSION_ERRORS = {
  bad_request: 400,
  agent_not_found: 422,
  launch_refused: 422,
  cwd_not_found: 422,
  unknown_group: 422,
  /** A group name (or count) the rules in groups.ts refuse; the message says which rule. */
  invalid_group: 422,
  too_many_sessions: 409,
  not_resumable: 409,
  not_running: 409,
  still_running: 409,
  spawn_failed: 502,
  host_unavailable: 503,
  unknown_session: 404,
  stale_revision: 409,
  missing_revision: 428,
} as const;
export type SessionErrorCode = keyof typeof SESSION_ERRORS;
