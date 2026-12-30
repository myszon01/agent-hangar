// Loads a node-pty candidate from the current directory's node_modules and exercises it.
// Usage: node probe.mjs <module-name> <label>. Prints one `SPIKE-RESULT {json}` line; always exits 0.
// Throwaway spike code (docs/spikes/pty.md).
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [moduleName, label] = process.argv.slice(2);
const require = createRequire(join(process.cwd(), 'noop.js'));
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const childScript = join(here, 'child.mjs');
const result = { label, module: moduleName, platform: process.platform, arch: process.arch, node: process.version, checks: {} };
const stripOsc = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '');
const strip = (s) => stripOsc(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const argsOf = (out) => /ARGS (\[[^\]]*\])/.exec(strip(out).replace(/\r?\n/g, ''))?.[1] ?? null;

/** Alive and not a zombie (kill(pid, 0) also succeeds for an unreaped zombie). */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    try {
      return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
    } catch {
      return false;
    }
  }
  return true;
}

function cleanup(pid) {
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}

function record(name, ok, detail) {
  result.checks[name] = { ok, ...detail };
}

function run(file, args, opts, script, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try {
      p = pty.spawn(file, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: process.env, ...opts });
    } catch (error) {
      resolve({ out, error: String(error) });
      return;
    }
    const timer = setTimeout(() => {
      try { p.kill(); } catch { /* ignore */ }
      resolve({ out, timeout: true });
    }, timeoutMs);
    p.onData((d) => {
      out += d;
      script?.(p, out);
    });
    p.onExit((e) => {
      clearTimeout(timer);
      setTimeout(() => resolve({ out, exit: e }), 100);
    });
  });
}

let pty;
try {
  const t0 = performance.now();
  pty = require(moduleName);
  result.loadMs = Math.round(performance.now() - t0);
  const root = join(process.cwd(), 'node_modules', ...moduleName.split('/'));
  result.compiled = existsSync(join(root, 'build', 'Release', 'pty.node')) || existsSync(join(root, 'build', 'Release', 'conpty.node'));
  // macOS: node-pty needs its spawn-helper to be executable after npm extracts it.
  let spawnHelperMode = null;
  for (const dirName of [join(root, 'build', 'Release'), join(root, 'prebuilds', `${process.platform}-${process.arch}`)]) {
    const helper = join(dirName, 'spawn-helper');
    if (existsSync(helper)) spawnHelperMode = (statSync(helper).mode & 0o777).toString(8);
  }
  record('load', true, { spawnHelperMode });
} catch (error) {
  record('load', false, { error: String(error).slice(0, 500) });
}

if (pty !== undefined) {
  // 1. Spawn node in a PTY: size, OSC passthrough, input, resize, exit code.
  const steps = new Set();
  const echo = await run(process.execPath, [childScript, 'echo'], {}, (p, out) => {
    const text = strip(out);
    if (text.includes('READY') && !steps.has('input')) {
      steps.add('input');
      p.write('hello\r');
    }
    if (text.includes('GOT hello') && !steps.has('resize')) {
      steps.add('resize');
      p.resize(120, 40);
    }
    if (text.includes('SIZE 120x40') && !steps.has('bye')) {
      steps.add('bye');
      p.write('bye\r');
    }
  });
  const text = strip(echo.out);
  record('spawn', /SIZE 80x24/.test(text), { tty: /TTY in=true out=true/.test(text), error: echo.error ?? null });
  record('osc9', echo.out.includes('\x1b]9;spike-osc9\x07') || echo.out.includes('\x1b]9;spike-osc9\x1b\\'), {});
  record('osc777', echo.out.includes('\x1b]777;notify;spike;osc777'), {});
  // BEL outside an OSC sequence. ConPTY may emit it ahead of the text it was written with.
  record('bell', stripOsc(echo.out).includes('\x07'), {});
  record('input', text.includes('GOT hello'), {});
  record('resize', text.includes('SIZE 120x40'), {});
  record('exitCode', echo.exit?.exitCode === 3, { exit: echo.exit ?? null, timeout: echo.timeout === true });
  result.echoTail = JSON.stringify(echo.out.slice(-600));

  // 2. Arguments with spaces and non-ASCII through a direct spawn and, on Windows, a .cmd shim.
  const args = ['a b', 'zażółć', ''];
  const direct = await run(process.execPath, [childScript, 'args', ...args], {});
  const directArgs = argsOf(direct.out);
  record('argsDirect', directArgs === JSON.stringify(args), { got: directArgs });
  if (process.platform === 'win32') {
    const shim = join(process.cwd(), 'agent shim.cmd');
    writeFileSync(shim, `@ECHO off\r\n"${process.execPath}" "${childScript}" %*\r\n`);
    const viaShim = await run(shim, ['args', 'a b', 'plain'], {});
    const shimArgs = argsOf(viaShim.out);
    record('cmdShimDirect', shimArgs === JSON.stringify(['a b', 'plain']), { got: shimArgs, error: viaShim.error ?? null, exit: viaShim.exit ?? null });
    // node-pty re-quotes array arguments; a string is passed to CreateProcess as the command line as is.
    const viaCmd = await run(process.env.ComSpec ?? 'cmd.exe', `/d /s /c ""${shim}" args "a b" plain"`, {});
    const cmdArgs = argsOf(viaCmd.out);
    record('cmdShimViaCmdExe', cmdArgs === JSON.stringify(['a b', 'plain']), { got: cmdArgs, error: viaCmd.error ?? null, tail: JSON.stringify(strip(viaCmd.out).slice(-200)) });
  }

  // 3. Kill: the PTY process exits and its grandchild doesn't survive.
  let grandchild;
  const killed = await run(process.execPath, [childScript, 'sleep'], {}, (p, out) => {
    const m = /GRANDCHILD (\d+)/.exec(strip(out));
    if (m !== null && grandchild === undefined) {
      grandchild = Number(m[1]);
      setTimeout(() => p.kill(), 300);
    }
  }, 10000);
  await new Promise((r) => setTimeout(r, 1500));
  const grandchildAlive = grandchild === undefined ? null : isAlive(grandchild);
  if (grandchild !== undefined) cleanup(grandchild);
  record('kill', killed.exit !== undefined, { exit: killed.exit ?? null, timeout: killed.timeout === true });
  record('killTree', grandchildAlive === false, { grandchildAlive });

  // 4. Unix: signal the PTY's process group (the child is a session leader), as the host would.
  if (process.platform !== 'win32') {
    let gc;
    const grouped = await run(process.execPath, [childScript, 'sleep'], {}, (p, out) => {
      const m = /GRANDCHILD (\d+)/.exec(strip(out));
      if (m !== null && gc === undefined) {
        gc = Number(m[1]);
        setTimeout(() => {
          try { process.kill(-p.pid, 'SIGHUP'); } catch { /* gone */ }
          setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } }, 500);
        }, 300);
      }
    }, 10000);
    await new Promise((r) => setTimeout(r, 1500));
    const alive = gc === undefined ? null : isAlive(gc);
    if (gc !== undefined) cleanup(gc);
    record('killGroup', grouped.exit !== undefined && alive === false, { grandchildAlive: alive, exit: grouped.exit ?? null });
  }
}

console.log(`SPIKE-RESULT ${JSON.stringify(result)}`);
process.exit(0);
