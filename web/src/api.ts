/**
 * The dashboard's connection to its coordinator (docs/architecture.md, section 5.6). The credential lives in
 * sessionStorage only (this tab, this exact origin); other tabs of the dashboard get it over a BroadcastChannel.
 * It is sent as a bearer on every request and as the first terminal frame, never in a URL.
 */
import type { InboxItem } from '../../src/protocol/inbox.ts';
import type { SessionView } from '../../src/protocol/session.ts';
import type { SidebarGroup } from '../../src/protocol/groups.ts';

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
const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(CHANNEL);
channel?.addEventListener('message', (event: MessageEvent<unknown>) => {
  const data = event.data as { type?: string; credential?: string } | null;
  if (data?.type === 'request' && credential !== undefined) channel.postMessage({ type: 'credential', credential });
  if (data?.type === 'signed-out') forget();
});

function keep(value: string): void {
  credential = value;
  sessionStorage.setItem(STORAGE_KEY, value);
}

function forget(): void {
  credential = undefined;
  sessionStorage.removeItem(STORAGE_KEY);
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

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (credential === undefined) throw new ApiError(401, 'unauthorized', 'not signed in');
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${credential}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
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
  let stopped = false;
  let controller: AbortController | undefined;
  const run = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        if (credential === undefined) return onSignedOut();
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
      } catch {
        // Reconnect below.
      }
      // The stream ended or failed (the coordinator stopped or restarted): say so until it is back.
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
