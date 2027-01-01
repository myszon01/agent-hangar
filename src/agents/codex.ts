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
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isUuid } from '../protocol/argv.ts';
import type { AttentionSignal } from '../protocol/inbox.ts';
import { runBounded } from '../platform/process.ts';
import { isRecord } from '../protocol/json.ts';
import { LaunchRefusedError, type AgentAdapter, type AgentInstall, type HookResult, type LaunchInput, type LaunchSpec, type UsageReadInput } from './adapter.ts';
import { codexRateLimitsFromTail, type UsageReport } from '../protocol/usage.ts';
import { payloadText } from './script.ts';
import { detectAgent, refuseUnsafeBatch } from './shim.ts';
import { tomlStringArray } from './toml.ts';

export const CODEX_APPROVALS_NOTE = 'Hangar shows when Codex finishes a turn and when it asks for approval or a choice, from the notifications Codex prints to its terminal. Answer those in the terminal; the item stays until the turn ends.';

/** Codex's notification types that mean it waits for the person (chatwidget/notifications.rs:29-99). */
export const CODEX_WAIT_NOTIFICATIONS = ['approval-requested', 'plan-mode-prompt', 'async-question'] as const;

/** The user's config.toml: $CODEX_HOME/config.toml, else ~/.codex/config.toml. */
export function codexConfigPath(env: NodeJS.ProcessEnv): string {
  return path.join(codexHome(env), 'config.toml');
}

/** Whether a config.toml sets a top-level `notify` (before its first table). */
export function setsOwnNotify(toml: string): boolean {
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return false;
    if (/^\s*notify\s*=/.test(line)) return true;
  }
  return false;
}

/** $CODEX_HOME, else ~/.codex. */
export function codexHome(env: NodeJS.ProcessEnv): string {
  return env['CODEX_HOME'] || path.join(homedir(), '.codex');
}

/** The Codex versions the session-log reader was verified against (the format is defined only in Codex's source). */
export const CODEX_LOG_TESTED = /^0\.180\.\d+$/;

export const CODEX_LOG_LIMITS = { tailBytes: 256 * 1024, daysBack: 31, maxDirEntries: 5000 } as const;

/**
 * The session log of thread `thread` (a UUID): `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl`
 * (codex-rs rollout_file_name.rs), dated by the session's start in local time, so the last 31 days are looked in.
 * The newest match wins (a reverted thread adds `-<thread>_<rollout>.jsonl`). Compressed cold logs are skipped.
 */
export function findCodexLog(home: string, thread: string, now: number): string | undefined {
  return findCodexLogEntry(home, thread, now)?.file;
}

export interface LogEntry {
  file: string;
  mtime: number;
  dev: number;
  ino: number;
}

export function findCodexLogEntry(home: string, thread: string, now: number): LogEntry | undefined {
  if (!isUuid(thread)) return undefined;
  const id = thread.toLowerCase();
  let best: LogEntry | undefined;
  for (let day = 0; day < CODEX_LOG_LIMITS.daysBack; day++) {
    const d = new Date(now - day * 86_400_000);
    const dir = path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.slice(0, CODEX_LOG_LIMITS.maxDirEntries)) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      if (!name.endsWith(`-${id}.jsonl`) && !new RegExp(`-${id}_[0-9a-f-]{36}\\.jsonl$`).test(name)) continue;
      const file = path.join(dir, name);
      try {
        const stat = lstatSync(file);
        if (!stat.isFile()) continue;
        if (best === undefined || stat.mtimeMs > best.mtime) best = { file, mtime: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
      } catch {
        // Gone meanwhile.
      }
    }
    if (best !== undefined) break;
  }
  return best;
}

// Never follow a link swapped in after the lstat, and never block on a FIFO (it would freeze the coordinator).
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/**
 * The last 256 KiB of the file `findCodexLogEntry` chose, and whether that cut its start; undefined unless the file
 * opened is that same regular file (same device and inode), so a swap between the lstat and the open reads nothing.
 */
export function readCodexLogTail(entry: LogEntry): { text: string; cut: boolean } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(entry.file, OPEN_FLAGS);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino) return undefined;
    const size = stat.size;
    const length = Math.min(size, CODEX_LOG_LIMITS.tailBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return { text: buffer.toString('utf8'), cut: size > length };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Codex plan limits from its session log (opt-in, maintainer decision): the newest `rate_limits` of the thread's
 * log, and nothing else from it (codexRateLimitsFromTail). Only for the tested versions.
 */
export function readCodexUsage(input: UsageReadInput): UsageReport | 'untested' | undefined {
  if (input.conversation.kind !== 'codex') return undefined;
  if (input.version === undefined || !CODEX_LOG_TESTED.test(input.version)) return 'untested';
  const entry = findCodexLogEntry(codexHome(input.env), input.conversation.value, input.now);
  if (entry === undefined) return undefined;
  const tail = readCodexLogTail(entry);
  return tail === undefined ? undefined : codexRateLimitsFromTail(tail.text, tail.cut, input.now);
}

/**
 * Codex's version, without running anything when it is an npm install (the package.json next to its script);
 * otherwise `codex --version` once (an argument array, 2 s). Undefined if neither says.
 */
export const CODEX_VERSION_LIMITS = { timeoutMs: 2000, maxBytes: 4096 } as const;

export async function codexVersion(install: AgentInstall, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const script = install.prefixArgs?.[install.prefixArgs.length - 1];
  if (script !== undefined && path.isAbsolute(script)) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(path.dirname(script), '..', 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === '@openai/codex' && typeof pkg.version === 'string' && /^\d+\.\d+\.\d+$/.test(pkg.version)) return pkg.version;
    } catch {
      // Not an npm install, or not readable: ask Codex.
    }
  }
  // Off the event loop, in its own process group, ended with everything it started at 2 s or 4 KiB of output.
  const out = await runBounded(install.executable, [...(install.prefixArgs ?? []), '--version'], { env, timeoutMs: CODEX_VERSION_LIMITS.timeoutMs, maxBytes: CODEX_VERSION_LIMITS.maxBytes });
  return out === undefined ? undefined : /(\d+\.\d+\.\d+)/.exec(out.slice(0, 200))?.[1];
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
    // Codex 0.180.0 has no per-session way to add skills or commands: no flag or config key adds a skills folder,
    // custom prompts live only in ~/.codex, and CODEX_HOME would replace ~/.codex, sign-in included (section 9).
    packs: () => ({ none: 'Codex can\'t take a pack for one session without changing your ~/.codex, so Codex sessions get none in this version.' }),
    parseHook: parseCodexHook,
    account: (env) => ({ configDir: codexHome(env), defaultDir: !env['CODEX_HOME'], provider: { kind: 'plan' } }),
    readUsage: readCodexUsage,
    version: codexVersion,
  };
}
