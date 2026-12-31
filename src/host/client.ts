/**
 * Client for host protocol v1 (docs/architecture.md, section 5.1). The coordinator uses it to talk to the
 * session host; tests use it to drive a real host. It verifies the host's proof, so a process squatting on the
 * endpoint without the secret can't impersonate the host.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { connect, type Socket } from 'node:net';
import {
  FrameDecoder,
  HOST_FRAME,
  HOST_LIMITS,
  HOST_PROTOCOL,
  decodeHostOutputFrame,
  encodeJsonFrame,
  handshakeProofInput,
  parseAttachResult,
  parseTailResult,
  type TailResult,
  parseChallenge,
  parseHostInfo,
  isRecord,
  parseHostServerMessage,
  parseSessionInfoList,
  parseWelcome,
  type AttachResult,
  type HostErrorCode,
  type HostInfo,
  type HostRequest,
  type HostSessionInfo,
  type OutputChunk,
  type SpawnRequest,
} from '../protocol/index.ts';

export class HostRequestError extends Error {
  override name = 'HostRequestError';
  readonly code: HostErrorCode;
  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const TRANSIENT_SOCKET_ERRORS = new Set(['EAGAIN', 'EWOULDBLOCK', 'EPIPE', 'ECONNRESET', 'EBUSY']);

/** Whether `connect` retries after this error. Exported for tests. */
export function isTransient(error: unknown): boolean {
  if (error instanceof HostHandshakeError) return error.retryable;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && TRANSIENT_SOCKET_ERRORS.has(code);
}

export class HostHandshakeError extends Error {
  override name = 'HostHandshakeError';
  /** True when trying again may work (the host closed or didn't answer in time), false for a wrong proof. */
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

export interface HostConnectOptions {
  /** How long to keep retrying a handshake the host closed or didn't finish (it may be busy with others). */
  retryMs?: number;
  /** A request not answered within this is rejected. */
  requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_MS = 5_000;

export interface HostClientEvents {
  data: [OutputChunk];
  exit: [{ hostId: string; exitCode: number; signal?: number }];
  dropped: [{ hostId: string }];
  close: [];
}

const hmac = (secret: Buffer, input: string) => createHmac('sha256', secret).update(input).digest();

export class HostClient extends EventEmitter<HostClientEvents> {
  readonly hostInstanceId: string;
  readonly #socket: Socket;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  #nextId = 1;
  readonly #requestTimeoutMs: number;

  private constructor(socket: Socket, hostInstanceId: string, requestTimeoutMs: number) {
    super();
    this.#socket = socket;
    this.hostInstanceId = hostInstanceId;
    this.#requestTimeoutMs = requestTimeoutMs;
  }

  /**
   * Connects and runs the handshake, retrying with backoff while the host closes the handshake or doesn't finish
   * it (it closes its oldest pending handshake when too many are open), and on transient socket errors (EAGAIN,
   * EPIPE, ECONNRESET under a flood of connections). A host that fails to prove it holds the secret, or speaks
   * another protocol, is refused at once, and so is an endpoint nobody serves (ENOENT, ECONNREFUSED).
   */
  static async connect(endpoint: string, secret: Buffer, options: HostConnectOptions = {}): Promise<HostClient> {
    const deadline = Date.now() + (options.retryMs ?? DEFAULT_RETRY_MS);
    let delay = 50;
    for (;;) {
      try {
        return await HostClient.#connectOnce(endpoint, secret, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      } catch (error) {
        if (!isTransient(error) || Date.now() + delay > deadline) throw error;
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 1000);
      }
    }
  }

  static #connectOnce(endpoint: string, secret: Buffer, requestTimeoutMs: number): Promise<HostClient> {
    return new Promise((resolve, reject) => {
      const socket = connect(endpoint);
      const decoder = new FrameDecoder();
      const clientNonce = randomBytes(HOST_LIMITS.nonceBytes).toString('hex');
      let hostNonce: string | undefined;
      let client: HostClient | undefined;
      const fail = (error: Error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(() => fail(new HostHandshakeError('the host did not complete the handshake in time', true)), HOST_LIMITS.handshakeTimeoutMs);
      socket.once('error', (error) => {
        if (client === undefined) fail(error);
      });
      socket.on('data', (chunk: Buffer) => {
        const decoded = decoder.push(chunk);
        if (!decoded.ok) {
          if (client === undefined) fail(new HostHandshakeError(`bad frame from host (${decoded.error})`));
          else client.#protocolError();
          return;
        }
        for (const frame of decoded.frames) {
          if (client !== undefined) {
            client.#onFrame(frame.type, frame.payload);
            continue;
          }
          if (frame.type !== HOST_FRAME.json) return fail(new HostHandshakeError('unexpected output before the handshake'));
          if (hostNonce === undefined) {
            const challenge = parseChallenge(frame.payload);
            if (!challenge.ok) return fail(new HostHandshakeError(`bad challenge (${challenge.reason})`));
            if (challenge.value.protocol !== HOST_PROTOCOL) return fail(new HostHandshakeError(`host speaks ${challenge.value.protocol}, not ${HOST_PROTOCOL}`));
            hostNonce = challenge.value.hostNonce;
            const proof = hmac(secret, handshakeProofInput('coordinator', hostNonce, clientNonce)).toString('hex');
            socket.write(encodeJsonFrame({ t: 'hello', role: 'coordinator', clientNonce, proof }));
            continue;
          }
          const welcome = parseWelcome(frame.payload);
          if (!welcome.ok) return fail(new HostHandshakeError(`bad welcome (${welcome.reason})`));
          const expected = hmac(secret, handshakeProofInput('host', hostNonce, clientNonce));
          const given = Buffer.from(welcome.value.proof, 'hex');
          if (given.length !== expected.length || !timingSafeEqual(given, expected)) return fail(new HostHandshakeError('the host failed to prove it holds the secret'));
          clearTimeout(timer);
          client = new HostClient(socket, welcome.value.hostInstanceId, requestTimeoutMs);
          socket.on('close', () => client!.#closed());
          socket.on('error', () => socket.destroy());
          resolve(client);
        }
      });
      socket.once('close', () => {
        if (client === undefined) fail(new HostHandshakeError('the host closed the connection during the handshake', true));
      });
    });
  }

  #onFrame(type: number, payload: Uint8Array): void {
    if (type === HOST_FRAME.output) {
      const chunk = decodeHostOutputFrame(payload);
      if (chunk === undefined) return this.#protocolError();
      this.emit('data', chunk);
      return;
    }
    const parsed = parseHostServerMessage(payload);
    if (!parsed.ok) return this.#protocolError();
    const message = parsed.value;
    if (message.t === 'res') {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new HostRequestError(message.error.code, message.error.message));
    } else if (message.t === 'exit') {
      this.emit('exit', { hostId: message.hostId, exitCode: message.exitCode, ...(message.signal !== undefined && { signal: message.signal }) });
    } else {
      this.emit('dropped', { hostId: message.hostId });
    }
  }

  #protocolError(): void {
    this.#socket.destroy();
  }

  #closed(): void {
    for (const pending of this.#pending.values()) pending.reject(new Error('connection to the session host closed'));
    this.#pending.clear();
    this.emit('close');
  }

  #request(request: HostRequest): Promise<unknown> {
    if (this.#socket.destroyed) return Promise.reject(new Error('connection to the session host closed'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        reject(new Error(`the session host did not answer ${request.op} within ${this.#requestTimeoutMs} ms`));
      }, this.#requestTimeoutMs);
      timer.unref();
      this.#pending.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.#socket.write(encodeJsonFrame({ t: 'req', id, ...request }));
    });
  }

  async spawn(request: SpawnRequest): Promise<HostSessionInfo> {
    const result = parseSessionInfoList([await this.#request({ op: 'spawn', ...request })]);
    if (result === undefined) throw new Error('bad spawn result from the session host');
    return result[0]!;
  }

  async list(): Promise<HostSessionInfo[]> {
    const result = parseSessionInfoList(await this.#request({ op: 'list' }));
    if (result === undefined) throw new Error('bad list result from the session host');
    return result;
  }

  async info(): Promise<HostInfo> {
    const result = parseHostInfo(await this.#request({ op: 'info' }));
    if (result === undefined) throw new Error('bad info result from the session host');
    return result;
  }

  /** Asks the host to accept no new sessions and shut down once its sessions have exited and been forgotten. */
  async drain(): Promise<void> {
    await this.#request({ op: 'drain' });
  }

  async write(hostId: string, data: string): Promise<void> {
    await this.#request({ op: 'write', hostId, data });
  }

  async resize(hostId: string, cols: number, rows: number): Promise<void> {
    await this.#request({ op: 'resize', hostId, cols, rows });
  }

  /**
   * Tells the host whether it answers DA1 for a session (section 5.4). Resolves to the output offset at the
   * switch, or undefined from a host that predates the request.
   */
  async da1(hostId: string, answer: boolean, fromOffset: number, toOffset: number): Promise<number | undefined> {
    try {
      const result = await this.#request({ op: 'da1', hostId, answer, fromOffset, toOffset });
      const offset = isRecord(result) ? result['offset'] : undefined;
      return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : undefined;
    } catch (error) {
      if (error instanceof HostRequestError && error.code === 'bad_request') return undefined;
      throw error;
    }
  }

  /** Starts termination; the `exit` event reports the outcome. */
  async kill(hostId: string): Promise<void> {
    await this.#request({ op: 'kill', hostId });
  }

  /** Subscribes to output from `fromOffset`; replayed chunks follow as `data` events, then live output. */
  /** The last `bytes` of a session's output, from a replay checkpoint; undefined from a host too old to have it. */
  async tail(hostId: string, bytes: number): Promise<TailResult | undefined> {
    let raw: unknown;
    try {
      raw = await this.#request({ op: 'tail', hostId, bytes });
    } catch (error) {
      if (error instanceof HostRequestError && error.code === 'bad_request') return undefined;
      throw error;
    }
    const result = parseTailResult(raw);
    if (result === undefined) throw new Error('bad tail result from the session host');
    return result;
  }

  async attach(hostId: string, fromOffset: number): Promise<AttachResult> {
    const result = parseAttachResult(await this.#request({ op: 'attach', hostId, fromOffset }));
    if (result === undefined) throw new Error('bad attach result from the session host');
    return result;
  }

  async detach(hostId: string): Promise<void> {
    await this.#request({ op: 'detach', hostId });
  }

  /** Drops an exited session's record and buffer from the host. */
  async forget(hostId: string): Promise<void> {
    await this.#request({ op: 'forget', hostId });
  }

  close(): void {
    this.#socket.end();
    this.#socket.destroy();
  }
}
