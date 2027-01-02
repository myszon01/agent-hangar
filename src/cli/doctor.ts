/**
 * `agent-hangar doctor`: what Hangar needs on this machine, checked without changing anything (docs/architecture.md,
 * section 2.1 and 14, step 10).
 *
 * Read-only and offline: it creates no file and no secret, opens no connection except a health request to a local
 * coordinator named by its discovery file, and runs only `<agent> --version` and `npm --version`, each with an
 * argument array, no shell, a 5 s bound and the same environment allowlist as a usage provider. What it prints is
 * names and states only: never a file's content or an environment variable's value, and the home directory as `~`,
 * so its output can go into a bug report.
 */
import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentAdapters } from '../agents/adapter.ts';
import { gitBash } from '../agents/claude-statusline.ts';
import { detectAgent } from '../agents/shim.ts';
import { providerEnv } from '../coordinator/usage-providers.ts';
import { PTY_MODULE, ptyLoadError } from '../host/backends/pty.ts';
import { isListening } from '../host/server.ts';
import { existingHostEndpoint } from '../platform/ipc.ts';
import { PACK_PINS, type PackPin } from '../packs/pins.ts';
import { readFileBounded } from '../platform/files.ts';
import { HangarPathError, resolveHangarPaths, settingsFile, type HangarPaths } from '../platform/paths.ts';
import { runBoundedDetailed } from '../platform/process.ts';
import { absolutePathEntries } from '../platform/which.ts';
import { resolveSettings } from '../protocol/settings.ts';
import { loadSettingsFile, STORAGE_LIMITS } from '../protocol/storage.ts';
import { sanitizeUsageFile } from '../protocol/usage.ts';
import { coordinatorHealth, type CoordinatorHealth } from './dashboard.ts';

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  /** What was found: names, versions and states only. */
  detail: string;
  /** What to do about a warn or fail. */
  fix?: string;
}

export interface DoctorReport {
  version: string;
  platform: string;
  checks: Check[];
}

/** Bounds of each command doctor runs (`--version`). */
export const DOCTOR_LIMITS = { timeoutMs: 5000, maxBytes: 4096 } as const;
export const MIN_NODE_MAJOR = 24;

export interface DoctorInputs {
  version: string;
  adapters: AgentAdapters;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  home: string;
  pins?: Readonly<Record<string, PackPin>>;
  /** For tests: the PTY module's load error, or undefined when it loads. */
  ptyError?: () => string | undefined;
  health?: (paths: HangarPaths) => Promise<CoordinatorHealth>;
  /** For tests: whether a session host answers on its endpoint. */
  hostUp?: (paths: HangarPaths) => Promise<boolean | undefined>;
  /** For tests: the PTY module's spawn-helper on macOS (undefined: none to check). */
  spawnHelper?: () => string | undefined;
}

/** Whether a session host listens on its endpoint, finding the endpoint without creating anything. */
export async function hostListening(paths: HangarPaths): Promise<boolean> {
  const endpoint = existingHostEndpoint(paths);
  return endpoint !== undefined && (await isListening(endpoint)) === true;
}

/** The PTY module's `spawn-helper` for this platform, which must be executable on macOS (section 10). */
function findSpawnHelper(platform: NodeJS.Platform, arch: string): string | undefined {
  try {
    const root = path.dirname(createRequire(import.meta.url).resolve(`${PTY_MODULE}/package.json`));
    for (const dir of [path.join(root, 'prebuilds', `${platform}-${arch}`), path.join(root, 'build', 'Release')]) {
      const file = path.join(dir, 'spawn-helper');
      if (existsSync(file)) return file;
    }
  } catch {
    // The terminal module check says why it doesn't load.
  }
  return undefined;
}

/**
 * The first version of a `--version` answer, without its `v`: `1.2.3` or `1.2`, with at most a short pre-release
 * (`-beta.1`), never build metadata (`+…`), nor part of a longer dotted run such as an IP address. Nothing else of
 * the answer is kept.
 */
export function versionToken(output: string): string | undefined {
  return /(?<![\w.:/@-])v?(\d{1,6}\.\d{1,6}(?:\.\d{1,6})?(?:-[0-9A-Za-z.]{1,20})?)(?![\w.])/.exec(output.slice(0, DOCTOR_LIMITS.maxBytes))?.[1];
}

/** The environment of a command doctor runs: the provider allowlist (plus `extra`), PATH with absolute entries only. */
function commandEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, extra: readonly string[] = []): NodeJS.ProcessEnv {
  const out = providerEnv(env, extra, platform);
  for (const key of Object.keys(out)) if (/^path$/i.test(key) && out[key] !== undefined) out[key] = absolutePathEntries(out[key]!, platform);
  return out;
}

/** Where doctor's commands run: a folder no other user can write to, and no project whose config they'd read. */
export function commandCwd(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform !== 'win32') return '/';
  const drive = env['SystemDrive'] ?? env['SYSTEMDRIVE'];
  return drive !== undefined && /^[A-Za-z]:$/.test(drive) ? `${drive}\\` : 'C:\\';
}

/** `file` with the home directory shown as `~` (only as a whole leading path component). */
export function tildePath(file: string, home: string, platform: NodeJS.Platform): string {
  if (home === '' || home === '/' ) return file;
  const sep = platform === 'win32' ? /[\\/]/ : /\//;
  const same = platform === 'win32' || platform === 'darwin' ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase() : (a: string, b: string) => a === b;
  const trimmed = home.replace(/[\\/]+$/, '');
  if (!same(file.slice(0, trimmed.length), trimmed)) return file;
  const rest = file.slice(trimmed.length);
  if (rest === '') return '~';
  return sep.test(rest[0]!) ? `~${rest}` : file;
}

async function commandVersion(executable: string, prefixArgs: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ version?: string; error?: string }> {
  // Never in the caller's project, whose config an agent could read at start.
  const result = await runBoundedDetailed(executable, [...prefixArgs, '--version'], { env, cwd, timeoutMs: DOCTOR_LIMITS.timeoutMs, maxBytes: DOCTOR_LIMITS.maxBytes, overflow: 'truncate' });
  if (result.kind === 'ok') {
    const version = versionToken(result.stdout);
    return version !== undefined ? { version } : { error: 'it ran, but printed no version' };
  }
  if (result.kind === 'timeout') return { error: `\`--version\` didn't finish within ${DOCTOR_LIMITS.timeoutMs / 1000} s` };
  if (result.kind === 'failed') return { error: `\`--version\` failed${result.code !== null ? ` (exit ${result.code})` : ''}` };
  return { error: "it couldn't be started" };
}

/** What a folder that isn't there yet means: Hangar makes state and runtime at a start; config only the person. */
type Missing = 'first-start' | 'elsewhere' | 'optional';
const MISSING_TEXT: Record<Missing, string> = {
  'first-start': 'none yet: Hangar makes it at the first start',
  elsewhere: 'none here: the running coordinator keeps these files in a shorter path',
  optional: 'none: optional, Hangar never makes it; create it to add a settings.json',
};

function dirCheck(id: string, label: string, dir: string, home: string, platform: NodeJS.Platform, privateDir: boolean, missing: Missing): Check {
  const shown = tildePath(dir, home, platform);
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { id, label, status: 'ok', detail: `${shown} (${MISSING_TEXT[missing]})` };
    // ENOTDIR: a file stands where one of its parent folders should be; EACCES: a parent can't be entered.
    return { id, label, status: 'fail', detail: `${shown} can't be read (${code ?? 'error'})`, fix: 'A file may stand where a folder of its path should be: move it away, or set AGENT_HANGAR_HOME to another folder.' };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { id, label, status: 'fail', detail: `${shown} is not a plain folder`, fix: 'Move it away; Hangar makes the folder at the next start.' };
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    return { id, label, status: 'fail', detail: `${shown} isn't writable`, fix: 'Give your user write access to it, or set AGENT_HANGAR_HOME to another folder.' };
  }
  if (privateDir && platform !== 'win32') {
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return { id, label, status: 'fail', detail: `${shown} belongs to another user`, fix: 'Hangar refuses it; set AGENT_HANGAR_HOME to a folder of your own.' };
    if ((stat.mode & 0o077) !== 0) return { id, label, status: 'warn', detail: `${shown} can be read by other users (mode ${(stat.mode & 0o777).toString(8)})`, fix: `Hangar tightens it at the next start, or run: chmod 700 ${shown}` };
  }
  return { id, label, status: 'ok', detail: shown };
}

export async function runDoctor(input: DoctorInputs): Promise<DoctorReport> {
  const { platform, home } = input;
  const checks: Check[] = [];
  const major = Number(/^v?(\d+)/.exec(input.nodeVersion)?.[1] ?? 0);
  checks.push(major >= MIN_NODE_MAJOR
    ? { id: 'node', label: 'Node.js', status: 'ok', detail: input.nodeVersion }
    : { id: 'node', label: 'Node.js', status: 'fail', detail: `${input.nodeVersion}; Agent Hangar needs ${MIN_NODE_MAJOR} or later`, fix: `Install Node.js ${MIN_NODE_MAJOR} or later.` });
  checks.push({ id: 'platform', label: 'Platform', status: 'ok', detail: `${platform} ${input.arch}` });

  checks.push(...await guard('pty', 'Terminal module', () => {
    const ptyError = (input.ptyError ?? ptyLoadError)();
    return ptyError === undefined
      ? { id: 'pty', label: 'Terminal module', status: 'ok', detail: 'loads' }
      // The module's own message names the platform and what to install; a path in it is shown as ~.
      : { id: 'pty', label: 'Terminal module', status: 'fail', detail: tildeAll(ptyError.split('\n')[0]!, home, platform), fix: tildeAll(ptyError.split('\n').slice(1).join(' ').trim() || 'Reinstall Agent Hangar.', home, platform) };
  }));
  if (platform === 'darwin') checks.push(...await guard('spawn-helper', 'Terminal helper', () => {
    const out: Check[] = [];
    const helper = (input.spawnHelper ?? (() => findSpawnHelper(platform, input.arch)))();
    if (helper !== undefined) {
      let executable: boolean;
      try {
        executable = (statSync(helper).mode & 0o111) !== 0;
      } catch {
        executable = false;
      }
      out.push(executable
        ? { id: 'spawn-helper', label: 'Terminal helper', status: 'ok', detail: 'executable' }
        : { id: 'spawn-helper', label: 'Terminal helper', status: 'fail', detail: `${tildePath(helper, home, platform)} is not executable`, fix: `Run: chmod +x ${tildePath(helper, home, platform)}` });
    }
    return out;
  }));

  let paths: HangarPaths | undefined;
  try {
    paths = resolveHangarPaths({ platform, env: input.env, home });
  } catch (error) {
    checks.push(error instanceof HangarPathError
      ? { id: 'paths', label: 'Folders', status: 'fail', detail: 'AGENT_HANGAR_HOME is not an absolute path', fix: 'Set AGENT_HANGAR_HOME to an absolute path, or unset it.' }
      : { id: 'paths', label: 'Folders', status: 'fail', detail: `couldn't be worked out: ${errorLine(error)}`, fix: 'Check HOME (and AGENT_HANGAR_HOME, if set).' });
  }
  if (paths !== undefined) {
    const p = paths;
    let health: CoordinatorHealth | undefined;
    const coordinator = await guard('coordinator', 'Coordinator', async () => {
      health = await (input.health ?? coordinatorHealth)(p);
      return coordinatorCheck(health, input.version);
    });
    const running = health?.state === 'answers' || health?.state === 'not-answering' || health?.state === 'other-protocol';
    checks.push(...await guard('state', 'State folder', () => dirCheck('state', 'State folder', p.state, home, platform, true, 'first-start')));
    checks.push(...await guard('runtime', 'Runtime folder', () => dirCheck('runtime', 'Runtime folder', p.runtime, home, platform, true, running ? 'elsewhere' : 'first-start')));
    checks.push(...await guard('config', 'Config folder', () => dirCheck('config', 'Config folder', p.config, home, platform, false, 'optional')));
    checks.push(...coordinator);
    // Only whether something listens on the host's endpoint: no handshake, so its secret is never read.
    checks.push(...await guard('host', 'Session host', async () => {
      const hostUp = await (input.hostUp ?? hostListening)(p);
      return { id: 'host', label: 'Session host', status: 'ok', detail: hostUp === true ? 'running' : 'not running (the coordinator starts it with the first session)' };
    }));
  }

  // Only names of the person's environment reach these commands: the provider allowlist (PATH, HOME, locale, proxy).
  const env = commandEnv(input.env, platform);
  const cwd = commandCwd(platform, input.env);
  let agentsFound = 0;
  const agentChecks: Check[] = [];
  for (const adapter of input.adapters.values()) {
    const id = `agent:${adapter.kind}`;
    agentChecks.push(...await guard(id, adapter.label, async () => {
      const install = await adapter.detect(env);
      if (install === undefined) return { id, label: adapter.label, status: 'warn', detail: 'not found on PATH', fix: `Install ${adapter.label} to launch it from Hangar (optional).` };
      agentsFound++;
      const { version, error } = await commandVersion(install.executable, install.prefixArgs ?? [], env, cwd);
      const where = tildePath(install.executable, home, platform);
      return version !== undefined
        ? { id, label: adapter.label, status: 'ok', detail: `${version} (${where})` }
        : { id, label: adapter.label, status: 'warn', detail: `found at ${where}, but ${error}`, fix: `Check that ${adapter.label} runs from a terminal.` };
    }));
  }
  // No agent at all fails (Hangar can launch nothing); one missing among others is only a warning.
  if (agentsFound === 0) agentChecks.unshift({ id: 'agents', label: 'Agents', status: 'fail', detail: 'none of the supported agents was found on PATH', fix: 'Install at least one of them, then run doctor again.' });
  checks.push(...agentChecks);

  if (platform === 'win32' && input.adapters.has('claude')) {
    // Claude Code runs its hooks through Git Bash on Windows (section 10).
    checks.push(...await guard('git-bash', 'Git for Windows', () => gitBash(input.env) !== undefined
      ? { id: 'git-bash', label: 'Git for Windows', status: 'ok', detail: 'Git Bash found' }
      : { id: 'git-bash', label: 'Git for Windows', status: 'warn', detail: 'Git Bash not found', fix: 'Claude Code needs Git for Windows for its hooks: install it, or set CLAUDE_CODE_GIT_BASH_PATH.' }));
  }
  if (platform === 'linux') {
    checks.push(...await guard('browser', 'Default browser', async () => {
      const browser = await confinedBrowser(input.env, home);
      return browser === undefined ? [] : { id: 'browser', label: 'Default browser', status: 'warn', detail: `a ${browser} browser, which may not open Hangar's sign-in page`, fix: 'If no tab opens, use `agent-hangar open --print` and open the link yourself.' };
    }));
  }

  checks.push(...await guard('npm', 'npm', async () => {
    const npm = detectAgent('npm', env, platform);
    if (npm === undefined) return { id: 'npm', label: 'npm', status: 'warn', detail: 'not found on PATH', fix: 'Hangar downloads its packs with npm; install npm (it comes with Node.js) to use them.' };
    const { version, error } = await commandVersion(npm.executable, npm.prefixArgs ?? [], env, cwd);
    return version !== undefined ? { id: 'npm', label: 'npm', status: 'ok', detail: version } : { id: 'npm', label: 'npm', status: 'warn', detail: `found, but ${error}`, fix: 'Packs need a working npm.' };
  }));

  checks.push(...await guard('packs', 'Packs', () => packChecks(paths, input.pins ?? PACK_PINS, home, platform)));
  return { version: input.version, platform: `${platform} ${input.arch}`, checks };
}

/**
 * Whether the default browser is a snap or Flatpak, which often can't read the sign-in page under the runtime
 * folder (section 5.6): from `xdg-settings get default-web-browser`, then where that desktop file lives.
 */
async function confinedBrowser(fullEnv: NodeJS.ProcessEnv, home: string): Promise<'snap' | 'Flatpak' | undefined> {
  const env = commandEnv(fullEnv, 'linux', ['XDG_CURRENT_DESKTOP', 'XDG_DATA_DIRS', 'DISPLAY', 'WAYLAND_DISPLAY']);
  const xdg = detectAgent('xdg-settings', env, 'linux');
  if (xdg === undefined) return undefined;
  const result = await runBoundedDetailed(xdg.executable, ['get', 'default-web-browser'], { env, cwd: '/', timeoutMs: DOCTOR_LIMITS.timeoutMs, maxBytes: 512, overflow: 'truncate' });
  if (result.kind !== 'ok') return undefined;
  const desktop = result.stdout.trim();
  if (!/^[\w.-]{1,120}\.desktop$/.test(desktop)) return undefined;
  if (existsSync(path.join('/var/lib/snapd/desktop/applications', desktop))) return 'snap';
  for (const dir of ['/var/lib/flatpak/exports/share/applications', path.join(home, '.local/share/flatpak/exports/share/applications')]) {
    if (existsSync(path.join(dir, desktop))) return 'Flatpak';
  }
  return undefined;
}

function coordinatorCheck(health: CoordinatorHealth, version: string): Check {
  const label = 'Coordinator';
  switch (health.state) {
    case 'none':
      return { id: 'coordinator', label, status: 'ok', detail: 'not running (`agent-hangar start` starts it)' };
    case 'stale':
      return { id: 'coordinator', label, status: 'ok', detail: 'not running (a discovery file from an earlier run is left; the next start replaces it)' };
    case 'answers':
      return health.version === version
        ? { id: 'coordinator', label, status: 'ok', detail: `running (pid ${health.pid}, port ${health.port}, version ${health.version})` }
        : { id: 'coordinator', label, status: 'warn', detail: `running version ${health.version} (pid ${health.pid}, port ${health.port}); this command is ${version}`, fix: 'Run `agent-hangar stop` and `agent-hangar start` to use this version.' };
    case 'other-protocol':
      return { id: 'coordinator', label, status: 'warn', detail: `something on port ${health.port} answers, but not with this version's API`, fix: 'Run `agent-hangar stop`, then start again.' };
    case 'not-answering':
      return { id: 'coordinator', label, status: 'warn', detail: `pid ${health.pid} is running but doesn't answer on port ${health.port}`, fix: 'Wait a moment and run doctor again; if it stays so, end that process.' };
  }
}

/** The pack folders in a development folder, as the coordinator's DevelopmentFolderSource lists them. */
function developmentPackNames(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(path.join(root, d.name, 'bundle.json'))).map((d) => d.name);
  } catch {
    return [];
  }
}

/** A check's own error as its fail line: doctor never throws. The message is redacted with the rest of the output. */
async function guard(id: string, label: string, run: () => Check | Check[] | Promise<Check | Check[]>): Promise<Check[]> {
  try {
    const result = await run();
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    return [{ id, label, status: 'fail', detail: `couldn't be checked: ${errorLine(error)}`, fix: 'A file may stand where a Hangar folder should be: move it away, or set AGENT_HANGAR_HOME to another folder.' }];
  }
}

/** One line of an error, never its stack. */
export function errorLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0]!.slice(0, 300);
}

function packChecks(paths: HangarPaths | undefined, pins: Readonly<Record<string, PackPin>>, home: string, platform: NodeJS.Platform): Check[] {
  const checks: Check[] = [];
  const names = Object.keys(pins);
  const unreleased = names.filter((n) => pins[n]!.integrity === null);
  checks.push(unreleased.length === 0
    ? { id: 'packs', label: 'Packs', status: 'ok', detail: `${names.length} pinned: ${names.join(', ')}` }
    : { id: 'packs', label: 'Packs', status: 'warn', detail: `not released in this build: ${unreleased.join(', ')}`, fix: 'A development build; a released Agent Hangar pins every pack.' });
  if (paths === undefined) return checks;
  // Settings: whether the file can be read, and whether development packs are on; never the folder named in it,
  // nor anything else of the file.
  const file = settingsFile(paths);
  const shownFile = tildePath(file, home, platform);
  let layer: unknown = {};
  const readSettings = readFileBounded(file, STORAGE_LIMITS.maxFileBytes);
  if (!readSettings.ok) {
    if (readSettings.reason !== 'missing') checks.push({ id: 'settings', label: 'Settings', status: 'warn', detail: `${shownFile} can't be read (${readSettings.reason}); Hangar uses the defaults`, fix: `Fix or remove ${shownFile}.` });
  } else {
    const loaded = loadSettingsFile(readSettings.text);
    if (loaded.ok) {
      layer = loaded.value;
      checks.push({ id: 'settings', label: 'Settings', status: 'ok', detail: shownFile });
    } else {
      checks.push({ id: 'settings', label: 'Settings', status: 'warn', detail: `${shownFile} is ignored (${loaded.reason.replace(/_/g, ' ')}); Hangar uses the defaults`, fix: `Make it a JSON object, or remove ${shownFile}.` });
    }
  }
  const settings = resolveSettings(layer);
  let devPacks: string[] | undefined;
  if (settings.developmentPacks !== null) {
    devPacks = developmentPackNames(settings.developmentPacks);
    checks.push(devPacks.length > 0
      ? {
          id: 'development-packs',
          label: 'Development packs',
          status: 'warn',
          detail: `on: ${devPacks.length} pack(s) load from a local folder, not verified${settings.runUnverifiedDevelopmentScripts ? ', and their scripts may run (runUnverifiedDevelopmentScripts)' : ''}`,
          fix: `Remove developmentPacks from ${shownFile} to use the released packs.`,
        }
      : { id: 'development-packs', label: 'Development packs', status: 'warn', detail: 'on, but its folder is missing or holds no pack: no pack loads', fix: `Fix developmentPacks in ${shownFile}, or remove it to use the released packs.` });
  }
  const read = readFileBounded(path.join(paths.state, 'usage.json'), STORAGE_LIMITS.maxFileBytes);
  let raw: unknown = {};
  if (read.ok) {
    try {
      raw = JSON.parse(read.text);
    } catch {
      raw = {};
    }
  }
  const providers = sanitizeUsageFile(raw).prefs.providers;
  if (providers.length > 0) {
    // The packs that can load: the development folder's, or the pins released in this build.
    const available = new Set(devPacks ?? names.filter((n) => pins[n]!.integrity !== null));
    const missing = providers.filter((k) => !available.has(k.split('/')[0]!));
    checks.push(missing.length === 0
      ? { id: 'usage-providers', label: 'Usage extensions', status: 'ok', detail: `turned on: ${providers.join(', ')}` }
      : { id: 'usage-providers', label: 'Usage extensions', status: 'warn', detail: `turned on: ${providers.join(', ')}; no pack here offers ${missing.join(', ')}, so ${missing.length === 1 ? 'it shows' : 'they show'} nothing`, fix: `Turn ${missing.length === 1 ? 'it' : 'those'} off in Account usage${devPacks !== undefined ? ', or put the pack back in the development folder' : ''}.` });
  }
  return checks;
}

/**
 * The spellings of the home folder that can turn up in output: as given (HOME may be unnormalized), normalized,
 * its real path (both realpath forms: on Windows `.native` can expand an 8.3 short name, or give it), the HOME and
 * USERPROFILE values, and on Windows each with forward slashes and as `/c/Users/…` (Git Bash, MSYS).
 */
export function homeAliases(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const base = [home, env['HOME'], env['USERPROFILE']].filter((h): h is string => h !== undefined && h.trim() !== '');
  const forms = new Set<string>();
  for (const h of base) {
    forms.add(h);
    forms.add(p.normalize(h));
    for (const real of [realpathSync, realpathSync.native]) {
      try {
        forms.add(real(h));
      } catch {
        // Not there: its other forms still count.
      }
    }
  }
  if (platform === 'win32') {
    for (const f of [...forms]) {
      forms.add(f.replace(/\\/g, '/'));
      const drive = /^([A-Za-z]):[\\/](.*)$/.exec(f);
      if (drive !== null) forms.add(`/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, '/')}`);
    }
  }
  return [...forms].map((f) => f.replace(/[\\/]+$/, '')).filter((f) => f !== '' && f !== '/' && !/^[A-Za-z]:$/.test(f));
}

/**
 * Every occurrence of the home folder in `text` as `~` (each of `homes`, longest first); then any other user's
 * folder under /home, /Users or C:\Users as `<user>`, so a path that names someone (an 8.3 short name too)
 * never goes out.
 */
export function tildeAll(text: string, homes: string | readonly string[], platform: NodeJS.Platform): string {
  const caseless = platform === 'win32' || platform === 'darwin';
  const list = (typeof homes === 'string' ? [homes] : [...homes]).map((h) => h.replace(/[\\/]+$/, '')).filter((h) => h !== '').sort((a, b) => b.length - a.length);
  let out = text;
  for (const h of list) {
    const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`${escaped}(?=$|[\\\\/\\s'"),:;])`, caseless ? 'gi' : 'g'), '~');
  }
  return out.replace(/((?:^|[\s'"(=])(?:[A-Za-z]:[\\/]|\/[A-Za-z]\/|\/)(?:Users|home)[\\/])(?!<user>)[^\\/\s'"),:;]+/gi, '$1<user>');
}

export function formatReport(report: DoctorReport): string {
  const mark: Record<CheckStatus, string> = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
  const lines = [`Agent Hangar ${report.version} on ${report.platform}`, ''];
  for (const c of report.checks) {
    lines.push(`${mark[c.status]}  ${c.label}: ${c.detail}`);
    if (c.fix !== undefined && c.status !== 'ok') lines.push(`      ${c.fix}`);
  }
  const fails = report.checks.filter((c) => c.status === 'fail').length;
  const warns = report.checks.filter((c) => c.status === 'warn').length;
  lines.push('', fails > 0 ? `${fails} problem(s) to fix${warns > 0 ? `, ${warns} warning(s)` : ''}.` : warns > 0 ? `No problems; ${warns} warning(s).` : 'No problems.');
  return `${lines.join('\n')}\n`;
}

/** The report as text or JSON, with the home directory shown as `~` everywhere (a last pass over the output). */
export function renderReport(report: DoctorReport, json: boolean, home: string | readonly string[], platform: NodeJS.Platform): string {
  if (!json) return tildeAll(formatReport(report), home, platform);
  const redacted: DoctorReport = { ...report, checks: report.checks.map((c) => ({ ...c, detail: tildeAll(c.detail, home, platform), ...(c.fix !== undefined && { fix: tildeAll(c.fix, home, platform) }) })) };
  return `${JSON.stringify(redacted, null, 2)}\n`;
}

export function defaultDoctorInputs(version: string, adapters: AgentAdapters): DoctorInputs {
  return { version, adapters, env: process.env, platform: process.platform, arch: process.arch, nodeVersion: process.version, home: homedir() };
}
