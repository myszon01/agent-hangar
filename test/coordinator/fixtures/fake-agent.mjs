// A stand-in agent for the coordinator's session tests: records how it was started, then waits for input.
// `--exit <n>` exits with that code after a moment, like an agent that quits or crashes on its own.
import { writeFileSync } from 'node:fs';
import { setInterval, setTimeout } from 'node:timers';
import path from 'node:path';

const args = process.argv.slice(2);
// `node --test` picks up every .mjs under test/; run that way (no arguments) there is nothing to do.
if (args.length === 0) process.exit(0);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dir = option('--dir');
if (dir !== undefined) {
  writeFileSync(path.join(dir, `started-${process.pid}.json`), JSON.stringify({ args, cwd: process.cwd(), sessionId: process.env.AGENT_HANGAR_SESSION_ID ?? null, secretSeen: Object.keys(process.env).filter((k) => k.startsWith('AGENT_HANGAR_') && k !== 'AGENT_HANGAR_SESSION_ID') }));
}
process.stdout.write('fake agent ready\r\n');
const exit = option('--exit');
if (exit !== undefined) setTimeout(() => process.exit(Number(exit)), 200);
else setInterval(() => {}, 1 << 30);
process.stdin.on('data', () => {});
