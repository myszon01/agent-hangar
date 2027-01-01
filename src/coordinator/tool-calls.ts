/**
 * Permission previews from the agent's tool calls (docs/architecture.md, sections 6.1, 6.3 and 6.10).
 *
 * Claude Code reports every tool call before it runs (`PreToolUse`) and when it is done (`PostToolUse`), then a
 * permission prompt as a notification with only a message. The calls still open are kept here, in memory only,
 * per session, and dropped when they end, at a new prompt, at the end of the turn or when the session ends.
 * A permission that follows while exactly one call is open is that call's: it gets the call's tool, command or
 * file, folder and ID (so the call's end resolves it), and a risk from the classifier. With none or several
 * open, nothing is guessed: the item has only the notification's message.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { AttentionSignal, ToolCall } from '../protocol/inbox.ts';
import type { RiskRequest } from '../protocol/risk.ts';

/** Open calls kept per session; past this the session's calls count as unknown until its turn ends. */
export const MAX_OPEN_TOOL_CALLS = 8;
/** Words of a command checked for a symlink out of the folder; a longer command is `unknown`. */
const MAX_CHECKED_WORDS = 256;

/** Stands for calls Hangar lost count of (too many at once): they keep the count ambiguous. */
const LOST: ToolCall = Object.freeze({});

export class ToolCalls {
  readonly #open = new Map<string, ToolCall[]>();

  /**
   * Updates the session's open calls from one hook's signals and call, and returns the signals to apply, a
   * permission given its call's preview where exactly one call is open.
   */
  track(sessionId: string, sessionCwd: string, signals: readonly AttentionSignal[], call: ToolCall | undefined): AttentionSignal[] {
    let calls = this.#open.get(sessionId) ?? [];
    const out: AttentionSignal[] = [];
    for (const signal of signals) {
      if (signal.type === 'tool-finished') {
        // A call's end without an ID could be any of them.
        calls = signal.agentRequestId === undefined ? [] : calls.filter((c) => c.agentRequestId !== signal.agentRequestId);
      } else if (signal.type === 'prompt-submitted' || signal.type === 'turn-finished' || signal.type === 'session-started') {
        calls = [];
      } else if (signal.type === 'permission' && signal.request === undefined && signal.agentRequestId === undefined && calls.length === 1 && calls[0] !== LOST) {
        out.push(withPreview(signal, calls[0]!, sessionCwd));
        continue;
      }
      out.push(signal);
    }
    if (call !== undefined) calls = calls.length >= MAX_OPEN_TOOL_CALLS ? [LOST, LOST] : [...calls, call];
    if (calls.length === 0) this.#open.delete(sessionId);
    else this.#open.set(sessionId, calls);
    return out;
  }

  /** The session ended or went: its calls are gone with its process. */
  forget(sessionId: string): void {
    this.#open.delete(sessionId);
  }
}

function withPreview(signal: Extract<AttentionSignal, { type: 'permission' }>, call: ToolCall, sessionCwd: string): AttentionSignal {
  const detail = {
    ...signal.detail,
    ...(call.tool !== undefined && { tool: call.tool }),
    ...(call.command !== undefined && { command: call.command }),
    ...(call.path !== undefined && { path: call.path }),
    cwd: call.cwd ?? sessionCwd,
  };
  return {
    ...signal,
    detail,
    ...(call.agentRequestId !== undefined && { agentRequestId: call.agentRequestId }),
    request: riskRequest(call, sessionCwd),
  };
}

/**
 * The classifier's input for a call, with paths resolved on disk (section 6.10): the classifier sees only words,
 * so a relative path that is a symlink out of the folder would look local. Anything that resolves outside the
 * session's folder, or can't be checked, gives a request the classifier ranks `unknown`.
 */
export function riskRequest(call: ToolCall, sessionCwd: string): RiskRequest {
  const unknown: RiskRequest = {};
  if (call.inexact === true || call.tool === undefined) return unknown;
  const root = real(sessionCwd);
  if (root === undefined) return unknown;
  const base = call.cwd === undefined ? root : real(call.cwd);
  if (base === undefined || !inside(base, root)) return unknown;
  // The call's own folder, inside the session's: what is inside it is inside the session's folder too.
  const request: RiskRequest = { tool: call.tool, cwd: base };
  if (call.path !== undefined) {
    const target = realTarget(path.resolve(base, call.path));
    if (target === undefined) return unknown;
    request.paths = [target];
  }
  if (call.command !== undefined) {
    const words = call.command.split(/\s+/).filter((w) => w !== '');
    if (words.length > MAX_CHECKED_WORDS) return unknown;
    for (const word of words) {
      // `--target-directory=dir`, `-C`'s value in the next word, and quotes around either.
      const value = word.replace(/^-[^=]*=/, '').replace(/^['"]|['"]$/g, '');
      if (value === '' || value.startsWith('-')) continue;
      const candidate = path.resolve(base, value);
      const resolved = real(candidate);
      if (resolved !== undefined && !inside(resolved, root)) return unknown;
    }
    request.command = call.command;
  }
  return request;
}

function real(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/** A file that may not exist yet: its parent must resolve. */
function realTarget(p: string): string | undefined {
  const whole = real(p);
  if (whole !== undefined) return whole;
  const parent = real(path.dirname(p));
  return parent === undefined ? undefined : path.join(parent, path.basename(p));
}

function inside(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
