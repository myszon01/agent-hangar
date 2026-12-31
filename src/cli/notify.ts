/**
 * `notify <agent>:<event> [json-arg]` (docs/architecture.md, section 6.2): the hook command an agent runs. It
 * reports one event to the coordinator and never gets in the agent's way:
 * - without AGENT_HANGAR_SESSION_ID, AGENT_HANGAR_URL and AGENT_HANGAR_HOOK_TOKEN it exits 0 at once (a session
 *   Hangar didn't start);
 * - the payload is stdin (Claude Code) or the last argument (Codex), at most 64 KiB, the rest discarded;
 * - one POST, 750 ms in all; any failure is silent and exits 0;
 * - nothing on stdout ever (Claude reads some hooks' stdout), nothing on stderr unless AGENT_HANGAR_DEBUG=1;
 * - it never returns a hook decision or exits 2.
 * It imports only `node:` built-ins and src/protocol, so it starts fast (ESLint enforces this).
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HOOK_LIMITS, encodeHookIngress } from '../protocol/events.ts';
import { isSessionId } from '../protocol/ids.ts';
import { isAgentKind, type AgentKind } from '../protocol/session.ts';

export const NOTIFY_LIMITS = { totalMs: 750, stdinMs: 400, maxPayloadBytes: HOOK_LIMITS.maxBodyBytes - 1024 } as const;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface NotifyTarget {
  url: string;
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
  return { url: `${url.origin}/api/hooks/${sessionId}`, token, sessionId };
}

/** `claude:stop` → {agent, event}; undefined for anything else. */
export function parseEventArg(arg: string | undefined): { agent: AgentKind; event: string } | undefined {
  if (arg === undefined) return undefined;
  const match = /^([a-z]+):([a-z][a-z0-9-]{0,39})$/.exec(arg);
  if (match === null || !isAgentKind(match[1])) return undefined;
  return { agent: match[1], event: match[2]! };
}

/** The payload as JSON, or null for none, invalid JSON or an oversized one (the event still counts). */
export function parsePayload(text: string): unknown {
  if (text.trim() === '' || Buffer.byteLength(text) > NOTIFY_LIMITS.maxPayloadBytes) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Reads stdin up to the payload limit, for at most `ms`; a terminal or a closed stdin gives ''. */
function readStdin(stdin: NodeJS.ReadStream, ms: number): Promise<string> {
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
      if (size + chunk.length > NOTIFY_LIMITS.maxPayloadBytes + 1) {
        chunks.push(chunk.subarray(0, NOTIFY_LIMITS.maxPayloadBytes + 1 - size));
        size = NOTIFY_LIMITS.maxPayloadBytes + 1;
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
    const body = encodeHookIngress(event.agent, event.event, parsePayload(text));
    const remaining = Math.max(50, NOTIFY_LIMITS.totalMs - (Date.now() - started));
    const res = await fetch(target.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.token}` },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(remaining),
    });
    if (!res.ok) io.debug(`notify: the coordinator answered ${res.status}`);
    await res.body?.cancel();
  } catch (error) {
    io.debug(`notify: ${error instanceof Error ? error.message : String(error)}`);
  }
  return 0;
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
