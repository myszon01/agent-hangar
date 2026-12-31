/**
 * The agent adapter interface (docs/architecture.md, section 2.4). Each agent's module in `src/agents/` is the
 * only place that knows that agent's flags and hook format; the coordinator sees only this interface.
 */
import type { AttentionSignal } from '../protocol/inbox.ts';
import type { AgentKind, ConversationRef } from '../protocol/session.ts';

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

export interface AgentAdapter {
  kind: AgentKind;
  /** The agent's name as people know it. */
  label: string;
  model: ModelHint;
  detect(env: NodeJS.ProcessEnv): Promise<AgentInstall | undefined>;
  /** Writes any hook config into `sessionDir`. Throws LaunchRefusedError if the launch can't be made safely. */
  buildLaunch(input: LaunchInput): LaunchSpec;
  /** Interprets one hook event (`event` as the hook config named it); the payload is untrusted. */
  parseHook?(event: string, payload: unknown): HookResult;
  /** Things the launcher should say about launching this agent here (e.g. a user setting Hangar overrides). */
  notes?(env: NodeJS.ProcessEnv): string[];
}

export type AgentAdapters = ReadonlyMap<AgentKind, AgentAdapter>;
