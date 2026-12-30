// Installs the four agent CLIs into a fresh directory (as a user would with npm), launches each through a PTY
// (on Windows through npm's .cmd shim), and tries to fire the hooks Hangar would inject, without credentials.
// Usage: node agents.mjs <node-pty module spec> <module name>. Prints SPIKE-AGENT lines; always exits 0.
// Throwaway spike code (docs/spikes/pty.md).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [ptySpec, ptyModule] = process.argv.slice(2);
const AGENTS = {
  claude: '@anthropic-ai/claude-code@2.1.358',
  codex: '@openai/codex@0.180.0',
  opencode: 'opencode-ai@1.19.6',
  pi: '@mariozechner/pi-coding-agent@0.73.1',
};
const win = process.platform === 'win32';
const dir = mkdtempSync(join(tmpdir(), 'hangar-agents-'));
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'spike-agents', private: true }));
const npm = win ? 'npm.cmd' : 'npm';
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '');
const here = decodeURIComponent(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const hookScript = join(here, 'hook.cjs');

function emit(kind, data) {
  console.log(`SPIKE-AGENT ${JSON.stringify({ kind, platform: process.platform, node: process.version, ...data })}`);
}

for (const [name, spec] of Object.entries({ pty: ptySpec, ...AGENTS })) {
  const t0 = Date.now();
  try {
    execFileSync(npm, ['install', '--no-audit', '--no-fund', spec], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], shell: win, encoding: 'utf8' });
    emit('install', { agent: name, spec, ok: true, ms: Date.now() - t0 });
  } catch (error) {
    emit('install', { agent: name, spec, ok: false, ms: Date.now() - t0, log: `${error.stdout ?? ''}${error.stderr ?? ''}`.slice(-1500) });
  }
}

const require = createRequire(join(dir, 'noop.js'));
const pty = require(ptyModule);


function run(file, args, env, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try {
      p = pty.spawn(file, args, { name: 'xterm-256color', cols: 120, rows: 30, cwd: dir, env: { ...baseEnv, ...env } });
    } catch (error) {
      resolve({ out, error: String(error) });
      return;
    }
    const timer = setTimeout(() => {
      try { p.kill(); } catch { /* ignore */ }
      resolve({ out, timeout: true });
    }, timeoutMs);
    p.onData((d) => (out += d));
    p.onExit((e) => {
      clearTimeout(timer);
      setTimeout(() => resolve({ out, exit: e }), 100);
    });
  });
}

// Never let an agent use ambient credentials: drop anything credential-like and give each run an empty home.
const CREDENTIAL_ENV = /(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH|ANTHROPIC|OPENAI|CLAUDE|CODEX|OPENCODE)/i;
// Also drop shell markers, so the hook's own env shows which shell the agent used (see hook.cjs).
const SHELL_MARKERS = new Set(['MSYSTEM', 'SHELL', '_', 'PROMPT', 'BASH_ENV', 'MSYS', 'CHERE_INVOKING']);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !CREDENTIAL_ENV.test(k) && !SHELL_MARKERS.has(k.toUpperCase())));
emit('shell-markers-dropped', { present: Object.keys(process.env).filter((k) => SHELL_MARKERS.has(k.toUpperCase())) });
const fakeHome = join(dir, 'home');
mkdirSync(fakeHome, { recursive: true });
Object.assign(baseEnv, {
  HOME: fakeHome,
  USERPROFILE: fakeHome,
  XDG_CONFIG_HOME: join(fakeHome, '.config'),
  XDG_DATA_HOME: join(fakeHome, '.local', 'share'),
  APPDATA: join(fakeHome, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'),
  CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
  CODEX_HOME: join(fakeHome, '.codex'),
});
mkdirSync(baseEnv.CODEX_HOME, { recursive: true });

const bin = (name) => join(dir, 'node_modules', '.bin', win ? `${name}.cmd` : name);
const quiet = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', NO_COLOR: '1', CI: '1' };

// 1. Each agent starts through the PTY and prints its version.
for (const name of Object.keys(AGENTS)) {
  const r = await run(bin(name), ['--version'], quiet, 60000);
  emit('version', { agent: name, ok: r.exit?.exitCode === 0, exit: r.exit ?? null, timeout: r.timeout === true, error: r.error ?? null, out: strip(r.out).trim().slice(-300) });
}

// 2. Hooks without credentials: which events fire before the agent needs a model?
const hookDir = join(dir, 'hooks-out');
mkdirSync(hookDir, { recursive: true });
const hookCmd = (event) => `"${process.execPath}" "${hookScript}" ${event}`;
const env = { ...quiet, SPIKE_HOOK_DIR: hookDir, AGENT_HANGAR_SESSION_ID: 's_SPIKE' };

const claudeSettings = join(dir, 'claude-settings.json');
const events = ['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd'];
writeFileSync(claudeSettings, JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: 'command', command: hookCmd(`claude-${e}`) }] }]])) }, null, 2));
const claude = await run(bin('claude'), ['-p', 'say hi', '--settings', claudeSettings], env, 90000);
emit('hooks', { agent: 'claude', exit: claude.exit ?? null, timeout: claude.timeout === true, out: strip(claude.out).trim().slice(-400) });

const codex = await run(bin('codex'), ['exec', '--skip-git-repo-check', '-c', `notify=${JSON.stringify([process.execPath, hookScript, 'codex-notify'])}`, 'say hi'], env, 90000);
emit('hooks', { agent: 'codex', exit: codex.exit ?? null, timeout: codex.timeout === true, out: strip(codex.out).trim().slice(-400) });

const fired = readdirSync(hookDir).sort();
for (const file of fired) {
  const record = JSON.parse(readFileSync(join(hookDir, file), 'utf8'));
  // Payload keys only, plus the hook_event_name: enough to shape fixtures without echoing paths into the log.
  let keys;
  try {
    keys = Object.keys(JSON.parse(record.stdin || record.argv.at(-1) || 'null') ?? {});
  } catch {
    keys = 'unparsed';
  }
  emit('hook-fired', { file, event: record.event, env: record.env, payloadKeys: keys, stdinBytes: record.stdin.length });
  // The payload as a contract-test fixture, with machine paths replaced by placeholders.
  const scrub = (text) => {
    let out = text;
    for (const [path, name] of [[realpathSync(fakeHome), '<home>'], [fakeHome, '<home>'], [realpathSync(dir), '<cwd>'], [dir, '<cwd>']]) {
      for (const form of [path, JSON.stringify(path).slice(1, -1), path.replace(/\\/g, '/')]) out = out.split(form).join(name);
    }
    // Keep the separator as the agent wrote it (`\\\\` in JSON on Windows), so fixtures show the real format.
    return out.replace(/projects(\\\\|\/)[^\\/"]+/g, 'projects$1<project-slug>');
  };
  emit('fixture', { event: record.event, payload: scrub(record.stdin) });
}
emit('hooks-summary', { fired: fired.length });
process.exit(0);
