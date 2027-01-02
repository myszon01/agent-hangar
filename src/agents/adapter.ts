/**
 * The agent adapter interface (docs/architecture.md, section 2.4). Each agent's module in `src/agents/` is the
 * only place that knows that agent's flags and hook format; the coordinator sees only this interface.
 */
import type { SpendFigure } from '../protocol/spend.ts';
import type { AttentionSignal, ToolCall } from '../protocol/inbox.ts';
import type { AgentKind, ConversationRef } from '../protocol/session.ts';
import type { AccountProvider, UsageReport } from '../protocol/usage.ts';
import type { PackLayout } from '../protocol/packs.ts';

export interface AgentInstall {
  /** Absolute path of the executable, resolved on PATH (PATHEXT on Windows). */
  executable: string;
  /** Arguments before ours: an npm shim resolved to `node <script>` puts the script here. */
  prefixArgs?: string[];
  version?: string;
}

export interface LaunchInput {
  install: AgentInstall;
  sessionId: string;
  /** The canonical cwd. */
  cwd: string;
  /** `<state>/sessions/<id>/`, private, for hook config files. */
  sessionDir: string;
  /**
   * The hook command as an argument array: the Node binary and the installed copy's `notify.js`. The adapter
   * appends `<agent>:<event>` and encodes it for the agent's hook config (section 6.2).
   */
  notifyCommand: string[];
  /** Set for Resume: the agent continues this conversation. Never a fresh start in disguise (section 4.3). */
  resume?: ConversationRef;
  /** The model asked for (shape-checked in src/protocol); passed with the agent's own flag. */
  model?: string;
  /** The environment the agent inherits (read-only), e.g. to find the agent's own config or session folders. */
  env?: NodeJS.ProcessEnv;
  /**
   * Packs rendered for this session (section 9), in `<sessionDir>/packs/`, for the agent's own flags: the
   * folders in load order (as `packs(env)` laid them out), and one file with every pack's instructions.
   */
  packs?: { folders: string[]; instructionsFile?: string };
}

/** An argument array and environment additions: never a shell string. */
export interface LaunchSpec {
  argv: string[];
  env: Record<string, string>;
}

/** What one hook event means: attention signals, and a conversation reference to record. */
export interface HookResult {
  signals: AttentionSignal[];
  conversation?: ConversationRef;
  /**
   * Spend as the agent reports it, in US dollars, for this run of the agent (since this launch or resume),
   * cumulative. Never an estimate by Hangar (maintainer decision 2026-12-31); absent when the event carries none.
   */
  spendUsd?: number;
  /** Account usage the event carried (Claude Code's status line), validated (protocol/usage.ts). */
  usage?: UsageReport;
  /** A tool call the agent is about to make (Claude Code's `PreToolUse`): kept in memory for a permission preview. */
  toolCall?: ToolCall;
}

/** The agent's sign-in as far as Hangar can tell without credentials (section 6.13). */
export interface AccountInfo {
  configDir: string;
  defaultDir: boolean;
  provider: AccountProvider;
}

/** Reading account usage from the agent's own files after a hook (Codex, opt-in). */
export interface UsageReadInput {
  env: NodeJS.ProcessEnv;
  conversation: ConversationRef;
  /** The agent's version at launch, if known. */
  version: string | undefined;
  now: number;
}

/** A launch the adapter refuses (an unsafe path, an invalid conversation reference); the message is for the user. */
export class LaunchRefusedError extends Error {
  override name = 'LaunchRefusedError';
}

/** What the launcher shows for an agent's model field. */
export interface ModelHint {
  /** Example values, as the agent's own flag takes them. */
  placeholder: string;
  /** One line on what the field takes, or why it is disabled. */
  note: string;
  /** False when the agent has no model flag Hangar can pass. */
  supported: boolean;
}

/**
 * Where the agent reports spend, for the spend cap (maintainer decision 2026-12-31): always shown as "as reported by
 * <agent>", never estimated by Hangar. `figure` says what the number is (protocol/spend.ts); a spend from an agent
 * whose figure is `none` is dropped. `cap` false disables the launcher's cap field, with `source` as the reason.
 */
export interface SpendSource {
  figure: SpendFigure;
  cap: boolean;
  /** One sentence: where the figure comes from, or why there is none (and no cap). */
  source: string;
}

export interface AgentAdapter {
  kind: AgentKind;
  /** The agent's name as people know it. */
  label: string;
  model: ModelHint;
  spend: SpendSource;
  /**
   * Whether the agent reports its start through a hook. When it doesn't (Codex: its only hook is a finished turn),
   * the session is Idle from launch and a quiet start is not taken for broken hooks.
   */
  startHook: boolean;
  /** Why a session of this agent has nothing to resume yet, for the UI. */
  noResumeReason: string;
  detect(env: NodeJS.ProcessEnv): Promise<AgentInstall | undefined>;
  /** Writes any hook config into `sessionDir`. Throws LaunchRefusedError if the launch can't be made safely. */
  buildLaunch(input: LaunchInput): LaunchSpec;
  /** Interprets one hook event (`event` as the hook config named it); the payload is untrusted. */
  parseHook?(event: string, payload: unknown): HookResult;
  /**
   * How the agent takes packs for one session (section 9): the agentic-bundle target and folder layout, or why it
   * can't without touching the project or the person's own agent configuration (then it gets none).
   */
  packs(env: NodeJS.ProcessEnv): { layout: PackLayout } | { none: string };
  /**
   * At every launch and resume, after the packs are applied: why a pack's skill, command or agent name can't be
   * used because the person's own configuration or the project already has one (OpenCode merges them), or why that
   * couldn't be checked (then too the packs are refused), or undefined. Only names are kept of what it reads.
   */
  packNameConflict?(names: { skills: readonly string[]; commands: readonly string[]; agents: readonly string[] }, where: { cwd: string; env: NodeJS.ProcessEnv; install: AgentInstall }): Promise<string | undefined>;
  /** Things the launcher should say about launching this agent here (e.g. a user setting Hangar overrides). */
  notes?(env: NodeJS.ProcessEnv): string[];
  /**
   * Whether a recorded conversation can be resumed now (pi: its session file exists; pi writes it after the
   * first answer). Absent means it can. Cheap and synchronous: it runs for each session view.
   */
  canResume?(ref: ConversationRef, env: NodeJS.ProcessEnv): boolean;
  /** Which account a session launched with `env` uses (section 6.13): its config folder and provider. */
  account?(env: NodeJS.ProcessEnv): AccountInfo;
  /**
   * Account usage from the agent's own files, after a hook named the conversation: only when the person turned it
   * on (Codex plan limits). `untested` for an agent version the reader wasn't verified against.
   */
  readUsage?(input: UsageReadInput): UsageReport | 'untested' | undefined;
  /**
   * The installed version, for readers verified only against some (readUsage). May run the agent's --version, with
   * the environment the agent is launched with, off the event loop and bounded.
   */
  version?(install: AgentInstall, env: NodeJS.ProcessEnv): Promise<string | undefined>;
}

export type AgentAdapters = ReadonlyMap<AgentKind, AgentAdapter>;
