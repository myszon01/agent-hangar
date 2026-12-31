// A stand-in agent for the coordinator's session tests: records how it was started (in the test's temporary
// session directory, hook token included, so tests can replay a hook late), then waits for input.
// `--exit <n>` exits with that code after a moment, like an agent that quits or crashes on its own.
// `--notify <json argv>` makes it report like Claude Code: `session-start` at once (with a UUID session_id),
// then one hook per line typed into its terminal: `prompt`, `permission`, `idle` or `stop`.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { setInterval, setTimeout } from 'node:timers';
import path from 'node:path';

const args = process.argv.slice(2);
// `node --test` picks up every .mjs under test/; run that way (no arguments) there is nothing to do.
if (args.length === 0) process.exit(0);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ALLOWED = ['AGENT_HANGAR_SESSION_ID', 'AGENT_HANGAR_URL', 'AGENT_HANGAR_DISCOVERY', 'AGENT_HANGAR_HOOK_TOKEN'];
const dir = option('--dir');
if (dir !== undefined) {
  writeFileSync(
    path.join(dir, `started-${process.pid}.json`),
    JSON.stringify({ args, cwd: process.cwd(), sessionId: process.env.AGENT_HANGAR_SESSION_ID ?? null, secretSeen: Object.keys(process.env).filter((k) => k.startsWith('AGENT_HANGAR_') && !ALLOWED.includes(k)), hooks: process.env.AGENT_HANGAR_HOOK_TOKEN !== undefined, hookToken: process.env.AGENT_HANGAR_HOOK_TOKEN ?? null }),
  );
}
const conversation = option('--resume') ?? randomUUID();
const notifyArgv = option('--notify') === undefined ? undefined : JSON.parse(option('--notify'));
const notify = (event, payload) => {
  if (notifyArgv === undefined) return;
  const child = spawn(notifyArgv[0], [...notifyArgv.slice(1), `claude:${event}`], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(JSON.stringify({ session_id: conversation, hook_event_name: event, ...payload }));
};
// Like an Ink program at startup: asks the terminal where the cursor is and what it is. Only the tab that owns
// the terminal, live, should answer (not a replay, not a second tab): tests read input-<pid>.log for that.
process.stdout.write('fake agent ready\r\n\x1b[6n\x1b[c');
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
    // Terminal replies (CSI ... R, CSI ? ... c) are not words.
    // eslint-disable-next-line no-control-regex -- removing terminal replies
    const word = line.replace(/\x1b\[[0-9;?]*[Rc]/g, '').trim();
    line = '';
    if (word === 'permission') notify('permission', { message: 'Fake agent needs your permission to use Bash' });
    else if (word === 'idle') notify('idle', { message: 'Fake agent is waiting for your input' });
    else if (word === 'prompt' || word === 'stop') notify(word, {});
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
