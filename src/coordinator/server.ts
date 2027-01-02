/**
 * The coordinator's HTTP server (docs/architecture.md, sections 5.2, 5.3, 5.6 and 11.4), on `node:http`.
 *
 * Every request:
 * - must carry a loopback `Host` with our port, or gets 421 (L2, DNS rebinding);
 * - gets no CORS headers, ever; a preflight is answered 405, so a cross-origin request with a body never runs;
 * - gets `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
 * Dashboard routes need `Authorization: Bearer <credential>`. Routes that change state also need our own
 * `Origin` and `Content-Type: application/json` (L1). The control handshake routes (challenge, launch-code) are
 * for the CLI, never a browser, and refuse any request with an `Origin`; the control secret itself is never sent
 * (protocol/http.ts). Bodies are at most 64 KiB, read before parsing and refused with 413 past that.
 *
 * Connections are bounded (L9): at most 256 at once, closed after 10 s without a request, 10 s to send the
 * headers and 30 s for the whole request. An event stream is re-checked on every heartbeat and closed once its
 * credential expires or is revoked.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { encodeSseEvent, parseHookChallenge, parseHookIngress, parseLastEventId } from '../protocol/events.ts';
import {
  HTTP_API_VERSION,
  HTTP_LIMITS,
  bearerToken,
  isAllowedHost,
  isOwnOrigin,
  ownOrigins,
  parseChallengeRequest,
  parseExchangeRequest,
  parseLaunchCodeRequest,
  parseSpaChallenge,
  parseStopRequest,
  type HealthResponse,
} from '../protocol/http.ts';
import { isRecord, parseJsonStrict } from '../protocol/json.ts';
import { MODEL_RULE, isModelName, type SessionView } from '../protocol/session.ts';
import { TERMINAL_SUBPROTOCOL } from '../protocol/version.ts';
import { terminalText } from '../protocol/terminal-text.ts';
import { CREDENTIAL_PATTERN, TERMINAL_CLOSE, parseResumeOffset, parseTerminalAuthFrame } from '../protocol/terminal.ts';
import { TerminalHub } from './terminal.ts';
import { defaultWebRoot, serveStatic } from './static.ts';
import { ChallengeRate, ControlChallenges, type CredentialStore, type HookTokens, type LaunchCodes, LaunchTokens } from './auth.ts';
import type { EventLog } from './events.ts';
import { InboxError, type InboxManager } from './inbox.ts';
import { INBOX_LIMITS, parseResolveRequest, parseSnoozeRequest } from '../protocol/inbox.ts';
import { isInboxItemId } from '../protocol/ids.ts';
import { FULL_LOG_BYTES, SessionError, type SessionManager } from './sessions.ts';
import { SESSION_ERRORS, isEmptyActionBody, parseLaunchRequest, parseResumeRequest, parseSessionPatch, sessionIdFromPath } from '../protocol/api.ts';
import { parseGitCheckRequest } from '../protocol/git.ts';
import { checkSessionName } from '../protocol/groups.ts';
import { SPEND_CAP_LIMITS, parseSpendCapUsd } from '../protocol/spend.ts';
import { revisionTag } from '../protocol/groups.ts';
import { USAGE_LIMITS, parseUsagePrefsPatch } from '../protocol/usage.ts';
import type { UsageManager } from './usage.ts';

export const SERVER_LIMITS = {
  maxEventStreams: 32,
  /** A stream whose client doesn't read this much is closed; it resumes with Last-Event-ID. */
  maxStreamBufferBytes: 1024 * 1024,
  heartbeatMs: 25_000,
  maxConnections: 256,
  /** A connection with no request in progress (silent, or idle after one) is closed after this long. */
  idleTimeoutMs: 10_000,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  /** A terminal socket must authenticate this soon after the upgrade. */
  terminalAuthMs: 5_000,
  /** How often open terminal sockets' credentials are re-checked for expiry. */
  credentialCheckMs: 60_000,
} as const;

/** Section 5.4. */
export const TERMINAL_WS_LIMITS = { maxPayloadBytes: 64 * 1024, maxUnauthenticated: 16 } as const;

export type ServerTimings = Partial<Record<'heartbeatMs' | 'maxConnections' | 'idleTimeoutMs' | 'headersTimeoutMs' | 'requestTimeoutMs' | 'terminalAuthMs' | 'credentialCheckMs', number>>;

export interface CoordinatorServerOptions {
  version: string;
  events: EventLog;
  codes: LaunchCodes;
  credentials: CredentialStore;
  controlSecret: Buffer;
  /** Called with the launcher page name a launch code was minted for, when that code is used or expires. */
  removeLauncher?: (name: string) => void;
  /** `GET /api/state`'s body. */
  state: () => unknown;
  /** Adds the Vite dev origin (AGENT_HANGAR_DEV=1 only). */
  dev?: boolean;
  log?: (line: string) => void;
  /** Shorter limits, for tests. */
  timings?: ServerTimings;
  now?: () => number;
  /** The built dashboard; default dist/web; null serves none. */
  webRoot?: string | null;
  /** Per-session hook tokens, for the hook challenge. */
  hookTokens?: HookTokens;
  /** Limit challenge answers, one per route (dashboard and hook); tests give them a fixed clock. */
  challengeRates?: { spa: ChallengeRate; hook: ChallengeRate };
  /** The attention inbox; without it the inbox routes answer 503. */
  inbox?: InboxManager;
  /** The session registry; without it the session and group routes answer 503. */
  sessions?: SessionManager;
  /** Account usage; without it `/api/usage` answers 503. */
  usage?: UsageManager;
  /** `POST /api/control/stop` succeeded: the coordinator should stop (after the answer is sent). */
  onStop?: (options: { logout: boolean }) => void;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
} as const;

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...BASE_HEADERS, ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  // After a refused body the rest of it is never read: close the connection rather than parse it as a request.
  if (status === 413) res.setHeader('Connection', 'close');
  sendJson(res, status, { error: { code, message } });
}

/** Reads a JSON body of at most 64 KiB; `Content-Type: application/json` required. */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const text = await readBodyText(req);
  if (text === '') return {};
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) throw new HttpError(400, 'bad_json', 'the body is not acceptable JSON');
  return parsed.value;
}

/** Reads a body of at most 64 KiB as text; `Content-Type: application/json` required. */
function readBodyText(req: IncomingMessage): Promise<string> {
  const type = req.headers['content-type'];
  if (type === undefined || !/^application\/json(\s*;\s*charset=utf-8)?$/i.test(type)) {
    return Promise.reject(new HttpError(415, 'unsupported_media_type', 'requests with a body must be application/json'));
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > HTTP_LIMITS.maxBodyBytes) return Promise.reject(new HttpError(413, 'too_large', `bodies are at most ${HTTP_LIMITS.maxBodyBytes} bytes`));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      if (size > HTTP_LIMITS.maxBodyBytes) return; // already refused; the connection closes after the answer
      size += chunk.length;
      if (size > HTTP_LIMITS.maxBodyBytes) {
        chunks.length = 0;
        reject(new HttpError(413, 'too_large', `bodies are at most ${HTTP_LIMITS.maxBodyBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => reject(new HttpError(400, 'bad_request', 'the request body could not be read')));
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

export class CoordinatorServer {
  readonly #options: CoordinatorServerOptions;
  readonly #launchTokens = new LaunchTokens();
  readonly #server: Server;
  readonly #streams = new Map<ServerResponse, string>();
  readonly #challenges: ControlChallenges;
  readonly #limits: Required<ServerTimings>;
  #port = 0;
  #origins: string[] = [];
  readonly #wss: WebSocketServer;
  readonly #webRoot: string | undefined;
  readonly #terminals: TerminalHub | undefined;
  /** Authenticated terminal sockets and the credential each used, so a revoke closes them. */
  readonly #sockets = new Map<WebSocket, string>();
  #unauthenticated = 0;
  readonly #challengeRates: { spa: ChallengeRate; hook: ChallengeRate };
  readonly #credentialCheck: ReturnType<typeof setInterval>;

  constructor(options: CoordinatorServerOptions) {
    this.#options = options;
    this.#challengeRates = options.challengeRates ?? { spa: new ChallengeRate(), hook: new ChallengeRate() };
    this.#limits = { ...SERVER_LIMITS, ...options.timings };
    this.#webRoot = options.webRoot === undefined ? defaultWebRoot() : options.webRoot ?? undefined;
    this.#challenges = new ControlChallenges(options.controlSecret, options.now);
    options.credentials.onRevoke(() => this.#recheckStreams());
    // maxPayload refuses an oversized message while it is still arriving (the ws default is 100 MiB).
    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: TERMINAL_WS_LIMITS.maxPayloadBytes,
      perMessageDeflate: false,
      handleProtocols: (protocols) => (protocols.has(TERMINAL_SUBPROTOCOL) ? TERMINAL_SUBPROTOCOL : false),
    });
    this.#terminals = options.sessions === undefined ? undefined : new TerminalHub({ sessions: options.sessions, log: (l) => this.#log(l) });
    this.#server = createServer({ connectionsCheckingInterval: Math.min(1000, this.#limits.headersTimeoutMs) }, (req, res) => {
      this.#handle(req, res).catch((error: unknown) => {
        if (error instanceof HttpError) return sendError(res, error.status, error.code, error.message);
        this.#log(`internal error on ${req.method} ${(req.url ?? '').slice(0, 200)}: ${error instanceof Error ? error.message : String(error)}`);
        sendError(res, 500, 'internal', 'internal error');
      });
    });
    this.#server.headersTimeout = this.#limits.headersTimeoutMs;
    this.#server.requestTimeout = this.#limits.requestTimeoutMs;
    this.#server.keepAliveTimeout = Math.min(5000, this.#limits.idleTimeoutMs);
    this.#server.maxHeadersCount = 64;
    this.#server.maxConnections = this.#limits.maxConnections;
    // A connection that never sends a request (or stops between requests) is closed. Event streams turn this
    // off for their socket, since they are quiet by design between heartbeats.
    this.#server.on('connection', (socket) => {
      socket.setTimeout(this.#limits.idleTimeoutMs, () => socket.destroy());
    });
    this.#server.on('upgrade', (req, socket: Socket, head: Buffer) => this.#upgrade(req, socket, head));
    // Credentials also expire (idle, absolute): terminal sockets are re-checked, as event streams are on heartbeat.
    this.#credentialCheck = setInterval(() => this.#recheckStreams(), this.#limits.credentialCheckMs);
    this.#credentialCheck.unref();
  }

  get port(): number {
    return this.#port;
  }

  /** Binds `host:port`; port 0 asks the OS. Rejects with the bind error (EADDRINUSE included). */
  async listen(host: string, port: number): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.#server.once('error', onError);
      this.#server.listen({ host, port, exclusive: true }, () => {
        this.#server.off('error', onError);
        resolve();
      });
    });
    this.#port = (this.#server.address() as AddressInfo).port;
    const revoked = this.#options.credentials.bindPort(this.#port);
    if (revoked > 0) this.#options.log?.(`signed out ${revoked} dashboard tab(s) from another port; run \`agent-hangar open\` to sign in at this one`);
    this.#origins = ownOrigins(this.#port, { dev: this.#options.dev === true });
    return this.#port;
  }

  async close(): Promise<void> {
    clearInterval(this.#credentialCheck);
    this.#terminals?.closeAll();
    for (const ws of this.#wss.clients) ws.terminate();
    for (const res of this.#streams.keys()) res.end();
    this.#streams.clear();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections();
    });
  }

  #log(line: string): void {
    try {
      this.#options.log?.(line);
    } catch {
      // Logging never breaks a request.
    }
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isAllowedHost(req.headers.host, this.#port)) throw new HttpError(421, 'misdirected', 'this server answers only on its own loopback address');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') throw new HttpError(405, 'method_not_allowed', 'cross-origin requests are not supported');
    if (!url.pathname.startsWith('/api/')) {
      if ((method === 'GET' || method === 'HEAD') && serveStatic(this.#webRoot, url.pathname, res)) return;
      throw new HttpError(404, 'not_found', this.#webRoot === undefined ? 'the dashboard is not built (npm run build)' : 'not found');
    }

    const route = `${method} ${url.pathname}`;
    switch (route) {
      case 'GET /api/health': {
        const body: HealthResponse = { ok: true, protocol: HTTP_API_VERSION };
        return sendJson(res, 200, body);
      }
      case 'POST /api/auth/challenge':
        return this.#challenge(req, res);
      case 'POST /api/auth/verify': {
        // The SPA asks before it sends its credential anywhere (section 5.6); unauthenticated by design.
        this.#requireOwnOrigin(req);
        const challenge = parseSpaChallenge(await readJsonBody(req));
        if (challenge === undefined) throw new HttpError(400, 'bad_request', 'expected {id, nonce}');
        if (!this.#challengeRates.spa.take(challenge.id)) throw new HttpError(429, 'too_many_requests', 'too many challenges; try again shortly');
        return sendJson(res, 200, { proof: this.#options.credentials.proof(challenge.id, challenge.nonce, this.#port) });
      }
      case 'POST /api/auth/launch-code':
        return this.#launchCode(req, res);
      case 'POST /api/auth/exchange':
        return this.#exchange(req, res);
      case 'GET /api/state':
        this.#requireCredential(req);
        return sendJson(res, 200, this.#options.state());
      case 'GET /api/events':
        return this.#eventStream(req, res, this.#requireCredential(req));
      case 'POST /api/control/stop':
        return this.#stop(req, res);
      case 'GET /api/inbox':
        this.#requireCredential(req);
        return sendJson(res, 200, { inbox: this.#inbox().inbox(), review: this.#inbox().review() });
      default:
        if (url.pathname.startsWith('/api/hooks/')) return this.#hook(req, res, method, url.pathname);
        if (url.pathname.startsWith('/api/inbox/')) return this.#inboxRoutes(req, res, method, url.pathname);
        return this.#sessionRoutes(req, res, method, url.pathname);
    }
  }

  /** `/api/sessions…` and `/api/groups` (section 5.2). */
  async #sessionRoutes(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
    const notFound = () => new HttpError(404, 'not_found', `no route ${method} ${pathname.slice(0, 100)}`);
    const parts = pathname.split('/'); // ['', 'api', 'sessions', id?, action?, 'ack'?]
    if (parts[2] === 'usage') {
      // Account usage (section 6.13): the cards, and the two prefs the dashboard changes.
      this.#requireCredential(req);
      if (method !== 'GET') this.#requireOwnOrigin(req);
      const usage = this.#options.usage;
      if (usage === undefined) throw new HttpError(503, 'host_unavailable', 'account usage is not available');
      if (parts.length === 3 && method === 'GET') return sendJson(res, 200, usage.view());
      if (parts.length === 4 && parts[3] === 'prefs' && method === 'PATCH') {
        const patch = parseUsagePrefsPatch(await readJsonBody(req));
        if (patch === undefined) throw new HttpError(400, 'bad_request', `expected {codexPlanLimits?: boolean, warnPercent?: ${USAGE_LIMITS.warnPercent.min} to ${USAGE_LIMITS.warnPercent.max}, providers?: ["<pack>/<id>", …]}`);
        return sendJson(res, 200, usage.setPrefs(patch));
      }
      throw notFound();
    }
    if (parts[2] === 'packs' && parts.length === 3 && method === 'GET') {
      this.#requireCredential(req);
      const sessions = this.#options.sessions;
      return sendJson(res, 200, { packs: sessions === undefined ? [] : await sessions.packs() });
    }
    if (parts[2] === 'agents' && parts.length === 3 && method === 'GET') {
      this.#requireCredential(req);
      const sessions = this.#options.sessions;
      return sendJson(res, 200, { agents: sessions === undefined ? [] : await sessions.agents() });
    }
    if (parts[2] !== 'sessions' && parts[2] !== 'groups' && parts[2] !== 'git-check') throw notFound();
    if (parts.length > 6 || ((parts[2] === 'groups' || parts[2] === 'git-check') && parts.length !== 3)) throw notFound();
    this.#requireCredential(req);
    if (method !== 'GET') this.#requireOwnOrigin(req);
    const sessions = this.#options.sessions;
    if (sessions === undefined) throw new HttpError(503, 'host_unavailable', 'sessions are not available');
    try {
      if (parts[2] === 'git-check') {
        // The launcher's "git clean" note: read-only, nothing the repository configures runs (git-check.ts).
        if (method !== 'POST') throw notFound();
        const request = parseGitCheckRequest(await readJsonBody(req));
        if (request === undefined) throw new HttpError(400, 'bad_request', 'expected {cwd}');
        return sendJson(res, 200, { git: await sessions.gitCheck(request.cwd) });
      }
      if (parts[2] === 'groups') {
        if (method === 'GET') return sendJson(res, 200, { groups: sessions.groups }, { ETag: revisionTag(sessions.groups) });
        if (method !== 'PUT') throw notFound();
        // A refusal (428, 409) carries the current revision too, so the client can reload and retry.
        res.setHeader('ETag', revisionTag(sessions.groups));
        const ifMatch = req.headers['if-match'];
        const groups = sessions.putGroups(typeof ifMatch === 'string' ? ifMatch : undefined, await readJsonBody(req));
        return sendJson(res, 200, { groups }, { ETag: revisionTag(groups) });
      }
      if (parts.length === 3) {
        if (method === 'GET') return sendJson(res, 200, { sessions: sessions.views() });
        if (method !== 'POST') throw notFound();
        const body = await readJsonBody(req);
        const request = parseLaunchRequest(body);
        if (request === undefined) {
          const model = isRecord(body) ? body['model'] : undefined;
          if (model !== undefined && model !== '' && !isModelName(model)) throw new HttpError(400, 'bad_request', `Model: ${MODEL_RULE}`);
          const name = isRecord(body) ? body['name'] : undefined;
          const nameCheck = name === undefined ? undefined : checkSessionName(name);
          if (nameCheck !== undefined && !nameCheck.ok) throw new HttpError(400, 'bad_request', `Name: ${nameCheck.error}`);
          const cap = isRecord(body) ? body['spendCapUsd'] : undefined;
          if (cap !== undefined && parseSpendCapUsd(cap) === undefined) {
            throw new HttpError(400, 'bad_request', `Spend cap: a number of dollars from ${SPEND_CAP_LIMITS.minUsd} to ${SPEND_CAP_LIMITS.maxUsd}`);
          }
          throw new HttpError(400, 'bad_request', 'expected {kind, cwd, name?, groupId? or newGroup?, model?, spendCapUsd?, cols?, rows?}');
        }
        const launched = await sessions.launch(request);
        return sendJson(res, 201, { session: launched, launchToken: this.#launchTokens.issue(launched.id) });
      }
      const id = sessionIdFromPath(parts[3]);
      if (id === undefined) throw notFound();
      // Actions: stop, resume, restart (fresh), attention/ack (the only two-part one); and the log, read-only.
      if (parts[4] === 'log' && parts.length === 5) {
        if (method !== 'GET') throw notFound();
        // The full log of an ended session, as plain text (section 7); nothing while it runs (its terminal shows it).
        const log = sessions.fullLog(id);
        if (log === undefined) return sendJson(res, 200, { log: null });
        return sendJson(res, 200, { log: { text: terminalText(log.data), bytes: log.data.length, fromStart: log.startOffset === 0, limitBytes: FULL_LOG_BYTES } });
      }
      const action = parts.length === 6 ? (parts[4] === 'attention' && parts[5] === 'ack' ? 'attention/ack' : undefined) : parts[4];
      if (parts.length === 6 && action === undefined) throw notFound();
      if (action === undefined) {
        if (method === 'GET') return sendJson(res, 200, { session: sessions.view(id) });
        if (method === 'DELETE') {
          await sessions.remove(id);
          return sendJson(res, 200, { removed: id });
        }
        if (method !== 'PATCH') throw notFound();
        const patchBody = await readJsonBody(req);
        const patch = parseSessionPatch(patchBody);
        const renamed = isRecord(patchBody) && 'name' in patchBody ? checkSessionName(patchBody['name']) : undefined;
        if (patch === undefined && renamed !== undefined && !renamed.ok) throw new HttpError(400, 'bad_request', `Name: ${renamed.error}`);
        if (patch === undefined) throw new HttpError(400, 'bad_request', 'expected one or more of {name, colour, groupId, hidden}');
        return sendJson(res, 200, { session: sessions.patch(id, patch) });
      }
      if (method !== 'POST' || (action !== 'stop' && action !== 'resume' && action !== 'restart' && action !== 'attention/ack')) throw notFound();
      const actionBody = await readJsonBody(req);
      if (action === 'attention/ack') {
        sessions.acknowledge(id);
        return sendJson(res, 200, { session: sessions.view(id) });
      }
      if (action === 'stop') return sendJson(res, 200, { session: await sessions.stop(id) });
      let resumed: SessionView;
      if (action === 'restart') {
        if (!isEmptyActionBody(actionBody)) throw new HttpError(400, 'bad_request', 'expected {}: Restart fresh keeps the spend cap, which counts from $0 again');
        resumed = await sessions.restartFresh(id);
      }
      else {
        const request = parseResumeRequest(actionBody);
        if (request === undefined) throw new HttpError(400, 'bad_request', `expected {} or {spendCapUsd}: Spend cap: a number of dollars from ${SPEND_CAP_LIMITS.minUsd} to ${SPEND_CAP_LIMITS.maxUsd}`);
        resumed = await sessions.resume(id, request);
      }
      return sendJson(res, 200, { session: resumed, launchToken: this.#launchTokens.issue(resumed.id) });
    } catch (error) {
      if (error instanceof SessionError) throw new HttpError(SESSION_ERRORS[error.code], error.code, error.message);
      throw error;
    }
  }

  /**
   * `GET /api/sessions/:id/terminal?offset=<n>` upgrades (section 5.4). Checked before the upgrade: our Host, our
   * Origin, the subprotocol, the offset and the unauthenticated cap. Nothing about the session is looked at until
   * the first frame carries a valid credential.
   */
  #upgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const refuse = (status: number, reason: string) => {
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    socket.on('error', () => socket.destroy());
    if (!isAllowedHost(req.headers.host, this.#port)) return refuse(421, 'Misdirected Request');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/'); // ['', 'api', 'sessions', id, 'terminal']
    const id = parts.length === 5 && parts[1] === 'api' && parts[2] === 'sessions' && parts[4] === 'terminal' ? sessionIdFromPath(parts[3]) : undefined;
    if (id === undefined || this.#terminals === undefined) return refuse(404, 'Not Found');
    if (!isOwnOrigin(req.headers.origin, this.#origins)) return refuse(403, 'Forbidden');
    const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    if (!protocols.includes(TERMINAL_SUBPROTOCOL)) return refuse(400, 'Bad Request');
    const offset = parseResumeOffset(url.searchParams.get('offset'));
    if (offset === undefined || [...url.searchParams.keys()].some((k) => k !== 'offset')) return refuse(400, 'Bad Request');
    if (this.#unauthenticated >= TERMINAL_WS_LIMITS.maxUnauthenticated) {
      this.#log('terminal: refused an upgrade, too many sockets waiting to authenticate');
      return refuse(503, 'Service Unavailable');
    }
    socket.setTimeout(0);
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#authenticate(ws, id, offset.offset));
  }

  #authenticate(ws: WebSocket, id: string, offset: number | null): void {
    this.#unauthenticated++;
    let waiting = true;
    const done = () => {
      if (!waiting) return;
      waiting = false;
      this.#unauthenticated--;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      done();
      ws.close(TERMINAL_CLOSE.policy, 'authenticate first');
    }, this.#limits.terminalAuthMs);
    ws.on('close', done);
    ws.on('error', () => ws.terminate());
    ws.once('message', (data, isBinary) => {
      done();
      const auth = isBinary ? undefined : parseTerminalAuthFrame(String(data));
      if (auth === undefined || !auth.ok || !this.#options.credentials.verify(auth.credential)) return ws.close(TERMINAL_CLOSE.policy, 'a dashboard credential is required');
      this.#sockets.set(ws, auth.credential);
      ws.on('close', () => this.#sockets.delete(ws));
      // The tab that launched or resumed the run says so with its one-time token (5.4); a wrong one just doesn't.
      const launched = auth.launch !== undefined && this.#launchTokens.consume(id, auth.launch);
      this.#terminals!.open(id, ws, offset, launched).catch((error: unknown) => {
        this.#log(`terminal: ${error instanceof Error ? error.message : String(error)}`);
        ws.close(TERMINAL_CLOSE.restart, 'internal error');
      });
    });
  }

  #inbox(): InboxManager {
    const inbox = this.#options.inbox;
    if (inbox === undefined) throw new HttpError(503, 'host_unavailable', 'the inbox is not available');
    return inbox;
  }

  /**
   * `POST /api/hooks/:sessionId` (section 5.5): from `notify`, never a browser, so any Origin is refused. The
   * hook token is checked against that session's in constant time; an unknown session and a wrong token get the
   * same 401. A valid event is answered 204.
   */
  async #hook(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
    const parts = pathname.split('/'); // ['', 'api', 'hooks', id, 'challenge'?]
    const id = parts.length === 4 || (parts.length === 5 && parts[4] === 'challenge') ? sessionIdFromPath(parts[3]) : undefined;
    if (id === undefined || method !== 'POST') throw new HttpError(404, 'not_found', 'no such hook route');
    if (req.headers.origin !== undefined) throw new HttpError(403, 'bad_origin', 'hooks come from the agent, never a browser');
    if (parts.length === 5) {
      // notify asks first and sends its token only if the answer proves this is its coordinator.
      const challenge = parseHookChallenge(await readJsonBody(req));
      if (challenge === undefined || this.#options.hookTokens === undefined) throw new HttpError(400, 'bad_request', 'expected {nonce}');
      if (!this.#challengeRates.hook.take(id)) throw new HttpError(429, 'too_many_requests', 'too many challenges; try again shortly');
      return sendJson(res, 200, { proof: this.#options.hookTokens.proof(id, challenge.nonce, this.#port) });
    }
    const token = bearerToken(req.headers.authorization, CREDENTIAL_PATTERN);
    const text = await readBodyText(req);
    const parsed = parseHookIngress(text);
    const sessions = this.#options.sessions;
    if (token === undefined || sessions === undefined) throw new HttpError(401, 'unauthorized', 'a hook token is required');
    if (!parsed.ok) {
      if (parsed.reason === 'too_large') throw new HttpError(413, 'too_large', 'hook bodies are at most 64 KiB');
      throw new HttpError(parsed.reason === 'unsupported_version' ? 422 : 400, parsed.reason, 'the hook body is not a valid hook event');
    }
    if (!sessions.hook(id, token, parsed.body)) throw new HttpError(401, 'unauthorized', 'the hook token is not valid for this session');
    res.writeHead(204, BASE_HEADERS);
    res.end();
  }

  /**
   * `POST /api/inbox/:id/resolve` (v0.1: `acknowledged` for review items, `dismissed` for any), `…/snooze`
   * (`{minutes}`, `{nextTurn: true}` or `{off: true}`) and `…/reopen` (`{}`: undo within the undo window).
   */
  async #inboxRoutes(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
    const parts = pathname.split('/'); // ['', 'api', 'inbox', id, 'resolve' | 'snooze' | 'reopen']
    const action = parts[4];
    if (parts.length !== 5 || (action !== 'resolve' && action !== 'snooze' && action !== 'reopen') || method !== 'POST' || !isInboxItemId(parts[3])) {
      throw new HttpError(404, 'not_found', 'no such inbox route');
    }
    this.#requireCredential(req);
    this.#requireOwnOrigin(req);
    const body = await readJsonBody(req);
    const id = parts[3]!;
    let change: () => unknown;
    if (action === 'resolve') {
      const request = parseResolveRequest(body);
      if (request === undefined) throw new HttpError(400, 'bad_request', 'expected {outcome: "acknowledged" | "dismissed"}');
      change = () => this.#inbox().resolve(id, request);
    } else if (action === 'snooze') {
      const request = parseSnoozeRequest(body);
      if (request === undefined) throw new HttpError(400, 'bad_request', `expected {minutes: ${INBOX_LIMITS.minSnoozeMinutes}…${INBOX_LIMITS.maxSnoozeMinutes}}, {nextTurn: true} or {off: true}`);
      change = () => this.#inbox().snooze(id, request);
    } else {
      if (!isRecord(body) || Object.keys(body).length !== 0) throw new HttpError(400, 'bad_request', 'expected {}');
      change = () => this.#inbox().reopen(id);
    }
    try {
      return sendJson(res, 200, { item: change() });
    } catch (error) {
      if (!(error instanceof InboxError)) throw error;
      throw new HttpError(error.code === 'not_found' ? 404 : 409, error.code, error.message);
    }
  }

  /** `agent-hangar stop [--logout]`: the control handshake with its own proof role, so a launch-code proof can't stop it. */
  async #stop(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) throw new HttpError(403, 'bad_origin', 'the coordinator is stopped from the CLI, never a browser');
    const body = parseStopRequest(await readJsonBody(req));
    if (body === undefined) throw new HttpError(400, 'bad_request', 'expected the control handshake: {clientNonce, serverNonce, proof, logout?}');
    if (!this.#challenges.accept(body, this.#port, 'cli-stop')) throw new HttpError(401, 'unauthorized', 'the control proof is wrong, or its challenge expired or was used');
    if (body.logout) await this.#options.credentials.revokeAll();
    sendJson(res, 200, { stopping: true, loggedOut: body.logout });
    res.once('finish', () => this.#options.onStop?.({ logout: body.logout }));
  }

  #requireCredential(req: IncomingMessage): string {
    const token = bearerToken(req.headers.authorization, CREDENTIAL_PATTERN);
    if (token === undefined || !this.#options.credentials.verify(token)) throw new HttpError(401, 'unauthorized', 'a dashboard credential is required');
    return token;
  }

  #requireOwnOrigin(req: IncomingMessage): void {
    if (!isOwnOrigin(req.headers.origin, this.#origins)) throw new HttpError(403, 'bad_origin', 'requests that change state must come from the dashboard');
  }

  async #challenge(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) throw new HttpError(403, 'bad_origin', 'the control handshake is for the CLI, never a browser');
    const body = parseChallengeRequest(await readJsonBody(req));
    if (body === undefined) throw new HttpError(400, 'bad_request', 'expected {"clientNonce": "<64 hex>"}');
    sendJson(res, 200, this.#challenges.answer(body.clientNonce, this.#port));
  }

  async #launchCode(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) throw new HttpError(403, 'bad_origin', 'launch codes are minted by the CLI, never from a browser');
    const body = parseLaunchCodeRequest(await readJsonBody(req));
    if (body === undefined) throw new HttpError(400, 'bad_request', 'expected the control handshake: {clientNonce, serverNonce, proof, launcher?}');
    // A valid proof redeems the server nonce (single use).
    if (!this.#challenges.accept(body, this.#port)) throw new HttpError(401, 'unauthorized', 'the control proof is wrong, or its challenge expired or was used');
    const launcher = body.launcher;
    const remove = this.#options.removeLauncher;
    const { code, expiresAt } = this.#options.codes.mint(launcher !== undefined && remove !== undefined ? () => remove(launcher) : undefined);
    sendJson(res, 200, { code, expiresAt: new Date(expiresAt).toISOString() });
  }

  async #exchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.#requireOwnOrigin(req);
    const body = parseExchangeRequest(await readJsonBody(req));
    if (body === undefined) throw new HttpError(400, 'bad_request', 'expected {"code": "<launch code>"}');
    // Found and deleted in one synchronous step, before any await (section 5.6, item 3).
    if (!this.#options.codes.consume(body.code)) throw new HttpError(401, 'bad_code', 'the launch code is unknown, used or expired; run `agent-hangar open` again');
    const { credential, expiresAt } = await this.#options.credentials.issue();
    sendJson(res, 200, { credential, expiresAt: new Date(expiresAt).toISOString() });
  }

  /** Closes event streams whose credential has expired or been revoked. */
  #recheckStreams(): void {
    for (const [ws, credential] of this.#sockets) if (!this.#options.credentials.isValid(credential)) ws.close(TERMINAL_CLOSE.policy, 'signed out: the credential expired or was revoked');
    for (const [res, credential] of this.#streams) if (!this.#options.credentials.isValid(credential)) res.destroy();
  }

  #eventStream(req: IncomingMessage, res: ServerResponse, credential: string): void {
    if (this.#streams.size >= SERVER_LIMITS.maxEventStreams) throw new HttpError(503, 'too_many_streams', 'too many event streams are open');
    const events = this.#options.events;
    res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    res.flushHeaders();
    req.socket.setTimeout(0); // quiet by design between heartbeats; the heartbeat re-checks the credential instead
    this.#streams.set(res, credential);
    const write = (text: string) => {
      res.write(text);
      if (res.writableLength > SERVER_LIMITS.maxStreamBufferBytes) res.destroy(); // a client that doesn't read
    };
    const header = req.headers['last-event-id'];
    const missed = events.since(parseLastEventId(typeof header === 'string' ? header : undefined));
    if (missed === 'reset') write(encodeSseEvent(events.resetEvent()));
    else for (const event of missed) write(encodeSseEvent(event));
    const unsubscribe = events.subscribe((event) => write(encodeSseEvent(event)));
    const heartbeat = setInterval(() => {
      if (!this.#options.credentials.isValid(credential)) return void res.destroy();
      write(': keep-alive\n\n');
    }, this.#limits.heartbeatMs);
    heartbeat.unref();
    res.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      this.#streams.delete(res);
    });
  }
}
