/**
 * The dashboard's connection to its coordinator (docs/architecture.md, section 5.6). The credential lives in
 * this tab's memory only (see below). It is sent as a bearer on every request and as the first terminal frame, never in a URL, and only to a server
 * that has just proven it is our coordinator (`POST /api/auth/verify`, section 5.6): whatever answers on this
 * origin may be something else, if Hangar moved to another port and another program took this one.
 */
import type { InboxItem } from '../../src/protocol/inbox.ts';
import type { SessionView } from '../../src/protocol/session.ts';
import type { GroupModel, SidebarGroup } from '../../src/protocol/groups.ts';
import { SPA_ID_PATTERN, spaProofInput } from '../../src/protocol/http.ts';
import type { UsageState } from './UsagePanel.tsx';

const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;

export interface DashboardState {
  sessions: SessionView[];
  sidebar: SidebarGroup[];
  /** The custom groups and collapsed buckets, with the revision a `PUT /api/groups` must name (If-Match). */
  groups: GroupModel;
  inbox: InboxItem[];
  review: InboxItem[];
  host: { connected: boolean };
  /** Account usage (section 6.13); absent from a coordinator older than 8c. */
  usage?: UsageState;
  warnings: { code: string; file: string; reason: string; backup?: string; renamed?: { from: string; to: string }[] }[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The credential is kept in this tab's memory only: never in sessionStorage, localStorage or IndexedDB, and never
 * handed to another tab. Whatever serves this port while Hangar is down owns the origin and can read anything the
 * browser keeps for it, or open a page that is same-origin with Hangar once it returns (section 5.6, threat
 * model). So a reload or a new tab signs in again with `agent-hangar open`.
 */
let credential: string | undefined;
/** Set once an impostor answered here: the credential is gone, and the tab says why rather than "signed out". */
let impostorSeen = false;

// Builds before this one kept the credential in sessionStorage: remove it.
try {
  sessionStorage.removeItem('agent-hangar.credential');
} catch {
  // Storage may be unavailable; nothing to remove then.
}

function keep(value: string): void {
  credential = value;
  impostorSeen = false;
}

function forget(): void {
  credential = undefined;
}

/** Something other than Hangar answers here: drop the credential, and say why. */
function forgetForImpostor(): void {
  impostorSeen = true;
  forget();
}

/** Exchanges a `#code=` from the launcher page (`agent-hangar open`); there is no other way in. */
export async function signIn(): Promise<boolean> {
  const code = /^#code=([A-Za-z0-9_-]{1,64})$/.exec(location.hash)?.[1];
  if (code !== undefined) {
    // The code is single use and already being spent: drop it from the address bar first.
    history.replaceState(null, '', location.pathname);
    const res = await fetch('/api/auth/exchange', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    if (res.ok) {
      const body = (await res.json()) as { credential?: unknown };
      if (typeof body.credential === 'string' && CREDENTIAL.test(body.credential)) {
        keep(body.credential);
        return true;
      }
    }
  }
  return credential !== undefined;
}

export function currentCredential(): string | undefined {
  return credential;
}

/** What the last server check found: `impostor` means something answered here but couldn't prove it is Hangar. */
export type ServerCheck = 'ok' | 'impostor' | 'unreachable';
export class ServerNotVerifiedError extends Error {
  readonly check: Exclude<ServerCheck, 'ok'>;
  constructor(check: Exclude<ServerCheck, 'ok'>) {
    super(check === 'impostor' ? 'something other than Hangar is answering at this address' : 'Hangar is not reachable at this address');
    this.check = check;
  }
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
let verified: Promise<ServerCheck> | undefined;

async function checkServer(value: string): Promise<ServerCheck> {
  const inner = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  const id = hex(await crypto.subtle.digest('SHA-256', encoder.encode(hex(inner))));
  const nonceBytes = crypto.getRandomValues(new Uint8Array(24));
  const nonce = btoa(String.fromCharCode(...nonceBytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  let res: Response;
  try {
    res = await fetch('/api/auth/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, nonce }), cache: 'no-store' });
  } catch {
    return 'unreachable';
  }
  if (res.status === 429) return 'unreachable';
  let proof: unknown;
  try {
    proof = res.ok ? ((await res.json()) as { proof?: unknown }).proof : undefined;
  } catch {
    proof = undefined;
  }
  if (typeof proof !== 'string' || !SPA_ID_PATTERN.test(proof)) return 'impostor';
  const key = await crypto.subtle.importKey('raw', inner, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const port = Number(location.port || (location.protocol === 'https:' ? 443 : 80));
  const proofBytes = new Uint8Array(proof.match(/../g)!.map((b) => parseInt(b, 16)));
  return (await crypto.subtle.verify('HMAC', key, proofBytes, encoder.encode(spaProofInput(id, nonce, port)))) ? 'ok' : 'impostor';
}

/**
 * Resolves once this origin's server has proven it is our coordinator; the result is kept until the connection
 * drops (`resetServerCheck`), then asked again. Throws ServerNotVerifiedError otherwise: nothing is sent.
 */
export async function ensureServer(): Promise<void> {
  if (credential === undefined) throw new ApiError(401, 'unauthorized', 'not signed in');
  verified ??= checkServer(credential);
  const check = await verified;
  if (check !== 'ok') {
    verified = undefined;
    if (check === 'impostor') forgetForImpostor();
    throw new ServerNotVerifiedError(check);
  }
}

/** Called when the connection to the coordinator drops: the next request checks the server again. */
export function resetServerCheck(): void {
  verified = undefined;
}

/** How long a request waits for the coordinator's answer by default before it gives up (the launch uses it). */
export const REQUEST_TIMEOUT_MS = 30_000;

/** True for the error `api` throws when its `signal` was aborted by the caller (not a timeout). */
export function isAborted(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'aborted';
}

/**
 * A request to the coordinator. `options.signal` cancels it (the error is then `isAborted`); `options.timeoutMs`
 * gives up after that long with an ApiError whose code is `timeout`. Aborting only stops waiting: a request the
 * coordinator already has may still be carried out (a launch may still start its session, which then appears
 * in the sidebar like any other).
 */
export async function api<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
  if (credential === undefined) throw new ApiError(401, 'unauthorized', 'not signed in');
  await ensureServer();
  const timeout = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
  const signals = [options.signal, timeout].filter((s): s is AbortSignal => s !== undefined);
  const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  const stopped = () => {
    if (options.signal?.aborted) return new ApiError(0, 'aborted', 'cancelled');
    if (timeout?.aborted) return new ApiError(0, 'timeout', `Hangar didn't answer within ${Math.round(options.timeoutMs! / 1000)} s.`);
    return undefined;
  };
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, {
      method,
      headers: { ...headers, Authorization: `Bearer ${credential}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(signal !== undefined && { signal }),
    });
    text = await res.text();
  } catch (error) {
    const reason = stopped();
    if (reason !== undefined) throw reason;
    resetServerCheck();
    throw error;
  }
  if (res.status === 401) forget();
  const json = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  if (!res.ok) {
    const error = (json['error'] ?? {}) as { code?: string; message?: string };
    throw new ApiError(res.status, error.code ?? 'error', error.message ?? `request failed (${res.status})`);
  }
  return json as T;
}

/**
 * Follows `GET /api/events` (read with fetch, so the credential is a header) and calls `onEvent` for each event
 * type. Reconnects after a second, until the returned function is called.
 */
/**
 * Delay before reconnect attempt `n` (0-based): 250 ms doubling to 10 s, each with ±25% jitter so tabs that lost the
 * same coordinator don't all come back at once (section 7).
 */
export function reconnectDelay(n: number, random: () => number = Math.random): number {
  const base = Math.min(10_000, 250 * 2 ** Math.min(n, 6));
  return Math.round(base * (0.75 + random() * 0.5));
}

/** Asks every reconnect wait (the event stream and terminals) to try now: the "Retry now" button, `online`. */
export function retryConnectionsNow(): void {
  window.dispatchEvent(new Event(RETRY_NOW));
}
export const RETRY_NOW = 'agent-hangar:retry-now';

export function followEvents(onEvent: (type: string) => void, onSignedOut: () => void): () => void {
  // Event types: the server's, plus `connected`, `disconnected` and `impostor` (a server that failed the check).
  let stopped = false;
  let controller: AbortController | undefined;
  /** The last event's id: sent back on reconnect, so the server sends only what was missed (or `reset`). */
  let lastEventId: string | undefined;
  let attempts = 0;
  const run = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        if (credential === undefined) return impostorSeen ? onEvent('impostor') : onSignedOut();
        await ensureServer();
        const res = await fetch('/api/events', {
          headers: { Authorization: `Bearer ${credential}`, Accept: 'text/event-stream', ...(lastEventId !== undefined && { 'Last-Event-ID': lastEventId }) },
          signal: controller.signal,
        });
        if (res.status === 401) {
          forget();
          return onSignedOut();
        }
        if (!res.ok || res.body === null) throw new Error(`events: ${res.status}`);
        onEvent('connected');
        attempts = 0;
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const type = /^event: (.+)$/m.exec(block)?.[1];
            const id = /^id: ([A-Za-z0-9_-]{1,64}:[0-9]{1,16})$/m.exec(block)?.[1];
            if (id !== undefined) lastEventId = id;
            if (type !== undefined) onEvent(type);
          }
        }
      } catch (error) {
        // Reconnect below.
        if (error instanceof ServerNotVerifiedError && error.check === 'impostor') {
          // The credential is already forgotten (ensureServer): this tab is done here. Hangar issues a new one
          // at its new address (`agent-hangar open`), and refuses this one anywhere but the port it was issued on.
          if (!stopped) onEvent('impostor');
          return;
        }
      }
      // The stream ended or failed (the coordinator stopped or restarted): check the server again before the next
      // request, and say so until it is back.
      resetServerCheck();
      if (!stopped) onEvent('disconnected');
      if (!stopped) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            window.removeEventListener(RETRY_NOW, wake);
            window.removeEventListener('online', wake);
            resolve();
          };
          const timer = setTimeout(wake, reconnectDelay(attempts++));
          window.addEventListener(RETRY_NOW, wake);
          window.addEventListener('online', wake);
        });
      }
    }
  };
  void run();
  return () => {
    stopped = true;
    controller?.abort();
  };
}
