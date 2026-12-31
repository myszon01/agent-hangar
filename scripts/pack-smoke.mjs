#!/usr/bin/env node
// Packs the package, installs the tarball into a fresh temporary project and runs the installed bin,
// so CI proves what a user of `npx agent-hangar` gets (bin target, Windows .cmd shim, realpath check), including
// the exact dependency versions from npm-shrinkwrap.json and a PTY module that loads and spawns.
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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
  for (const required of ['dist/cli/main.js', 'dist/host/main.js', 'dist/host/entry.js', 'dist/host/launch.js', 'dist/platform/versions.js', 'dist/cli/notify.js', 'dist/web/index.html', 'npm-shrinkwrap.json', 'package.json', 'LICENSE', 'README.md']) {
    if (!files.includes(required)) throw new Error(`packed tarball is missing ${required}`);
  }
  if (!files.some((f) => /^dist\/web\/assets\/index-[A-Za-z0-9_-]+\.js$/.test(f))) throw new Error('packed tarball is missing the dashboard bundle');
  if (files.some((f) => f.endsWith('.map') && f.startsWith('dist/web/'))) throw new Error('the dashboard bundle ships source maps');
  const tarball = join(work, packed[0].filename);

  const app = join(work, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"pack-smoke","private":true}\n');
  // With install scripts, as npx runs them.
  run('npm', ['install', '--no-audit', '--no-fund', quote(tarball)], app);

  // The shrinkwrap must pin what gets installed (docs/spikes/pty.md, "Supply chain").
  const shrinkwrap = JSON.parse(readFileSync(new URL('npm-shrinkwrap.json', root), 'utf8'));
  for (const dep of ['@homebridge/node-pty-prebuilt-multiarch', 'node-addon-api', 'ws']) {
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

  // The installed-copy path (architecture §8.4), from the installed package's own dist: copy the host out of
  // node_modules, start it detached from the copy, run a program in it, then drain it and see it shut down.
  const home = join(work, 'home');
  const dist = join(app, 'node_modules', 'agent-hangar', 'dist');
  const url = (p) => pathToFileURL(join(dist, p)).href;
  const copyCheck = `
    const { installVersion, packageCopyFiles } = await import(${JSON.stringify(url('platform/versions.js'))});
    const { startHost } = await import(${JSON.stringify(url('host/launch.js'))});
    const { join } = await import('node:path');
    const home = ${JSON.stringify(home)};
    const paths = { state: join(home, 'state'), runtime: join(home, 'run'), config: join(home, 'config') };
    const copy = await installVersion(paths, ${JSON.stringify(version)}, packageCopyFiles());
    if (copy.hostEntry.includes('node_modules')) throw new Error('host entry still in node_modules: ' + copy.hostEntry);
    const host = await startHost(paths, { hostEntry: copy.hostEntry, versionId: copy.id });
    const info = await host.client.info();
    if (info.versionId !== copy.id) throw new Error('host runs ' + info.versionId);
    const exited = new Promise((resolve) => host.client.on('exit', resolve));
    const s = await host.client.spawn({ argv: [process.execPath, '-e', 'process.exit(5)'], cwd: home, env: { ...process.env }, cols: 80, rows: 24 });
    const exit = await exited;
    if (exit.exitCode !== 5) throw new Error('exit ' + JSON.stringify(exit));
    await host.client.drain();
    await host.client.forget(s.hostId);
    const end = Date.now() + 10000;
    const alive = () => { try { process.kill(host.pid, 0); return true; } catch { return false; } };
    while (alive() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    if (alive()) throw new Error('drained host did not exit');
    console.log('copy-ok ' + copy.id);
    process.exit(0);
  `;
  mkdirSync(home);
  const copyOut = execFileSync(process.execPath, ['--input-type=module', '-e', copyCheck], { cwd: app, encoding: 'utf8', timeout: 90_000 }).trim();
  if (!copyOut.includes('copy-ok')) throw new Error(`installed-copy check failed: ${copyOut}`);

  const out = run('npx', ['--no-install', 'agent-hangar', '--version'], app).trim();
  if (out !== version) throw new Error(`installed bin printed "${out}", expected "${version}"`);
  console.log(`pack smoke test passed: ${packed[0].filename}, ${files.length} files, bin prints ${out}`);
} finally {
  // Installed copies are read-only, directories included; make them writable again so they can be removed.
  const unlock = (dir) => {
    chmodSync(dir, 0o755);
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const stat = lstatSync(p);
      if (stat.isDirectory()) unlock(p);
      else if (stat.isFile()) chmodSync(p, 0o644);
    }
  };
  try {
    unlock(work);
  } catch {
    // Best effort.
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
