#!/usr/bin/env node
// Packs the package, installs the tarball into a fresh temporary project and runs the installed bin,
// so CI proves what a user of `npx agent-hangar` gets (bin target, Windows .cmd shim, realpath check), including
// the exact dependency versions from npm-shrinkwrap.json and a PTY module that loads and spawns.
import { execFileSync, spawn } from 'node:child_process';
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
// The package name is package.json's alone (scoped or not); the command is always `agent-hangar`.
const { version, name } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const installed = (app, ...rest) => join(app, 'node_modules', ...name.split('/'), ...rest);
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
    const got = JSON.parse(readFileSync(join(app, 'node_modules', dep, 'package.json'), 'utf8')).version;
    if (pinned === undefined || got !== pinned) throw new Error(`${dep}: installed ${got}, shrinkwrap pins ${pinned}`);
  }

  // The PTY module loads from the installed package and runs a program.
  const probe = [
    "const { createRequire } = require('node:module');",
    `const pty = createRequire(require('node:path').join(process.cwd(), 'node_modules', ...${JSON.stringify(name.split('/'))}, 'package.json'))('@homebridge/node-pty-prebuilt-multiarch');`,
    "const p = pty.spawn(process.execPath, ['-e', 'process.stdout.write(\"pty-ok\")'], { cols: 80, rows: 24, encoding: null });",
    "let out = ''; p.onData((d) => (out += d)); p.onExit((e) => { console.log(out.includes('pty-ok') && e.exitCode === 0 ? 'pty-ok' : 'pty-bad ' + JSON.stringify(out)); process.exit(0); });",
    // On Windows the raw module keeps ConPTY handles open after an exit (the host releases them; see pty.ts).
  ].join(' ');
  const ptyOut = execFileSync(process.execPath, ['-e', probe], { cwd: app, encoding: 'utf8', timeout: 60_000 }).trim();
  if (!ptyOut.endsWith('pty-ok')) throw new Error(`PTY module check failed: ${ptyOut}`);

  // The installed-copy path (architecture §8.4), from the installed package's own dist: copy the host out of
  // node_modules, start it detached from the copy, run a program in it, then drain it and see it shut down.
  const home = join(work, 'home');
  const dist = installed(app, 'dist');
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
  await endToEnd(app, work);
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

/**
 * The installed package end to end, as a person runs it: `doctor --json`, `start`, sign in with `open --print`, the
 * packs list, a session of a fake `claude` found on PATH, then stop it, close it, stop the coordinator, drain the
 * session host and see every process gone. Everything Hangar writes is under a temporary home.
 */
async function endToEnd(app, work) {
  const home = join(work, 'e2e-home');
  const hangar = join(home, 'hangar');
  const bin = join(work, 'e2e-bin');
  const project = join(home, 'project');
  mkdirSync(project, { recursive: true });
  mkdirSync(join(bin, 'node_modules', 'fake-claude'), { recursive: true });
  const fake = [
    "if (process.argv.includes('--version')) { process.stdout.write('9.9.9 (fake Claude Code)\\n'); process.exit(0); }",
    "process.stdout.write('smoke agent ready\\r\\n');",
    'process.stdin.resume();',
    "process.on('SIGTERM', () => process.exit(0)); process.on('SIGHUP', () => process.exit(0));",
    'setTimeout(() => process.exit(0), 120000);',
  ].join('\n');
  if (isWindows) {
    // npm's cmd-shim shape, which Hangar resolves to `node cli.js` rather than run through cmd.exe.
    writeFileSync(join(bin, 'node_modules', 'fake-claude', 'cli.js'), fake);
    writeFileSync(join(bin, 'claude.cmd'), '@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\n"%_prog%" "%dp0%\\node_modules\\fake-claude\\cli.js" %*\r\n');
  } else {
    writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node\n${fake}\n`);
    chmodSync(join(bin, 'claude'), 0o755);
  }
  const cli = installed(app, 'dist', 'cli', 'main.js');
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_HANGAR_HOME: hangar, [pathKey]: `${bin}${isWindows ? ';' : ':'}${process.env[pathKey]}` };
  delete env.XDG_RUNTIME_DIR;
  const hangar_ = (args, timeout = 60_000) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout }) };
    } catch (error) {
      if (typeof error.status !== 'number') throw error;
      return { code: error.status, out: error.stdout };
    }
  };

  // doctor: JSON, the node and terminal checks pass, the fake agent is found, and no home path in the output.
  const doctor = hangar_(['doctor', '--json']);
  const report = JSON.parse(doctor.out);
  const check = (id) => report.checks.find((c) => c.id === id);
  for (const id of ['node', 'pty', 'agent:claude']) if (check(id)?.status !== 'ok') throw new Error(`doctor: ${id} is ${JSON.stringify(check(id))}`);
  if (!check('agent:claude').detail.startsWith('9.9.9')) throw new Error(`doctor: ${check('agent:claude').detail}`);
  if (doctor.out.includes(home) || doctor.out.includes(JSON.stringify(home).slice(1, -1))) throw new Error('doctor printed the home path');
  if (report.checks.some((c) => c.status === 'fail')) throw new Error(`doctor failed a check: ${doctor.out}`);
  if (hangar_(['status']).code !== 1) throw new Error('status says running before start');

  const coordinator = spawn(process.execPath, [cli, 'start', '--no-open', '--port', '0'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  coordinator.stdout.on('data', (d) => (logs += d));
  coordinator.stderr.on('data', (d) => (logs += d));
  const exited = new Promise((resolve) => coordinator.once('exit', resolve));
  try {
    let health;
    for (let i = 0; i < 150 && health?.state !== 'answers'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      health = JSON.parse(hangar_(['status', '--json']).out);
    }
    if (health?.state !== 'answers') throw new Error(`the coordinator didn't start: ${logs}`);
    const base = health.url;
    const origin = base.replace(/\/$/, '');
    const codeUrl = hangar_(['open', '--print']).out.trim();
    const code = /#code=([A-Za-z0-9_-]+)$/.exec(codeUrl)?.[1];
    if (code === undefined) throw new Error(`open --print gave ${codeUrl}`);
    const api = async (method, path_, body, credential) => {
      const res = await fetch(`${base}${path_.slice(1)}`, {
        method,
        redirect: 'error',
        headers: { Origin: origin, ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(credential !== undefined && { Authorization: `Bearer ${credential}` }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, json: text === '' ? undefined : JSON.parse(text) };
    };
    const exchanged = await api('POST', '/api/auth/exchange', { code });
    if (exchanged.status !== 200) throw new Error(`exchange: HTTP ${exchanged.status}`);
    const credential = exchanged.json.credential;
    const packs = await api('GET', '/api/packs', undefined, credential);
    if (packs.status !== 200 || !Array.isArray(packs.json.packs) || packs.json.packs.length === 0) throw new Error(`packs: ${JSON.stringify(packs)}`);

    const launched = await api('POST', '/api/sessions', { kind: 'claude', cwd: project, name: 'smoke' }, credential);
    if (launched.status !== 201) throw new Error(`launch: HTTP ${launched.status} ${JSON.stringify(launched.json)}\n${logs}`);
    const id = launched.json.session.id;
    let view;
    for (let i = 0; i < 100; i++) {
      view = (await api('GET', `/api/sessions/${id}`, undefined, credential)).json.session;
      if (view.status !== 'starting') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (view.status !== 'running') throw new Error(`session is ${view.status}\n${logs}`);
    const stopped = await api('POST', `/api/sessions/${id}/stop`, {}, credential);
    if (stopped.status !== 200) throw new Error(`stop: HTTP ${stopped.status}`);
    for (let i = 0; i < 100 && view.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      view = (await api('GET', `/api/sessions/${id}`, undefined, credential)).json.session;
    }
    if (view.status === 'running') throw new Error('the session did not stop');
    const removed = await api('DELETE', `/api/sessions/${id}`, undefined, credential);
    if (removed.status !== 200 && removed.status !== 204) throw new Error(`close: HTTP ${removed.status}`);

    if (hangar_(['stop']).code !== 0) throw new Error('agent-hangar stop failed');
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('the coordinator did not exit')), 15_000))]);
  } finally {
    if (coordinator.exitCode === null) coordinator.kill();
  }

  // The session host outlives the coordinator by design; drain it, as an uninstall would, and see it exit.
  const dist = installed(app, 'dist');
  const drain = `
    const { startHost } = await import(${JSON.stringify(pathToFileURL(join(dist, 'host', 'launch.js')).href)});
    const { resolveHangarPaths } = await import(${JSON.stringify(pathToFileURL(join(dist, 'platform', 'paths.js')).href)});
    const { homedir } = await import('node:os');
    const paths = resolveHangarPaths({ platform: process.platform, env: process.env, home: homedir() });
    const host = await startHost(paths, { hostEntry: 'unused', versionId: 'unused', timeoutMs: 3000 });
    if (host.started) throw new Error('no host was running');
    const pid = host.info.pid;
    const closed = new Promise((r) => host.client.once('close', r));
    await host.client.drain();
    await closed;
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const end = Date.now() + 10000;
    while (alive() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    if (alive()) throw new Error('the drained host did not exit');
    console.log('host-gone');
    process.exit(0);
  `;
  const drained = execFileSync(process.execPath, ['--input-type=module', '-e', drain], { cwd: project, env, encoding: 'utf8', timeout: 60_000 }).trim();
  if (!drained.endsWith('host-gone')) throw new Error(`host drain: ${drained}`);
  if (hangar_(['status']).code !== 1) throw new Error('status says running after stop');

  // Uninstall: npm removes the package; Hangar's own files are all under its home folder, which is then deleted.
  run('npm', ['uninstall', '--no-audit', '--no-fund', name], app);
  let left = true;
  try {
    lstatSync(installed(app));
  } catch {
    left = false;
  }
  if (left) throw new Error(`${name} is still installed`);
  const outside = readdirSync(home).filter((n) => n !== 'hangar' && n !== 'project');
  if (outside.length > 0) throw new Error(`Hangar wrote outside its folder: ${outside.join(', ')}`);
  if (readdirSync(project).length > 0) throw new Error(`Hangar wrote into the project: ${readdirSync(project).join(', ')}`);
  console.log('end to end: doctor, start, sign-in, packs, a session, stop, host drained, uninstalled');
}
