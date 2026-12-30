// Installs a node-pty candidate into a fresh directory the way `npx` would (no lockfile, install scripts on,
// or with --ignore-scripts), then runs probe.mjs there. Throwaway spike code (docs/spikes/pty.md).
// Usage: node install-and-probe.mjs <package-spec> <module-name> [--ignore-scripts | --no-toolchain]
// --no-toolchain (Linux and macOS) leaves only Node's own directory on PATH, so python, make and a C++
// compiler can't be found, as on a machine without build tools.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [spec, moduleName, flag] = process.argv.slice(2);
const ignoreScripts = flag === '--ignore-scripts';
const noToolchain = flag === '--no-toolchain';
const label = `${spec}${ignoreScripts ? ' (ignore-scripts)' : noToolchain ? ' (no toolchain)' : ''}`;
const dir = mkdtempSync(join(tmpdir(), 'hangar-pty-'));
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'spike', private: true, type: 'module' }));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// For --no-toolchain, run npm's own script with Node directly and give scripts a PATH holding only `node`.
let command = npm;
let prefixArgs = [];
let toolchainEnv = {};
if (noToolchain) {
  const bin = mkdtempSync(join(tmpdir(), 'hangar-bin-'));
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync('/bin/sh', join(bin, 'sh')); // every machine has a shell; only build tools are missing
  command = process.execPath;
  prefixArgs = [realpathSync(execFileSync('which', ['npm'], { encoding: 'utf8' }).trim())]; // …/npm/bin/npm-cli.js
  toolchainEnv = { PATH: bin, CC: '/nonexistent/cc', CXX: '/nonexistent/c++' };
}
const t0 = Date.now();
let installOk = true;
let installLog;
try {
  installLog = execFileSync(command, [...prefixArgs, 'install', '--no-audit', '--no-fund', '--foreground-scripts', ...(ignoreScripts ? ['--ignore-scripts'] : []), spec], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32' && !noToolchain, // npm.cmd needs a shell on Windows; the arguments are fixed above.
    env: {
      ...process.env,
      npm_config_update_notifier: 'false',
      ...toolchainEnv,
    },
  });
} catch (error) {
  installOk = false;
  installLog = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
}
const installMs = Date.now() - t0;
// Whether the native addon was compiled is reported by probe.mjs (`compiled`: a build/Release binary exists);
// grepping the install log for node-gyp would match the echoed install script itself.
console.log(`SPIKE-INSTALL ${JSON.stringify({ label, installOk, installMs })}`);
if (!installOk) console.log(installLog.slice(-3000));
const probe = new URL('probe.mjs', import.meta.url);
const probePath = decodeURIComponent(probe.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
try {
  const out = execFileSync(process.execPath, [probePath, moduleName, label], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  process.stdout.write(out);
} catch (error) {
  console.log(`SPIKE-RESULT ${JSON.stringify({ label, probeCrashed: true, error: String(error).slice(0, 500), out: String(error.stdout ?? '').slice(-2000) })}`);
}
