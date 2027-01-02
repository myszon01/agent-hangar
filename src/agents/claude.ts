/**
 * Claude Code (docs/architecture.md, sections 6.3, 6.11 and 10): the only module that knows its flags and hooks.
 *
 * Hooks are injected with `claude --settings <session-dir>/claude-settings.json`, which Claude merges with the
 * user's own settings. Each hook runs `notify` from the installed copy. Resume is `--resume=<uuid>`, and the
 * UUID is validated again here, since sessions.json could have been edited.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isUuid, posixQuote } from '../protocol/argv.ts';
import type { AttentionSignal, ToolCall } from '../protocol/inbox.ts';
import { cleanText, isRecord, showText } from '../protocol/json.ts';
import { readUserStatusLine, type UserStatusLine } from './claude-statusline.ts';
import { detectAgent, refuseUnsafeBatch } from './shim.ts';
import { LaunchRefusedError, type AccountInfo, type AgentAdapter, type HookResult, type LaunchInput, type LaunchSpec } from './adapter.ts';
import { isOfficialAnthropicUrl, parseClaudeStatusline, routerHost } from '../protocol/usage.ts';

export { resolveNpmShim } from './shim.ts';

export const CLAUDE_SETTINGS_FILE = 'claude-settings.json';

/** Our event names, as `notify claude:<event>` sends them, per Claude Code hook event (section 6.3). */
export const CLAUDE_HOOKS = [
  { hook: 'SessionStart', event: 'session-start' },
  { hook: 'UserPromptSubmit', event: 'prompt' },
  // Every tool call, read-only: the call's tool, command or file give a permission item that follows its preview.
  // The hook never decides (notify never exits 2 or prints), so the agent's own permission prompt is unchanged.
  { hook: 'PreToolUse', event: 'tool-start' },
  { hook: 'PostToolUse', event: 'tool-end' },
  { hook: 'Notification', matcher: 'permission_prompt', event: 'permission' },
  { hook: 'Notification', matcher: 'idle_prompt', event: 'idle' },
  { hook: 'Stop', event: 'stop' },
  { hook: 'SessionEnd', event: 'session-end' },
] as const;

const MAX_MESSAGE_CHARS = 300;
/** The `timeout` of each hook Hangar injects, in seconds (Claude Code's unit). */
export const CLAUDE_HOOK_TIMEOUT_S = 5;
const MAX_TOOL_CHARS = 64;
const MAX_COMMAND_CHARS = 4096;
const MAX_PATH_CHARS = 4096;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** `tool_use_id`, if it is a plain ID. */
function toolUseId(payload: unknown): string | undefined {
  return isRecord(payload) && typeof payload.tool_use_id === 'string' && REQUEST_ID.test(payload.tool_use_id) ? payload.tool_use_id : undefined;
}

/**
 * The tool call of a `PreToolUse` payload: only `tool_use_id`, `tool_name`, `cwd` and, from `tool_input`, the
 * shell `command` or the file (`file_path`, `notebook_path`). Nothing else of the input (a file's new contents, an
 * edit's text) is read. Hidden characters are shown as `<U+XXXX>`; a field cut or with any of them makes the call
 * `inexact`. An unreadable payload (too big
 * for notify, say) still gives a call, with nothing in it: the coordinator then knows a call it can't name is open.
 */
export function claudeToolCall(payload: unknown): ToolCall {
  const call: ToolCall = {};
  const id = toolUseId(payload);
  if (id !== undefined) call.agentRequestId = id;
  if (!isRecord(payload)) return call;
  // notify kept only the ID and tool name of a payload too big to read: the call is known, what it does isn't.
  if (payload.hangar_cut === true) {
    call.inexact = true;
    if (typeof payload.tool_name === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(payload.tool_name)) call.tool = payload.tool_name;
    return call;
  }
  // Shown as it is, with hidden characters as <U+XXXX>: a preview never hides part of a command.
  const field = (value: unknown, max: number, multiline = false): string | undefined => {
    if (typeof value !== 'string' || value === '') return undefined;
    const cleaned = showText(value, max, { multiline });
    if (cleaned !== value) call.inexact = true;
    return cleaned === '' ? undefined : cleaned;
  };
  const tool = field(payload.tool_name, MAX_TOOL_CHARS);
  if (tool !== undefined) call.tool = tool;
  const cwd = field(payload.cwd, MAX_PATH_CHARS);
  if (cwd !== undefined && path.isAbsolute(cwd)) call.cwd = cwd;
  const input = payload.tool_input;
  if (isRecord(input)) {
    const command = field(input.command, MAX_COMMAND_CHARS, true);
    if (command !== undefined) call.command = command;
    if (command !== undefined && typeof input.command === 'string' && input.command.length > command.length) call.commandChars = input.command.length;
    const file = field(input.file_path ?? input.notebook_path, MAX_PATH_CHARS);
    if (file !== undefined) call.path = file;
  }
  return call;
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

/**
 * The status line script of the same copy as `notify` (`<copy>/agents/claude-statusline.js` beside
 * `<copy>/cli/notify.js`), or undefined if the copy has none: then the person's own status line shows as before.
 */
export function statusLineScript(notifyCommand: readonly string[]): string | undefined {
  const notify = notifyCommand[notifyCommand.length - 1];
  if (notify === undefined || !path.isAbsolute(notify)) return undefined;
  const script = path.join(path.dirname(path.dirname(notify)), 'agents', `claude-statusline${path.extname(notify)}`);
  return existsSync(script) ? script : undefined;
}

/**
 * The settings file that adds our hooks and status line. Claude merges it with the user's own settings, so their
 * hooks keep running; a status line is one setting, so ours runs theirs (claude-statusline.ts) and keeps its
 * padding, refresh interval and vim-indicator choice.
 */
export function claudeSettings(notifyCommand: readonly string[], platform: NodeJS.Platform = process.platform, statusLine?: { script: string; cacheFile: string; own?: UserStatusLine | undefined }): unknown {
  const hooks: Record<string, { matcher?: string; hooks: { type: 'command'; command: string; timeout: number }[] }[]> = {};
  for (const h of CLAUDE_HOOKS) {
    // A timeout (seconds) as well as notify's own 750 ms: Claude Code is never held up long by a hook of ours.
    const entry = { ...('matcher' in h && { matcher: h.matcher }), hooks: [{ type: 'command' as const, command: claudeHookCommand(notifyCommand, h.event, platform), timeout: CLAUDE_HOOK_TIMEOUT_S }] };
    (hooks[h.hook] ??= []).push(entry);
  }
  if (statusLine === undefined) return { hooks };
  const argv = [notifyCommand[0]!, statusLine.script, statusLine.cacheFile];
  // The same quoting rules as the hooks (Claude runs both through its shell).
  claudeHookCommand(argv, 'x', platform);
  const own = statusLine.own;
  return {
    hooks,
    statusLine: {
      type: 'command',
      command: argv.map(posixQuote).join(' '),
      padding: own?.padding ?? 0,
      ...(own?.refreshInterval !== undefined && { refreshInterval: own.refreshInterval }),
      ...(own?.hideVimModeIndicator !== undefined && { hideVimModeIndicator: own.hideVimModeIndicator }),
    },
  };
}

function boundedMessage(payload: unknown): string | undefined {
  if (!isRecord(payload) || typeof payload.message !== 'string') return undefined;
  const text = cleanText(payload.message, MAX_MESSAGE_CHARS).trim();
  return text === '' ? undefined : text;
}

/**
 * Interprets a Claude Code hook. Only `session_id` (a UUID), the notification `message` and, for tool hooks, what
 * claudeToolCall reads are read.
 */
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
    case 'tool-start': {
      const call = claudeToolCall(payload);
      result.toolCall = call;
      signals.push({ type: 'tool-started', ...(call.agentRequestId !== undefined && { agentRequestId: call.agentRequestId }) });
      break;
    }
    case 'tool-end': {
      const id = toolUseId(payload);
      signals.push({ type: 'tool-finished', ...(id !== undefined && { agentRequestId: id }) });
      break;
    }
    case 'permission': {
      // Claude Code's prompt names the tool: "Claude needs your permission to use Bash".
      const forTool = message !== undefined ? /needs your permission to use ([A-Za-z0-9_.:-]{1,128})$/.exec(message)?.[1] : undefined;
      signals.push({ type: 'permission', title: message ?? 'Claude Code needs your permission', ...(message !== undefined && { detail: { text: message } }), ...(forTool !== undefined && { forTool }) });
      break;
    }
    case 'idle':
      signals.push({ type: 'question', title: message ?? 'Claude Code is waiting for your input', ...(message !== undefined && { detail: { text: message } }) });
      break;
    case 'stop':
      signals.push({ type: 'turn-finished', title: 'Claude Code finished its turn' });
      break;
    case 'session-end':
      break;
    case 'statusline': {
      // The status line's usage fields (claude-statusline.ts): plan windows, and Claude Code's own estimate.
      const parsed = parseClaudeStatusline(payload, Date.now());
      if (parsed.usage !== undefined) result.usage = parsed.usage;
      if (parsed.costUsd !== undefined) result.spendUsd = parsed.costUsd;
      break;
    }
    default:
      break;
  }
  return result;
}

const TRUTHY = /^(1|true|yes|on)$/i;

/**
 * The account a launch with `env` uses: the config folder, and whether it goes to a cloud provider (Bedrock,
 * Vertex AI, Foundry: no plan window) or a router (an ANTHROPIC_BASE_URL other than https://api.anthropic.com;
 * only its host is kept). From the
 * environment Hangar passes, never from credential files.
 */
export function claudeAccount(env: NodeJS.ProcessEnv): AccountInfo {
  const configured = env['CLAUDE_CONFIG_DIR'];
  const configDir = configured || path.join(homedir(), '.claude');
  const base = { configDir, defaultDir: !configured };
  if (TRUTHY.test(env['CLAUDE_CODE_USE_BEDROCK'] ?? '')) return { ...base, provider: { kind: 'cloud', cloud: 'Bedrock' } };
  if (TRUTHY.test(env['CLAUDE_CODE_USE_VERTEX'] ?? '')) return { ...base, provider: { kind: 'cloud', cloud: 'Vertex AI' } };
  if (TRUTHY.test(env['CLAUDE_CODE_USE_FOUNDRY'] ?? '')) return { ...base, provider: { kind: 'cloud', cloud: 'Foundry' } };
  const url = env['ANTHROPIC_BASE_URL'];
  if (url !== undefined && url.trim() !== '' && !isOfficialAnthropicUrl(url.trim())) return { ...base, provider: { kind: 'router', host: routerHost(url.trim()) ?? 'a custom address' } };
  return { ...base, provider: { kind: 'plan' } };
}

export function claudeAdapter(options: { platform?: NodeJS.Platform } = {}): AgentAdapter {
  const platform = options.platform ?? process.platform;
  return {
    kind: 'claude',
    label: 'Claude Code',
    startHook: true,
    noResumeReason: 'Nothing to resume: Claude Code hadn\'t started a conversation yet.',
    // Display only (maintainer decision): the status line's `cost.total_cost_usd` is Claude Code's own estimate at
    // list price, which starts again at /clear, so it is never capped (section 6.12).
    spend: { figure: 'estimate', cap: false, source: 'Claude Code\'s figure is its own estimate at list price, which starts again at /clear, so Hangar can\'t enforce a cap on it.' },
    model: { placeholder: 'sonnet, opus, or a model ID', note: 'Passed as --model; empty uses your Claude Code default.', supported: true },
    async detect(env) {
      return detectAgent('claude', env, platform);
    },
    buildLaunch(input: LaunchInput): LaunchSpec {
      const args: string[] = [...(input.install.prefixArgs ?? [])];
      const settingsFile = path.join(input.sessionDir, CLAUDE_SETTINGS_FILE);
      args.push('--settings', settingsFile);
      if (input.resume !== undefined) {
        if (input.resume.kind !== 'claude' || !isUuid(input.resume.value)) throw new LaunchRefusedError('the conversation reference is not a Claude Code session ID');
        args.push(`--resume=${input.resume.value}`);
      }
      if (input.model !== undefined) args.push(`--model=${input.model}`);
      // Packs (section 9): each a plugin folder loaded for this session only, and their instructions appended to
      // the system prompt; nothing in the project or ~/.claude changes. Verified at 2.1.358.
      for (const folder of input.packs?.folders ?? []) args.push(`--plugin-dir=${folder}`);
      if (input.packs?.instructionsFile !== undefined) args.push(`--append-system-prompt-file=${input.packs.instructionsFile}`);
      refuseUnsafeBatch('claude', 'Claude Code', input.install, args, platform);
      const script = statusLineScript(input.notifyCommand);
      const statusLine = script === undefined ? undefined : { script, cacheFile: path.join(input.sessionDir, 'statusline-last.json'), ...(input.env !== undefined && { own: readUserStatusLine(input.env) }) };
      writeFileSync(settingsFile, `${JSON.stringify(claudeSettings(input.notifyCommand, platform, statusLine), null, 2)}\n`, { mode: 0o600 });
      return { argv: [input.install.executable, ...args], env: {} };
    },
    packs: () => ({ layout: { target: 'claude', oneFolder: false } }),
    parseHook: parseClaudeHook,
    account: claudeAccount,
  };
}
