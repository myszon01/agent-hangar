/* global setInterval */
// The "agent" for the native host tests: a small Node program run inside a real PTY.
// Modes: echo (answers "ping" with "pong", reports resizes, exits 7 on "bye"), tree (starts a grandchild and
// prints its PID), stubborn (ignores SIGHUP and SIGTERM).
import { spawn } from 'node:child_process';

const mode = process.argv[2];
const say = (line) => process.stdout.write(`${line}\r\n`);

if (process.stdin.isTTY) process.stdin.setRawMode(true); // Windows reports resizes only in raw mode
process.stdin.setEncoding('utf8');

if (mode === 'echo') {
  say(`READY ${process.stdout.columns}x${process.stdout.rows} ${process.env.HANGAR_TEST_MARKER ?? '-'} ${JSON.stringify(process.argv.slice(3))}`);
  process.stdout.on('resize', () => say(`SIZE ${process.stdout.columns}x${process.stdout.rows}`));
  let input = '';
  process.stdin.on('data', (data) => {
    input += data;
    if (input.includes('ping\r')) {
      input = input.replace('ping\r', '');
      say('pong');
    }
    if (input.includes('bye\r')) process.exit(7);
  });
} else if (mode === 'tree') {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  say(`GRANDCHILD ${grandchild.pid}`);
  setInterval(() => {}, 1000);
} else if (mode === 'stubborn') {
  process.on('SIGHUP', () => say('ignored SIGHUP'));
  process.on('SIGTERM', () => say('ignored SIGTERM'));
  say('STUBBORN');
  setInterval(() => {}, 1000);
}
