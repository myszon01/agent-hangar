/**
 * Versioned envelopes for hook ingress (section 5.5) and SSE events (section 5.3).
 * Pure, shared with `notify` and the dashboard.
 */

import { isRecord, parseJsonStrict } from './json.ts';
import { isAgentKind, type AgentKind } from './session.ts';
import { utf8ByteLength } from './terminal.ts';

/** Version of the `POST /api/hooks/:sessionId` body. `notify` from an installed copy sends its own version. */
export const HOOK_INGRESS_VERSION = 1;
export const HOOK_LIMITS = { maxBodyBytes: 64 * 1024, maxDepth: 32 } as const;

export interface HookIngress {
  v: typeof HOOK_INGRESS_VERSION;
  agent: AgentKind;
  /** The agent's event name as the hook config passes it, e.g. `notification`, `stop`, `pre-tool-use`. */
  event: string;
  /** The agent's own payload, untrusted; only the adapter's parseHook interprets it. */
  payload: unknown;
}

export type HookIngressResult =
  | { ok: true; body: HookIngress }
  | { ok: false; reason: 'too_large' | 'not_json' | 'forbidden_key' | 'not_object' | 'unsupported_version' | 'bad_field' | 'too_deep' };

const EVENT_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

function depth(value: unknown, limit: number): number {
  // Iterative, so a deeply nested payload can't overflow the stack.
  let max = 0;
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop()!;
    if (d > max) max = d;
    if (max > limit) return max;
    if (typeof v === 'object' && v !== null) for (const child of Object.values(v)) stack.push([child, d + 1]);
  }
  return max;
}

export function parseHookIngress(raw: string): HookIngressResult {
  if (raw.length > HOOK_LIMITS.maxBodyBytes || utf8ByteLength(raw) > HOOK_LIMITS.maxBodyBytes) return { ok: false, reason: 'too_large' };
  const parsed = parseJsonStrict(raw);
  if (!parsed.ok) return parsed;
  const body = parsed.value;
  if (!isRecord(body)) return { ok: false, reason: 'not_object' };
  if (body.v !== HOOK_INGRESS_VERSION) return { ok: false, reason: 'unsupported_version' };
  const keys = Object.keys(body).sort().join(',');
  if (keys !== 'agent,event,payload,v' && keys !== 'agent,event,v') return { ok: false, reason: 'bad_field' };
  if (!isAgentKind(body.agent) || typeof body.event !== 'string' || !EVENT_PATTERN.test(body.event)) return { ok: false, reason: 'bad_field' };
  if (depth(body.payload, HOOK_LIMITS.maxDepth) > HOOK_LIMITS.maxDepth) return { ok: false, reason: 'too_deep' };
  return { ok: true, body: { v: HOOK_INGRESS_VERSION, agent: body.agent, event: body.event, payload: body.payload ?? null } };
}

export function encodeHookIngress(agent: AgentKind, event: string, payload: unknown): string {
  return JSON.stringify({ v: HOOK_INGRESS_VERSION, agent, event, payload });
}

// ---------------------------------------------------------------------------------------------------------
// SSE

export const SSE_EVENT_VERSION = 1;

export const SSE_EVENT_TYPES = [
  'session.created', 'session.updated', 'session.exited', 'session.removed', 'attention.changed', 'inbox.created',
  'inbox.updated', 'groups.changed', 'settings.changed', 'packs.changed', 'usage.updated', 'warning', 'reset',
] as const;
export type SseEventType = (typeof SSE_EVENT_TYPES)[number];

export interface SseEvent<T = unknown> {
  v: typeof SSE_EVENT_VERSION;
  /** Monotonic per coordinator instance. */
  id: number;
  instanceId: string;
  type: SseEventType;
  data: T;
}

/** One SSE message. The `id:` line is `<instanceId>:<id>` so Last-Event-ID names both. */
export function encodeSseEvent(event: SseEvent): string {
  const data = JSON.stringify(event);
  return `id: ${event.instanceId}:${event.id}\nevent: ${event.type}\ndata: ${data}\n\n`;
}

/** Parses Last-Event-ID; anything malformed means "send reset". */
export function parseLastEventId(header: string | undefined): { instanceId: string; id: number } | undefined {
  if (header === undefined) return undefined;
  const match = /^([A-Za-z0-9_-]{1,64}):(0|[1-9][0-9]{0,15})$/.exec(header.trim());
  if (match === null) return undefined;
  const id = Number(match[2]);
  return Number.isSafeInteger(id) ? { instanceId: match[1]!, id } : undefined;
}

// ---------------------------------------------------------------------------------------------------------
// Hook challenge (section 5.5): `notify` sends its token only to a listener that proves it is our coordinator.

export const HOOK_CHALLENGE_PROTOCOL = 'agent-hangar/hook/v1';
export const HOOK_NONCE_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;
export const HOOK_PROOF_PATTERN = /^[0-9a-f]{64}$/;

/**
 * What the coordinator signs for `POST /api/hooks/:id/challenge`: HMAC-SHA256 keyed by the SHA-256 of the
 * session's hook token (the coordinator keeps only that hash; a listener without it can't answer). The session,
 * the hook's nonce and the port the coordinator itself listens on are bound in, so a squatter on another port
 * can't relay the real coordinator's answer.
 */
export function hookProofInput(sessionId: string, nonce: string, port: number): string {
  return `${HOOK_CHALLENGE_PROTOCOL}\0${sessionId}\0${nonce}\0${port}`;
}

export function parseHookChallenge(body: unknown): { nonce: string } | undefined {
  if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body['nonce'] !== 'string' || !HOOK_NONCE_PATTERN.test(body['nonce'])) return undefined;
  return { nonce: body['nonce'] };
}
