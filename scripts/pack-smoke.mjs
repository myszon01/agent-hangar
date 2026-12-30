#!/usr/bin/env node
// Packs the package, installs the tarball into a fresh temporary project and runs the installed bin,
// so CI proves what a user of `npx agent-hangar` gets (bin target, Windows .cmd shim, realpath check), including
// the exact dependency versions from npm-shrinkwrap.json and a PTY module that loads and spawns.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const isWindows = process.platform === 'win32';
// npm and npx are .cmd files on Windows, which Node only runs through a shell. Arguments here are fixed
// strings and a path we created, never user input.
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', shell: isWindows, stdio: ['ignore', 'pipe', 'inherit'], timeout: 300_000 });
const quote = (p) => (isWindows ? `"${p}"` : p);

const root = new URL('..', import.meta.url);
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'agent-hangar-pack-'));
try {
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', quote(work)], root));
  const files = packed[0].files.map((f) => f.path);
  for (const required of ['dist/cli/main.js', 'dist/host/main.js', 'npm-shrinkwrap.json', 'package.json', 'LICENSE', 'README.md']) {
    if (!files.includes(required)) throw new Error(`packed tarball is missing ${required}`);
  }
  const tarball = join(work, packed[0].filename);

  const app = join(work, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"pack-smoke","private":true}\n');
  // With install scripts, as npx runs them.
  run('npm', ['install', '--no-audit', '--no-fund', quote(tarball)], app);

  // The shrinkwrap must pin what gets installed (docs/spikes/pty.md, "Supply chain").
  const shrinkwrap = JSON.parse(readFileSync(new URL('npm-shrinkwrap.json', root), 'utf8'));
  for (const dep of ['@homebridge/node-pty-prebuilt-multiarch', 'node-addon-api']) {
    const pinned = shrinkwrap.packages[`node_modules/${dep}`]?.version;
    const installed = JSON.parse(readFileSync(join(app, 'node_modules', dep, 'package.json'), 'utf8')).version;
    if (pinned === undefined || installed !== pinned) throw new Error(`${dep}: installed ${installed}, shrinkwrap pins ${pinned}`);
  }

  // The PTY module loads from the installed package and runs a program.
  const probe = [
    "const { createRequire } = require('node:module');",
    "const pty = createRequire(require('node:path').join(process.cwd(), 'node_modules', 'agent-hangar', 'package.json'))('@homebridge/node-pty-prebuilt-multiarch');",
    "const p = pty.spawn(process.execPath, ['-e', 'process.stdout.write(\"pty-ok\")'], { cols: 80, rows: 24, encoding: null });",
    "let out = ''; p.onData((d) => (out += d)); p.onExit((e) => { console.log(out.includes('pty-ok') && e.exitCode === 0 ? 'pty-ok' : 'pty-bad ' + JSON.stringify(out)); process.exit(0); });",
    // On Windows the raw module keeps ConPTY handles open after an exit (the host releases them; see pty.ts).
  ].join(' ');
  const ptyOut = execFileSync(process.execPath, ['-e', probe], { cwd: app, encoding: 'utf8', timeout: 60_000 }).trim();
  if (!ptyOut.endsWith('pty-ok')) throw new Error(`PTY module check failed: ${ptyOut}`);

  const out = run('npx', ['--no-install', 'agent-hangar', '--version'], app).trim();
  if (out !== version) throw new Error(`installed bin printed "${out}", expected "${version}"`);
  console.log(`pack smoke test passed: ${packed[0].filename}, ${files.length} files, bin prints ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
