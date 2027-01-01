/**
 * `notify <agent>:<event> [json-arg]` (docs/architecture.md, section 6.2): the hook command an agent runs. It
 * reports one event to the coordinator and never gets in the agent's way:
 * - without AGENT_HANGAR_SESSION_ID, AGENT_HANGAR_URL and AGENT_HANGAR_HOOK_TOKEN it exits 0 at once (a session
 *   Hangar didn't start);
 * - the payload is stdin (Claude Code) or the last argument (Codex), at most 64 KiB, the rest discarded;
 * - the token goes only to a listener that first proves it is this session's coordinator: it answers a challenge
 *   with an HMAC keyed by the token's hash (section 5.5). Something else on the old port gets a nonce, never the
 *   token. The coordinator is the one coordinator.json names now (AGENT_HANGAR_DISCOVERY), so a coordinator that
 *   came back on another port is followed; then the URL the session was started with;
 * - 750 ms in all; any failure is silent and exits 0;
 * - nothing on stdout ever (Claude reads some hooks' stdout), nothing on stderr unless AGENT_HANGAR_DEBUG=1;
 * - it never returns a hook decision or exits 2.
 * It imports only `node:` built-ins and src/protocol, so it starts fast (ESLint enforces this).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_LIMITS, HOOK_PROOF_PATTERN, encodeHookIngress, hookProofInput } from '../protocol/events.ts';
import { HTTP_LIMITS, parseDiscoveryFile } from '../protocol/http.ts';
import { topLevelStringField } from '../protocol/json.ts';
import { isSessionId } from '../protocol/ids.ts';
import { isAgentKind, type AgentKind } from '../protocol/session.ts';

/**
 * maxPayloadBytes is what notify parses and sends; a bigger payload (a large command or tool result) is read up to
 * maxScanBytes only to find its top-level tool_use_id and tool_name, which come after the tool's input.
 */
export const NOTIFY_LIMITS = { totalMs: 750, stdinMs: 400, maxPayloadBytes: HOOK_LIMITS.maxBodyBytes - 1024, maxScanBytes: 1024 * 1024 } as const;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface NotifyTarget {
  /** Where to report, in order: the coordinator discovery names now, then the one the session started with. */
  origins: string[];
  token: string;
  sessionId: string;
}

/** The coordinator to report to, from the environment; undefined when anything is missing or not loopback. */
export function notifyTarget(env: NodeJS.ProcessEnv): NotifyTarget | undefined {
  const sessionId = env['AGENT_HANGAR_SESSION_ID'];
  const base = env['AGENT_HANGAR_URL'];
  const token = env['AGENT_HANGAR_HOOK_TOKEN'];
  if (sessionId === undefined || base === undefined || token === undefined) return undefined;
  if (!isSessionId(sessionId) || !TOKEN_PATTERN.test(token)) return undefined;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  // Only our own loopback coordinator: the token never goes anywhere else.
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.port === '' || url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    return undefined;
  }
  const origins = [url.origin];
  const discovered = discoveredOrigin(env['AGENT_HANGAR_DISCOVERY']);
  if (discovered !== undefined && discovered !== url.origin) origins.unshift(discovered);
  return { origins, token, sessionId };
}

/** The origin coordinator.json names, read bounded and validated; undefined if there is none. */
function discoveredOrigin(file: string | undefined): string | undefined {
  if (file === undefined || !path.isAbsolute(file) || path.basename(file) !== 'coordinator.json') return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(HTTP_LIMITS.maxDiscoveryBytes + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const discovery = parseDiscoveryFile(buffer.subarray(0, read).toString('utf8'));
    if (discovery === undefined) return undefined;
    return `http://${discovery.host === '::1' ? '[::1]' : discovery.host}:${discovery.port}`;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** True if the listener at `origin` proves it holds this session's token hash (section 5.5). */
async function verify(origin: string, target: NotifyTarget, signal: AbortSignal): Promise<boolean> {
  const nonce = randomBytes(24).toString('base64url');
  const ask = () =>
    fetch(`${origin}/api/hooks/${target.sessionId}/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
      redirect: 'error',
      signal,
    });
  let res = await ask();
  if (res.status === 429) {
    // Busy (rate limited): once more after a short pause, within the same time budget.
    await res.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 100));
    res = await ask();
  }
  if (res.status !== 200 || res.body === null) {
    await res.body?.cancel();
    return false;
  }
  // Read at most 1 KiB: a listener that streams forever or sends a huge body gets nothing more from us.
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 1024) {
      await reader.cancel();
      return false;
    }
    parts.push(value);
  }
  const text = Buffer.concat(parts).toString('utf8');
  let proof: unknown;
  try {
    proof = (JSON.parse(text) as { proof?: unknown }).proof;
  } catch {
    return false;
  }
  if (typeof proof !== 'string' || !HOOK_PROOF_PATTERN.test(proof)) return false;
  const key = createHash('sha256').update(target.token).digest();
  const port = Number(new URL(origin).port);
  const expected = createHmac('sha256', key).update(hookProofInput(target.sessionId, nonce, port)).digest();
  return timingSafeEqual(expected, Buffer.from(proof, 'hex'));
}

/** `claude:stop` → {agent, event}; undefined for anything else. */
export function parseEventArg(arg: string | undefined): { agent: AgentKind; event: string } | undefined {
  if (arg === undefined) return undefined;
  const match = /^([a-z]+):([a-z][a-z0-9-]{0,39})$/.exec(arg);
  if (match === null || !isAgentKind(match[1])) return undefined;
  return { agent: match[1], event: match[2]! };
}

/**
 * The payload as JSON, or null for none, invalid JSON or an oversized one (the event still counts). An oversized
 * or invalid one keeps its top-level `tool_use_id`, read before the cut, so a tool call's end can still be matched
 * to its call (section 6.3): `{tool_use_id, hangar_cut: true}`.
 */
export function parsePayload(text: string): unknown {
  if (text.trim() === '') return null;
  if (Buffer.byteLength(text) <= NOTIFY_LIMITS.maxPayloadBytes) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // fall through: keep the ID if there is one
    }
  }
  // Only what notify reads (readStdin stops at the scan limit), whatever the caller passes.
  const scanned = text.slice(0, NOTIFY_LIMITS.maxScanBytes);
  const id = topLevelStringField(scanned, 'tool_use_id', 128);
  if (id === undefined || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return null;
  const tool = topLevelStringField(scanned, 'tool_name', 128);
  return { tool_use_id: id, ...(tool !== undefined && /^[A-Za-z0-9_.:-]{1,128}$/.test(tool) && { tool_name: tool }), hangar_cut: true };
}

/** Reads stdin up to the payload limit, for at most `ms`; a terminal or a closed stdin gives ''. */
export function readStdin(stdin: NodeJS.ReadStream, ms: number): Promise<string> {
  if (stdin.isTTY === true) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.removeAllListeners('data');
      stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, ms);
    stdin.on('data', (chunk: Buffer) => {
      if (size + chunk.length > NOTIFY_LIMITS.maxScanBytes + 1) {
        chunks.push(chunk.subarray(0, NOTIFY_LIMITS.maxScanBytes + 1 - size));
        size = NOTIFY_LIMITS.maxScanBytes + 1;
        finish();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    stdin.once('end', finish);
    stdin.once('error', finish);
  });
}

export interface NotifyIo {
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadStream;
  debug: (line: string) => void;
}

/** Runs notify; always resolves to 0. */
export async function runNotify(argv: readonly string[], io: NotifyIo): Promise<number> {
  const started = Date.now();
  try {
    const target = notifyTarget(io.env);
    if (target === undefined) return 0;
    const event = parseEventArg(argv[0]);
    if (event === undefined) {
      io.debug(`notify: ignoring unknown event ${JSON.stringify(argv[0] ?? '')}`);
      return 0;
    }
    const text = argv.length > 1 ? argv[argv.length - 1]! : await readStdin(io.stdin, NOTIFY_LIMITS.stdinMs);
    await sendHook(target, encodeHookIngress(event.agent, event.event, parsePayload(text)), NOTIFY_LIMITS.totalMs - (Date.now() - started), io.debug);
  } catch (error) {
    io.debug(`notify: ${error instanceof Error ? error.message : String(error)}`);
  }
  return 0;
}

/**
 * Sends one hook body to the first listener that proves it is this session's coordinator, within `budgetMs`.
 * True if a coordinator took it. Never throws.
 */
export async function sendHook(target: NotifyTarget, body: string, budgetMs: number, debug: (line: string) => void): Promise<boolean> {
  const started = Date.now();
  try {
    const signal = AbortSignal.timeout(Math.max(50, budgetMs));
    for (const [index, origin] of target.origins.entries()) {
      // Each candidate gets its share of what is left for its challenge, so one that stalls can't use it all.
      const share = Math.max(50, Math.floor((budgetMs - (Date.now() - started)) / (target.origins.length - index)));
      const proven = await verify(origin, target, AbortSignal.any([signal, AbortSignal.timeout(share)])).catch(() => false);
      if (!proven) {
        debug(`notify: ${origin} is not this session's coordinator; nothing sent`);
        continue;
      }
      const res = await fetch(`${origin}/api/hooks/${target.sessionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.token}` },
        body,
        redirect: 'error',
        signal,
      });
      if (!res.ok) debug(`notify: the coordinator answered ${res.status}`);
      await res.body?.cancel();
      return res.ok;
    }
  } catch (error) {
    debug(`notify: ${error instanceof Error ? error.message : String(error)}`);
  }
  return false;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const debug = process.env['AGENT_HANGAR_DEBUG'] === '1' ? (line: string) => process.stderr.write(`${line}\n`) : () => {};
  void runNotify(process.argv.slice(2), { env: process.env, stdin: process.stdin, debug }).then((code) => process.exit(code));
}
