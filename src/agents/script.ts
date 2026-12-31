/**
 * The hook delivery shared by the in-process integrations (OpenCode's plugin, pi's extension; sections 6.5 and
 * 6.6): a small ES module, generated per session, that runs Hangar's `notify` with the event name and a JSON
 * payload as its last argument. It is spawned with an argument array (no shell), detached from the agent's
 * stdio, and never awaited: a missing coordinator never slows the agent down. Only the fields Hangar reads are
 * sent, each bounded here before it leaves the agent.
 */

/** JavaScript source for `function send(event, payload)`, bound to this session's notify command. */
import { cleanText } from '../protocol/json.ts';

export function notifySender(kind: string, notifyCommand: readonly string[]): string {
  return `import { spawn } from 'node:child_process';

const NOTIFY = ${JSON.stringify(notifyCommand)};

/** Short text for Hangar: at most 300 characters. */
function clip(value) {
  return typeof value === 'string' ? value.slice(0, 300) : undefined;
}

function send(event, payload) {
  try {
    const child = spawn(NOTIFY[0], [...NOTIFY.slice(1), ${JSON.stringify(`${kind}:`)} + event, JSON.stringify(payload)], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Hangar is optional: the agent carries on.
  }
}
`;
}

/** A string field of an untrusted hook payload, cleaned and bounded; undefined when absent or empty. */
export function payloadText(payload: unknown, key: string, maxChars = 300): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  if (typeof value !== 'string') return undefined;
  const text = cleanText(value, maxChars).trim();
  return text === '' ? undefined : text;
}

/** A reported spend: a finite, non-negative number of dollars below a sanity bound. */
export function payloadSpend(payload: unknown): number | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)['spendUsd'];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e6 ? value : undefined;
}
