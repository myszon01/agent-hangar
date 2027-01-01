/**
 * pi, @mariozechner/pi-coding-agent 0.73.1 (docs/architecture.md, sections 6.6 and 6.11): the only module that
 * knows its flags and extension API. Verified at tag v0.73.1 (commit 781152f); citations in section 6.6.
 *
 * - Hooks: a per-session extension, `pi --extension <session-dir>/pi-extension.mjs`. pi loads it in its own Node
 *   process (`export default function (pi) { pi.on(...) }`); it runs `notify pi:<event> <json>`.
 * - pi's flags take their value as the next argument (`--model x`; `--model=x` is read as an unknown flag).
 *   Values never start with `-`: models are checked in src/protocol, session paths are absolute.
 * - Resume: `--session <file>`, the session file pi reported at session_start. It is checked again here: a
 *   canonical `.jsonl` file inside pi's sessions folder, starting with pi's session header. A full path keeps
 *   pi from asking on stdin whether to fork a session found under another project.
 * - pi has no permission prompts of its own. A question from the `ask_user` tool (pi-ask-user) is a question
 *   item while the tool runs.
 * - Spend: each assistant message's `usage.cost.total` (USD, from pi's model prices), summed for this run.
 */
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AttentionSignal } from '../protocol/inbox.ts';
import { isRecord } from '../protocol/json.ts';
import { LaunchRefusedError, type AgentAdapter, type HookResult, type LaunchInput, type LaunchSpec } from './adapter.ts';
import { notifySender, payloadSpend, payloadText } from './script.ts';
import { detectAgent, refuseUnsafeBatch } from './shim.ts';

export const PI_EXTENSION_FILE = 'pi-extension.mjs';

/** The extension pi loads: forwards lifecycle events, a waiting question, errors and the run's spend. */
export function piExtensionSource(notifyCommand: readonly string[]): string {
  return `${notifySender('pi', notifyCommand)}
let spend = 0;

export default function hangar(pi) {
  pi.on('session_start', (event, ctx) => {
    let sessionFile;
    try {
      sessionFile = ctx.sessionManager.getSessionFile();
    } catch {}
    send('session-start', { reason: clip(event && event.reason), sessionFile: typeof sessionFile === 'string' ? sessionFile.slice(0, 4096) : undefined });
  });
  pi.on('agent_start', () => send('agent-start', {}));
  pi.on('message_end', (event) => {
    const m = event && event.message;
    if (!m || m.role !== 'assistant') return;
    const cost = m.usage && m.usage.cost && m.usage.cost.total;
    if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) spend += cost;
    if (m.stopReason === 'error') send('error', { text: clip(m.errorMessage) });
  });
  pi.on('agent_end', () => send('agent-end', { spendUsd: spend }));
  pi.on('tool_execution_start', (event) => {
    if (event && event.toolName === 'ask_user') send('question', { id: clip(event.toolCallId), text: clip(event.args && event.args.question) });
  });
  pi.on('tool_execution_end', (event) => {
    if (event && event.toolName === 'ask_user') send('answered', { id: clip(event.toolCallId) });
  });
}
`;
}

/** The folders pi keeps session files in: PI_CODING_AGENT_SESSION_DIR, else <PI_CODING_AGENT_DIR>/sessions. */
export function piSessionRoots(env: NodeJS.ProcessEnv): string[] {
  const expand = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') || p.startsWith('~\\') ? path.join(homedir(), p.slice(2)) : p);
  const roots: string[] = [];
  if (env['PI_CODING_AGENT_SESSION_DIR']) roots.push(expand(env['PI_CODING_AGENT_SESSION_DIR']));
  roots.push(path.join(env['PI_CODING_AGENT_DIR'] ? expand(env['PI_CODING_AGENT_DIR']) : path.join(homedir(), '.pi', 'agent'), 'sessions'));
  return roots.filter((r) => path.isAbsolute(r));
}

/** The session file to resume, or a LaunchRefusedError saying why it can't be. */
export function checkPiSessionFile(value: string, env: NodeJS.ProcessEnv): string {
  const refuse = (why: string) => new LaunchRefusedError(`pi's session can't be resumed: ${why}`);
  if (!path.isAbsolute(value) || !value.endsWith('.jsonl') || value.startsWith('-') || value.includes('\0')) throw refuse('the recorded session file is not an absolute .jsonl path');
  let real: string;
  try {
    real = realpathSync.native(value);
    if (!statSync(real).isFile()) throw new Error('not a file');
  } catch {
    throw refuse('its session file is gone, or pi saved nothing yet (pi writes it after the first answer)');
  }
  const inside = piSessionRoots(env).some((root) => {
    let r: string;
    try {
      r = realpathSync.native(root);
    } catch {
      return false;
    }
    const rel = path.relative(r, real);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  if (!inside) throw refuse('the session file is not inside pi\'s sessions folder');
  const fd = openSync(real, 'r');
  try {
    const head = Buffer.alloc(512);
    const n = readSync(fd, head, 0, head.length, 0);
    if (!/^\{\s*"type"\s*:\s*"session"/.test(head.subarray(0, n).toString('utf8'))) throw refuse('the file is not a pi session');
  } finally {
    closeSync(fd);
  }
  return real;
}


export function parsePiHook(event: string, payload: unknown): HookResult {
  const signals: AttentionSignal[] = [];
  const result: HookResult = { signals };
  switch (event) {
    case 'session-start': {
      const file = isRecord(payload) ? payload['sessionFile'] : undefined;
      if (typeof file === 'string' && file.length <= 4096 && path.isAbsolute(file) && file.endsWith('.jsonl') && !file.startsWith('-')) result.conversation = { kind: 'pi', value: file };
      signals.push({ type: 'session-started' });
      break;
    }
    case 'agent-start':
      signals.push({ type: 'prompt-submitted' });
      break;
    case 'agent-end': {
      const spend = payloadSpend(payload);
      if (spend !== undefined) result.spendUsd = spend;
      signals.push({ type: 'turn-finished', title: 'pi finished its turn' });
      break;
    }
    case 'question': {
      const t = payloadText(payload, 'text');
      const id = payloadText(payload, 'id');
      signals.push({ type: 'question', title: t ?? 'pi is asking you a question', ...(t !== undefined && { detail: { text: t } }), ...(id !== undefined && { agentRequestId: id }) });
      break;
    }
    case 'answered': {
      const id = payloadText(payload, 'id');
      signals.push({ type: 'tool-finished', ...(id !== undefined && { agentRequestId: id }) });
      break;
    }
    case 'error': {
      const t = payloadText(payload, 'text');
      signals.push({ type: 'error', title: 'pi reported an error', ...(t !== undefined && { text: t }) });
      break;
    }
    default:
      break;
  }
  return result;
}

export function piAdapter(options: { platform?: NodeJS.Platform } = {}): AgentAdapter {
  const platform = options.platform ?? process.platform;
  return {
    kind: 'pi',
    label: 'pi',
    startHook: true,
    noResumeReason: 'Nothing to resume: pi hadn\'t saved its session yet (it does after its first answer).',
    spend: { figure: 'reported', cap: true, source: 'The cost pi puts on each answer (from its model prices), added up when a turn ends.' },
    model: { placeholder: 'anthropic/claude-sonnet-4-5, or provider/id:thinking', note: 'Passed as --model; empty uses your pi default.', supported: true },
    async detect(env) {
      return detectAgent('pi', env, platform);
    },
    buildLaunch(input: LaunchInput): LaunchSpec {
      const extension = path.join(input.sessionDir, PI_EXTENSION_FILE);
      const args = ['--extension', extension];
      if (input.resume !== undefined) {
        if (input.resume.kind !== 'pi') throw new LaunchRefusedError('this session\'s conversation is not a pi conversation');
        args.push('--session', checkPiSessionFile(input.resume.value, input.env ?? process.env));
      }
      if (input.model !== undefined) args.push('--model', input.model);
      // Packs (section 9): each pack's skills and prompt templates by path, and their instructions appended to the
      // system prompt (pi reads a path that exists as a file); these apply to this process only. Verified at 0.73.1.
      for (const folder of input.packs?.folders ?? []) {
        if (existsSync(path.join(folder, 'skills'))) args.push('--skill', path.join(folder, 'skills'));
        if (existsSync(path.join(folder, 'prompts'))) args.push('--prompt-template', path.join(folder, 'prompts'));
      }
      if (input.packs?.instructionsFile !== undefined) args.push('--append-system-prompt', input.packs.instructionsFile);
      refuseUnsafeBatch('pi', 'pi', input.install, args, platform);
      writeFileSync(extension, piExtensionSource(input.notifyCommand), { mode: 0o600 });
      return { argv: [input.install.executable, ...(input.install.prefixArgs ?? []), ...args], env: {} };
    },
    // pi has no subagents: a pack's agents are left out (agentic-bundle says so when it renders).
    packs: () => ({ layout: { target: 'pi', oneFolder: false } }),
    parseHook: parsePiHook,
    canResume(ref, env) {
      if (ref.kind !== 'pi') return false;
      try {
        checkPiSessionFile(ref.value, env);
        return true;
      } catch {
        return false;
      }
    },
  };
}
