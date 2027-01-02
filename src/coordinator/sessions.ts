/**
 * The session registry (docs/architecture.md, sections 2.2, 4.1–4.3 and 8.2): the coordinator's record of each
 * session, launch / stop / resume / remove, the group model, adoption of what the host still runs, and
 * persistence to `sessions.json` and `groups.json`.
 *
 * - Records live here; the browser gets only `projectSessionView` (no host target, conversation reference or
 *   exit signal).
 * - Every change is persisted (atomic writes, one at a time, the latest state wins) and published on SSE.
 * - Exit states: `exited` after a Stop or a clean exit, `crashed` for a non-zero exit or a signal Hangar didn't
 *   send, `lost` while the host is unreachable or after a restart until the host confirms the session.
 * - Adoption: a recorded session the host still runs is `running` again; one that ended meanwhile gets its exit
 *   recorded; one the host no longer knows is `lost` (resumable if it has a conversation reference). A session
 *   the host runs with no record is listed as unknown, never killed.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as osConstants, homedir } from 'node:os';
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LaunchRefusedError, type AgentAdapter, type AgentAdapters, type LaunchInput, type LaunchSpec, type AgentInstall } from '../agents/adapter.ts';
import { PackRefusedError } from '../packs/tarball.ts';
import type { PackStore } from '../packs/store.ts';
import type { PackChoice, PackView } from '../protocol/packs.ts';
import { CAP_STOP_FAILED_TEXT, CAP_STOP_TEXT, capReached, capResumeRefusal, capStopFailedTitle, capStopTitle, capUsed, formatUsd } from '../protocol/spend.ts';
import { readFileBounded, writeFileAtomic } from '../platform/files.ts';
import type { HangarPaths } from '../platform/paths.ts';
import { copyNotifyEntry, removeVersionRef } from '../platform/versions.ts';
import { TERMINAL_SIZE, type AgentInfo, type LaunchRequest, type SessionErrorCode, type SessionPatch } from '../protocol/api.ts';
import { GROUP_LIMIT_TEXT, GROUP_LIMITS, bucketKeyFor, checkGroupName, defaultSessionName, checkRevision, groupNameKey, groupWriteError, uniqueGroupNames, effectiveGroupId, layoutGroups, replaceGroupModel, resolveMoveTarget, sanitizeGroupModel, EMPTY_GROUP_MODEL, type GroupModel, type SidebarGroup } from '../protocol/groups.ts';
import { HOST_LIMITS, parseTailResult, type HostSessionInfo } from '../protocol/host.ts';
import { makeId } from '../protocol/ids.ts';
import { projectSessionView, type ConversationRef, type SessionRecord, type SessionView } from '../protocol/session.ts';
import { STORAGE_LIMITS, fitSessionRecords, loadGroupsFile, loadSessionsFile, serializeStoredFile, type LoadResult } from '../protocol/storage.ts';
import type { HookTokens } from './auth.ts';
import { GIT_SAFE_OPTIONS, checkGit, gitEnv, resolveGit } from './git-check.ts';
import type { GitCheck } from '../protocol/git.ts';
import type { EventLog } from './events.ts';
import type { FallbackSignal } from './fallback.ts';
import type { InboxManager } from './inbox.ts';
import type { UsageManager } from './usage.ts';
import { accountKey } from '../protocol/usage.ts';
import type { HookIngress } from '../protocol/events.ts';
import type { AttentionSignal } from '../protocol/inbox.ts';
import { ToolCalls } from './tool-calls.ts';
import { CURRENT_HOST_MAJOR, HostUnavailableError, recordRef, type ConnectedHost, type HostLink } from './hosts.ts';

/** An adapter's signal as the inbox gets it: never marked as Hangar's own. */
function withoutHangarMark(signal: AttentionSignal): AttentionSignal {
  if (!('fromHangar' in signal)) return signal;
  const rest = { ...signal };
  delete rest.fromHangar;
  return rest;
}

export class SessionError extends Error {
  override name = 'SessionError';
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type TerminalTarget =
  | { running: true; hostId: string; host: ConnectedHost }
  | { running: false; exit: { code: number | null; signal: string | null } };

/** A session the host runs that no record claims (section 4.1): shown, adoptable later, never killed. */
export interface UnknownSession {
  hostId: string;
  pid: number;
  startedAt: string;
  running: boolean;
}

export interface SessionManagerOptions {
  paths: HangarPaths;
  events: EventLog;
  hosts: HostLink;
  inbox: InboxManager;
  hookTokens: HookTokens;
  /** The coordinator's own URL for hooks (`http://127.0.0.1:<port>/`), once it listens. */
  hookUrl: () => string | undefined;
  /** A session that sends no hook this long after it starts gets a `hooks_silent` warning (section 14). */
  hookSilenceMs?: number;
  adapters: AgentAdapters;
  maxSessions: number;
  log: (line: string) => void;
  /** The environment agents inherit (the coordinator's own, by default). */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** The repository's git common dir for a canonical cwd; undefined outside a repository. */
  gitCommonDir?: (cwd: string) => Promise<string | undefined>;
  /** Account usage (section 6.13); absent in tests that don't need it. */
  usage?: UsageManager;
  /** How long a stop at the spend cap waits for the agent to exit before saying it couldn't stop it. */
  capStopWaitMs?: number;
  /** The launcher's git check (git-check.ts), replaceable in tests. */
  gitCheck?: typeof checkGit;
  /** The packs (section 9); absent in tests that don't need them, and then a launch with packs is refused. */
  packs?: PackStore;
}

/** `git rev-parse --git-common-dir`, as an argument array with a timeout; any failure means "not a repository". */
/** How much of a session's output is kept when it exits (section 7). */
export const LAST_OUTPUT_BYTES = 64 * 1024;
const LAST_OUTPUT_FILE = 'last-output.json';
/** base64 of LAST_OUTPUT_BYTES, plus the small fields around it. */
const LAST_OUTPUT_FILE_MAX_BYTES = Math.ceil((LAST_OUTPUT_BYTES * 4) / 3) + 4096;
/** The full log (Open full log): as much of the run's output as the host gives in one tail, kept at exit too. */
export const FULL_LOG_BYTES = HOST_LIMITS.maxTailBytes;
const FULL_LOG_FILE = 'full-log.json';
const FULL_LOG_FILE_MAX_BYTES = Math.ceil((FULL_LOG_BYTES * 4) / 3) + 4096;

export function gitCommonDir(cwd: string): Promise<string | undefined> {
  // git from PATH's absolute entries only (never the folder, which Windows would search first), with the git
  // check's environment (git-check.ts): no inherited GIT_*, no fetch.
  const git = resolveGit(process.env);
  if (git === undefined) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(git, [...GIT_SAFE_OPTIONS, '-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 3000, windowsHide: true, env: gitEnv(process.env) }, (error, stdout) => {
      const dir = String(stdout).trim();
      if (error !== null || dir === '') return resolve(undefined);
      try {
        resolve(realpathSync.native(dir));
      } catch {
        resolve(undefined);
      }
    });
  });
}

const OWN_NOTIFY = ((): string => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli');
  return ['notify.js', 'notify.ts'].map((name) => path.join(dir, name)).find((file) => existsSync(file)) ?? path.join(dir, 'notify.js');
})();

const SIGNAL_NAMES = new Map<number, string>(Object.entries(osConstants.signals).map(([name, n]) => [n, name]));

/**
 * On Windows only a drive-letter path (`C:\…` or `C:/…`) is accepted as a cwd, checked before any file system
 * call (L7). It is an allowlist: UNC paths (`\\server\share`, `//server`), the device and NT namespaces
 * (`\\?\`, `\\.\`, `\??\UNC\…`) and drive-relative paths (`C:foo`) are all refused, since resolving a network
 * path can contact the host (and offer it NTLM credentials) before any later check runs.
 */
export function isRefusedWindowsCwd(cwd: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(cwd);
}

/** `~` and `~/x` (or `~\\x`) are the user's home; `~other` is not expanded (it stays relative, and is refused). */
export function expandHome(cwd: string, home: string = homedir()): string {
  if (cwd === '~') return home;
  if (cwd.startsWith('~/') || cwd.startsWith('~\\')) return path.join(home, cwd.slice(2));
  return cwd;
}

function canonicalDirectory(requested: string): string {
  const cwd = expandHome(requested);
  if (isRefusedWindowsCwd(cwd)) throw new SessionError('cwd_not_found', 'on Windows the working directory must be on a drive, like C:\\work; network and device paths are not supported');
  if (!path.isAbsolute(cwd)) throw new SessionError('cwd_not_found', 'the working directory must be an absolute path');
  let real: string;
  try {
    real = realpathSync.native(cwd);
  } catch {
    throw new SessionError('cwd_not_found', `${cwd} does not exist`);
  }
  if (isRefusedWindowsCwd(real)) throw new SessionError('cwd_not_found', `${cwd} is on a network share; that is not supported as a working directory`);
  if (!statSync(real).isDirectory()) throw new SessionError('cwd_not_found', `${cwd} is not a directory`);
  return real;
}

/** A stored file that could not be restored: kept as `backup` (or left in place if that failed). */
export interface RestoreWarning {
  /** not_restored: the file was set aside. changed: it loaded, with `renamed` groups (`reason` duplicate_names). */
  code: 'not_restored' | 'changed';
  file: string;
  reason: string;
  backup?: string;
  renamed?: { from: string; to: string }[];
}

function readStored<T>(file: string, load: (raw: string) => LoadResult<T>, log: (line: string) => void, warn: (w: RestoreWarning) => void): T | undefined {
  const read = readFileBounded(file, STORAGE_LIMITS.maxFileBytes);
  if (!read.ok) {
    if (read.reason === 'missing') return undefined;
    return backUp(file, read.reason, log, warn);
  }
  const loaded = load(read.text);
  if (!loaded.ok) return backUp(file, loaded.reason, log, warn);
  if (loaded.dropped > 0) log(`${path.basename(file)}: dropped ${loaded.dropped} entr${loaded.dropped === 1 ? 'y' : 'ies'} that did not validate`);
  return loaded.value;
}

function backUp(file: string, reason: string, log: (line: string) => void, warn: (w: RestoreWarning) => void): undefined {
  const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    renameSync(file, backup);
    log(`WARNING: ${path.basename(file)} could not be loaded (${reason}); kept it as ${backup} and started empty`);
    warn({ code: 'not_restored', file, reason, backup });
  } catch {
    log(`WARNING: ${path.basename(file)} could not be loaded (${reason}) or backed up; starting empty`);
    warn({ code: 'not_restored', file, reason });
  }
  return undefined;
}

function describeLimit(over: { count: boolean; bytes: boolean }): string {
  const limits = [over.count && `${STORAGE_LIMITS.maxSessions} records`, over.bytes && `${STORAGE_LIMITS.maxSessionsWriteBytes / (1024 * 1024)} MiB`].filter(Boolean);
  return `its limit of ${limits.join(' and ')}`;
}

interface Live {
  /** Set when Stop (or Remove) asked the host to end the process, so the exit counts as `exited`. */
  stopRequested?: boolean;
  /** Resolves when the host reports the exit. */
  exited?: Promise<void>;
  onExit?: () => void;
}

/** How a session came to be running in this coordinator (section 5.4 and 6.7). */
export type RunningHow = 'spawned' | 'adopted' | 'adopted-startup-pending';

export class SessionManager {
  readonly #o: SessionManagerOptions;
  readonly #records = new Map<string, SessionRecord>();
  readonly #live = new Map<string, Live>();
  /** Tool calls still open per running session, in memory only, for permission previews (tool-calls.ts). */
  readonly #toolCalls = new ToolCalls();
  /** Per session, the hook signals still waiting for a preview's risk check, so later ones apply after them. */
  readonly #inboxChains = new Map<string, Promise<void>>();
  /** hostId → session id, for the sessions the current host runs. */
  readonly #byHostId = new Map<string, string>();
  /**
   * Exits for host IDs no record claims yet. The host can send a spawn's reply and, if the agent quits at once,
   * its exit in the same socket read; the exit is then handled before the spawn's await resumes. Kept briefly
   * and replayed once the spawn has claimed the ID.
   */
  readonly #earlyExits = new Map<string, { exitCode: number; signal: number | undefined; at: number }>();
  /** Launches between their checks and their record: they count toward the session cap. */
  #launching = 0;
  /** Sessions being resumed right now: adoption leaves them alone, and Stop, Resume and Remove refuse them. */
  readonly #resuming = new Set<string>();
  /** Told when a session runs in the host (spawned, or adopted after a restart): the terminal hub watches it. */
  readonly #runningListeners = new Set<(id: string, how: RunningHow) => void>();
  #unknown: UnknownSession[] = [];
  readonly #warnings: RestoreWarning[] = [];
  #groups: GroupModel = EMPTY_GROUP_MODEL;
  #writing: Promise<void> = Promise.resolve();
  #dirty = { sessions: false, groups: false };
  readonly #now: () => number;

  constructor(options: SessionManagerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    options.hosts.on('connected', (host) => void this.adopt(host).catch((error: unknown) => this.#o.log(`adoption failed: ${error instanceof Error ? error.message : String(error)}`)));
    options.hosts.on('disconnected', () => this.#hostLost());
  }

  get #sessionsFile(): string {
    return path.join(this.#o.paths.state, 'sessions.json');
  }

  get #groupsFile(): string {
    return path.join(this.#o.paths.state, 'groups.json');
  }

  /** Reads sessions.json and groups.json; a file that doesn't load is kept as a `.corrupt-` backup. */
  load(): void {
    const warn = (w: RestoreWarning) => this.#warnings.push(w);
    const sessions = readStored(this.#sessionsFile, loadSessionsFile, this.#o.log, warn);
    const loaded = sessions?.sessions ?? [];
    const fitted = fitSessionRecords(loaded);
    if (fitted.evicted.length > 0) {
      this.#o.log(`sessions.json held ${loaded.length} sessions; forgot the ${fitted.evicted.length} oldest ended one(s) to stay within ${describeLimit(fitted.over)}`);
    }
    for (const record of fitted.kept) this.#records.set(record.id, record);
    for (const record of fitted.evicted) void this.#dropFiles(record.id);
    const groups = readStored(this.#groupsFile, loadGroupsFile, this.#o.log, warn);
    if (groups !== undefined) {
      // Names that count as the same under today's rule get " (2)"..., saved straight away.
      const unique = uniqueGroupNames(groups.groups, groups.cleanNames);
      this.#groups = { revision: groups.revision, groups: unique.groups, collapsedBuckets: groups.collapsedBuckets };
      if (unique.renamed.length > 0) {
        this.#dirty.groups = true;
        this.#write();
        warn({ code: 'changed', file: this.#groupsFile, reason: 'duplicate_names', renamed: unique.renamed });
        this.#o.log(`groups.json: renamed ${unique.renamed.length} group(s) whose names were the same as another's`);
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Views

  #view(record: SessionRecord): SessionView {
    const adapter = this.#o.adapters.get(record.kind);
    const spendBy = adapter !== undefined ? { figure: adapter.spend.figure, agent: adapter.label } : undefined;
    const view = projectSessionView(record, this.#o.inbox.attention(record.id), effectiveGroupId(record, this.#groups), spendBy);
    // Recorded isn't always resumable (pi before its first answer): offer Resume only when the agent could.
    const canResume = adapter?.canResume;
    if (view.resumable && record.conversationRef !== undefined && canResume !== undefined && !canResume(record.conversationRef, this.#env())) view.resumable = false;
    return view;
  }

  views(): SessionView[] {
    return [...this.#records.values()].map((r) => this.#view(r));
  }

  view(id: string): SessionView {
    return this.#view(this.#record(id));
  }

  get groups(): GroupModel {
    return this.#groups;
  }

  sidebar(): SidebarGroup[] {
    return layoutGroups([...this.#records.values()], this.#groups);
  }

  /** Files that could not be restored at start, for the dashboard to report (in /api/state). */
  get warnings(): readonly RestoreWarning[] {
    return this.#warnings;
  }

  get unknownSessions(): readonly UnknownSession[] {
    return this.#unknown;
  }

  /**
   * Where a terminal viewer attaches (section 5.4): the host session of a running session, or how it ended.
   * Undefined for an unknown session.
   */
  terminalTarget(id: string): TerminalTarget | undefined {
    const record = this.#records.get(id);
    if (record === undefined) return undefined;
    const host = this.#o.hosts.current;
    if ((record.status === 'running' || record.status === 'starting') && record.hostTarget !== undefined && host !== undefined && this.#byHostId.get(record.hostTarget.hostId) === id) {
      return { running: true, hostId: record.hostTarget.hostId, host };
    }
    return { running: false, exit: { code: record.exit?.code ?? null, signal: record.exit?.signal ?? null } };
  }

  /** The record, for the coordinator's own use (hook ingress, resume): never sent to the browser. */
  record(id: string): SessionRecord | undefined {
    return this.#records.get(id);
  }

  #record(id: string): SessionRecord {
    const record = this.#records.get(id);
    if (record === undefined) throw new SessionError('unknown_session', `no session ${id}`);
    return record;
  }

  // -------------------------------------------------------------------------------------------------------
  // Lifecycle

  /** The launcher's "git clean" note for a folder (section 4.2), asked as the person types: never an error. */
  async gitCheck(requested: string): Promise<GitCheck> {
    let cwd: string;
    try {
      cwd = canonicalDirectory(requested);
    } catch (error) {
      if (error instanceof SessionError) return { state: 'no_folder', reason: error.message };
      throw error;
    }
    return (this.#o.gitCheck ?? checkGit)(cwd, { env: this.#env() });
  }

  /** The packs there are (section 9), for the launcher and the palette; a development folder is read again. */
  async packs(): Promise<PackView[]> {
    const store = this.#o.packs;
    if (store === undefined) return [];
    await (store.development ? store.reload() : store.load());
    return store.views();
  }

  /** The agents this version supports and which are installed, for the launcher. */
  async agents(): Promise<AgentInfo[]> {
    const env = this.#env();
    const list: AgentInfo[] = [];
    for (const adapter of this.#o.adapters.values()) {
      let installed = false;
      let notes: string[] = [];
      try {
        installed = (await adapter.detect(env)) !== undefined;
        notes = installed ? (adapter.notes?.(env) ?? []).slice(0, 4) : [];
      } catch (error) {
        this.#o.log(`could not check for ${adapter.kind}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const takes = adapter.packs(env);
      const packs = 'none' in takes ? { supported: false as const, reason: takes.none } : { supported: true as const };
      list.push({ kind: adapter.kind, label: adapter.label, installed, model: { ...adapter.model }, notes, noResumeReason: adapter.noResumeReason, spend: { ...adapter.spend }, packs });
    }
    return list;
  }

  async launch(request: LaunchRequest): Promise<SessionView> {
    if (request.model !== undefined && this.#o.adapters.get(request.kind)?.model.supported === false) {
      throw new SessionError('launch_refused', `${request.kind} takes no model from Hangar`);
    }
    const adapter = this.#o.adapters.get(request.kind);
    if (adapter === undefined) throw new SessionError('agent_not_found', `${request.kind} support is not available in this version yet`);
    // Only from a figure the agent itself reports (6.12); the reason is the adapter's own sentence.
    if (request.spendCapMicroUsd !== undefined && !adapter.spend.cap) throw new SessionError('launch_refused', `${adapter.label} takes no spend cap: ${adapter.spend.source}`);
    if (request.packs !== undefined) {
      const takes = adapter.packs(this.#env());
      if ('none' in takes) throw new SessionError('launch_refused', takes.none);
      if (this.#o.packs === undefined) throw new SessionError('launch_refused', 'this Hangar has no packs');
    }
    // Counted and reserved synchronously, before the first await, so concurrent launches can't pass the cap.
    const running = [...this.#records.values()].filter((r) => r.status === 'running' || r.status === 'starting').length + this.#launching;
    if (running >= this.#o.maxSessions) throw new SessionError('too_many_sessions', `at most ${this.#o.maxSessions} sessions can run at once`);
    this.#launching++;
    try {
      return await this.#launch(request);
    } finally {
      this.#launching--;
    }
  }

  async #launch(request: LaunchRequest): Promise<SessionView> {
    const cwd = canonicalDirectory(request.cwd);
    const bucketKey = bucketKeyFor({ cwd, gitCommonDir: (await (this.#o.gitCommonDir ?? gitCommonDir)(cwd)) ?? null, platform: process.platform });
    const record: SessionRecord = {
      id: makeId('session', this.#now(), randomBytes(10)),
      name: request.name ?? defaultSessionName(cwd, request.kind),
      kind: request.kind,
      cwd,
      bucketKey,
      ...(request.model !== undefined && { model: request.model }),
      ...(request.spendCapMicroUsd !== undefined && { spendCap: { microUsd: request.spendCapMicroUsd, basisMicroUsd: 0 } }),
      ...(request.packs !== undefined && { packs: await this.#resolvePacks(request.packs) }),
      status: 'starting',
      createdAt: new Date(this.#now()).toISOString(),
    };
    if (request.groupId !== undefined) {
      const target = resolveMoveTarget(record, request.groupId, this.#groups);
      if (!target.ok) throw new SessionError('unknown_group', 'no such group, or it is another repository\'s bucket');
      if (target.groupId !== undefined) record.groupId = target.groupId;
    }
    // A new group from the launcher is checked now and made only once the session has started: a launch that
    // fails leaves no empty group behind.
    if (request.newGroup !== undefined) this.#newGroupCheck(request.newGroup);
    try {
      await this.#spawn(record, undefined, request.cols, request.rows);
    } catch (error) {
      rmSync(path.join(this.#o.paths.state, 'sessions', record.id), { recursive: true, force: true });
      this.#o.hookTokens.revoke(record.id);
      this.#toolCalls.forget(record.id);
      throw error;
    }
    if (request.newGroup !== undefined) {
      const groupId = this.#groupForLaunch(request.newGroup);
      if (groupId !== undefined) record.groupId = groupId;
    }
    this.#records.set(record.id, record);
    this.#persistSessions();
    this.#o.events.publish('session.created', { session: this.#view(record) });
    return this.#view(record);
  }

  /** The chosen packs with the packs they require, requirements first, as data; refused when one can't be used. */
  async #resolvePacks(chosen: string[]): Promise<PackChoice[]> {
    const store = this.#o.packs!;
    await store.load();
    const resolved = store.choices(chosen);
    if (!resolved.ok) throw new SessionError('launch_refused', resolved.error);
    return resolved.choices;
  }

  /** Renders the session's packs into its folder for this run (section 9); a pack gone since is an error. */
  async #applyPacks(record: SessionRecord, adapter: AgentAdapter, install: AgentInstall, sessionDir: string): Promise<LaunchInput['packs']> {
    if (record.packs === undefined || record.packs.length === 0) return undefined;
    const takes = adapter.packs(this.#env());
    if ('none' in takes) throw new SessionError('launch_refused', takes.none);
    const store = this.#o.packs;
    if (store === undefined) throw new SessionError('launch_refused', 'this Hangar has no packs');
    await store.load();
    const chosen = record.packs.map((p) => p.name);
    try {
      // By name, as Hangar has each pack now (a new pin after an upgrade, an edited development folder); the
      // record then says what this run got.
      const applied = store.apply(chosen, takes.layout, sessionDir);
      // The agent's own view of the person's config decides (OpenCode merges same-named items; section 9).
      const conflict = await adapter.packNameConflict?.(applied.names, { cwd: record.cwd, env: this.#env(), install });
      if (conflict !== undefined) throw new PackRefusedError(conflict);
      record.packs = applied.choices;
      store.noteLaunch(chosen, undefined);
      return { folders: applied.folders, ...(applied.instructionsFile !== undefined && { instructionsFile: applied.instructionsFile }) };
    } catch (error) {
      if (error instanceof PackRefusedError) {
        // The packs' cards say it too, not only the launcher (section 9).
        store.noteLaunch(chosen, error.message);
        throw new SessionError('launch_refused', `the session's packs can't be applied: ${error.message}`);
      }
      throw error;
    }
  }

  /** Starts the agent for `record` (new, or resumed) in the current host; throws without changing anything. */
  async #spawn(record: SessionRecord, resume: ConversationRef | undefined, cols: number = TERMINAL_SIZE.defaultCols, rows: number = TERMINAL_SIZE.defaultRows): Promise<void> {
    const adapter = this.#o.adapters.get(record.kind);
    if (adapter === undefined) throw new SessionError('agent_not_found', `${record.kind} support is not available in this version yet`);
    const install = await adapter.detect(this.#env());
    if (install === undefined) throw new SessionError('agent_not_found', `${record.kind} was not found on PATH`);
    let host: ConnectedHost;
    try {
      host = await this.#o.hosts.ensure();
    } catch (error) {
      throw new SessionError('host_unavailable', error instanceof HostUnavailableError ? error.message : 'the session host is not available');
    }
    const sessionDir = path.join(this.#o.paths.state, 'sessions', record.id);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const packs = await this.#applyPacks(record, adapter, install, sessionDir);
    let spec: LaunchSpec;
    try {
      spec = adapter.buildLaunch({ install, sessionId: record.id, cwd: record.cwd, sessionDir, notifyCommand: this.#notifyCommand(host.info.versionId), ...(resume !== undefined && { resume }), ...(record.model !== undefined && { model: record.model }), ...(packs !== undefined && { packs }), env: this.#env() });
    } catch (error) {
      if (error instanceof LaunchRefusedError) throw new SessionError(resume !== undefined ? 'not_resumable' : 'launch_refused', error.message);
      throw error;
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.#env())) if (value !== undefined && !key.startsWith('AGENT_HANGAR_')) env[key] = value;
    Object.assign(env, spec.env, { AGENT_HANGAR_SESSION_ID: record.id });
    // Each spawn gets its own hook token; the previous spawn's stops working.
    const hookUrl = this.#o.hookUrl();
    // AGENT_HANGAR_DISCOVERY lets the hook follow a coordinator that came back on another port (section 6.2).
    if (hookUrl !== undefined) {
      Object.assign(env, {
        AGENT_HANGAR_URL: hookUrl,
        AGENT_HANGAR_DISCOVERY: path.join(this.#o.paths.state, 'coordinator.json'),
        AGENT_HANGAR_HOOK_TOKEN: this.#o.hookTokens.issue(record.id),
      });
    }
    // Before the spawn: the new agent's first hook may arrive before the host answers.
    this.#o.inbox.restarted(record.id);
    delete record.hooksSilent;
    record.startupQueriesPending = true;
    // A new run of the agent reports its spend from zero again. An estimate (Claude Code's) is this run's alone:
    // it starts again at /clear too, so there is nothing to add up (section 6.12).
    if (record.spend !== undefined) {
      if (adapter.spend.figure === 'estimate') delete record.spend;
      else record.spend = { microUsd: record.spend.microUsd, earlierRunsMicroUsd: record.spend.microUsd };
    }
    // The account this run uses (section 6.13), from the environment it gets; it has a card from now on.
    const signIn = adapter.account?.(this.#env()) ?? { configDir: '', defaultDir: true, provider: { kind: 'plan' as const } };
    record.account = { key: accountKey(record.kind, signIn.configDir, signIn.provider), agent: record.kind, ...signIn };
    if (adapter.version !== undefined) {
      // Off the launch path and the event loop: it may run the agent's --version (at most 2 s, group-killed).
      // On this record itself: a new session's record is registered only after the spawn, so looking it up here
      // found nothing and the version was never kept (client A, 8c).
      void adapter.version(install, this.#env()).then((version) => {
        if (version === undefined || record.agentVersion === version) return;
        record.agentVersion = version;
        if (this.#records.get(record.id) === record) this.#persistSessions();
      }, () => {});
    }
    let info: HostSessionInfo;
    try {
      info = await host.client.spawn({ argv: spec.argv, cwd: record.cwd, env, cols, rows });
    } catch (error) {
      throw new SessionError('spawn_failed', `the agent could not be started: ${error instanceof Error ? error.message : String(error)}`);
    }
    record.hostTarget = { backend: 'pty', hostId: info.hostId, hostMajor: CURRENT_HOST_MAJOR };
    record.status = 'running';
    this.#o.usage?.register(record.account);
    // An agent with no start hook (Codex) is Idle once started: its silence until the first turn is expected.
    if (adapter.startHook === false) this.#o.inbox.apply(record.id, [{ type: 'session-started' }]);
    this.#watchHooks(record.id, info.hostId);
    delete record.exit;
    this.#byHostId.set(info.hostId, record.id);
    this.#track(record.id);
    // After the caller has registered the record, as for an early exit below.
    setImmediate(() => this.#announceRunning(record.id, 'spawned'));
    const early = this.#earlyExits.get(info.hostId);
    if (early !== undefined) {
      this.#earlyExits.delete(info.hostId);
      // After the caller has registered the record (its continuation runs before this).
      setImmediate(() => this.onExit(info.hostId, early.exitCode, early.signal));
    }
    // Not awaited: the caller registers the record synchronously after this returns, before any exit event.
    void recordRef(this.#o.paths, host.info.versionId, `session:${record.id}`, this.#o.log);
  }

  /**
   * `notify` from the copy the host runs, so the hooks of this session keep working through an upgrade or a
   * cache clean (section 6.2); this coordinator's own script when the host runs no installed copy.
   */
  #notifyCommand(versionId: string): string[] {
    return [process.execPath, copyNotifyEntry(this.#o.paths, versionId) ?? OWN_NOTIFY];
  }

  /** Hook liveness: a session with no hook soon after it starts may have broken hooks (it stays `unknown`). */
  #watchHooks(id: string, hostId: string): void {
    const timer = setTimeout(() => {
      const record = this.#records.get(id);
      if (record?.status !== 'running' || record.hostTarget?.hostId !== hostId || this.#o.inbox.hasLifecycle(id)) return;
      if (this.#o.adapters.get(record.kind)?.startHook === false) return;
      this.#o.log(`session ${id} sent no hook within ${Math.round(this.#silenceMs / 1000)} s; its hooks may be broken, so its status is unknown`);
      record.hooksSilent = true;
      this.#persistSessions();
      this.#o.events.publish('warning', { code: 'hooks_silent', sessionId: id });
      this.#o.events.publish('session.updated', { session: this.#view(record) });
    }, this.#silenceMs);
    timer.unref();
  }

  get #silenceMs(): number {
    return this.#o.hookSilenceMs ?? 30_000;
  }

  /**
   * A hook event (section 5.5), already validated as an ingress body. Returns false, changing nothing, unless
   * the token is this session's and the agent matches; the caller answers 401 either way, so an unknown session
   * and a wrong token look the same.
   */
  hook(id: string, token: string, ingress: HookIngress): boolean {
    if (!this.#o.hookTokens.check(id, token)) return false;
    const record = this.#records.get(id);
    if (record === undefined || record.kind !== ingress.agent) return false;
    // Only a live agent reports. After an exit the token is revoked too; this covers a hook still in flight.
    if (record.status !== 'running' && record.status !== 'starting') return false;
    if (record.hooksSilent === true) {
      delete record.hooksSilent;
      this.#persistSessions();
      this.#o.events.publish('session.updated', { session: this.#view(record) });
    }
    const adapter = this.#o.adapters.get(record.kind);
    const result = adapter?.parseHook?.(ingress.event, ingress.payload);
    if (result === undefined) return true;
    if (result.conversation !== undefined) this.setConversationRef(id, result.conversation);
    // An agent whose figure is `none` (Codex) is never shown in dollars, whatever a payload says.
    if (result.spendUsd !== undefined && adapter?.spend.figure === 'estimate') {
      // An estimate is shown as it is now: it goes down at /clear, and no cap counts it.
      const now = Math.round(result.spendUsd * 1e6);
      if (now !== record.spend?.microUsd) {
        record.spend = { microUsd: now, earlierRunsMicroUsd: 0 };
        this.#persistSessions();
        this.#o.events.publish('session.updated', { session: this.#view(record) });
      }
    } else if (result.spendUsd !== undefined && adapter?.spend.figure !== 'none') {
      // The agent reports this run's spend, cumulative; earlier runs of the session (before a resume) are added
      // (6.12). A run's spend never goes down: a lower report (forged, or out of order) is ignored.
      // In integer micro-dollars, so sums and the step-8 cap comparison don't drift.
      const earlier = record.spend?.earlierRunsMicroUsd ?? 0;
      const spent = earlier + Math.round(result.spendUsd * 1e6);
      if (spent > (record.spend?.microUsd ?? 0)) {
        record.spend = { microUsd: spent, earlierRunsMicroUsd: earlier };
        this.#persistSessions();
        this.#o.events.publish('session.updated', { session: this.#view(record) });
      }
    }
    if (result.usage !== undefined && record.account !== undefined) this.#o.usage?.report(record.account, result.usage, id);
    this.#readUsage(record, adapter);
    // Only Hangar's own items are marked as Hangar's: an adapter's signal never carries the mark.
    // A usage warning is Hangar's alone (section 6.13): one from an adapter is dropped.
    const signals = result.signals.filter((signal) => signal.type !== 'usage-warning').map(withoutHangarMark);
    // A permission right after the one tool call still open is that call's: its preview (section 6.3). Its risk
    // check is asynchronous, so the session's signals are applied in order behind it.
    this.#applyInOrder(id, this.#toolCalls.track(id, record.cwd, signals, result.toolCall));
    this.#checkCap(record, adapter);
    return true;
  }

  /** Applies a session's hook signals in the order their hooks came, waiting for any preview's risk check. */
  #applyInOrder(id: string, signals: AttentionSignal[] | Promise<AttentionSignal[]>): void {
    const before = this.#inboxChains.get(id);
    if (before === undefined && Array.isArray(signals)) {
      this.#o.inbox.apply(id, signals);
      return;
    }
    const next = (before ?? Promise.resolve())
      .then(() => signals)
      .then((ready) => {
        // A session removed meanwhile keeps no items.
        if (this.#records.has(id)) this.#o.inbox.apply(id, ready);
      })
      .catch((error: unknown) => this.#o.log(`could not apply a hook for ${id}: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        if (this.#inboxChains.get(id) === next) this.#inboxChains.delete(id);
      });
    this.#inboxChains.set(id, next);
  }

  /**
   * Account usage from the agent's own files after a hook (Codex plan limits): only when the person turned it on,
   * for an account with a plan, once the conversation is known. Bounded reads; nothing but the numbers is kept.
   */
  #readUsage(record: SessionRecord, adapter: AgentAdapter | undefined): void {
    const usage = this.#o.usage;
    if (usage === undefined || adapter?.readUsage === undefined || record.account === undefined || record.conversationRef === undefined) return;
    if (!usage.prefs.codexPlanLimits || record.account.provider.kind !== 'plan') return;
    const report = adapter.readUsage({ env: this.#env(), conversation: record.conversationRef, version: record.agentVersion, now: Date.now() });
    if (report === 'untested') usage.report(record.account, { windows: [], untestedVersion: record.agentVersion ?? 'unknown' }, record.id);
    else if (report !== undefined) usage.report(record.account, report, record.id);
  }

  /**
   * At the cap (checked when spend arrives, at the end of a turn, so it may overshoot by one turn): the session
   * is stopped, resumable. Once its exit is confirmed, its review item says why ("Stopped at its spend cap").
   * A stop that fails, or an agent that doesn't exit in time, raises an error item saying so instead, and the
   * cap is checked again at the next report, so it keeps being enforced.
   */
  #checkCap(record: SessionRecord, adapter: AgentAdapter | undefined): void {
    const cap = record.spendCap;
    if (cap === undefined || cap.reached === true || adapter?.spend.cap !== true) return;
    if (record.status !== 'running' || !capReached(cap, record.spend?.microUsd ?? 0)) return;
    const id = record.id;
    const spent = record.spend?.microUsd ?? 0;
    // Marked at once, so a second report while it stops doesn't stop it twice.
    record.spendCap = { ...cap, reached: true };
    this.#persistSessions();
    this.#o.events.publish('session.updated', { session: this.#view(record) });
    void (async () => {
      try {
        await this.stop(id);
        if (!(await this.#waitForExit(id, this.#o.capStopWaitMs ?? 15_000))) throw new Error('the agent did not exit in time');
        this.#o.log(`session ${id}: stopped at its spend cap of ${formatUsd(cap.microUsd)}`);
        // A finished turn's item, with the reason: it replaces the turn's own, and a Resume accepts it.
        this.#o.inbox.apply(id, [{ type: 'turn-finished', title: capStopTitle(cap, spent, adapter.label), text: CAP_STOP_TEXT, fromHangar: true }]);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.#o.log(`session ${id}: could not stop it at its spend cap: ${reason}`);
        const current = this.#records.get(id);
        if (current?.spendCap !== undefined && current.status === 'running') {
          // Still running: not reached as far as the cap goes, so the next report tries again.
          current.spendCap = { microUsd: current.spendCap.microUsd, basisMicroUsd: current.spendCap.basisMicroUsd };
          this.#persistSessions();
          this.#o.events.publish('session.updated', { session: this.#view(current) });
        }
        if (current !== undefined) this.#o.inbox.apply(id, [{ type: 'error', title: capStopFailedTitle(cap, spent, adapter.label, reason), text: CAP_STOP_FAILED_TEXT, fromHangar: true }]);
      }
    })();
  }

  /** Selecting a session (or Done) accepts its Ready-for-review item. */
  acknowledge(id: string): void {
    this.#record(id);
    this.#o.inbox.acknowledge(id);
  }

  #track(id: string): Live {
    const live: Live = {};
    live.exited = new Promise<void>((resolve) => (live.onExit = resolve));
    this.#live.set(id, live);
    return live;
  }

  #env(): NodeJS.ProcessEnv {
    return this.#o.env ?? process.env;
  }

  /** Asks the host to end the agent; the exit event finishes it. Resolves once the host has the request. */
  async stop(id: string): Promise<SessionView> {
    const record = this.#record(id);
    if (this.#resuming.has(id)) throw new SessionError('not_running', 'the session is still starting; try again in a moment');
    if (record.status !== 'running' || record.hostTarget === undefined) throw new SessionError('not_running', 'the session is not running');
    const host = this.#o.hosts.current;
    if (host === undefined) throw new SessionError('host_unavailable', 'the session host is not reachable');
    const live = this.#live.get(id) ?? this.#track(id);
    live.stopRequested = true;
    try {
      await host.client.kill(record.hostTarget.hostId);
    } catch (error) {
      live.stopRequested = false;
      throw new SessionError('not_running', `the session could not be stopped: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.#view(record);
  }

  /** Waits until a stopping session has exited (for Close & remove); resolves at once if it isn't running. */
  async #waitForExit(id: string, ms: number): Promise<boolean> {
    const live = this.#live.get(id);
    if (live?.exited === undefined) return true;
    let timer: NodeJS.Timeout | undefined;
    const ok = await Promise.race([live.exited.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms)))]);
    clearTimeout(timer);
    return ok;
  }

  /**
   * Spawns the agent again on its conversation reference: same session ID, new host target. A session at its spend
   * cap stays capped (maintainer decision 2027-01-01): it resumes only once the cap is above the spend counted
   * against it, which `spendCapMicroUsd` (a raised cap) can do here. Resuming never moves the cap's basis.
   */
  async resume(id: string, options: { spendCapMicroUsd?: number } = {}): Promise<SessionView> {
    const record = this.#record(id);
    if (this.#resuming.has(id) || record.status === 'running' || record.status === 'starting') throw new SessionError('not_resumable', 'the session is still running');
    if (record.conversationRef === undefined) throw new SessionError('not_resumable', 'the agent never reported a conversation to resume');
    const cap = record.spendCap;
    const spent = record.spend?.microUsd ?? 0;
    if (options.spendCapMicroUsd !== undefined) {
      if (cap === undefined) throw new SessionError('launch_refused', 'this session has no spend cap to raise');
      if (options.spendCapMicroUsd <= capUsed(cap, spent)) throw new SessionError('not_resumable', capResumeRefusal(cap, spent));
    }
    const next = cap === undefined ? undefined : { microUsd: options.spendCapMicroUsd ?? cap.microUsd, basisMicroUsd: cap.basisMicroUsd };
    if (next !== undefined && capReached(next, spent)) throw new SessionError('not_resumable', capResumeRefusal(cap!, spent));
    const before = record.spendCap;
    if (next !== undefined) record.spendCap = next;
    try {
      return await this.#runAgain(record, record.conversationRef);
    } catch (error) {
      if (before !== undefined) record.spendCap = before;
      throw error;
    }
  }

  /**
   * Restart fresh (section 4.3): the same agent in the same folder, as the same session, with a new conversation.
   * Only an ended session: a separate, explicit action, never what Resume does.
   */
  async restartFresh(id: string): Promise<SessionView> {
    const record = this.#record(id);
    if (this.#resuming.has(id) || record.status === 'running' || record.status === 'starting') throw new SessionError('still_running', 'the session is still running; stop it first');
    // A new run with a fresh basis: the cap counts from the spend so far, i.e. this run starts from $0.
    const before = record.spendCap;
    if (before !== undefined) record.spendCap = { microUsd: before.microUsd, basisMicroUsd: record.spend?.microUsd ?? 0 };
    try {
      return await this.#runAgain(record, undefined);
    } catch (error) {
      if (before !== undefined) record.spendCap = before;
      throw error;
    }
  }

  async #runAgain(record: SessionRecord, ref: ConversationRef | undefined): Promise<SessionView> {
    const id = record.id;
    // Claimed synchronously, before the first await, so a second Resume is refused instead of starting the agent
    // twice on one conversation. The old host session's mapping goes now: its late exit must not end this one.
    this.#resuming.add(id);
    const before = { status: record.status, hostTarget: record.hostTarget };
    if (record.hostTarget !== undefined) this.#byHostId.delete(record.hostTarget.hostId);
    record.status = 'starting';
    // A fresh start: the old conversation is no longer this session's (the new run reports its own, maybe before
    // the spawn returns). Kept if the start fails, so the session can still be resumed.
    const oldRef = record.conversationRef;
    if (ref === undefined) delete record.conversationRef;
    try {
      await this.#spawn(record, ref);
    } catch (error) {
      if (record.status === 'starting') record.status = before.status;
      if (oldRef !== undefined && record.conversationRef === undefined) record.conversationRef = oldRef;
      if (error instanceof SessionError) throw error;
      if (ref === undefined) throw new SessionError('spawn_failed', `the agent could not be started: ${error instanceof Error ? error.message : String(error)}`);
      throw new SessionError('not_resumable', `the conversation can't be resumed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.#resuming.delete(id);
    }
    this.#persistSessions();
    this.#o.events.publish('session.updated', { session: this.#view(record) });
    return this.#view(record);
  }

  /** Close & remove: stop if running, wait for the exit, then delete the record and the session directory. */
  async remove(id: string, waitMs = 15_000): Promise<void> {
    const record = this.#record(id);
    if (this.#resuming.has(id)) throw new SessionError('not_running', 'the session is still starting; try again in a moment');
    if (record.status === 'running') {
      await this.stop(id);
      if (!(await this.#waitForExit(id, waitMs))) throw new SessionError('not_running', 'the agent did not exit in time; the session is kept');
    }
    this.#records.delete(id);
    this.#live.delete(id);
    if (record.hostTarget !== undefined) this.#byHostId.delete(record.hostTarget.hostId);
    this.#o.inbox.removeSession(id);
    this.#o.hookTokens.revoke(id);
    this.#toolCalls.forget(id);
    await this.#dropFiles(id);
    this.#persistSessions();
    this.#o.events.publish('session.removed', { id });
  }

  /** Deletes a forgotten session's directory and releases its copy reference. */
  async #dropFiles(id: string): Promise<void> {
    rmSync(path.join(this.#o.paths.state, 'sessions', id), { recursive: true, force: true });
    try {
      await removeVersionRef(this.#o.paths, `session:${id}`);
    } catch (error) {
      this.#o.log(`could not release the copy reference of ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  patch(id: string, patch: SessionPatch): SessionView {
    const record = this.#record(id);
    if (patch.groupId !== undefined) {
      const target = resolveMoveTarget(record, patch.groupId, this.#groups);
      if (!target.ok) throw new SessionError('unknown_group', 'no such group, or it is another repository\'s bucket');
      if (target.groupId === undefined) delete record.groupId;
      else record.groupId = target.groupId;
    }
    if (patch.name !== undefined) record.name = patch.name;
    if (patch.colour === null) delete record.colour;
    else if (patch.colour !== undefined) record.colour = patch.colour;
    if (patch.hidden === true) record.hidden = true;
    else if (patch.hidden === false) delete record.hidden;
    this.#persistSessions();
    this.#o.events.publish('session.updated', { session: this.#view(record) });
    return this.#view(record);
  }

  /** Records the agent's conversation handle (hook ingress, step 5), which makes the session resumable. */
  setConversationRef(id: string, ref: ConversationRef): void {
    const record = this.#record(id);
    if (record.kind !== ref.kind) return;
    record.conversationRef = { kind: ref.kind, value: ref.value };
    this.#persistSessions();
    this.#o.events.publish('session.updated', { session: this.#view(record) });
  }

  #newGroupCheck(name: string): void {
    if (this.#groups.groups.length >= GROUP_LIMITS.maxGroups) throw new SessionError('invalid_group', GROUP_LIMIT_TEXT);
    const check = checkGroupName(name, this.#groups.groups);
    if (!check.ok) throw new SessionError('invalid_group', check.error);
  }

  /**
   * The launcher's new group, made after the spawn. If one by that name was made meanwhile (another window), the
   * session goes into that one; if the groups filled up meanwhile, into its automatic bucket.
   */
  #groupForLaunch(name: string): string | undefined {
    const check = checkGroupName(name, this.#groups.groups);
    if (!check.ok) {
      const key = groupNameKey(name);
      return this.#groups.groups.find((g) => groupNameKey(g.name) === key)?.id;
    }
    if (this.#groups.groups.length >= GROUP_LIMITS.maxGroups) return undefined;
    const id = makeId('group', this.#now(), randomBytes(10));
    this.#groups = replaceGroupModel(this.#groups, { ...this.#groups, groups: [...this.#groups.groups, { id, name: check.name }] });
    this.#dirty.groups = true;
    this.#write();
    this.#o.events.publish('groups.changed', { groups: this.#groups });
    return id;
  }

  putGroups(ifMatch: string | undefined, body: unknown): GroupModel {
    const check = checkRevision(this.#groups, ifMatch);
    if (!check.ok) throw new SessionError(check.error, check.error === 'missing_revision' ? 'If-Match with the current revision is required' : `the groups changed (revision ${check.current}); reload them`);
    // The name rules are the coordinator's too (a tab's own check is only a convenience): a 422 says which.
    const invalid = groupWriteError(this.#groups, body);
    if (invalid !== undefined) throw new SessionError('invalid_group', invalid);
    this.#groups = replaceGroupModel(this.#groups, sanitizeGroupModel(body));
    this.#dirty.groups = true;
    this.#write();
    this.#o.events.publish('groups.changed', { groups: this.#groups });
    return this.#groups;
  }

  // -------------------------------------------------------------------------------------------------------
  // Host events and adoption

  /** Called for each `exit` event of the current host. */
  onExit(hostId: string, exitCode: number, signal: number | undefined): void {
    const id = this.#byHostId.get(hostId);
    if (id === undefined) {
      this.#unknown = this.#unknown.map((u) => (u.hostId === hostId ? { ...u, running: false } : u));
      const now = this.#now();
      for (const [key, e] of this.#earlyExits) if (now - e.at > 60_000 || this.#earlyExits.size >= 256) this.#earlyExits.delete(key);
      this.#earlyExits.set(hostId, { exitCode, signal, at: now });
      return;
    }
    const record = this.#records.get(id);
    if (record === undefined) return;
    this.#recordExit(record, exitCode, signal, this.#live.get(id)?.stopRequested === true);
    this.#forget(hostId, this.#o.hosts.current, id);
  }

  #recordExit(record: SessionRecord, exitCode: number, signal: number | undefined, stopRequested: boolean): void {
    const signalName = signal !== undefined && signal !== 0 ? SIGNAL_NAMES.get(signal) : undefined;
    record.status = stopRequested || (exitCode === 0 && signalName === undefined) ? 'exited' : 'crashed';
    record.exit = { code: exitCode, ...(signalName !== undefined && { signal: signalName }), ...(stopRequested && { stoppedByHangar: true as const }) };
    this.#o.hookTokens.revoke(record.id);
    this.#toolCalls.forget(record.id);
    delete record.hooksSilent;
    const live = this.#live.get(record.id);
    this.#live.delete(record.id);
    live?.onExit?.();
    this.#persistSessions();
    this.#o.events.publish('session.exited', { session: this.#view(record) });
  }

  /**
   * The host has the exit recorded once sessions.json does; then it can drop its own record. First the session's
   * last output is kept (`last-output.json` in its folder), so an ended session still shows it after a reload or
   * a coordinator restart (section 7).
   */
  #forget(hostId: string, host: ConnectedHost | undefined = this.#o.hosts.current, sessionId?: string): void {
    void this.#writing
      .then(() => (sessionId !== undefined && host !== undefined ? this.#keepLastOutput(sessionId, hostId, host) : undefined))
      .then(() => host?.client.forget(hostId))
      .catch(() => {});
  }

  async #keepLastOutput(sessionId: string, hostId: string, host: ConnectedHost): Promise<void> {
    try {
      const tail = await host.client.tail(hostId, LAST_OUTPUT_BYTES);
      if (tail === undefined || !this.#records.has(sessionId)) return;
      const dir = path.join(this.#o.paths.state, 'sessions', sessionId);
      await writeFileAtomic(path.join(dir, LAST_OUTPUT_FILE), `${JSON.stringify({ schemaVersion: 1, hostId, ...tail })}\n`, { ensureDir: true });
      // The full log: more of the same run, read as plain text (Open full log), not replayed in a terminal.
      const log = await host.client.tail(hostId, FULL_LOG_BYTES);
      if (log === undefined || !this.#records.has(sessionId)) return;
      await writeFileAtomic(path.join(dir, FULL_LOG_FILE), `${JSON.stringify({ schemaVersion: 1, hostId, ...log })}\n`, { ensureDir: true });
    } catch (error) {
      this.#o.log(`could not keep the last output of session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The output kept when the session's last run ended (bounded and validated: it is read back from disk). */
  lastOutput(id: string): { startOffset: number; endOffset: number; data: Uint8Array; preamble?: string } | undefined {
    return this.#keptTail(id, LAST_OUTPUT_FILE, LAST_OUTPUT_FILE_MAX_BYTES);
  }

  /** An ended session's full log (the last FULL_LOG_BYTES of its last run's output), as kept at exit. */
  fullLog(id: string): { startOffset: number; endOffset: number; data: Uint8Array } | undefined {
    this.#record(id);
    const kept = this.#keptTail(id, FULL_LOG_FILE, FULL_LOG_FILE_MAX_BYTES);
    return kept === undefined ? undefined : { startOffset: kept.startOffset, endOffset: kept.endOffset, data: kept.data };
  }

  #keptTail(id: string, file: string, maxBytes: number): { startOffset: number; endOffset: number; data: Uint8Array; preamble?: string } | undefined {
    const record = this.#records.get(id);
    if (record === undefined || record.status === 'running' || record.status === 'starting') return undefined;
    const read = readFileBounded(path.join(this.#o.paths.state, 'sessions', id, file), maxBytes);
    if (!read.ok) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(read.text);
    } catch {
      return undefined;
    }
    // Only the output of this record's last run: an older file (before a resume) doesn't count.
    if (typeof raw !== 'object' || raw === null || (raw as { hostId?: unknown }).hostId !== record.hostTarget?.hostId) return undefined;
    const tail = parseTailResult(raw);
    if (tail === undefined) return undefined;
    return { startOffset: tail.startOffset, endOffset: tail.endOffset, data: Buffer.from(tail.data, 'base64'), ...(tail.preamble !== undefined && { preamble: tail.preamble }) };
  }

  #hostLost(): void {
    for (const record of this.#records.values()) {
      if (record.status !== 'running' && record.status !== 'starting') continue;
      record.status = 'lost';
      this.#o.events.publish('session.updated', { session: this.#view(record) });
    }
    this.#persistSessions();
  }

  /**
   * Matches what the host runs to the records (section 4.1). It reconciles a snapshot taken before asking the
   * host: a session launched or resumed while the list is on its way is newer than that list, so it is left
   * alone (and is not counted as unknown).
   */
  async adopt(host: ConnectedHost): Promise<void> {
    host.client.on('exit', ({ hostId, exitCode, signal }) => this.onExit(hostId, exitCode, signal));
    const snapshot = [...this.#records.values()]
      .filter((r) => !this.#resuming.has(r.id))
      .map((record) => ({ record, target: record.hostTarget, exit: record.exit }));
    const listed = await host.client.list();
    const byHostId = new Map(listed.map((s) => [s.hostId, s]));
    const claimed = new Set<string>();
    const referenced: string[] = [];
    for (const { record, target, exit } of snapshot) {
      // Removed, resumed or relaunched since the snapshot: what the list says about it is out of date.
      if (this.#records.get(record.id) !== record || record.hostTarget !== target || this.#resuming.has(record.id)) continue;
      // Its exit was recorded while the list was on its way (it can arrive in the same socket read as the
      // reply, and is handled first): the list's "running" is older than that.
      if (record.exit !== exit && target !== undefined) {
        claimed.add(target.hostId);
        continue;
      }
      if (target === undefined || target.hostMajor !== CURRENT_HOST_MAJOR) continue;
      const info = byHostId.get(target.hostId);
      if (info === undefined) {
        if (record.status === 'running' || record.status === 'starting' || record.status === 'lost') {
          // The host doesn't know it: it ended while nobody watched (or the host restarted).
          record.status = 'lost';
          delete record.hostTarget;
          this.#live.delete(record.id);
          this.#o.events.publish('session.updated', { session: this.#view(record) });
        }
        continue;
      }
      claimed.add(target.hostId);
      this.#byHostId.set(target.hostId, record.id);
      // An exit that came before this list's reply, for a host ID nothing had claimed yet (after a restart).
      const early = this.#earlyExits.get(target.hostId);
      if (early !== undefined) {
        this.#earlyExits.delete(target.hostId);
        if (record.status === 'running' || record.status === 'lost' || record.status === 'starting') {
          this.#recordExit(record, early.exitCode, early.signal, this.#live.get(record.id)?.stopRequested === true);
        }
        this.#forget(target.hostId, host, record.id);
        continue;
      }
      if (info.running) {
        if (record.status !== 'running') {
          record.status = 'running';
          delete record.exit;
          this.#o.events.publish('session.updated', { session: this.#view(record) });
        }
        if (!this.#live.has(record.id)) this.#track(record.id);
        referenced.push(record.id);
      } else {
        // An exit nobody recorded is recorded now; one already recorded (the coordinator stopped before telling
        // the host) only needs the host to drop its copy.
        if (record.status === 'running' || record.status === 'lost' || record.status === 'starting') {
          this.#recordExit(record, info.exitCode ?? 0, info.signal, this.#live.get(record.id)?.stopRequested === true);
        }
        this.#forget(target.hostId, host, record.id);
      }
    }
    this.#unknown = listed
      .filter((s) => !claimed.has(s.hostId) && !this.#byHostId.has(s.hostId))
      .map((s) => ({ hostId: s.hostId, pid: s.pid, startedAt: s.startedAt, running: s.running }));
    if (this.#unknown.length > 0) this.#o.log(`the session host runs ${this.#unknown.length} session(s) with no record; they are listed as unknown and left running`);
    this.#persistSessions();
    // Watched from where its output is now: what it printed before this coordinator started was handled then,
    // except startup queries nobody dealt with (the last coordinator stopped during the launch grace, 5.4).
    for (const id of referenced) this.#announceRunning(id, this.#records.get(id)?.startupQueriesPending === true ? 'adopted-startup-pending' : 'adopted');
    for (const id of referenced) await recordRef(this.#o.paths, host.info.versionId, `session:${id}`, this.#o.log);
  }

  /** The run's startup terminal queries have been dealt with (section 5.4): an adopting coordinator leaves them. */
  startupQueriesHandled(id: string): void {
    const record = this.#records.get(id);
    if (record?.startupQueriesPending !== true) return;
    delete record.startupQueriesPending;
    this.#persistSessions();
  }

  /**
   * `listener(id, how)` for every session that starts running in the host (`spawned`), and every adopted one
   * (`adopted-startup-pending` when its startup queries were dealt with by nobody).
   */
  onRunning(listener: (id: string, how: RunningHow) => void): () => void {
    this.#runningListeners.add(listener);
    return () => this.#runningListeners.delete(listener);
  }

  #announceRunning(id: string, how: RunningHow): void {
    for (const listener of this.#runningListeners) {
      try {
        listener(id, how);
      } catch (error) {
        this.#o.log(`could not watch session ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * A terminal signal from the fallback detector (6.7), for a running session: a low-confidence item in the
   * inbox, which a hook within 2 s supersedes.
   */
  fallback(id: string, signal: FallbackSignal): void {
    const record = this.#records.get(id);
    if (record?.status !== 'running') return;
    this.#o.inbox.apply(id, [signal.kind === 'bell' ? { type: 'fallback', title: 'The agent rang the terminal bell', bare: true } : { type: 'fallback', title: signal.text }]);
  }

  // -------------------------------------------------------------------------------------------------------
  // Persistence

  #persistSessions(): void {
    this.#dirty.sessions = true;
    this.#write();
  }

  /** One write at a time; each writes the latest state, so bursts coalesce. Errors are logged. */
  #write(): void {
    this.#writing = this.#writing.then(async () => {
      if (this.#dirty.sessions) {
        this.#dirty.sessions = false;
        await this.#evictOverCap();
        const sessions = [...this.#records.values()];
        await writeFileAtomic(this.#sessionsFile, serializeStoredFile({ schemaVersion: 1, sessions }), { ensureDir: true });
      }
      if (this.#dirty.groups) {
        this.#dirty.groups = false;
        await writeFileAtomic(this.#groupsFile, serializeStoredFile({ schemaVersion: 1, ...this.#groups }), { ensureDir: true });
      }
    }).catch((error: unknown) => this.#o.log(`could not save sessions: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * Keeps sessions.json within STORAGE_LIMITS (count and bytes), so it always loads back: the oldest ended
   * sessions are forgotten first. A running, starting or reconnectable session is never forgotten.
   */
  async #evictOverCap(): Promise<void> {
    const fitted = fitSessionRecords([...this.#records.values()].filter((r) => !this.#resuming.has(r.id)));
    for (const record of fitted.evicted) {
      if (this.#records.get(record.id) !== record) continue;
      this.#records.delete(record.id);
      this.#live.delete(record.id);
      this.#o.events.publish('session.removed', { id: record.id });
      this.#o.inbox.removeSession(record.id);
      this.#o.hookTokens.revoke(record.id);
      this.#toolCalls.forget(record.id);
      await this.#dropFiles(record.id);
    }
    if (fitted.evicted.length > 0) this.#o.log(`forgot ${fitted.evicted.length} old ended session(s) to keep sessions.json within ${describeLimit(fitted.over)}`);
  }

  /** Resolves once everything changed so far is on disk. */
  flush(): Promise<void> {
    return this.#writing;
  }
}
