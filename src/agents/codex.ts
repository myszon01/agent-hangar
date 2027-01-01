/**
 * Codex CLI, @openai/codex 0.180.0 (docs/architecture.md, sections 6.4 and 6.11): the only module that knows its
 * flags and notify payload. Verified at tag rust-v0.180.0 (commit cc8ab2e); citations in section 6.4.
 *
 * - Hooks: `-c notify=[<node>, <notify.js>, "codex:turn-complete"]`, a TOML argument array Codex runs without a
 *   shell, appending one JSON payload as the last argument. Its only event is `agent-turn-complete`.
 *   `-c notify` replaces the user's own notify (arrays aren't merged), so the launcher warns when their
 *   config.toml sets one. Codex's lifecycle hooks are not used: they run shell strings and need trusting first.
 * - Approval requests never reach notify. They come from the terminal: `-c tui.notifications=[...]` turns on
 *   Codex's own desktop notifications for the waits (approval-requested, plan-mode-prompt, async-question;
 *   chatwidget/notifications.rs:29-99), `-c tui.notification_method="osc9"` sends them as OSC 9 with their text
 *   (the default, auto, sends a bare BEL to terminals it doesn't know; notifications/mod.rs:19-27), and
 *   `-c tui.notification_condition="always"` sends them although Hangar's PTY reports no focus (tui.rs:1284-1288).
 *   The coordinator's fallback detector (section 6.7) makes each one an inbox item, of fallback confidence: it
 *   can't be answered from Hangar, and it stays until the turn ends. Finished turns stay with notify (its payload
 *   carries the thread ID), so agent-turn-complete isn't asked for twice.
 * - Resume: `codex resume <thread-id>`; the ID is a UUID, checked again here.
 * - Model: `--model=<name>`.
 * - Spend: none. The notify payload has no tokens and no cost (legacy_notify.rs:16-30); token counts are only in
 *   Codex's rollout files, not read in v0.1, and dollars only in the server-side account usage. Hangar never
 *   estimates (maintainer decision 2026-12-31), so the spend cap is unavailable for Codex.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isUuid } from '../protocol/argv.ts';
import type { AttentionSignal } from '../protocol/inbox.ts';
import { isRecord } from '../protocol/json.ts';
import { LaunchRefusedError, type AgentAdapter, type HookResult, type LaunchInput, type LaunchSpec } from './adapter.ts';
import { payloadText } from './script.ts';
import { detectAgent, refuseUnsafeBatch } from './shim.ts';
import { tomlStringArray } from './toml.ts';

export const CODEX_APPROVALS_NOTE = 'Hangar shows when Codex finishes a turn and when it asks for approval or a choice, from the notifications Codex prints to its terminal. Answer those in the terminal; the item stays until the turn ends.';

/** Codex's notification types that mean it waits for the person (chatwidget/notifications.rs:29-99). */
export const CODEX_WAIT_NOTIFICATIONS = ['approval-requested', 'plan-mode-prompt', 'async-question'] as const;

/** The user's config.toml: $CODEX_HOME/config.toml, else ~/.codex/config.toml. */
export function codexConfigPath(env: NodeJS.ProcessEnv): string {
  return path.join(env['CODEX_HOME'] || path.join(homedir(), '.codex'), 'config.toml');
}

/** Whether a config.toml sets a top-level `notify` (before its first table). */
export function setsOwnNotify(toml: string): boolean {
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return false;
    if (/^\s*notify\s*=/.test(line)) return true;
  }
  return false;
}

export function parseCodexHook(event: string, payload: unknown): HookResult {
  const signals: AttentionSignal[] = [];
  const result: HookResult = { signals };
  if (event !== 'turn-complete' || !isRecord(payload) || payload['type'] !== 'agent-turn-complete') return result;
  const thread = payload['thread-id'];
  if (isUuid(thread)) result.conversation = { kind: 'codex', value: thread.toLowerCase() };
  const text = payloadText(payload, 'last-assistant-message');
  signals.push({ type: 'turn-finished', title: 'Codex finished its turn', ...(text !== undefined && { text }) });
  return result;
}

export function codexAdapter(options: { platform?: NodeJS.Platform } = {}): AgentAdapter {
  const platform = options.platform ?? process.platform;
  return {
    kind: 'codex',
    label: 'Codex',
    startHook: false,
    noResumeReason: 'Nothing to resume: Codex hadn\'t finished a turn, and it reports its conversation only then.',
    spend: { figure: 'none', cap: false, source: 'Codex\'s notify reports no cost and no tokens (its token counts are only in its own log files), and Hangar doesn\'t estimate.' },
    model: { placeholder: 'gpt-5-codex, or a model from codex debug models', note: 'Passed as --model; empty uses your Codex default.', supported: true },
    async detect(env) {
      return detectAgent('codex', env, platform);
    },
    notes(env) {
      const notes = [CODEX_APPROVALS_NOTE];
      let toml: string | undefined;
      try {
        toml = readFileSync(codexConfigPath(env), 'utf8');
      } catch {
        toml = undefined;
      }
      if (toml !== undefined && setsOwnNotify(toml)) {
        notes.push('Your Codex config.toml sets its own notify program. In sessions Hangar starts, Hangar\'s takes its place (Codex keeps only one), so yours won\'t run there.');
      }
      return notes;
    },
    buildLaunch(input: LaunchInput): LaunchSpec {
      const args: string[] = [];
      if (input.resume !== undefined) {
        if (input.resume.kind !== 'codex' || !isUuid(input.resume.value)) throw new LaunchRefusedError('the recorded Codex thread ID is not a valid UUID');
        args.push('resume', input.resume.value.toLowerCase());
      }
      args.push('-c', `notify=${tomlStringArray([...input.notifyCommand, 'codex:turn-complete'])}`);
      args.push('-c', `tui.notifications=${tomlStringArray([...CODEX_WAIT_NOTIFICATIONS])}`, '-c', 'tui.notification_method="osc9"', '-c', 'tui.notification_condition="always"');
      if (input.model !== undefined) args.push(`--model=${input.model}`);
      refuseUnsafeBatch('codex', 'Codex', input.install, args, platform);
      return { argv: [input.install.executable, ...(input.install.prefixArgs ?? []), ...args], env: {} };
    },
    parseHook: parseCodexHook,
  };
}
