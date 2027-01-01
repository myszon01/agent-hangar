/**
 * Claude Code's status line in a Hangar session (docs/architecture.md, section 6.13): `claude --settings` sets this
 * script as the status line, and it
 * 1. runs the person's own status line, the one in their user settings (`$CLAUDE_CONFIG_DIR/settings.json`, else
 *    `~/.claude/settings.json`; never a project's, so no command a repository put there runs), with the same stdin,
 *    its output passed through unchanged and its exit code kept. Claude Code runs a status line command through a
 *    shell, so this does too: the one exception to "argument arrays", for the person's own string (section 4.2);
 * 2. then reports the usage fields of the input (`rate_limits` and `cost.total_cost_usd`, nothing else) with the
 *    session's hook token, the same proven-listener route as `notify`; only when they changed or every 2 min, so
 *    "updated N min ago" stays true. The coordinator validates and clamps them again (src/protocol/usage.ts).
 * Anything failing in step 2 is silent: the status line is the person's, whatever Hangar does.
 * It imports only `node:` built-ins, src/protocol and `notify`, so it starts fast.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeHookIngress } from '../protocol/events.ts';
import { isRecord } from '../protocol/json.ts';
import { notifyTarget, readStdin, sendHook } from '../cli/notify.ts';

export const STATUSLINE_LIMITS = { stdinMs: 1000, maxSettingsBytes: 256 * 1024, userCommandMs: 10_000, reportMs: 500, resendMs: 120_000 } as const;

/** The user-scope settings file Claude Code reads. */
export function claudeUserSettingsPath(env: NodeJS.ProcessEnv): string {
  return path.join(env['CLAUDE_CONFIG_DIR'] || path.join(homedir(), '.claude'), 'settings.json');
}

export interface UserStatusLine {
  command: string;
  padding?: number;
  refreshInterval?: number;
  hideVimModeIndicator?: boolean;
}

/** The person's own status line from their user settings, read bounded; undefined if none or unreadable. */
export function readUserStatusLine(env: NodeJS.ProcessEnv): UserStatusLine | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(claudeUserSettingsPath(env), 'r');
    const buffer = Buffer.alloc(STATUSLINE_LIMITS.maxSettingsBytes + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read > STATUSLINE_LIMITS.maxSettingsBytes) return undefined;
    const settings = JSON.parse(buffer.subarray(0, read).toString('utf8')) as unknown;
    if (!isRecord(settings) || !isRecord(settings['statusLine'])) return undefined;
    const line = settings['statusLine'];
    if (line['type'] !== 'command' || typeof line['command'] !== 'string' || line['command'].trim() === '' || line['command'].length > 8192) return undefined;
    const out: UserStatusLine = { command: line['command'] };
    if (typeof line['padding'] === 'number' && Number.isInteger(line['padding']) && line['padding'] >= 0 && line['padding'] <= 20) out.padding = line['padding'];
    if (typeof line['refreshInterval'] === 'number' && Number.isInteger(line['refreshInterval']) && line['refreshInterval'] >= 1 && line['refreshInterval'] <= 3600) out.refreshInterval = line['refreshInterval'];
    if (typeof line['hideVimModeIndicator'] === 'boolean') out.hideVimModeIndicator = line['hideVimModeIndicator'];
    return out;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The shell Claude Code uses for a status line: POSIX sh; on Windows Git Bash when found, else PowerShell. */
export function statusLineShell(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return ['/bin/sh', '-c', command];
  const bash = gitBash(env);
  return bash !== undefined ? [bash, '-c', command] : ['powershell.exe', '-NoProfile', '-Command', command];
}

function gitBash(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env['CLAUDE_CODE_GIT_BASH_PATH'];
  if (configured !== undefined && path.win32.isAbsolute(configured) && existsSync(configured)) return configured;
  for (const dir of (env['Path'] ?? env['PATH'] ?? '').split(';')) {
    if (!path.win32.isAbsolute(dir) || !existsSync(path.win32.join(dir, 'git.exe'))) continue;
    // …\Git\cmd\git.exe or …\Git\bin\git.exe → …\Git\bin\bash.exe
    const bash = path.win32.join(dir, '..', 'bin', 'bash.exe');
    if (existsSync(bash)) return bash;
  }
  return undefined;
}

/** The environment the person's status line gets: Claude Code's, without Hangar's own variables (the hook token). */
export function userCommandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith('AGENT_HANGAR_')) out[key] = value;
  return out;
}

/** Runs the person's status line with `input` on stdin; its stdout goes to ours as it is. Resolves to its exit code. */
export function runUserStatusLine(line: UserStatusLine, input: string, env: NodeJS.ProcessEnv, stdout: NodeJS.WritableStream): Promise<number> {
  const [file, ...args] = statusLineShell(line.command, env);
  return new Promise((resolve) => {
    const child = spawn(file!, args, { env: userCommandEnv(env), stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const timer = setTimeout(() => child.kill('SIGKILL'), STATUSLINE_LIMITS.userCommandMs);
    // Claude Code cancels a status line that a newer update overtakes: pass that on.
    const forward = () => child.kill('SIGTERM');
    process.once('SIGTERM', forward);
    child.stdout.pipe(stdout, { end: false });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const done = (code: number) => {
      clearTimeout(timer);
      process.removeListener('SIGTERM', forward);
      resolve(code);
    };
    child.once('error', () => done(1));
    child.once('close', (code) => done(code ?? 1));
  });
}

/** The part of the input Hangar reports: `rate_limits` and `cost.total_cost_usd`, nothing else. */
export function usageFields(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input)) return undefined;
  const out: Record<string, unknown> = {};
  if (isRecord(input['rate_limits'])) out['rate_limits'] = input['rate_limits'];
  if (isRecord(input['cost']) && typeof input['cost']['total_cost_usd'] === 'number') out['cost'] = { total_cost_usd: input['cost']['total_cost_usd'] };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Whether to report now: the fields changed since the last report, or it was long enough ago. */
function due(cacheFile: string | undefined, digest: string, now: number): boolean {
  if (cacheFile === undefined) return true;
  try {
    const last = JSON.parse(readFileSync(cacheFile, 'utf8')) as { digest?: unknown; at?: unknown };
    return last.digest !== digest || typeof last.at !== 'number' || now - last.at >= STATUSLINE_LIMITS.resendMs;
  } catch {
    return true;
  }
}

export interface StatusLineIo {
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WritableStream;
  debug: (line: string) => void;
  now?: () => number;
}

/** The whole status line: the person's own first, then the report. Resolves to the exit code Claude Code sees. */
export async function runStatusLine(argv: readonly string[], io: StatusLineIo): Promise<number> {
  const input = await readStdin(io.stdin, STATUSLINE_LIMITS.stdinMs);
  const own = readUserStatusLine(io.env);
  const code = own === undefined ? 0 : await runUserStatusLine(own, input, io.env, io.stdout);
  try {
    const target = notifyTarget(io.env);
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      parsed = undefined;
    }
    const fields = usageFields(parsed);
    if (target === undefined || fields === undefined) return code;
    const body = encodeHookIngress('claude', 'statusline', fields);
    const digest = createHash('sha256').update(body).digest('hex');
    const now = (io.now ?? Date.now)();
    const cacheFile = argv[0] !== undefined && path.isAbsolute(argv[0]) ? argv[0] : undefined;
    if (!due(cacheFile, digest, now)) return code;
    if ((await sendHook(target, body, STATUSLINE_LIMITS.reportMs, io.debug)) && cacheFile !== undefined) {
      writeFileSync(cacheFile, JSON.stringify({ digest, at: now }), { mode: 0o600 });
    }
  } catch (error) {
    io.debug(`statusline: ${error instanceof Error ? error.message : String(error)}`);
  }
  return code;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const debug = process.env['AGENT_HANGAR_DEBUG'] === '1' ? (line: string) => process.stderr.write(`${line}\n`) : () => {};
  // Exit once stdout is flushed: a pipe's writes are asynchronous, and the person's output must arrive whole.
  void runStatusLine(process.argv.slice(2), { env: process.env, stdin: process.stdin, stdout: process.stdout, debug }).then((code) => process.stdout.write('', () => process.exit(code)));
}
