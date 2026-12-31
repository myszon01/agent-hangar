/**
 * The dashboard's connection to its coordinator (docs/architecture.md, section 5.6). The credential lives in
 * sessionStorage only (this tab, this exact origin); other tabs of the dashboard get it over a BroadcastChannel.
 * It is sent as a bearer on every request and as the first terminal frame, never in a URL, and only to a server
 * that has just proven it is our coordinator (`POST /api/auth/verify`, section 5.6): whatever answers on this
 * origin may be something else, if Hangar moved to another port and another program took this one.
 */
import type { InboxItem } from '../../src/protocol/inbox.ts';
import type { SessionView } from '../../src/protocol/session.ts';
import type { SidebarGroup } from '../../src/protocol/groups.ts';
import { SPA_ID_PATTERN, spaProofInput } from '../../src/protocol/http.ts';

const STORAGE_KEY = 'agent-hangar.credential';
const CHANNEL = 'agent-hangar.auth';
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;

export interface DashboardState {
  sessions: SessionView[];
  sidebar: SidebarGroup[];
  inbox: InboxItem[];
  review: InboxItem[];
  host: { connected: boolean };
  warnings: { code: string; file: string; reason: string; backup?: string }[];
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

let credential: string | undefined;
/**
 * True only while this tab's server has proven it is Hangar. Storage and the channel belong to the origin, and
 * whatever serves this port next owns the origin: a page from it could ask the channel, so the credential is
 * handed over only while the server here is the one it was issued by.
 */
let trusted = false;
/** Set once an impostor answered here: the credential is gone, and the tab says why rather than "signed out". */
let impostorSeen = false;
const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(CHANNEL);
channel?.addEventListener('message', (event: MessageEvent<unknown>) => {
  const data = event.data as { type?: string; credential?: string } | null;
  if (data?.type === 'request' && credential !== undefined && trusted) channel.postMessage({ type: 'credential', credential });
  if (data?.type === 'signed-out') forget();
});

function keep(value: string): void {
  credential = value;
  impostorSeen = false;
  sessionStorage.setItem(STORAGE_KEY, value);
}

function forget(): void {
  credential = undefined;
  trusted = false;
  sessionStorage.removeItem(STORAGE_KEY);
}

/**
 * Something other than Hangar answers here: drop the credential (memory and this origin's storage, which the
 * other program can read) and tell the other tabs of this origin to do the same.
 */
function forgetForImpostor(): void {
  impostorSeen = true;
  forget();
  channel?.postMessage({ type: 'signed-out' });
}

/** Exchanges a `#code=` from the launcher page, or finds a credential in this tab or another one. */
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
  const stored = sessionStorage.getItem(STORAGE_KEY);
  if (stored !== null && CREDENTIAL.test(stored)) {
    credential = stored;
    return true;
  }
  if (channel === undefined) return false;
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: string; credential?: string } | null;
      if (data?.type !== 'credential' || typeof data.credential !== 'string' || !CREDENTIAL.test(data.credential)) return;
      channel.removeEventListener('message', onMessage);
      keep(data.credential);
      resolve(true);
    };
    channel.addEventListener('message', onMessage);
    channel.postMessage({ type: 'request' });
    setTimeout(() => {
      channel.removeEventListener('message', onMessage);
      resolve(credential !== undefined);
    }, 400);
  });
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
    trusted = false;
    if (check === 'impostor') forgetForImpostor();
    throw new ServerNotVerifiedError(check);
  }
  trusted = true;
}

/** Called when the connection to the coordinator drops: the next request checks the server again. */
export function resetServerCheck(): void {
  verified = undefined;
  trusted = false;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (credential === undefined) throw new ApiError(401, 'unauthorized', 'not signed in');
  await ensureServer();
  let res: Response;
  try {
    res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${credential}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  } catch (error) {
    resetServerCheck();
    throw error;
  }
  if (res.status === 401) forget();
  const text = await res.text();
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
export function followEvents(onEvent: (type: string) => void, onSignedOut: () => void): () => void {
  // Event types: the server's, plus `connected`, `disconnected` and `impostor` (a server that failed the check).
  let stopped = false;
  let controller: AbortController | undefined;
  const run = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        if (credential === undefined) return impostorSeen ? onEvent('impostor') : onSignedOut();
        await ensureServer();
        const res = await fetch('/api/events', { headers: { Authorization: `Bearer ${credential}`, Accept: 'text/event-stream' }, signal: controller.signal });
        if (res.status === 401) {
          forget();
          return onSignedOut();
        }
        if (!res.ok || res.body === null) throw new Error(`events: ${res.status}`);
        onEvent('connected');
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
      if (!stopped) await new Promise((r) => setTimeout(r, 1000));
    }
  };
  void run();
  return () => {
    stopped = true;
    controller?.abort();
  };
}
