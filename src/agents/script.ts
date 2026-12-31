/**
 * The hook delivery shared by the in-process integrations (OpenCode's plugin, pi's extension; sections 6.5 and
 * 6.6): a small ES module, generated per session, that runs Hangar's `notify` with the event name and a JSON
 * payload as its last argument. It is spawned with an argument array (no shell), detached from the agent's
 * stdio, and never awaited: a missing coordinator never slows the agent down. Only the fields Hangar reads are
 * sent, each bounded here before it leaves the agent. The module removes Hangar's hook variables from the agent's
 * process.env when it loads (sections 6.5, 6.6): both agents build their tools' environment from process.env
 * when a tool runs, after plugins load, so tools and nested agents never see the token.
 */

/** JavaScript source for `function send(event, payload)`, bound to this session's notify command. */
import { cleanText } from '../protocol/json.ts';

export function notifySender(kind: string, notifyCommand: readonly string[]): string {
  return `import { spawn } from 'node:child_process';

const NOTIFY = ${JSON.stringify(notifyCommand)};

// Hangar's hook variables are taken out of the agent's environment as soon as this module loads, so the agent's
// tools and child processes (a nested agent included) don't inherit the hook token and can't report as this
// session. Only notify, run from here, gets them. Kept on globalThis, so a re-import after the agent reloads its
// plugins finds them again.
const KEY = Symbol.for('agent-hangar.hook-env');
const HOOK_ENV = (globalThis[KEY] ??= (() => {
  const taken = {};
  for (const name of ['AGENT_HANGAR_SESSION_ID', 'AGENT_HANGAR_URL', 'AGENT_HANGAR_DISCOVERY', 'AGENT_HANGAR_HOOK_TOKEN']) {
    if (typeof process.env[name] === 'string') taken[name] = process.env[name];
    delete process.env[name];
  }
  return taken;
})());

/** Short text for Hangar: at most 300 characters. */
function clip(value) {
  return typeof value === 'string' ? value.slice(0, 300) : undefined;
}

function send(event, payload) {
  // Not started by Hangar (or a nested copy of the agent, which inherited no token): nothing to report.
  if (HOOK_ENV.AGENT_HANGAR_HOOK_TOKEN === undefined) return;
  try {
    const child = spawn(NOTIFY[0], [...NOTIFY.slice(1), ${JSON.stringify(`${kind}:`)} + event, JSON.stringify(payload)], { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...HOOK_ENV } });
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
  // Cut visibly: a message longer than the limit ends in "…", so it is never shown as the whole message.
  const full = cleanText(value, maxChars + 1).trim();
  const text = full.length > maxChars ? `${cleanText(full, maxChars - 1).trimEnd()}…` : full;
  return text === '' ? undefined : text;
}

/** A reported spend: a finite, non-negative number of dollars below a sanity bound. */
export function payloadSpend(payload: unknown): number | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const value = (payload as Record<string, unknown>)['spendUsd'];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e6 ? value : undefined;
}
