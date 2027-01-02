/**
 * OpenCode, opencode-ai 1.19.6 (docs/architecture.md, sections 6.5 and 6.11): the only module that knows its
 * flags and plugin API. Verified at tag v1.19.6 (commit f4e363c); citations in section 6.5.
 *
 * Packs: at 1.19.6 OPENCODE_CONFIG_DIR is added to the config folders (config/paths.ts). RE-CHECK AT THE
 * OpenCode 2 BUMP: there it replaces the global folder, which would hide the person's own config (section 9;
 * a step 10 checklist item).
 *
 * - Hooks: a per-session plugin, `<session-dir>/opencode-plugin.mjs`, listed in a per-session config that
 *   OPENCODE_CONFIG names. OpenCode merges it with the user's config (plugin lists add up). If the user set
 *   OPENCODE_CONFIG themselves, it is kept and the plugin goes in OPENCODE_CONFIG_CONTENT instead; if both are
 *   set the launch is refused rather than override either. OPENCODE_PURE turns off every plugin: the launcher
 *   says so.
 * - Events (the runtime's shapes, not the plugin package's stale types): permission.asked / permission.replied
 *   (matched by the per_ request ID), session.idle of the main session (turn finished), session.error, and
 *   message.updated for the user's prompt and the assistant's cost.
 * - Resume: `--session=<ses_…>`; the ID is checked here against the shape OpenCode generates.
 * - Model: `--model=<provider/model>`.
 * - Spend: each assistant message's `cost` (USD, from models.dev prices; cumulative per message), the latest per
 *   message summed for this run, reported when the main session goes idle.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AttentionSignal } from '../protocol/inbox.ts';
import { cleanText, isRecord, showText } from '../protocol/json.ts';
import { classifyRisk } from '../protocol/risk.ts';
import { LaunchRefusedError, type AgentAdapter, type HookResult, type LaunchInput, type LaunchSpec } from './adapter.ts';
import { notifySender, payloadSpend, payloadText } from './script.ts';
import { detectAgent, refuseUnsafeBatch } from './shim.ts';

export const OPENCODE_PLUGIN_FILE = 'opencode-plugin.mjs';
export const OPENCODE_CONFIG_FILE = 'opencode-config.json';
/** The shape OpenCode generates: `ses_`, 12 hex digits, 14 base-62 characters. */
export const OPENCODE_SESSION_PATTERN = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const REQUEST_PATTERN = /^per_[0-9A-Za-z]{1,60}$/;

/**
 * The plugin OpenCode loads. Its only export is the plugin: OpenCode treats every export as one. `unsetOnLoad`
 * names variables Hangar set only for OpenCode's own startup (opencodeOfflineNpm); the plugin takes them out of
 * process.env when it loads, which is after those installs read them, so the agent's tools don't get them.
 */
export function opencodePluginSource(notifyCommand: readonly string[], unsetOnLoad: readonly string[] = []): string {
  return `${notifySender('opencode', notifyCommand)}
// Set by Hangar only for OpenCode's own background install, which has read them by now (it finishes before
// plugins load); taken out so the agent's tools and their npm keep the person's own settings.
for (const name of ${JSON.stringify(unsetOnLoad)}) delete process.env[name];
const children = new Set();
let main;
const costs = new Map();

function spend() {
  let total = 0;
  for (const c of costs.values()) total += c;
  return total;
}

export const HangarPlugin = async () => ({
  event: async ({ event }) => {
    try {
      const p = (event && event.properties) || {};
      switch (event && event.type) {
        case 'session.created':
        case 'session.updated': {
          const info = p.info || {};
          if (typeof info.parentID === 'string') children.add(info.id);
          else if (main === undefined && typeof info.id === 'string') {
            main = info.id;
            send('session-start', { sessionID: main });
          }
          break;
        }
        case 'message.updated': {
          const info = p.info || {};
          if (info.role === 'assistant' && typeof info.cost === 'number' && Number.isFinite(info.cost)) costs.set(info.id, info.cost);
          if (info.role === 'user' && p.sessionID === main && !costs.has('user:' + info.id)) {
            costs.set('user:' + info.id, 0);
            send('prompt', { sessionID: p.sessionID });
          }
          break;
        }
        case 'permission.asked':
          send('permission', { sessionID: p.sessionID, id: clip(p.id), permission: clip(p.permission), patterns: Array.isArray(p.patterns) ? p.patterns.slice(0, 3).map(clip) : [] });
          break;
        case 'permission.replied':
          send('permission-replied', { sessionID: p.sessionID, id: clip(p.requestID) });
          break;
        case 'session.idle':
          if (p.sessionID === main || (main === undefined && !children.has(p.sessionID))) send('idle', { sessionID: p.sessionID, spendUsd: spend() });
          break;
        case 'session.error':
          if (!children.has(p.sessionID)) send('error', { sessionID: p.sessionID, name: clip(p.error && p.error.name), text: clip(p.error && p.error.data && p.error.data.message) });
          break;
      }
    } catch {
      // Never in OpenCode's way.
    }
  },
});
`;
}


export function parseOpencodeHook(event: string, payload: unknown): HookResult {
  const signals: AttentionSignal[] = [];
  const result: HookResult = { signals };
  const sessionID = isRecord(payload) ? payload['sessionID'] : undefined;
  switch (event) {
    case 'session-start':
      if (typeof sessionID === 'string' && OPENCODE_SESSION_PATTERN.test(sessionID)) result.conversation = { kind: 'opencode', value: sessionID };
      signals.push({ type: 'session-started' });
      break;
    case 'prompt':
      signals.push({ type: 'prompt-submitted' });
      break;
    case 'permission': {
      const permission = payloadText(payload, 'permission');
      const patterns = isRecord(payload) && Array.isArray(payload['patterns']) ? payload['patterns'].slice(0, 3).map((p) => (typeof p === 'string' ? cleanText(p, 100).trim() : '')).filter((p) => p !== '') : [];
      const id = payloadText(payload, 'id');
      const what = permission !== undefined ? `${permission}${patterns.length > 0 ? `: ${patterns.join(', ')}` : ''}` : undefined;
      // A bash permission's one pattern is its command as OpenCode reports it, which leaves parts out (cd, pushd,
      // set-location). So it may only raise the rating: destructive or touches-remote from the classifier, never
      // lower than unknown. Only when it arrived whole (the plugin cuts at 300) with no hidden characters.
      const raw = isRecord(payload) && Array.isArray(payload['patterns']) && payload['patterns'].length === 1 ? payload['patterns'][0] : undefined;
      const command = permission === 'bash' && typeof raw === 'string' && raw !== '' && raw.length < 300 ? raw : undefined;
      const exact = command !== undefined && showText(command, 300) === command;
      const raises = exact && ['destructive', 'touches-remote'].includes(classifyRisk({ tool: 'bash', command }));
      signals.push({
        type: 'permission',
        title: permission !== undefined ? `OpenCode asks to use ${permission}` : 'OpenCode needs your permission',
        ...(what !== undefined && { detail: { text: what.slice(0, 300), ...(command !== undefined && { tool: 'bash', command: showText(command, 300), note: 'as-reported' as const }) } }),
        ...(raises && { request: { tool: 'bash', command } }),
        ...(id !== undefined && REQUEST_PATTERN.test(id) && { agentRequestId: id }),
      });
      break;
    }
    case 'permission-replied': {
      const id = payloadText(payload, 'id');
      signals.push({ type: 'tool-finished', ...(id !== undefined && REQUEST_PATTERN.test(id) && { agentRequestId: id }) });
      break;
    }
    case 'idle': {
      const spend = payloadSpend(payload);
      if (spend !== undefined) result.spendUsd = spend;
      signals.push({ type: 'turn-finished', title: 'OpenCode finished its turn' });
      break;
    }
    case 'error': {
      const name = payloadText(payload, 'name');
      // An aborted message is the user pressing Esc, not an error to report.
      if (name === 'MessageAbortedError') break;
      const text = payloadText(payload, 'text');
      signals.push({ type: 'error', title: name !== undefined ? `OpenCode reported ${name}` : 'OpenCode reported an error', ...(text !== undefined && { text }) });
      break;
    }
    default:
      break;
  }
  return result;
}

export function opencodeAdapter(options: { platform?: NodeJS.Platform } = {}): AgentAdapter {
  const platform = options.platform ?? process.platform;
  return {
    kind: 'opencode',
    label: 'OpenCode',
    startHook: true,
    noResumeReason: 'Nothing to resume: OpenCode hadn\'t started a session yet.',
    spend: { figure: 'reported', cap: true, source: 'The cost OpenCode puts on each answer (from its model prices), added up when a turn ends.' },
    model: { placeholder: 'anthropic/claude-sonnet-4-5 (provider/model)', note: 'Passed as --model; empty uses your OpenCode default.', supported: true },
    async detect(env) {
      return detectAgent('opencode', env, platform);
    },
    notes(env) {
      const notes: string[] = [];
      if (env['OPENCODE_PURE']) notes.push('OPENCODE_PURE is set, which turns off plugins: Hangar won\'t see permission requests or finished turns.');
      if (env['OPENCODE_CONFIG'] && env['OPENCODE_CONFIG_CONTENT']) notes.push('OPENCODE_CONFIG and OPENCODE_CONFIG_CONTENT are both set; Hangar won\'t override them, so launching is refused. Unset one.');
      return notes;
    },
    buildLaunch(input: LaunchInput): LaunchSpec {
      const env = input.env ?? process.env;
      const args: string[] = [];
      if (input.resume !== undefined) {
        if (input.resume.kind !== 'opencode' || !OPENCODE_SESSION_PATTERN.test(input.resume.value)) throw new LaunchRefusedError('the recorded OpenCode session ID is not valid');
        args.push(`--session=${input.resume.value}`);
      }
      if (input.model !== undefined) {
        if (!input.model.includes('/')) throw new LaunchRefusedError('OpenCode models are written provider/model, e.g. anthropic/claude-sonnet-4-5');
        args.push(`--model=${input.model}`);
      }
      if (env['OPENCODE_CONFIG'] && env['OPENCODE_CONFIG_CONTENT']) {
        throw new LaunchRefusedError('OPENCODE_CONFIG and OPENCODE_CONFIG_CONTENT are both set, and Hangar would have to replace one to add its plugin; unset one of them');
      }
      refuseUnsafeBatch('opencode', 'OpenCode', input.install, args, platform);
      const npmBackoff = opencodeOfflineNpm(env);
      const plugin = path.join(input.sessionDir, OPENCODE_PLUGIN_FILE);
      writeFileSync(plugin, opencodePluginSource(input.notifyCommand, Object.keys(npmBackoff)), { mode: 0o600 });
      // $schema is included because OpenCode rewrites an OPENCODE_CONFIG file that lacks it.
      const config: Record<string, unknown> = { $schema: 'https://opencode.ai/config.json', plugin: [pathToFileURL(plugin).href] };
      // Packs (section 9): one folder that OPENCODE_CONFIG_DIR adds to the person's own config folders (at 1.19.6 it
      // adds, it doesn't replace: config/paths.ts), and their instructions through this config's `instructions`,
      // which OpenCode merges with the person's. Nothing in the project or ~/.config/opencode changes.
      const packFolder = input.packs?.folders[0];
      if (packFolder !== undefined && env['OPENCODE_CONFIG_DIR']) throw new LaunchRefusedError(OPENCODE_PACKS_REFUSED);
      if (input.packs?.instructionsFile !== undefined) config['instructions'] = [input.packs.instructionsFile];
      let added: Record<string, string>;
      if (env['OPENCODE_CONFIG']) {
        added = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
      } else {
        const file = path.join(input.sessionDir, OPENCODE_CONFIG_FILE);
        writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
        added = { OPENCODE_CONFIG: file };
      }
      if (packFolder !== undefined) added['OPENCODE_CONFIG_DIR'] = packFolder;
      Object.assign(added, npmBackoff);
      return { argv: [input.install.executable, ...(input.install.prefixArgs ?? []), ...args], env: added };
    },
    packs: (env) => (env['OPENCODE_CONFIG_DIR'] ? { none: OPENCODE_PACKS_REFUSED } : { layout: { target: 'opencode', oneFolder: true } }),
    parseHook: parseOpencodeHook,
  };
}

/**
 * OpenCode 1.19.6 installs @opencode-ai/plugin in the background into every config folder (config/config.ts), and
 * because Hangar's hook plugin is listed, it waits for those installs before loading plugins
 * (plugin/index.ts: `if (plugins.length) yield* config.waitForDependencies()`). Offline, npm's default retry backoff
 * (10 s, then up to 60 s) kept the TUI on its logo for about 72 s, packs or not (measured; section 9). A shorter
 * backoff keeps npm's retries and brings that to about 5 s. Only OpenCode's own startup gets it: the plugin
 * (opencodePluginSource) takes both variables out of process.env when it loads, after those installs have read
 * them and before any tool runs, so npm run from the agent's shell keeps the person's settings. npm retry settings
 * the person set (any case, either prefix) are kept and nothing is added. RE-CHECK AT THE OpenCode 2 BUMP.
 */
export function opencodeOfflineNpm(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  if (Object.keys(env).some((k) => /^npm_config_fetch[_-]retr/i.test(k))) return {};
  return { npm_config_fetch_retry_mintimeout: '1000', npm_config_fetch_retry_maxtimeout: '3000' };
}

const OPENCODE_PACKS_REFUSED = 'OPENCODE_CONFIG_DIR is set in your environment, and Hangar would have to replace it to add a pack, so OpenCode sessions get none.';
