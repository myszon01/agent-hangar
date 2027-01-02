/**
 * Per-OS directories for Agent Hangar's state, runtime sockets and config (docs/architecture.md, section 8.1).
 * Pure: takes the platform, environment and home directory as inputs so every OS can be tested anywhere.
 */
import path from 'node:path';

export interface HangarPaths {
  state: string;
  runtime: string;
  config: string;
}

export interface PathInputs {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
}

const APP = 'agent-hangar';

/** The user settings file, as the coordinator and host read it (section 8.3). */
export function settingsFile(paths: Pick<HangarPaths, 'config'>): string {
  return path.join(paths.config, 'settings.json');
}

/** Thrown when an explicit override is unusable; the CLI reports it instead of guessing another directory. */
export class HangarPathError extends Error {
  override name = 'HangarPathError';
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

/**
 * Absolute in the strict sense: on Windows a drive path (C:\ or C:/) or a UNC path, not a drive-relative (C:x)
 * or root-relative (\x) one. A relative path would be resolved against whatever cwd a child process has, so
 * the CLI, hooks and the detached host could end up with different state directories.
 */
function isStrictlyAbsolute(platform: NodeJS.Platform, value: string): boolean {
  if (platform === 'win32') {
    // Device paths (\\.\ and \\?\) are refused; a UNC path needs both a server and a share.
    if (/^[\\/]{2}[.?][\\/]/.test(value)) return false;
    return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value);
  }
  return value.startsWith('/');
}

export function resolveHangarPaths({ platform, env, home }: PathInputs): HangarPaths {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const absolute = (value: string | undefined): string | undefined => {
    const v = nonEmpty(value);
    return v !== undefined && isStrictlyAbsolute(platform, v) ? p.normalize(v) : undefined;
  };

  const override = nonEmpty(env['AGENT_HANGAR_HOME']);
  if (override !== undefined) {
    const root = absolute(override);
    if (root === undefined) throw new HangarPathError(`AGENT_HANGAR_HOME must be an absolute path, got "${override}"`);
    return { state: p.join(root, 'state'), runtime: p.join(root, 'run'), config: p.join(root, 'config') };
  }

  const homeDir = absolute(home);
  if (homeDir === undefined) throw new HangarPathError(`home directory must be an absolute path, got "${home}"`);

  if (platform === 'win32') {
    // Relative LOCALAPPDATA / APPDATA values are ignored, like relative XDG values below.
    const local = absolute(env['LOCALAPPDATA']) ?? p.join(homeDir, 'AppData', 'Local');
    const roaming = absolute(env['APPDATA']) ?? p.join(homeDir, 'AppData', 'Roaming');
    const state = p.join(local, APP);
    // Windows uses named pipes; the runtime directory only holds logs and lock files.
    return { state, runtime: p.join(state, 'run'), config: p.join(roaming, APP) };
  }

  if (platform === 'darwin') {
    // macOS ignores XDG variables on purpose: Application Support is the platform convention.
    const state = p.join(homeDir, 'Library', 'Application Support', APP);
    return { state, runtime: p.join(state, 'run'), config: state };
  }

  // Linux and other Unix: XDG Base Directory specification. Relative XDG paths are invalid and ignored.
  const state = p.join(absolute(env['XDG_STATE_HOME']) ?? p.join(homeDir, '.local', 'state'), APP);
  const runtimeBase = absolute(env['XDG_RUNTIME_DIR']);
  return {
    state,
    runtime: runtimeBase !== undefined ? p.join(runtimeBase, APP) : p.join(state, 'run'),
    config: p.join(absolute(env['XDG_CONFIG_HOME']) ?? p.join(homeDir, '.config'), APP),
  };
}
