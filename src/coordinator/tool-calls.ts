/**
 * Permission previews from the agent's tool calls (docs/architecture.md, sections 6.1, 6.3 and 6.10).
 *
 * Claude Code reports every tool call before it runs (`PreToolUse`) and when it is done (`PostToolUse`), then a
 * permission prompt as a notification with only a message. The calls still open are kept here, in memory only,
 * per session, and dropped when they end, at a new prompt, at the end of the turn or when the session ends.
 *
 * A permission that follows while exactly one call is open, every call's end so far was matched by its ID, and the
 * prompt names that call's tool, is that call's: it gets the call's tool, command or file, folder and ID (so that call's end, and only that one,
 * resolves it), and a risk from the classifier. Otherwise nothing is guessed: the item has only the notification's
 * message. An end with no ID (a payload notify couldn't read) could be any call's, so the session's calls are
 * ambiguous until every open call is accounted for or the turn ends.
 *
 * The risk check never claims a shell command stays in the folder (the classifier rates no command
 * `writes-local`). A file tool's target is resolved on disk one component at a time, with lstat and readlink only
 * (never realpath, which would follow a link before it is checked): a symlink whose target is absolute, remote or
 * leaves the folder puts the target outside it, a missing link target counts as the target, and `..` applies
 * after the links before it. At most MAX_LOOKUPS lookups within LOOKUP_DEADLINE_MS; anything unsettled is
 * `unknown`.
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
      } else if (signal.type === 'permission' && signal.request === undefined && signal.agentRequestId === undefined && s.calls.length === 1 && s.unmatchedEnds === 0 && !s.lost && signal.forTool !== undefined && signal.forTool === s.calls[0]!.tool) {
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
    ...(call.commandChars !== undefined && { commandChars: call.commandChars }),
    ...(call.path !== undefined && { path: call.path }),
    cwd: call.cwd ?? sessionCwd,
    // Too big for notify to read: the tool is known, its command or file isn't.
    ...(call.inexact === true && call.command === undefined && call.path === undefined && { truncated: true as const }),
  };
  const request = await riskRequest(call, sessionCwd, platform);
  if (request === TOOL_CONFIG) detail.note = 'tool-config';
  return {
    ...signal,
    detail,
    ...(call.agentRequestId !== undefined && { agentRequestId: call.agentRequestId }),
    request,
  };
}

/** A request the classifier ranks `unknown`. */
const UNKNOWN: RiskRequest = Object.freeze({});
/** `unknown` because the file is tool configuration (git's, an agent's): it can make later commands run programs. */
const TOOL_CONFIG: RiskRequest = Object.freeze({});
/** Folders whose files configure git or an agent, and agent config files, at the top: a write there is `unknown`. */
const CONFIG_DIRS = new Set(['.git', '.claude', '.codex', '.opencode', '.pi', 'opencode.json', 'opencode.jsonc', '.mcp.json']);

/**
 * The classifier's input for a call (section 6.10). The call's folder and a file tool's target must resolve
 * inside the session's folder (see Walk); otherwise, or when not settled in time, `unknown`.
 */
export async function riskRequest(call: ToolCall, sessionCwd: string, platform: NodeJS.Platform = process.platform): Promise<RiskRequest> {
  const tool = call.tool;
  if (call.inexact === true || tool === undefined) return UNKNOWN;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (isRemoteLooking(sessionCwd, platform) || !p.isAbsolute(sessionCwd)) return UNKNOWN;
  const walk = new Walk(platform, p.resolve(sessionCwd));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise<'late'>((resolve) => {
    timeout = setTimeout(() => resolve('late'), LOOKUP_DEADLINE_MS);
  });
  const work = (async (): Promise<RiskRequest> => {
    let base: string[] = [];
    if (call.cwd !== undefined) {
      const inside = await walk.resolve(call.cwd, []);
      if (inside === undefined) return UNKNOWN;
      base = inside;
    }
    const request: RiskRequest = { tool, cwd: walk.root };
    if (call.path !== undefined) {
      // `..` in a file tool's path is never rated local: nobody needs it to be, and it is where walks go wrong.
      if (walk.hasDotDot(call.path)) return UNKNOWN;
      const target = await walk.resolve(call.path, base);
      if (target === undefined) return UNKNOWN;
      // Components under the session's folder: `.git` anywhere (a nested repository too), an agent's folder at the top.
      // Case folded (case-insensitive file systems), and on Windows trailing dots and spaces dropped as Windows
      // does; an 8.3 short name (`GIT~1`) or a stream (`:`) could name anything, so it is unknown there.
      if (platform === 'win32' && target.some((c) => /~\d/.test(c) || c.includes(':'))) return UNKNOWN;
      const fold = (c: string) => (platform === 'win32' ? c.replace(/[. ]+$/, '') : c).toLowerCase();
      if (target.some((c, i) => fold(c) === '.git' || (i === 0 && CONFIG_DIRS.has(fold(c))))) return TOOL_CONFIG;
      // A file with other hard links may be one of those under another name.
      if (await walk.linked(target)) return UNKNOWN;
      request.paths = [p.join(walk.root, ...target)];
    }
    if (call.command !== undefined) request.command = call.command;
    return request;
  })();
  const result = await Promise.race([work, timer]);
  clearTimeout(timeout);
  walk.stop();
  return result === 'late' ? UNKNOWN : result;
}

/** Symlinks followed in one path at most. */
const MAX_LINKS = 16;

/**
 * Resolves paths inside one folder, one component at a time: lstat each, readlink a symlink and go on from its
 * target, `..` after what came before it. At most MAX_LOOKUPS lookups (cached), none after stop(). A path is
 * returned as its components under the folder, or undefined when it leaves the folder or isn't settled.
 */
class Walk {
  readonly root: string;
  readonly #p: typeof path.posix;
  readonly #platform: NodeJS.Platform;
  readonly #rootParts: string[];
  readonly #cache = new Map<string, Promise<Entry>>();
  #left = MAX_LOOKUPS;
  #stopped = false;
  constructor(platform: NodeJS.Platform, root: string) {
    this.#platform = platform;
    this.#p = platform === 'win32' ? path.win32 : path.posix;
    this.root = root;
    this.#rootParts = this.#split(root.slice(this.#p.parse(root).root.length));
  }

  stop(): void {
    this.#stopped = true;
  }

  /** The file exists with more than one hard link (or can't be checked); false for a new file. */
  async linked(parts: readonly string[]): Promise<boolean> {
    const entry = await this.#lookup(parts);
    return entry.kind === 'unsettled' || (entry.kind === 'found' && !entry.dir && entry.links > 1);
  }

  hasDotDot(value: string): boolean {
    return this.#split(value).includes('..');
  }

  #split(value: string): string[] {
    return value.split(this.#platform === 'win32' ? /[\\/]/ : '/').filter((c) => c !== '' && c !== '.');
  }

  #same(a: string, b: string): boolean {
    return this.#platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  /** `value` (absolute, or relative to `base`, components under the folder) resolved, or undefined. */
  async resolve(value: string, base: readonly string[]): Promise<string[] | undefined> {
    const p = this.#p;
    if (value === '' || value.includes('\0') || isRemoteLooking(value, this.#platform)) return undefined;
    let queue: string[];
    let current: string[];
    if (p.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
      // Absolute: its own root and leading components must name the folder exactly, with no `..` among them.
      const { root } = p.parse(value);
      if (!this.#same(root, p.parse(this.root).root)) return undefined;
      const parts = this.#split(value.slice(root.length));
      if (parts.length < this.#rootParts.length || !this.#rootParts.every((c, i) => this.#same(c, parts[i]!))) return undefined;
      queue = parts.slice(this.#rootParts.length);
      current = [];
    } else {
      queue = this.#split(value);
      current = [...base];
    }
    let links = 0;
    // The depth of the first missing component: below it nothing exists, so nothing is a link. A `..` (from a
    // link's target) that climbs back above it goes back to looking things up.
    let missingAt: number | undefined;
    while (queue.length > 0) {
      const name = queue.shift()!;
      if (name === '..') {
        if (current.length === 0) return undefined; // above the folder
        current.pop();
        if (missingAt !== undefined && current.length <= missingAt) missingAt = undefined;
        continue;
      }
      if (missingAt !== undefined) {
        current.push(name);
        continue;
      }
      const entry = await this.#lookup([...current, name]);
      if (entry.kind === 'missing') {
        missingAt = current.length;
        current.push(name);
      } else if (entry.kind === 'link') {
        const target = entry.target;
        if (++links > MAX_LINKS || isRemoteLooking(target, this.#platform)) return undefined;
        // An absolute (or drive-relative) target is treated as outside, even one that names the folder.
        if (p.isAbsolute(target) || /^[A-Za-z]:/.test(target)) return undefined;
        queue = [...this.#split(target), ...queue];
      } else if (entry.kind === 'found') {
        // A file with more path after it: no such path (Windows says ENOENT there, not ENOTDIR).
        if (!entry.dir && queue.length > 0) return undefined;
        current.push(name);
      } else return undefined;
    }
    return current;
  }

  #lookup(parts: readonly string[]): Promise<Entry> {
    const full = this.#p.join(this.root, ...parts);
    const key = this.#platform === 'win32' ? full.toLowerCase() : full;
    const cached = this.#cache.get(key);
    if (cached !== undefined) return cached;
    const entry = this.#fetch(full);
    this.#cache.set(key, entry);
    return entry;
  }

  async #fetch(full: string): Promise<Entry> {
    if (this.#stopped || this.#left <= 0) return { kind: 'unsettled' };
    this.#left--;
    try {
      const stat = await fsp.lstat(full);
      if (!stat.isSymbolicLink()) return { kind: 'found', dir: stat.isDirectory(), links: stat.nlink };
      if (this.#stopped || this.#left <= 0) return { kind: 'unsettled' };
      this.#left--;
      return { kind: 'link', target: await fsp.readlink(full) };
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unsettled' };
    }
  }
}

type Entry = { kind: 'found'; dir: boolean; links: number } | { kind: 'missing' } | { kind: 'unsettled' } | { kind: 'link'; target: string };

/** A UNC, device or network-mount path: never looked up (it could reach another machine, or block). */
export function isRemoteLooking(value: string, platform: NodeJS.Platform): boolean {
  if (value.startsWith('\\\\') || value.startsWith('//')) return true;
  if (platform === 'win32' && (/^[\\/][\\/]/.test(value) || /^\\\\[?.]\\/.test(value))) return true;
  if (platform === 'darwin' && /^\/(net|Network|Volumes)(\/|$)/.test(value)) return true;
  if (platform !== 'win32' && /^\/(net|mnt|media|run\/user)(\/|$)/.test(value)) return true;
  return false;
}
