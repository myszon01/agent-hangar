// A stand-in agent for the coordinator's session tests: records how it was started (in the test's temporary
// session directory, hook token included, so tests can replay a hook late), then waits for input.
// `--exit <n>` exits with that code after a moment, like an agent that quits or crashes on its own.
// `--notify <json argv>` makes it report like Claude Code: `session-start` at once (with a UUID session_id),
// then one hook per line typed into its terminal: `prompt`, `permission`, `idle` or `stop`.
//
// As a stand-in for a real agent (scripts/stand-ins.mjs puts `claude`, `codex`, `opencode` and `pi` on PATH),
// it reads the flags Hangar's adapter passes that agent and reports through the same path the agent would:
// Claude Code's --settings hook commands (through sh, Git Bash's bash on Windows), Codex's -c notify argv,
// OpenCode's plugin from OPENCODE_CONFIG / OPENCODE_CONFIG_CONTENT, pi's --extension. Words typed in its
// terminal: `prompt`, `permission`, `allow` (OpenCode: the permission was answered), `idle`, `question`,
// `answer` (pi: the question was answered), `stop` (the turn ends; OpenCode and pi add $0.0125 of reported
// spend each turn), `spend N` (Claude mode: reports $N as this run's spend), `usage N` (Claude mode: a status line report, 5-hour window at N%), `error`, `size`, `fullscreen`, `flood N`, `quit`.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setInterval, setTimeout } from 'node:timers';
import path from 'node:path';

const args = process.argv.slice(2);
// `node --test` picks up every .mjs under test/; run that way (no arguments) there is nothing to do.
if (args.length === 0 && globalThis.FAKE_AGENT_KIND === undefined) process.exit(0);
// A stand-in answers --version and exits, as the real agents do (try-it's PATH check runs it).
if (globalThis.FAKE_AGENT_KIND !== undefined && (args[0] === '--version' || args[0] === '-v')) {
  // FAKE_AGENT_VERSION sets the version it reports (the Codex plan-limits reader checks it).
  process.stdout.write(`${process.env.FAKE_AGENT_VERSION ?? '0.0.0-stand-in'} (fake ${globalThis.FAKE_AGENT_KIND})\n`);
  process.exit(0);
}
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ALLOWED = ['AGENT_HANGAR_SESSION_ID', 'AGENT_HANGAR_URL', 'AGENT_HANGAR_DISCOVERY', 'AGENT_HANGAR_HOOK_TOKEN'];
const dir = option('--dir');
if (dir !== undefined) {
  writeFileSync(
    // One file per start, never per PID alone: Windows reuses a PID soon, so a resumed agent would overwrite the
    // previous run's file and the count of starts would not go up.
    path.join(dir, `started-${process.pid}-${randomUUID()}.json`),
    JSON.stringify({ args, cwd: process.cwd(), sessionId: process.env.AGENT_HANGAR_SESSION_ID ?? null, secretSeen: Object.keys(process.env).filter((k) => k.startsWith('AGENT_HANGAR_') && !ALLOWED.includes(k)), hooks: process.env.AGENT_HANGAR_HOOK_TOKEN !== undefined, hookToken: process.env.AGENT_HANGAR_HOOK_TOKEN ?? null }),
  );
}
const KIND = globalThis.FAKE_AGENT_KIND;
const notifyArgv = option('--notify') === undefined ? undefined : JSON.parse(option('--notify'));
const conversation = option('--resume') ?? randomUUID();
const notify = (event, payload) => {
  if (KIND !== undefined) return standIn.word(event, payload);
  if (notifyArgv === undefined) return;
  const child = spawn(notifyArgv[0], [...notifyArgv.slice(1), `claude:${event}`], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(JSON.stringify({ session_id: conversation, hook_event_name: event, ...payload }));
  return child;
};
/** One event, then the next once the first is reported, so they arrive in order. */
const notifyThen = (event, payload, next) => {
  const child = notify(event, payload);
  if (KIND !== undefined || child === undefined) return next();
  child.on('exit', next);
};
const FAKE_TOOL_ID = 'toolu_fake1';
// Like an Ink program at startup: asks the terminal where the cursor is and what it is. Only the tab that owns
// the terminal, live, should answer (not a replay, not a second tab): tests read input-<pid>.log for that.
const standIn = KIND === undefined ? undefined : await makeStandIn(KIND);
process.stdout.write(`${standIn?.banner ?? 'fake agent'} ready\r\n\x1b[6n\x1b[c`);
notify('session-start', { source: 'startup' });
const exit = option('--exit');
if (exit !== undefined) setTimeout(() => process.exit(Number(exit)), 200);
else setInterval(() => {}, 1 << 30);
let line = '';
process.stdin.on('data', (data) => {
  if (dir !== undefined) appendFileSync(path.join(dir, `input-${process.pid}.log`), JSON.stringify(String(data)) + '\n');
  for (const ch of String(data)) {
    if (ch !== '\r' && ch !== '\n') {
      line += ch;
      continue;
    }
    // Terminal replies (CSI ... R, CSI ? ... c, OSC 11 ; rgb:… ST) are not words.
    // eslint-disable-next-line no-control-regex -- removing terminal replies
    const word = line.replace(/\x1b\[[0-9;?]*[Rc]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').trim();
    line = '';
    if (standIn !== undefined && ['prompt', 'permission', 'allow', 'idle', 'question', 'answer', 'stop', 'error'].includes(word)) standIn.word(word);
    else if (word === 'permission') notify('permission', { message: 'Fake agent needs your permission to use Bash' });
    // Like Claude Code before a command it must ask about: the tool call (PreToolUse), then the prompt.
    else if (word === 'tool') {
      const call = { tool_name: 'Bash', tool_use_id: FAKE_TOOL_ID, cwd: process.cwd(), tool_input: { command: 'git push origin main', description: 'Push' } };
      notifyThen('tool-start', call, () => notify('permission', { message: 'Fake agent needs your permission to use Bash' }));
    } else if (word === 'tool-done') notify('tool-end', { tool_name: 'Bash', tool_use_id: FAKE_TOOL_ID, tool_response: { stdout: '' } });
    else if (word === 'idle') notify('idle', { message: 'Fake agent is waiting for your input' });
    else if (word === 'prompt' || word === 'stop') notify(word, {});
    // A spend report of this run's total (the fake adapter reads it as OpenCode and pi report theirs).
    else if (/^spend \d+(\.\d+)?$/.test(word)) notify('spend', { spendUsd: Number(word.slice(6)) });
    // A status line report as Claude Code's wrapper sends it: the 5-hour window at N%, resetting in 2 h.
    else if (/^usage \d+(\.\d+)?$/.test(word)) notify('statusline', { rate_limits: { five_hour: { used_percentage: Number(word.slice(6)), resets_at: Math.floor(Date.now() / 1000) + 7200 } } });
    // Ignores the polite signals, so only the host's SIGKILL (seconds later) ends it.
    else if (word === 'stubborn') {
      process.on('SIGHUP', () => {});
      process.on('SIGTERM', () => {});
      process.stdout.write('stubborn now\r\n');
    }
    else if (word === 'bell') process.stdout.write('\x07'); // the fallback detector's (section 6.7)
    // Like a TUI probing its terminal: replies come back in this order, DA1 last as the end marker (5.4).
    // 50 000 forged notifications (about 1.4 MB), then one more: the detector must keep up (6.7).
    else if (word === 'notify-flood') process.stdout.write(`${'\x1b]9;forged\x07'.repeat(50_000)}\x1b]9;the last one\x07`);
    else if (word === 'queries') process.stdout.write('\x1b[6n\x1b]11;?\x1b\\\x1b[c');
    else if (word === 'size') process.stdout.write(`size ${process.stdout.columns}x${process.stdout.rows}\r\n`);
    else if (word === 'fullscreen') {
      // Like a full-screen TUI: raw input, the alternate screen and bracketed paste, and a redraw on every resize.
      // (Raw mode matters on Windows: there Node learns of a console resize from the input it reads raw.)
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      process.stdout.write('\x1b[?1049h\x1b[?2004h');
      process.stdout.on('resize', () => process.stdout.write(`\x1b[H\x1b[2Jredraw ${process.stdout.columns}x${process.stdout.rows}\r\n`));
    } else if (/^flood \d+$/.test(word)) {
      // About n KiB of lines with colours and non-ASCII, to push earlier output out of the ring.
      const n = Number(word.slice(6));
      for (let i = 0; i < n * 16; i++) process.stdout.write(`\x1b[3${i % 8}mflood ${String(i).padStart(6, '0')} é ✓ ${'.'.repeat(36)}\x1b[0m\r\n`);
    }
    process.stdout.write(`got ${word}\r\n`);
    if (word === 'quit') setTimeout(() => process.exit(0), 50);
  }
});

/** The hook path of each real agent, driven by the flags its Hangar adapter passed. */
async function makeStandIn(kind) {
  const valueAfter = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const prefixed = (prefix) => args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
  const model = prefixed('--model=') ?? valueAfter('--model');
  const describe = (resumed) => `fake ${kind}${model ? ` (model ${model})` : ''}${resumed ? ` resuming ${resumed}` : ''}`;
  const quiet = (child) => child.on('error', () => {});
  if (kind === 'claude') {
    const file = valueAfter('--settings');
    const hooks = file === undefined ? {} : JSON.parse(readFileSync(file, 'utf8')).hooks ?? {};
    const sessionId = prefixed('--resume=') ?? randomUUID();
    const run = (hook, matcher, payload) => {
      for (const group of hooks[hook] ?? []) {
        if (group.matcher !== undefined && group.matcher !== matcher) continue;
        for (const h of group.hooks ?? []) {
          const child = spawn(process.platform === 'win32' ? 'bash' : '/bin/sh', ['-c', h.command], { stdio: ['pipe', 'ignore', 'ignore'] });
          quiet(child);
          child.stdin.on('error', () => {});
          child.stdin.end(JSON.stringify({ session_id: sessionId, hook_event_name: hook, ...payload }));
        }
      }
    };
    const map = { 'session-start': ['SessionStart'], prompt: ['UserPromptSubmit'], permission: ['Notification', 'permission_prompt', { message: 'Fake Claude needs your permission to use Bash' }], idle: ['Notification', 'idle_prompt', { message: 'Fake Claude is waiting for your input' }], stop: ['Stop'] };
    return { banner: describe(prefixed('--resume=')), word: (w) => map[w] && run(map[w][0], map[w][1], map[w][2] ?? {}) };
  }
  if (kind === 'codex') {
    const configs = args.flatMap((a, i) => (a === '-c' ? [args[i + 1] ?? ''] : []));
    const c = configs.find((v) => v.startsWith('notify='));
    const argv = c === undefined ? undefined : JSON.parse(c.slice('notify='.length));
    // As Codex does: an approval request is a desktop notification, here OSC 9 with its text, only when asked for.
    const waits = configs.find((v) => v.startsWith('tui.notifications='));
    const osc9 = waits !== undefined && JSON.parse(waits.slice('tui.notifications='.length)).includes('approval-requested') && configs.includes('tui.notification_method="osc9"') && configs.includes('tui.notification_condition="always"');
    const resumed = args[0] === 'resume' ? args[1] : undefined;
    const thread = resumed ?? randomUUID();
    return {
      banner: describe(resumed),
      word: (w) => {
        if (w === 'permission' && osc9) process.stdout.write('\x1b]9;Approval requested: npm test\x07');
        if (w !== 'stop' || argv === undefined) return;
        // As Codex does: the turn's rate limits in the session log ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl).
        if (process.env.CODEX_HOME) {
          const d = new Date();
          const logDir = path.join(process.env.CODEX_HOME, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
          mkdirSync(logDir, { recursive: true });
          const line = { timestamp: d.toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 42, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 }, plan_type: 'plus' } } };
          appendFileSync(path.join(logDir, `rollout-2027-01-01T10-00-00-${thread}.jsonl`), `${JSON.stringify(line)}\n`);
        }
        const payload = { type: 'agent-turn-complete', 'thread-id': thread, 'turn-id': randomUUID(), cwd: process.cwd(), client: 'codex-tui', 'input-messages': ['(fake)'], 'last-assistant-message': 'Fake Codex finished.' };
        quiet(spawn(argv[0], [...argv.slice(1), JSON.stringify(payload)], { stdio: 'ignore' }));
      },
    };
  }
  if (kind === 'opencode') {
    const config = process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : process.env.OPENCODE_CONFIG ? JSON.parse(readFileSync(process.env.OPENCODE_CONFIG, 'utf8')) : {};
    const plugins = [];
    for (const url of config.plugin ?? []) {
      const mod = await import(url);
      for (const make of Object.values(mod)) plugins.push(await make({ directory: process.cwd() }));
    }
    const resumed = prefixed('--session=');
    const hex = () => [...Array(12)].map(() => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
    const b62 = () => [...Array(14)].map(() => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 62)]).join('');
    const ses = resumed ?? `ses_${hex()}${b62()}`;
    let n = 0;
    let permission;
    const emit = (type, properties) => {
      for (const p of plugins) void p.event?.({ event: { id: `evt_${++n}`, type, properties } });
    };
    return {
      banner: describe(resumed),
      word: (w) => {
        if (w === 'session-start') emit(resumed ? 'session.updated' : 'session.created', { sessionID: ses, info: { id: ses, title: 'fake', time: { created: Date.now(), updated: Date.now() } } });
        else if (w === 'prompt') emit('message.updated', { sessionID: ses, info: { id: `msg_${++n}`, role: 'user' } });
        else if (w === 'permission') {
          permission = `per_${b62()}`;
          emit('permission.asked', { id: permission, sessionID: ses, permission: 'bash', patterns: ['rm -rf build'], metadata: { command: 'rm -rf build' }, always: [] });
        } else if (w === 'allow' && permission) emit('permission.replied', { sessionID: ses, requestID: permission, reply: 'once' });
        else if (w === 'stop') {
          emit('message.updated', { sessionID: ses, info: { id: `msg_turn_${n}`, role: 'assistant', cost: 0.0125 } });
          emit('session.status', { sessionID: ses, status: { type: 'idle' } });
          emit('session.idle', { sessionID: ses });
        } else if (w === 'error') emit('session.error', { sessionID: ses, error: { name: 'APIError', data: { message: 'fake overload' } } });
      },
    };
  }
  if (kind === 'pi') {
    const handlers = new Map();
    const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]) };
    for (let i = 0; i < args.length; i++) if (args[i] === '--extension' || args[i] === '-e') (await import(pathToFileURL(args[i + 1]).href)).default(pi);
    const resumed = valueAfter('--session');
    // Like pi, the session file is written once there is an answer; only into PI_CODING_AGENT_DIR, so a trial never
    // writes into your real ~/.pi.
    const agentDir = process.env.PI_CODING_AGENT_DIR;
    const id = randomUUID();
    const file = resumed ?? (agentDir ? path.join(agentDir, 'sessions', `--${process.cwd().replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`, `${new Date().toISOString().replace(/[:.]/g, '-')}_${id}.jsonl`) : undefined);
    const ctx = { sessionManager: { getSessionFile: () => file, getSessionId: () => id } };
    const fire = (name, event) => {
      for (const fn of handlers.get(name) ?? []) fn({ type: name, ...event }, ctx);
    };
    return {
      banner: describe(resumed) + (agentDir || resumed ? '' : ' (PI_CODING_AGENT_DIR unset: no session file, so no resume)'),
      word: (w) => {
        if (w === 'session-start') fire('session_start', { reason: resumed ? 'resume' : 'startup' });
        else if (w === 'prompt') fire('agent_start', {});
        else if (w === 'question') fire('tool_execution_start', { toolCallId: 'toolu_fake', toolName: 'ask_user', args: { question: 'Fake pi asks: which branch?' } });
        else if (w === 'answer') fire('tool_execution_end', { toolCallId: 'toolu_fake', toolName: 'ask_user', result: {}, isError: false });
        else if (w === 'error') fire('message_end', { message: { role: 'assistant', stopReason: 'error', errorMessage: 'fake rate limit', usage: { cost: { total: 0 } } } });
        else if (w === 'stop') {
          if (file !== undefined && !resumed && agentDir) {
            mkdirSync(path.dirname(file), { recursive: true });
            try {
              writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`, { flag: 'wx' });
            } catch {
              // Already written by an earlier turn.
            }
          }
          fire('message_end', { message: { role: 'assistant', stopReason: 'stop', usage: { cost: { total: 0.0125 } } } });
          fire('agent_end', { messages: [] });
        }
      },
    };
  }
  throw new Error(`unknown kind ${kind}`);
}
