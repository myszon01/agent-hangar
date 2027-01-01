/**
 * Session registry records and the browser projection (docs/architecture.md, sections 2.2, 3 and 4.3).
 * Pure, shared with the dashboard.
 */

import type { SessionAttention } from './inbox.ts';
import { capUsed, type SpendCap, type SpendCapView, type SpendFigure, type SpendView } from './spend.ts';
import type { AccountRef } from './usage.ts';

export const AGENT_KINDS = ['claude', 'codex', 'opencode', 'pi'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === 'string' && (AGENT_KINDS as readonly string[]).includes(value);
}

/** Lifecycle status, distinct from attention. `lost` means the host went away (section 7). */
export const SESSION_STATUSES = ['starting', 'running', 'exited', 'crashed', 'lost'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === 'string' && (SESSION_STATUSES as readonly string[]).includes(value);
}

/** Named colours, so the dashboard picks accessible values per theme; never the only status signal. */
export const SESSION_COLOURS = ['slate', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink'] as const;
export type SessionColour = (typeof SESSION_COLOURS)[number];

export function isSessionColour(value: unknown): value is SessionColour {
  return typeof value === 'string' && (SESSION_COLOURS as readonly string[]).includes(value);
}

export const SESSION_LIMITS = { maxNameChars: 80, maxPathChars: 4096, maxModelChars: 128 } as const;

/**
 * A model as the user typed it for the agent's own `--model` flag (an alias like `sonnet`, an ID, or OpenCode's
 * `provider/model`). Never starts with `-`, so it can't be read as another flag; no spaces, quotes or shell
 * characters. The adapter decides whether its agent takes one at all.
 */
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+=[\]-]{0,127}$/;

/** The rule MODEL_PATTERN enforces, in words, for the launcher's field. */
export const MODEL_RULE = 'letters, digits and . _ : / @ + = [ ] - only, starting with a letter or digit, at most 128 characters';

export function isModelName(value: unknown): value is string {
  return typeof value === 'string' && MODEL_PATTERN.test(value);
}

/** Where a session runs: the host's own ID for it, and the host protocol major it runs under (section 5.1). */
export type HostTarget = { backend: 'pty'; hostId: string; hostMajor: number };

/** An agent's own conversation handle, used only by the coordinator to resume (section 6.11). */
export interface ConversationRef {
  kind: AgentKind;
  value: string;
}

export interface SessionExit {
  code?: number;
  signal?: string;
  /** Hangar's own Stop ended it (the signal, if any, is the one Hangar sent). */
  stoppedByHangar?: true;
}

/**
 * The coordinator's record. Fields here that are not in SESSION_VIEW_FIELDS (host target, conversation
 * reference, exit details beyond the code) never reach the browser.
 */
export interface SessionRecord {
  id: string;
  name: string;
  kind: AgentKind;
  cwd: string;
  /** Automatic bucket key from groupKeyFor(); see groups.ts. */
  bucketKey: string;
  groupId?: string;
  colour?: SessionColour;
  /** Hidden from the sidebar (4.3, Hide): dashboard-only, the session keeps running and its items still show. */
  hidden?: true;
  /** The model asked for at launch, passed again on resume; the agent's default when absent. */
  model?: string;
  /**
   * Spend as the agent reported it, never estimated by Hangar, in integer micro-dollars (so sums and the cap
   * comparison don't drift): `microUsd` over every run of the session, `earlierRunsMicroUsd` the part from runs
   * before the current one. Absent until the agent reports any.
   */
  spend?: { microUsd: number; earlierRunsMicroUsd: number };
  /** The spend cap from the launcher (OpenCode and pi only), with the basis it counts from (spend.ts). */
  spendCap?: SpendCap;
  /** The agent's sign-in (section 6.13): config folder and provider, from the launch environment. */
  account?: AccountRef;
  /** The agent's version at launch, when known (for readers verified only against some). */
  agentVersion?: string;
  status: SessionStatus;
  createdAt: string;
  recreatedFromId?: string;
  /** This run sent no hook within the silence limit (cleared by the first hook, and by a new run). */
  hooksSilent?: true;
  /**
   * This run's startup terminal queries (DA1) have been dealt with by nobody yet: set when the run starts, cleared
   * once the host or a tab has (section 5.4). A coordinator that adopts the session with it set has the host
   * answer them.
   */
  startupQueriesPending?: true;
  hostTarget?: HostTarget;
  conversationRef?: ConversationRef;
  exit?: SessionExit;
}

/** What the browser receives. Built only by projectSessionView. */
export interface SessionView {
  id: string;
  name: string;
  kind: AgentKind;
  cwd: string;
  status: SessionStatus;
  attention: SessionAttention;
  /** The custom group, or the automatic bucket's ID when the session isn't in one. */
  groupId: string;
  /** Its automatic bucket's ID (groups.ts `bucketId`), where it goes back to from a custom group. */
  bucketId: string;
  colour: SessionColour | null;
  hidden: boolean;
  resumable: boolean;
  exitCode: number | null;
  /** The signal that ended it (e.g. `SIGKILL`), when one did. */
  exitSignal: string | null;
  /** Hangar's Stop ended its last run (so its signal is Hangar's, not a crash). */
  stoppedByHangar: boolean;
  /** No hook has arrived since it started, past the silence limit: its status can't be trusted (section 6.1). */
  hooksSilent: boolean;
  createdAt: string;
  recreatedFromId: string | null;
  /** Spend as the agent reported it (never for an agent whose figure is `none`). */
  spend: SpendView | null;
  spendCap: SpendCapView | null;
}

/**
 * Whether a running session's status shows as unknown: its hooks are silent and nothing in the inbox says more.
 * An open item (one that needs the person, a turn to review, an error), a fallback item included, says what the
 * session needs, so it wins; the silent hooks stay a secondary warning (section 6.1).
 */
export function statusUnknown(view: Pick<SessionView, 'hooksSilent' | 'attention'>): boolean {
  return view.hooksSilent && view.attention !== 'needs-you' && view.attention !== 'review' && view.attention !== 'error';
}

/**
 * The top bar's "N need you" (the mocks' pill): sessions whose attention is `needs-you`, hidden ones included (a
 * hidden session still counts, and the pill says how many of them are hidden). `first` is the session of the
 * oldest open item that needs the person (`inbox` is oldest first), where the pill takes you.
 */
export function needsYou(sessions: readonly Pick<SessionView, 'id' | 'attention' | 'hidden'>[], inbox: readonly { sessionId: string }[]): { count: number; hidden: number; first: string | undefined } {
  const waiting = sessions.filter((s) => s.attention === 'needs-you');
  const ids = new Set(waiting.map((s) => s.id));
  return { count: waiting.length, hidden: waiting.filter((s) => s.hidden).length, first: inbox.find((i) => ids.has(i.sessionId))?.sessionId ?? waiting[0]?.id };
}

export function needsYouText(n: { count: number; hidden: number }): string {
  const main = `${n.count} ${n.count === 1 ? 'needs' : 'need'} you`;
  return n.hidden > 0 ? `${main} (${n.hidden} hidden)` : main;
}

export const SESSION_VIEW_FIELDS = [
  'id', 'name', 'kind', 'cwd', 'status', 'attention', 'groupId', 'bucketId', 'colour', 'hidden', 'resumable', 'exitCode', 'exitSignal',
  'stoppedByHangar', 'hooksSilent', 'createdAt', 'recreatedFromId', 'spend', 'spendCap',
] as const satisfies readonly (keyof SessionView)[];

/**
 * Allowlist projection: every field is copied by name, so a field added to SessionRecord stays server-side
 * until someone adds it here on purpose (a test checks the key set).
 */
export function projectSessionView(record: SessionRecord, attention: SessionAttention, groupId: string, spendBy?: { figure: SpendFigure; agent: string }): SessionView {
  const spent = record.spend?.microUsd ?? 0;
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    cwd: record.cwd,
    status: record.status,
    attention,
    groupId,
    // groups.ts bucketId(), spelled out here because groups.ts imports this module.
    bucketId: `auto:${record.bucketKey}`,
    colour: record.colour ?? null,
    hidden: record.hidden === true,
    resumable: record.conversationRef !== undefined && record.status !== 'running' && record.status !== 'starting',
    exitCode: typeof record.exit?.code === 'number' ? record.exit.code : null,
    exitSignal: typeof record.exit?.signal === 'string' ? record.exit.signal : null,
    stoppedByHangar: record.exit?.stoppedByHangar === true,
    hooksSilent: record.hooksSilent === true && (record.status === 'running' || record.status === 'starting'),
    createdAt: record.createdAt,
    recreatedFromId: record.recreatedFromId ?? null,
    spend: record.spend !== undefined && spendBy !== undefined && spendBy.figure !== 'none' ? { microUsd: record.spend.microUsd, figure: spendBy.figure, agent: spendBy.agent, ...(spendBy.figure === 'estimate' && record.account !== undefined && record.account.provider.kind !== 'plan' && { listPrice: true as const }) } : null,
    spendCap: record.spendCap !== undefined ? { microUsd: record.spendCap.microUsd, usedMicroUsd: capUsed(record.spendCap, spent), reached: record.spendCap.reached === true, totalMicroUsd: record.spendCap.basisMicroUsd > 0 ? spent : null } : null,
  };
}

