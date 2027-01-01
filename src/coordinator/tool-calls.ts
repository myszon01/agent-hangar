/**
 * Permission previews from the agent's tool calls (docs/architecture.md, sections 6.1, 6.3 and 6.10).
 *
 * Claude Code reports every tool call before it runs (`PreToolUse`) and when it is done (`PostToolUse`), then a
 * permission prompt as a notification with only a message. The calls still open are kept here, in memory only,
 * per session, and dropped when they end, at a new prompt, at the end of the turn or when the session ends.
 *
 * A permission that follows while exactly one call is open, and every call's end so far was matched by its ID,
 * is that call's: it gets the call's tool, command or file, folder and ID (so that call's end, and only that one,
 * resolves it), and a risk from the classifier. Otherwise nothing is guessed: the item has only the notification's
 * message. An end with no ID (a payload notify couldn't read) could be any call's, so the session's calls are
 * ambiguous until every open call is accounted for or the turn ends.
 *
 * The risk check resolves paths on disk, asynchronously and bounded: only paths that are lexically inside the
 * session's folder are looked up (never a UNC, device or network path), at most MAX_LOOKUPS per call within
 * LOOKUP_DEADLINE_MS. Anything it can't settle is `unknown`.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AttentionSignal, ToolCall } from '../protocol/inbox.ts';
import type { RiskRequest } from '../protocol/risk.ts';

/** Open calls kept per session; past this the session's calls count as ambiguous until its turn ends. */
export const MAX_OPEN_TOOL_CALLS = 8;
/** Filesystem lookups per call's risk check (cached: a folder is looked up once), and the time they may take. */
export const MAX_LOOKUPS = 32;
export const LOOKUP_DEADLINE_MS = 200;
/** Words of a command checked; a longer command is `unknown`. */
const MAX_WORDS = 256;

interface SessionCalls {
  calls: ToolCall[];
  /** Ends with no ID not yet accounted for: while any is, no preview. */
  unmatchedEnds: number;
  /** Lost count (too many at once): no preview until the turn ends. */
  lost: boolean;
}

type PermissionSignal = Extract<AttentionSignal, { type: 'permission' }>;

export class ToolCalls {
  readonly #open = new Map<string, SessionCalls>();

  /**
   * Updates the session's open calls from one hook's signals and call, in order and at once. Returns the signals
   * to apply: as they are, or (when a permission gets a preview, whose risk check is asynchronous) a promise of them.
   */
  track(sessionId: string, sessionCwd: string, signals: readonly AttentionSignal[], call: ToolCall | undefined, platform: NodeJS.Platform = process.platform): AttentionSignal[] | Promise<AttentionSignal[]> {
    const s = this.#open.get(sessionId) ?? { calls: [], unmatchedEnds: 0, lost: false };
    const out: (AttentionSignal | Promise<AttentionSignal>)[] = [];
    let pending = false;
    for (const signal of signals) {
      if (signal.type === 'tool-finished') {
        if (signal.agentRequestId === undefined || !s.calls.some((c) => c.agentRequestId === signal.agentRequestId)) s.unmatchedEnds++;
        else s.calls = s.calls.filter((c) => c.agentRequestId !== signal.agentRequestId);
        if (s.calls.length === 0) s.unmatchedEnds = 0; // nothing open: everything is accounted for
      } else if (signal.type === 'prompt-submitted' || signal.type === 'turn-finished' || signal.type === 'session-started') {
        s.calls = [];
        s.unmatchedEnds = 0;
        s.lost = false;
      } else if (signal.type === 'permission' && signal.request === undefined && signal.agentRequestId === undefined && s.calls.length === 1 && s.unmatchedEnds === 0 && !s.lost) {
        out.push(withPreview(signal, s.calls[0]!, sessionCwd, platform));
        pending = true;
        continue;
      }
      out.push(signal);
    }
    if (call !== undefined) {
      if (s.calls.length >= MAX_OPEN_TOOL_CALLS) s.lost = true;
      else s.calls.push(call);
    }
    if (s.calls.length === 0 && s.unmatchedEnds === 0 && !s.lost) this.#open.delete(sessionId);
    else this.#open.set(sessionId, s);
    return pending ? Promise.all(out) : (out as AttentionSignal[]);
  }

  /** The session ended or went: its calls are gone with its process. */
  forget(sessionId: string): void {
    this.#open.delete(sessionId);
  }
}

async function withPreview(signal: PermissionSignal, call: ToolCall, sessionCwd: string, platform: NodeJS.Platform): Promise<AttentionSignal> {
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
    request: await riskRequest(call, sessionCwd, platform),
  };
}

/** A request the classifier ranks `unknown`. */
const UNKNOWN: RiskRequest = Object.freeze({});

/**
 * The classifier's input for a call, with paths resolved on disk (section 6.10): the classifier sees only words,
 * so a relative path that is a symlink out of the folder would look local. A path outside the session's folder,
 * through a symlink or not, one that can't be checked, or shell syntax this can't read, gives `unknown`.
 */
export async function riskRequest(call: ToolCall, sessionCwd: string, platform: NodeJS.Platform = process.platform): Promise<RiskRequest> {
  const tool = call.tool;
  if (call.inexact === true || tool === undefined) return UNKNOWN;
  const lookups = new Lookups(platform);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise<'late'>((resolve) => {
    timeout = setTimeout(() => resolve('late'), LOOKUP_DEADLINE_MS);
  });
  const work = (async (): Promise<RiskRequest> => {
    const root = await lookups.real(sessionCwd);
    if (root === undefined) return UNKNOWN;
    // A path may name the folder as given or by its real path (Windows short names, /var and /private/var): it
    // must be lexically inside either, then its real path inside the real one.
    lookups.roots = [...new Set([root, (platform === 'win32' ? path.win32 : path.posix).resolve(sessionCwd)])];
    let base = root;
    if (call.cwd !== undefined) {
      const inside = await lookups.inside(call.cwd, root, root);
      if (inside === undefined) return UNKNOWN;
      base = inside;
    }
    // The call's own folder, inside the session's: what is inside it is inside the session's folder too.
    const request: RiskRequest = { tool, cwd: base };
    if (call.path !== undefined) {
      const target = await lookups.inside(call.path, base, root);
      if (target === undefined) return UNKNOWN;
      request.paths = [target];
    }
    if (call.command !== undefined) {
      const operands = commandOperands(call.command);
      if (operands === undefined) return UNKNOWN;
      for (const operand of operands) {
        if ((await lookups.inside(operand, base, root)) === undefined) return UNKNOWN;
      }
      request.command = call.command;
    }
    return request;
  })();
  const result = await Promise.race([work, timer]);
  clearTimeout(timeout);
  lookups.stop();
  return result === 'late' ? UNKNOWN : result;
}

/**
 * Every word of a command that could name a path, after stripping quotes and an attached redirection or option
 * prefix (`>file`, `2>>file`, `-tdir`, `--target-directory=dir`, `of=file`), so each can be checked. Undefined for
 * shell syntax this doesn't read: substitutions (`$(`, backticks, `$`), `eval`, heredocs, globs, `~`, unbalanced
 * quotes, or more than MAX_WORDS words. `;`, `&&`, `||` and `|` separate words; every part is still checked.
 */
export function commandOperands(command: string): string[] | undefined {
  if (/[`$*?[\]{}~]|<<|\beval\b/.test(command)) return undefined;
  const words: string[] = [];
  let word = '';
  let quote: '"' | "'" | undefined;
  let quoted = false;
  const flush = () => {
    if (word !== '' || quoted) words.push(word);
    word = '';
    quoted = false;
  };
  for (const ch of command) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else if (ch === '\\' && quote === '"') return undefined;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      quoted = true;
    } else if (ch === '\\') {
      return undefined;
    } else if (/\s/.test(ch) || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') {
      flush();
    } else if (ch === '<' || ch === '>') {
      // A redirection: what follows it is a path of its own.
      flush();
    } else {
      word += ch;
    }
  }
  if (quote !== undefined) return undefined;
  flush();
  if (words.length > MAX_WORDS) return undefined;
  const operands = new Set<string>();
  for (const w of words) {
    if (w === '') continue;
    operands.add(w);
    // --opt=value, of=value: the value; -tdir, -ofile: what follows the letter.
    const eq = w.indexOf('=');
    if (eq >= 0 && eq < w.length - 1) operands.add(w.slice(eq + 1));
    if (/^-[A-Za-z]./.test(w) && !w.startsWith('--')) operands.add(w.slice(2));
  }
  return [...operands].filter((o) => o !== '' && !/^-+$/.test(o) && !/^\d+$/.test(o));
}

/** Bounded filesystem lookups for one call: at most MAX_LOOKUPS, none after stop(), never a UNC or device path. */
class Lookups {
  #left = MAX_LOOKUPS;
  #stopped = false;
  readonly #cache = new Map<string, string | undefined>();
  /** The folder as given and by its real path: a lexical check accepts either. */
  roots: string[] = [];
  readonly #p: typeof path.posix;
  readonly #platform: NodeJS.Platform;
  constructor(platform: NodeJS.Platform) {
    this.#platform = platform;
    this.#p = platform === 'win32' ? path.win32 : path.posix;
  }

  stop(): void {
    this.#stopped = true;
  }

  async real(p: string): Promise<string | undefined> {
    if (this.#cache.has(p)) return this.#cache.get(p);
    if (this.#stopped || this.#left <= 0 || isRemoteLooking(p, this.#platform)) return undefined;
    this.#left--;
    let real: string | undefined;
    try {
      real = await fsp.realpath(p);
    } catch {
      real = undefined;
    }
    this.#cache.set(p, real);
    return real;
  }

  /**
   * `value` resolved against `base`, if it is inside `root` on disk: lexically first (outside is outside, with no
   * lookup), then its nearest existing ancestor's real path. Undefined when outside or not settled.
   */
  async inside(value: string, base: string, root: string): Promise<string | undefined> {
    const p = this.#p;
    if (isRemoteLooking(value, this.#platform)) return undefined;
    const lexical = p.resolve(base, value);
    const roots = this.roots.length > 0 ? this.roots : [root];
    const lexicalRoot = roots.find((r) => within(p, lexical, r));
    if (lexicalRoot === undefined) return undefined;
    // The nearest existing ancestor, walking up towards the root; the rest is appended.
    let probe = lexical;
    const rest: string[] = [];
    for (;;) {
      const real = await this.real(probe);
      if (real !== undefined) {
        const full = rest.length === 0 ? real : p.join(real, ...rest.reverse());
        return within(p, full, root) ? full : undefined;
      }
      if (this.#stopped || this.#left <= 0 || probe === lexicalRoot) return undefined;
      const parent = p.dirname(probe);
      if (parent === probe || !within(p, parent, lexicalRoot)) return undefined;
      rest.push(p.basename(probe));
      probe = parent;
    }
  }
}

function within(p: typeof path.posix, target: string, root: string): boolean {
  const rel = p.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

/** A UNC, device or network-mount path: never looked up (it could reach another machine, or block). */
export function isRemoteLooking(value: string, platform: NodeJS.Platform): boolean {
  if (value.startsWith('\\\\') || value.startsWith('//')) return true;
  if (platform === 'win32' && (/^[\\/][\\/]/.test(value) || /^\\\\[?.]\\/.test(value))) return true;
  if (platform === 'darwin' && /^\/(net|Network|Volumes)(\/|$)/.test(value)) return true;
  if (platform !== 'win32' && /^\/(net|mnt|media|run\/user)(\/|$)/.test(value)) return true;
  return false;
}
