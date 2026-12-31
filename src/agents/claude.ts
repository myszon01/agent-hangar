/**
 * Claude Code (docs/architecture.md, sections 6.3, 6.11 and 10): the only module that knows its flags and hooks.
 *
 * Hooks are injected with `claude --settings <session-dir>/claude-settings.json`, which Claude merges with the
 * user's own settings. Each hook runs `notify` from the installed copy. Resume is `--resume=<uuid>`, and the
 * UUID is validated again here, since sessions.json could have been edited.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { firstUnsafeBatchArgument, isBatchFile, isUuid, posixQuote } from '../protocol/argv.ts';
import type { AttentionSignal } from '../protocol/inbox.ts';
import { cleanText, isRecord } from '../protocol/json.ts';
import { resolveExecutable } from '../platform/which.ts';
import { LaunchRefusedError, type AgentAdapter, type AgentInstall, type HookResult, type LaunchInput, type LaunchSpec } from './adapter.ts';

export const CLAUDE_SETTINGS_FILE = 'claude-settings.json';

/** Our event names, as `notify claude:<event>` sends them, per Claude Code hook event (section 6.3). */
export const CLAUDE_HOOKS = [
  { hook: 'SessionStart', event: 'session-start' },
  { hook: 'UserPromptSubmit', event: 'prompt' },
  { hook: 'Notification', matcher: 'permission_prompt', event: 'permission' },
  { hook: 'Notification', matcher: 'idle_prompt', event: 'idle' },
  { hook: 'Stop', event: 'stop' },
  { hook: 'SessionEnd', event: 'session-end' },
] as const;

const MAX_MESSAGE_CHARS = 300;

/**
 * npm's cmd-shim on Windows (`claude.cmd`) ends in `"%_prog%" "%dp0%\node_modules\…\cli.js" %*`, or names an
 * `.exe` the same way. Its target is resolved so the agent is spawned directly, never through cmd.exe. The
 * target must exist inside the shim's own directory.
 */
export function resolveNpmShim(shim: string, env: NodeJS.ProcessEnv): AgentInstall | undefined {
  let text: string;
  try {
    text = readFileSync(shim, 'utf8');
  } catch {
    return undefined;
  }
  const dir = path.win32.dirname(shim);
  const targets = [...text.matchAll(/"%dp0%\\([^"%]+)"/g)].map((m) => m[1]!).filter((t) => !/^node\.exe$/i.test(t));
  const target = targets.at(-1);
  if (target === undefined || target.split(/[\\/]/).includes('..')) return undefined;
  const file = path.win32.join(dir, target);
  try {
    if (!statSync(file).isFile()) return undefined;
  } catch {
    return undefined;
  }
  if (/\.exe$/i.test(file)) return { executable: file };
  if (!/\.(c|m)?js$/i.test(file)) return undefined;
  const bundledNode = path.win32.join(dir, 'node.exe');
  let node: string | undefined;
  try {
    if (statSync(bundledNode).isFile()) node = bundledNode;
  } catch {
    node = resolveExecutable('node', env, 'win32');
  }
  if (node === undefined) return undefined;
  return { executable: node, prefixArgs: [file] };
}

/** The hook command string Claude Code runs (through a POSIX shell, Git Bash on Windows). */
export function claudeHookCommand(notifyCommand: readonly string[], event: string, platform: NodeJS.Platform = process.platform): string {
  const argv = [...notifyCommand, `claude:${event}`];
  // Git Bash quoting on Windows is inferred from the 1.5 spike, not yet tested with hostile paths: until it is,
  // `$` and backticks in the Node or copy path are refused rather than trusted to single quotes.
  if (platform === 'win32') {
    const bad = argv.find((a) => /[$`]/.test(a));
    if (bad !== undefined) throw new LaunchRefusedError(`the path ${bad} contains $ or a backtick, which Claude Code's hook shell on Windows can't be trusted with yet; install Node and Agent Hangar in a path without them`);
  }
  return argv.map(posixQuote).join(' ');
}

/** The settings file that adds our hooks. Claude merges it with the user's own settings, so theirs keep running. */
export function claudeSettings(notifyCommand: readonly string[], platform: NodeJS.Platform = process.platform): unknown {
  const hooks: Record<string, { matcher?: string; hooks: { type: 'command'; command: string }[] }[]> = {};
  for (const h of CLAUDE_HOOKS) {
    const entry = { ...('matcher' in h && { matcher: h.matcher }), hooks: [{ type: 'command' as const, command: claudeHookCommand(notifyCommand, h.event, platform) }] };
    (hooks[h.hook] ??= []).push(entry);
  }
  return { hooks };
}

function boundedMessage(payload: unknown): string | undefined {
  if (!isRecord(payload) || typeof payload.message !== 'string') return undefined;
  const text = cleanText(payload.message, MAX_MESSAGE_CHARS).trim();
  return text === '' ? undefined : text;
}

/** Interprets a Claude Code hook. Only `session_id` (a UUID) and the notification `message` are read. */
export function parseClaudeHook(event: string, payload: unknown): HookResult {
  const signals: AttentionSignal[] = [];
  const result: HookResult = { signals };
  const message = boundedMessage(payload);
  switch (event) {
    case 'session-start': {
      if (isRecord(payload) && isUuid(payload.session_id)) result.conversation = { kind: 'claude', value: payload.session_id.toLowerCase() };
      signals.push({ type: 'session-started' });
      break;
    }
    case 'prompt':
      signals.push({ type: 'prompt-submitted' });
      break;
    case 'permission':
      signals.push({ type: 'permission', title: message ?? 'Claude Code needs your permission', ...(message !== undefined && { detail: { text: message } }) });
      break;
    case 'idle':
      signals.push({ type: 'question', title: message ?? 'Claude Code is waiting for your input', ...(message !== undefined && { detail: { text: message } }) });
      break;
    case 'stop':
      signals.push({ type: 'turn-finished', title: 'Claude Code finished its turn' });
      break;
    case 'session-end':
      break;
    default:
      break;
  }
  return result;
}

export function claudeAdapter(options: { platform?: NodeJS.Platform } = {}): AgentAdapter {
  const platform = options.platform ?? process.platform;
  return {
    kind: 'claude',
    async detect(env) {
      const found = resolveExecutable('claude', env, platform);
      if (found === undefined) return undefined;
      if (platform === 'win32' && isBatchFile(found)) return resolveNpmShim(found, env) ?? { executable: found };
      return { executable: found };
    },
    buildLaunch(input: LaunchInput): LaunchSpec {
      const args: string[] = [...(input.install.prefixArgs ?? [])];
      const settingsFile = path.join(input.sessionDir, CLAUDE_SETTINGS_FILE);
      args.push('--settings', settingsFile);
      if (input.resume !== undefined) {
        if (input.resume.kind !== 'claude' || !isUuid(input.resume.value)) throw new LaunchRefusedError('the conversation reference is not a Claude Code session ID');
        args.push(`--resume=${input.resume.value}`);
      }
      if (platform === 'win32' && isBatchFile(input.install.executable)) {
        const bad = firstUnsafeBatchArgument(args);
        if (bad !== undefined) {
          throw new LaunchRefusedError(`claude is a .cmd file that couldn't be resolved, and the argument ${JSON.stringify(bad)} can't be passed through cmd.exe safely; install Claude Code's native build or a standard npm shim`);
        }
      }
      writeFileSync(settingsFile, `${JSON.stringify(claudeSettings(input.notifyCommand, platform), null, 2)}\n`, { mode: 0o600 });
      return { argv: [input.install.executable, ...args], env: {} };
    },
    parseHook: parseClaudeHook,
  };
}
