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
import { constants as osConstants } from 'node:os';
import { mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { AgentAdapters } from '../agents/adapter.ts';
import { readFileBounded, writeFileAtomic } from '../platform/files.ts';
import type { HangarPaths } from '../platform/paths.ts';
import { removeVersionRef } from '../platform/versions.ts';
import { TERMINAL_SIZE, type LaunchRequest, type SessionErrorCode, type SessionPatch } from '../protocol/api.ts';
import { bucketKeyFor, checkRevision, effectiveGroupId, layoutGroups, replaceGroupModel, resolveMoveTarget, sanitizeGroupModel, EMPTY_GROUP_MODEL, type GroupModel, type SidebarGroup } from '../protocol/groups.ts';
import type { HostSessionInfo } from '../protocol/host.ts';
import { makeId } from '../protocol/ids.ts';
import { deriveSessionAttention } from '../protocol/inbox.ts';
import { defaultSessionName, projectSessionView, type ConversationRef, type SessionRecord, type SessionView } from '../protocol/session.ts';
import { STORAGE_LIMITS, loadGroupsFile, loadSessionsFile, serializeStoredFile, type LoadResult } from '../protocol/storage.ts';
import type { EventLog } from './events.ts';
import { CURRENT_HOST_MAJOR, HostUnavailableError, recordRef, type ConnectedHost, type HostLink } from './hosts.ts';

export class SessionError extends Error {
  override name = 'SessionError';
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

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
  adapters: AgentAdapters;
  maxSessions: number;
  log: (line: string) => void;
  /** The environment agents inherit (the coordinator's own, by default). */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** The repository's git common dir for a canonical cwd; undefined outside a repository. */
  gitCommonDir?: (cwd: string) => Promise<string | undefined>;
}

/** `git rev-parse --git-common-dir`, as an argument array with a timeout; any failure means "not a repository". */
export function gitCommonDir(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 3000, windowsHide: true }, (error, stdout) => {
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

const SIGNAL_NAMES = new Map<number, string>(Object.entries(osConstants.signals).map(([name, n]) => [n, name]));

function canonicalDirectory(cwd: string): string {
  if (!path.isAbsolute(cwd)) throw new SessionError('cwd_not_found', 'the working directory must be an absolute path');
  let real: string;
  try {
    real = realpathSync.native(cwd);
  } catch {
    throw new SessionError('cwd_not_found', `${cwd} does not exist`);
  }
  if (!statSync(real).isDirectory()) throw new SessionError('cwd_not_found', `${cwd} is not a directory`);
  return real;
}

function readStored<T>(file: string, load: (raw: string) => LoadResult<T>, log: (line: string) => void): T | undefined {
  const read = readFileBounded(file, STORAGE_LIMITS.maxFileBytes);
  if (!read.ok) {
    if (read.reason === 'missing') return undefined;
    return backUp(file, read.reason, log);
  }
  const loaded = load(read.text);
  if (!loaded.ok) return backUp(file, loaded.reason, log);
  if (loaded.dropped > 0) log(`${path.basename(file)}: dropped ${loaded.dropped} entr${loaded.dropped === 1 ? 'y' : 'ies'} that did not validate`);
  return loaded.value;
}

function backUp(file: string, reason: string, log: (line: string) => void): undefined {
  const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    renameSync(file, backup);
    log(`${path.basename(file)} could not be loaded (${reason}); kept it as ${path.basename(backup)} and started empty`);
  } catch {
    log(`${path.basename(file)} could not be loaded (${reason}) or backed up; starting empty`);
  }
  return undefined;
}

interface Live {
  /** Set when Stop (or Remove) asked the host to end the process, so the exit counts as `exited`. */
  stopRequested?: boolean;
  /** Resolves when the host reports the exit. */
  exited?: Promise<void>;
  onExit?: () => void;
}

export class SessionManager {
  readonly #o: SessionManagerOptions;
  readonly #records = new Map<string, SessionRecord>();
  readonly #live = new Map<string, Live>();
  /** hostId → session id, for the sessions the current host runs. */
  readonly #byHostId = new Map<string, string>();
  #unknown: UnknownSession[] = [];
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
    const sessions = readStored(this.#sessionsFile, loadSessionsFile, this.#o.log);
    for (const record of sessions?.sessions ?? []) this.#records.set(record.id, record);
    const groups = readStored(this.#groupsFile, loadGroupsFile, this.#o.log);
    if (groups !== undefined) this.#groups = { revision: groups.revision, groups: groups.groups, collapsedBuckets: groups.collapsedBuckets };
  }

  // -------------------------------------------------------------------------------------------------------
  // Views

  #view(record: SessionRecord): SessionView {
    return projectSessionView(record, deriveSessionAttention([], 'unknown'), effectiveGroupId(record, this.#groups));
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

  get unknownSessions(): readonly UnknownSession[] {
    return this.#unknown;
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

  async launch(request: LaunchRequest): Promise<SessionView> {
    const adapter = this.#o.adapters.get(request.kind);
    if (adapter === undefined) throw new SessionError('agent_not_found', `${request.kind} support is not available in this version yet`);
    const running = [...this.#records.values()].filter((r) => r.status === 'running' || r.status === 'starting').length;
    if (running >= this.#o.maxSessions) throw new SessionError('too_many_sessions', `at most ${this.#o.maxSessions} sessions can run at once`);
    const cwd = canonicalDirectory(request.cwd);
    const bucketKey = bucketKeyFor({ cwd, gitCommonDir: (await (this.#o.gitCommonDir ?? gitCommonDir)(cwd)) ?? null, platform: process.platform });
    const record: SessionRecord = {
      id: makeId('session', this.#now(), randomBytes(10)),
      name: request.name ?? defaultSessionName(cwd, request.kind),
      kind: request.kind,
      cwd,
      bucketKey,
      status: 'starting',
      createdAt: new Date(this.#now()).toISOString(),
    };
    if (request.groupId !== undefined) {
      const target = resolveMoveTarget(record, request.groupId, this.#groups);
      if (!target.ok) throw new SessionError('unknown_group', 'no such group, or it is another repository\'s bucket');
      if (target.groupId !== undefined) record.groupId = target.groupId;
    }
    await this.#spawn(record, undefined, request.cols, request.rows);
    this.#records.set(record.id, record);
    this.#persistSessions();
    this.#o.events.publish('session.created', { session: this.#view(record) });
    return this.#view(record);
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
    const spec = adapter.buildLaunch({ install, sessionId: record.id, cwd: record.cwd, sessionDir, ...(resume !== undefined && { resume }) });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.#env())) if (value !== undefined && !key.startsWith('AGENT_HANGAR_')) env[key] = value;
    Object.assign(env, spec.env, { AGENT_HANGAR_SESSION_ID: record.id });
    let info: HostSessionInfo;
    try {
      info = await host.client.spawn({ argv: spec.argv, cwd: record.cwd, env, cols, rows });
    } catch (error) {
      throw new SessionError('spawn_failed', `the agent could not be started: ${error instanceof Error ? error.message : String(error)}`);
    }
    record.hostTarget = { backend: 'pty', hostId: info.hostId, hostMajor: CURRENT_HOST_MAJOR };
    record.status = 'running';
    delete record.exit;
    this.#byHostId.set(info.hostId, record.id);
    this.#track(record.id);
    // Not awaited: the caller registers the record synchronously after this returns, before any exit event.
    void recordRef(this.#o.paths, host.info.versionId, `session:${record.id}`, this.#o.log);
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

  /** Spawns the agent again on its conversation reference: same session ID, new host target. */
  async resume(id: string): Promise<SessionView> {
    const record = this.#record(id);
    if (record.status === 'running' || record.status === 'starting') throw new SessionError('not_resumable', 'the session is still running');
    if (record.conversationRef === undefined) throw new SessionError('not_resumable', 'the agent never reported a conversation to resume');
    if (record.hostTarget !== undefined) this.#byHostId.delete(record.hostTarget.hostId);
    try {
      await this.#spawn(record, record.conversationRef);
    } catch (error) {
      if (error instanceof SessionError) throw error;
      throw new SessionError('not_resumable', `the conversation can't be resumed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#persistSessions();
    this.#o.events.publish('session.updated', { session: this.#view(record) });
    return this.#view(record);
  }

  /** Close & remove: stop if running, wait for the exit, then delete the record and the session directory. */
  async remove(id: string, waitMs = 15_000): Promise<void> {
    const record = this.#record(id);
    if (record.status === 'running') {
      await this.stop(id);
      if (!(await this.#waitForExit(id, waitMs))) throw new SessionError('not_running', 'the agent did not exit in time; the session is kept');
    }
    this.#records.delete(id);
    this.#live.delete(id);
    if (record.hostTarget !== undefined) this.#byHostId.delete(record.hostTarget.hostId);
    rmSync(path.join(this.#o.paths.state, 'sessions', id), { recursive: true, force: true });
    try {
      await removeVersionRef(this.#o.paths, `session:${id}`);
    } catch (error) {
      this.#o.log(`could not release the copy reference of ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#persistSessions();
    this.#o.events.publish('session.removed', { id });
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

  putGroups(ifMatch: string | undefined, body: unknown): GroupModel {
    const check = checkRevision(this.#groups, ifMatch);
    if (!check.ok) throw new SessionError(check.error, check.error === 'missing_revision' ? 'If-Match with the current revision is required' : `the groups changed (revision ${check.current}); reload them`);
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
      return;
    }
    const record = this.#records.get(id);
    if (record === undefined) return;
    this.#recordExit(record, exitCode, signal, this.#live.get(id)?.stopRequested === true);
    this.#forget(hostId);
  }

  #recordExit(record: SessionRecord, exitCode: number, signal: number | undefined, stopRequested: boolean): void {
    const signalName = signal !== undefined && signal !== 0 ? SIGNAL_NAMES.get(signal) : undefined;
    record.status = stopRequested || (exitCode === 0 && signalName === undefined) ? 'exited' : 'crashed';
    record.exit = { code: exitCode, ...(signalName !== undefined && { signal: signalName }) };
    const live = this.#live.get(record.id);
    this.#live.delete(record.id);
    live?.onExit?.();
    this.#persistSessions();
    this.#o.events.publish('session.exited', { session: this.#view(record) });
  }

  /** The host has the exit recorded once sessions.json does; then it can drop its own record. */
  #forget(hostId: string): void {
    const host = this.#o.hosts.current;
    void this.#writing.then(() => host?.client.forget(hostId)).catch(() => {});
  }

  #hostLost(): void {
    for (const record of this.#records.values()) {
      if (record.status !== 'running' && record.status !== 'starting') continue;
      record.status = 'lost';
      this.#o.events.publish('session.updated', { session: this.#view(record) });
    }
    this.#persistSessions();
  }

  /** Matches what the host runs to the records (section 4.1). */
  async adopt(host: ConnectedHost): Promise<void> {
    host.client.on('exit', ({ hostId, exitCode, signal }) => this.onExit(hostId, exitCode, signal));
    const listed = await host.client.list();
    const byHostId = new Map(listed.map((s) => [s.hostId, s]));
    const claimed = new Set<string>();
    for (const record of this.#records.values()) {
      const target = record.hostTarget;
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
      if (info.running) {
        if (record.status !== 'running') {
          record.status = 'running';
          delete record.exit;
          this.#o.events.publish('session.updated', { session: this.#view(record) });
        }
        if (!this.#live.has(record.id)) this.#track(record.id);
        await recordRef(this.#o.paths, host.info.versionId, `session:${record.id}`, this.#o.log);
      } else if (record.status === 'running' || record.status === 'lost' || record.status === 'starting') {
        this.#recordExit(record, info.exitCode ?? 0, info.signal, this.#live.get(record.id)?.stopRequested === true);
        this.#forget(target.hostId);
      }
    }
    this.#unknown = listed
      .filter((s) => !claimed.has(s.hostId))
      .map((s) => ({ hostId: s.hostId, pid: s.pid, startedAt: s.startedAt, running: s.running }));
    if (this.#unknown.length > 0) this.#o.log(`the session host runs ${this.#unknown.length} session(s) with no record; they are listed as unknown and left running`);
    this.#persistSessions();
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
        const sessions = [...this.#records.values()];
        await writeFileAtomic(this.#sessionsFile, serializeStoredFile({ schemaVersion: 1, sessions }), { ensureDir: true });
      }
      if (this.#dirty.groups) {
        this.#dirty.groups = false;
        await writeFileAtomic(this.#groupsFile, serializeStoredFile({ schemaVersion: 1, ...this.#groups }), { ensureDir: true });
      }
    }).catch((error: unknown) => this.#o.log(`could not save sessions: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** Resolves once everything changed so far is on disk. */
  flush(): Promise<void> {
    return this.#writing;
  }
}
