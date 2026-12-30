#!/usr/bin/env node
// Packs the package, installs the tarball into a fresh temporary project and runs the installed bin,
// so CI proves what a user of `npx agent-hangar` gets (bin target, Windows .cmd shim, realpath check).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const isWindows = process.platform === 'win32';
// npm and npx are .cmd files on Windows, which Node only runs through a shell. Arguments here are fixed
// strings and a path we created, never user input.
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', shell: isWindows, stdio: ['ignore', 'pipe', 'inherit'] });
const quote = (p) => (isWindows ? `"${p}"` : p);

const root = new URL('..', import.meta.url);
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'agent-hangar-pack-'));
try {
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', quote(work)], root));
  const files = packed[0].files.map((f) => f.path);
  for (const required of ['dist/cli/main.js', 'package.json', 'LICENSE', 'README.md']) {
    if (!files.includes(required)) throw new Error(`packed tarball is missing ${required}`);
  }
  const tarball = join(work, packed[0].filename);

  const app = join(work, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"pack-smoke","private":true}\n');
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', quote(tarball)], app);

  const out = run('npx', ['--no-install', 'agent-hangar', '--version'], app).trim();
  if (out !== version) throw new Error(`installed bin printed "${out}", expected "${version}"`);
  console.log(`pack smoke test passed: ${packed[0].filename}, ${files.length} files, bin prints ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
