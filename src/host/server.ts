/**
 * The session host daemon's server (docs/architecture.md, sections 2.3, 4.3 and 5.1): accepts coordinator
 * connections on the IPC endpoint, runs the challenge-response handshake, and serves spawn, list, write,
 * resize, kill, attach, detach and forget. It knows nothing about agents, groups or the dashboard.
 */
import { execFile } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import {
  FrameDecoder,
  HOST_FRAME,
  HOST_LIMITS,
  HOST_PROTOCOL,
  encodeHostOutputFrame,
  encodeJsonFrame,
  handshakeProofInput,
  makeId,
  parseHello,
  parseHostRequest,
  requestIdOf,
  type AttachResult,
  type TailResult,
  type HostErrorCode,
  type HostInfo,
  type HostMessage,
  type HostRequest,
  type HostSessionInfo,
} from '../protocol/index.ts';
import { leadsOwnGroup } from '../platform/process.ts';
import { firstUnsafeBatchArgument, isBatchFile } from '../protocol/argv.ts';
import { BackendUnavailableError, type BackendProcess, type HostBackend } from './backend.ts';
import { RingBuffer } from './ring.ts';
import { DA1_REPLY, VtTracker, modePreamble } from './vt.ts';

export interface HostServerOptions {
  backend: HostBackend;
  secret: Buffer;
  /** Ring buffer size per session (settings `terminal.ringBytes`). */
  ringBytes?: number;
  maxSessions?: number;
  /** Escalation timeouts for kill, in ms. */
  killTimeouts?: { hangupMs: number; termMs: number; killMs: number };
  platform?: NodeJS.Platform;
  now?: () => number;
  log?: (line: string) => void;
  /** How long a subscriber may stay behind before it is dropped (HOST_LIMITS.slowSubscriberMs; tests shorten it). */
  slowSubscriberMs?: number;
  /** The installed copy this host runs from (section 8.4), reported by `info`. */
  versionId?: string;
  /**
   * Called once when the host is draining and holds no sessions (every session exited and was forgotten): an
   * older host replaced by a newer one then shuts itself down (section 5.1).
   */
  onDrained?: () => void;
}

interface Session {
  hostId: string;
  proc: BackendProcess;
  info: HostSessionInfo;
  ring: RingBuffer;
  /** Replay checkpoints and modes (section 7, docs/spikes/replay.md). */
  vt: VtTracker;
  subscribers: Set<Connection>;
  /** Subscribers whose socket buffer is above the high-water mark; the PTY is paused while any are. */
  pausedBy: Set<Connection>;
  exited: Promise<void>;
  markExited: () => void;
  killing: boolean;
  /**
   * DA1 (section 5.4): answered here while no tab owns the terminal (the coordinator says when); otherwise the
   * offsets just past the queries read, kept for a later switch to answering.
   */
  da1: { answering: boolean; pending: number[] };
}

/** DA1 queries kept while not answering: a program waits on one or two at a time, not more. */
const MAX_PENDING_DA1 = 8;

interface Connection {
  socket: Socket;
  authed: boolean;
  subscriptions: Set<string>;
  slowTimer?: ReturnType<typeof setTimeout> | undefined;
}

class RequestError extends Error {
  readonly code: HostErrorCode;
  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const hmac = (secret: Buffer, input: string) => createHmac('sha256', secret).update(input).digest();

function safeEqualHex(expected: Buffer, hex: string): boolean {
  const given = Buffer.from(hex, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class HostServer {
  readonly instanceId = randomBytes(12).toString('base64url');
  readonly #options: Required<Omit<HostServerOptions, 'log'>> & { log: (line: string) => void };
  readonly #sessions = new Map<string, Session>();
  readonly #connections = new Set<Connection>();
  #server: Server | undefined;
  #draining = false;
  #drainedReported = false;

  constructor(options: HostServerOptions) {
    this.#options = {
      ringBytes: 2 * 1024 * 1024,
      maxSessions: 50,
      killTimeouts: { hangupMs: 2000, termMs: 3000, killMs: 2000 },
      platform: process.platform,
      now: Date.now,
      log: () => {},
      slowSubscriberMs: HOST_LIMITS.slowSubscriberMs,
      versionId: 'unversioned',
      onDrained: () => {},
      ...options,
    };
  }

  get sessionCount(): number {
    return this.#sessions.size;
  }

  /** Stop accepting spawns (an older host being replaced, section 5.1); existing sessions keep running. */
  drain(): void {
    if (!this.#draining) this.#options.log(`draining: ${this.#sessions.size} session(s) left`);
    this.#draining = true;
    this.#checkDrained();
  }

  get draining(): boolean {
    return this.#draining;
  }

  #checkDrained(): void {
    if (!this.#draining || this.#drainedReported || this.#sessions.size > 0) return;
    this.#drainedReported = true;
    this.#options.log('drained: no sessions left');
    // After the current response is written.
    setImmediate(() => this.#options.onDrained());
  }

  /**
   * Listens on the endpoint. On Unix a socket file left by a dead host is removed first, but only after a
   * connection attempt shows nobody is listening: a live host's endpoint doubles as the lock (section 2.3).
   */
  async listen(endpoint: string): Promise<void> {
    if (this.#options.platform !== 'win32' && (await isListening(endpoint)) === false) {
      try {
        unlinkSync(endpoint);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const server = createServer((socket) => this.#accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.#server = server;
    // The socket is created with the umask; make it owner-only. The 0700 directory is the real guard (a peer
    // could connect between listen and chmod only from inside it).
    if (this.#options.platform !== 'win32') chmodSync(endpoint, 0o600);
  }

  /** Closes the endpoint and all connections. Sessions are left to the caller (see `shutdown`). */
  async close(): Promise<void> {
    for (const conn of this.#connections) conn.socket.destroy();
    const server = this.#server;
    this.#server = undefined;
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Terminates every running session, then closes. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.#sessions.values()].map((s) => this.#terminate(s)));
    await this.close();
  }

  // -------------------------------------------------------------------------------------------------------
  // Connections and the handshake

  #accept(socket: Socket): void {
    // Few handshakes at a time: an unauthenticated peer can only cost a small, bounded amount. The oldest pending
    // one is closed to make room, so silent peers can delay the coordinator by one connect, not lock it out.
    const pending = [...this.#connections].filter((c) => !c.authed);
    if (pending.length >= HOST_LIMITS.maxPendingHandshakes) pending[0]!.socket.destroy();
    const conn: Connection = { socket, authed: false, subscriptions: new Set() };
    this.#connections.add(conn);
    const decoder = new FrameDecoder(HOST_LIMITS.maxHandshakeFrameBytes);
    const hostNonce = randomBytes(HOST_LIMITS.nonceBytes).toString('hex');
    const timer = setTimeout(() => socket.destroy(), HOST_LIMITS.handshakeTimeoutMs);
    socket.on('close', () => {
      clearTimeout(timer);
      this.#forgetConnection(conn);
    });
    socket.on('error', () => socket.destroy());
    socket.on('drain', () => this.#drained(conn));
    this.#send(conn, { t: 'challenge', protocol: HOST_PROTOCOL, hostNonce });

    socket.on('data', (chunk: Buffer) => {
      try {
        this.#onSocketData(conn, decoder, hostNonce, timer, chunk);
      } catch (error) {
        // A bug in one connection's handling closes that connection only.
        try {
          this.#options.log(`error handling a connection (closed): ${error instanceof Error ? error.message : String(error)}`);
        } catch {
          // Logging failed too; closing is still right.
        }
        socket.destroy();
      }
    });
  }

  #onSocketData(conn: Connection, decoder: FrameDecoder, hostNonce: string, timer: ReturnType<typeof setTimeout>, chunk: Buffer): void {
    const socket = conn.socket;
    {
      const decoded = decoder.push(chunk);
      if (!decoded.ok) {
        socket.destroy();
        return;
      }
      for (const frame of decoded.frames) {
        if (socket.destroyed) return;
        if (frame.type !== HOST_FRAME.json) {
          socket.destroy(); // clients never send output frames
          return;
        }
        if (!conn.authed) {
          const hello = parseHello(frame.payload);
          const expected = hmac(this.#options.secret, handshakeProofInput('coordinator', hostNonce, hello.ok ? hello.value.clientNonce : ''));
          if (!hello.ok || !safeEqualHex(expected, hello.value.proof)) {
            this.#options.log('handshake failed; connection closed');
            socket.destroy();
            return;
          }
          clearTimeout(timer);
          conn.authed = true;
          decoder.maxFrameBytes = HOST_LIMITS.maxFrameBytes;
          const proof = hmac(this.#options.secret, handshakeProofInput('host', hostNonce, hello.value.clientNonce)).toString('hex');
          this.#send(conn, { t: 'welcome', hostInstanceId: this.instanceId, proof });
          continue;
        }
        this.#onRequest(conn, frame.payload);
      }
    }
  }

  #forgetConnection(conn: Connection): void {
    this.#connections.delete(conn);
    if (conn.slowTimer !== undefined) clearTimeout(conn.slowTimer);
    for (const hostId of conn.subscriptions) {
      const session = this.#sessions.get(hostId);
      if (session !== undefined) this.#unsubscribe(session, conn);
    }
    conn.subscriptions.clear();
  }

  /**
   * Never throws: a message that can't be encoded (over the frame limit) is logged, and a response becomes an
   * `internal` error response, so one oversized answer can't take the host and its sessions down.
   */
  #send(conn: Connection, message: HostMessage): void {
    if (conn.socket.destroyed) return;
    let frame: Uint8Array;
    try {
      frame = encodeJsonFrame(message);
    } catch (error) {
      this.#options.log(`could not encode a ${message.t} message: ${error instanceof Error ? error.message : String(error)}`);
      if (message.t !== 'res' || !message.ok) return;
      frame = encodeJsonFrame({ t: 'res', id: message.id, ok: false, error: { code: 'internal', message: 'the response was too large to send' } });
    }
    this.#write(conn, frame);
  }

  #broadcast(message: HostMessage): void {
    for (const conn of this.#connections) if (conn.authed) this.#send(conn, message);
  }

  #onRequest(conn: Connection, payload: Uint8Array): void {
    const parsed = parseHostRequest(payload);
    if (!parsed.ok) {
      const id = requestIdOf(payload);
      if (id !== undefined) {
        // A well-formed request with bad arguments: answer it and keep the connection and its subscriptions.
        this.#send(conn, { t: 'res', id, ok: false, error: { code: 'bad_request', message: parsed.reason } });
        return;
      }
      // No trustworthy ID to answer: the protocol is broken, so close.
      this.#options.log(`bad request (${parsed.reason}); connection closed`);
      conn.socket.destroy();
      return;
    }
    const { id, request } = parsed.value;
    let result: unknown;
    try {
      result = this.#handle(conn, request);
    } catch (error) {
      const code = error instanceof RequestError ? error.code : error instanceof BackendUnavailableError ? 'backend_unavailable' : 'internal';
      const message = error instanceof Error ? error.message : String(error);
      if (code === 'internal') this.#options.log(`internal error in ${request.op}: ${message}`);
      this.#send(conn, { t: 'res', id, ok: false, error: { code, message: message.slice(0, 1000) } });
      return;
    }
    this.#send(conn, { t: 'res', id, ok: true, result: result ?? null });
    // Replay after the response, so the client knows the offsets before the bytes arrive.
    if (request.op === 'attach') this.#replay(conn, request.hostId, (result as AttachResult).startOffset);
  }

  #session(hostId: string): Session {
    const session = this.#sessions.get(hostId);
    if (session === undefined) throw new RequestError('unknown_session', `no session ${hostId}`);
    return session;
  }

  #running(hostId: string): Session {
    const session = this.#session(hostId);
    if (!session.info.running) throw new RequestError('not_running', `session ${hostId} has exited`);
    return session;
  }

  #handle(conn: Connection, request: HostRequest): unknown {
    switch (request.op) {
      case 'spawn':
        return this.#spawn(request);
      case 'list':
        return [...this.#sessions.values()].map((s) => ({ ...s.info, endOffset: s.ring.endOffset }));
      case 'info':
        return {
          protocol: HOST_PROTOCOL,
          versionId: this.#options.versionId,
          instanceId: this.instanceId,
          pid: process.pid,
          draining: this.#draining,
          sessions: this.#sessions.size,
          running: [...this.#sessions.values()].filter((s) => s.info.running).length,
        } satisfies HostInfo;
      case 'drain':
        this.drain();
        return null;
      case 'write':
        this.#running(request.hostId).proc.write(request.data);
        return null;
      case 'da1': {
        const session = this.#running(request.hostId);
        const { pending } = session.da1;
        for (const at of pending) if (at > request.fromOffset && at <= request.toOffset) session.proc.write(DA1_REPLY);
        session.da1 = { answering: request.answer, pending: pending.filter((at) => at > request.toOffset) };
        return { offset: session.ring.endOffset };
      }
      case 'resize': {
        const session = this.#running(request.hostId);
        session.proc.resize(request.cols, request.rows);
        session.info.cols = request.cols;
        session.info.rows = request.rows;
        return null;
      }
      case 'kill': {
        const session = this.#running(request.hostId);
        void this.#terminate(session);
        return null;
      }
      case 'attach': {
        const session = this.#session(request.hostId);
        if (conn.subscriptions.has(session.hostId)) throw new RequestError('already_attached', 'already attached; detach first');
        const read = session.ring.readFrom(request.fromOffset);
        session.subscribers.add(conn);
        conn.subscriptions.add(session.hostId);
        if (!read.gap) return { startOffset: read.startOffset, endOffset: read.endOffset, gap: false } satisfies AttachResult;
        // The bytes before the ring's first one are gone: start at a checkpoint (between sequences), with the
        // modes in force there. With none in the ring (one endless sequence), start at the ring with today's modes.
        const checkpoint = session.vt.checkpointFrom(read.startOffset);
        const startOffset = checkpoint?.offset ?? read.startOffset;
        const preamble = modePreamble(checkpoint?.modes ?? session.vt.modes());
        return { startOffset, endOffset: read.endOffset, gap: true, ...(preamble !== '' && { preamble }) } satisfies AttachResult;
      }
      case 'tail': {
        // From a checkpoint at or after the cut, so the tail doesn't start inside a sequence (section 7).
        const session = this.#session(request.hostId);
        const cut = Math.max(session.ring.startOffset, session.ring.endOffset - request.bytes);
        const checkpoint = cut === 0 ? undefined : session.vt.checkpointFrom(cut);
        const startOffset = cut === 0 ? 0 : (checkpoint?.offset ?? cut);
        const read = session.ring.readFrom(startOffset);
        const preamble = startOffset === 0 ? '' : modePreamble(checkpoint?.modes ?? session.vt.modes());
        const data = Buffer.concat(read.chunks).toString('base64');
        return { startOffset: read.startOffset, endOffset: read.endOffset, data, ...(preamble !== '' && { preamble }) } satisfies TailResult;
      }
      case 'detach': {
        const session = this.#session(request.hostId);
        this.#unsubscribe(session, conn);
        conn.subscriptions.delete(session.hostId);
        return null;
      }
      case 'forget': {
        const session = this.#session(request.hostId);
        if (session.info.running) throw new RequestError('not_running', 'a running session cannot be forgotten; kill it first');
        this.#remove(session);
        return null;
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Sessions

  #spawn(request: Extract<HostRequest, { op: 'spawn' }>): HostSessionInfo {
    if (this.#draining) throw new RequestError('draining', 'this host is being replaced and accepts no new sessions');
    const running = [...this.#sessions.values()].filter((s) => s.info.running).length;
    if (running >= this.#options.maxSessions) throw new RequestError('too_many_sessions', `at most ${this.#options.maxSessions} sessions`);
    const [file, ...args] = request.argv;
    // Defence in depth (section 10): the adapter resolves npm shims and refuses unsafe arguments itself, but a
    // batch file on Windows runs through cmd.exe, which re-parses its arguments, so the host refuses them too.
    if (this.#options.platform === 'win32' && isBatchFile(file!)) {
      const bad = firstUnsafeBatchArgument(args);
      if (bad !== undefined) throw new RequestError('spawn_failed', 'an argument of a .cmd or .bat file contains a cmd.exe metacharacter (% " ! ^ & | < > or a newline)');
    }
    let proc: BackendProcess;
    try {
      proc = this.#options.backend.spawn({ file: file!, args, cwd: request.cwd, env: request.env, cols: request.cols, rows: request.rows });
    } catch (error) {
      if (error instanceof BackendUnavailableError) throw error;
      throw new RequestError('spawn_failed', error instanceof Error ? error.message : String(error));
    }
    const now = this.#options.now();
    const hostId = makeId('host', now, randomBytes(10));
    let markExited = () => {};
    const exited = new Promise<void>((resolve) => (markExited = resolve));
    const session: Session = {
      hostId,
      proc,
      ring: new RingBuffer(this.#options.ringBytes),
      vt: new VtTracker({
        onPrimaryDeviceAttributes: () => {
          if (!session.info.running) return;
          if (session.da1.answering) proc.write(DA1_REPLY);
          else {
            session.da1.pending.push(session.vt.offset + 1);
            if (session.da1.pending.length > MAX_PENDING_DA1) session.da1.pending.shift();
          }
        },
      }),
      // Not answering until told: a coordinator from before section 5.4's DA1 rule leaves DA1 to its tabs.
      da1: { answering: false, pending: [] },
      subscribers: new Set(),
      pausedBy: new Set(),
      info: {
        hostId,
        pid: proc.pid,
        cols: request.cols,
        rows: request.rows,
        startedAt: new Date(now).toISOString(),
        endOffset: 0,
        running: true,
      },
      exited,
      markExited,
      killing: false,
    };
    this.#sessions.set(hostId, session);
    proc.onData((data) => this.#onData(session, data));
    proc.onExit(({ exitCode, signal }) => {
      session.info.running = false;
      session.info.exitCode = exitCode;
      if (signal !== undefined) session.info.signal = signal;
      session.pausedBy.clear();
      session.markExited();
      this.#broadcast({ t: 'exit', hostId, exitCode, ...(signal !== undefined && { signal }) });
      this.#evictExited();
    });
    return { ...session.info };
  }

  #onData(session: Session, data: Uint8Array): void {
    let offset = session.ring.append(data);
    session.vt.feed(data);
    for (let at = 0; at < data.length; at += HOST_LIMITS.maxOutputChunkBytes) {
      const chunk = data.subarray(at, at + HOST_LIMITS.maxOutputChunkBytes);
      const frame = encodeHostOutputFrame({ hostId: session.hostId, offset, data: chunk });
      offset += chunk.length;
      for (const conn of session.subscribers) this.#write(conn, frame);
    }
    for (const conn of session.subscribers) this.#checkBackpressure(session, conn);
  }

  #replay(conn: Connection, hostId: string, startOffset: number): void {
    const session = this.#sessions.get(hostId);
    if (session === undefined) return;
    let offset = startOffset;
    for (const chunk of session.ring.readFrom(startOffset).chunks) {
      for (let at = 0; at < chunk.length; at += HOST_LIMITS.maxOutputChunkBytes) {
        const piece = chunk.subarray(at, at + HOST_LIMITS.maxOutputChunkBytes);
        this.#write(conn, encodeHostOutputFrame({ hostId, offset, data: piece }));
        offset += piece.length;
      }
    }
    this.#checkBackpressure(session, conn);
  }

  /** Drops a session's record and buffer, and its subscriptions. */
  #remove(session: Session): void {
    for (const sub of session.subscribers) sub.subscriptions.delete(session.hostId);
    session.subscribers.clear();
    this.#sessions.delete(session.hostId);
    this.#checkDrained();
  }

  /** Keeps at most maxExitedSessions exited records (and their buffers); the oldest go first. */
  #evictExited(): void {
    const exited = [...this.#sessions.values()].filter((s) => !s.info.running);
    for (const session of exited.slice(0, Math.max(0, exited.length - HOST_LIMITS.maxExitedSessions))) {
      this.#options.log(`evicting exited session ${session.hostId} (more than ${HOST_LIMITS.maxExitedSessions} kept)`);
      this.#remove(session);
    }
  }

  /**
   * Every write goes through here. A connection whose unsent bytes pass the hard cap is closed (a reader that
   * stopped reading can't make the host buffer without bound); each write's callback lets a paused PTY resume
   * as soon as the connection is back under the low-water mark.
   */
  #write(conn: Connection, frame: Uint8Array): void {
    const socket = conn.socket;
    if (socket.destroyed) return;
    if (socket.writableLength + frame.length > HOST_LIMITS.maxConnectionBufferBytes) {
      this.#options.log(`connection over ${HOST_LIMITS.maxConnectionBufferBytes} unsent bytes; closed`);
      socket.destroy();
      return;
    }
    socket.write(frame, () => this.#maybeResume(conn));
  }

  // -------------------------------------------------------------------------------------------------------
  // Backpressure (section 5.1): pause the PTY while a subscriber is behind; drop one that stays behind.

  #checkBackpressure(session: Session, conn: Connection): void {
    if (conn.socket.writableLength <= HOST_LIMITS.highWaterBytes || session.pausedBy.has(conn) || !session.info.running) return;
    session.pausedBy.add(conn);
    if (session.pausedBy.size === 1) session.proc.pause();
    conn.slowTimer ??= setTimeout(() => {
      conn.slowTimer = undefined;
      if (conn.socket.writableLength <= HOST_LIMITS.lowWaterBytes) return;
      // Still behind: drop its subscriptions (it must re-attach from an offset) and resume the PTYs.
      for (const hostId of [...conn.subscriptions]) {
        const s = this.#sessions.get(hostId);
        if (s === undefined) continue;
        this.#unsubscribe(s, conn);
        conn.subscriptions.delete(hostId);
        this.#send(conn, { t: 'dropped', hostId, reason: 'slow' });
      }
    }, this.#options.slowSubscriberMs);
  }

  #maybeResume(conn: Connection): void {
    if (conn.socket.writableLength <= HOST_LIMITS.lowWaterBytes) this.#drained(conn);
  }

  #drained(conn: Connection): void {
    if (conn.slowTimer !== undefined) {
      clearTimeout(conn.slowTimer);
      conn.slowTimer = undefined;
    }
    for (const hostId of conn.subscriptions) {
      const session = this.#sessions.get(hostId);
      if (session === undefined || !session.pausedBy.delete(conn)) continue;
      if (session.pausedBy.size === 0 && session.info.running) session.proc.resume();
    }
  }

  #unsubscribe(session: Session, conn: Connection): void {
    session.subscribers.delete(conn);
    if (session.pausedBy.delete(conn) && session.pausedBy.size === 0 && session.info.running) session.proc.resume();
  }

  // -------------------------------------------------------------------------------------------------------
  // Termination (section 4.3)

  /**
   * Ends a session's process tree. Unix: SIGHUP, then SIGTERM, then SIGKILL, each to the process group only
   * while the host still tracks the leader as running and the leader still leads its group (checked before
   * every signal), else to the leader alone. Windows: close the console, then `taskkill /T /F` as a last resort.
   */
  async #terminate(session: Session): Promise<void> {
    if (!session.info.running || session.killing) return session.exited;
    session.killing = true;
    const { hangupMs, termMs, killMs } = this.#options.killTimeouts;
    const pid = session.info.pid;
    const waitExit = (ms: number) => Promise.race([session.exited.then(() => true), sleep(ms).then(() => false)]);
    try {
      if (this.#options.platform === 'win32') {
        session.proc.kill();
        if (await waitExit(hangupMs + termMs)) return;
        await new Promise<void>((resolve) => execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { timeout: 5000 }, () => resolve()));
        await waitExit(killMs);
        return;
      }
      for (const [signal, ms] of [['SIGHUP', hangupMs], ['SIGTERM', termMs], ['SIGKILL', killMs]] as const) {
        if (!session.info.running) return;
        const group = pid > 1 && (await leadsOwnGroup(pid, this.#options.platform));
        if (!session.info.running) return; // it exited while we checked: its PID may already be reused
        try {
          if (group) process.kill(-pid, signal);
          else session.proc.kill(signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.#options.log(`kill ${signal} failed: ${(error as Error).message}`);
        }
        if (await waitExit(ms)) return;
      }
      this.#options.log(`session ${session.hostId} (pid ${pid}) did not exit after SIGKILL`);
    } finally {
      session.killing = false;
    }
  }
}

/** True if something accepts connections on the endpoint, false if nothing does, undefined if unsure. */
export function isListening(endpoint: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const socket = connect(endpoint);
    const done = (value: boolean | undefined) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => done(undefined));
    socket.once('connect', () => done(true));
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED' || error.code === 'ENOENT' ? false : undefined));
  });
}
