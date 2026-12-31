/**
 * The agent adapter interface (docs/architecture.md, section 2.4). Each agent's module in `src/agents/` is the
 * only place that knows that agent's flags and hook format; the coordinator sees only this interface. The real
 * adapters land from step 5 (Claude Code) on; until then the coordinator has none, and tests register a fake.
 */
import type { AgentKind, ConversationRef } from '../protocol/session.ts';

export interface AgentInstall {
  /** Absolute path of the executable, resolved on PATH (PATHEXT on Windows). */
  executable: string;
  version?: string;
}

export interface LaunchInput {
  install: AgentInstall;
  sessionId: string;
  /** The canonical cwd. */
  cwd: string;
  /** `<state>/sessions/<id>/`, private, for hook config files. */
  sessionDir: string;
  /** Set for Resume: the agent continues this conversation. Never a fresh start in disguise (section 4.3). */
  resume?: ConversationRef;
}

/** An argument array and environment additions: never a shell string. */
export interface LaunchSpec {
  argv: string[];
  env: Record<string, string>;
}

export interface AgentAdapter {
  kind: AgentKind;
  detect(env: NodeJS.ProcessEnv): Promise<AgentInstall | undefined>;
  /** Throws if `resume` is set but can't be honoured; the coordinator then refuses the resume. */
  buildLaunch(input: LaunchInput): LaunchSpec;
}

export type AgentAdapters = ReadonlyMap<AgentKind, AgentAdapter>;
