// The "agent" the probe runs inside a PTY. Throwaway spike code (docs/spikes/pty.md).
import { spawn } from 'node:child_process';

const mode = process.argv[2] ?? 'echo';

if (mode === 'args') {
  process.stdout.write(`ARGS ${JSON.stringify(process.argv.slice(3))}\r\n`);
  process.exit(0);
}

if (mode === 'sleep') {
  // A grandchild that would outlive us if the PTY kill didn't take the tree down.
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  process.stdout.write(`GRANDCHILD ${grandchild.pid}\r\n`);
  setInterval(() => {}, 1000);
} else {
  const size = () => `SIZE ${process.stdout.columns}x${process.stdout.rows}`;
  process.stdout.write(`${size()}\r\n`);
  process.stdout.write(`TTY in=${process.stdin.isTTY === true} out=${process.stdout.isTTY === true}\r\n`);
  process.stdout.write('\x1b]9;spike-osc9\x07');
  process.stdout.write('\x1b]777;notify;spike;osc777\x07');
  process.stdout.write('BELL\x07\r\n');
  process.stdout.on('resize', () => process.stdout.write(`${size()}\r\n`));
  let buffer = '';
  // Raw mode, as real agents use it. On Windows, libuv only reports console resizes while reading raw.
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.search(/[\r\n]/)) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line === '') continue;
      if (line === 'bye') {
        process.stdout.write('EXITING\r\n');
        setTimeout(() => process.exit(3), 50);
      } else process.stdout.write(`GOT ${line}\r\n`);
    }
  });
  process.stdout.write('READY\r\n');
}
