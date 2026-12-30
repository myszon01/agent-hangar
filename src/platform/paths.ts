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

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

export function resolveHangarPaths({ platform, env, home }: PathInputs): HangarPaths {
  const p = platform === 'win32' ? path.win32 : path.posix;

  const override = nonEmpty(env['AGENT_HANGAR_HOME']);
  if (override !== undefined) {
    const root = p.resolve(override);
    return { state: p.join(root, 'state'), runtime: p.join(root, 'run'), config: p.join(root, 'config') };
  }

  if (platform === 'win32') {
    const local = nonEmpty(env['LOCALAPPDATA']) ?? p.join(home, 'AppData', 'Local');
    const roaming = nonEmpty(env['APPDATA']) ?? p.join(home, 'AppData', 'Roaming');
    const state = p.join(local, APP);
    // Windows uses named pipes; the runtime directory only holds logs and lock files.
    return { state, runtime: p.join(state, 'run'), config: p.join(roaming, APP) };
  }

  if (platform === 'darwin') {
    const state = p.join(home, 'Library', 'Application Support', APP);
    return { state, runtime: p.join(state, 'run'), config: state };
  }

  // Linux and other Unix: XDG Base Directory specification. Relative XDG paths are invalid and ignored.
  const xdg = (name: string): string | undefined => {
    const value = nonEmpty(env[name]);
    return value !== undefined && p.isAbsolute(value) ? value : undefined;
  };
  const state = p.join(xdg('XDG_STATE_HOME') ?? p.join(home, '.local', 'state'), APP);
  const runtimeBase = xdg('XDG_RUNTIME_DIR');
  return {
    state,
    runtime: runtimeBase !== undefined ? p.join(runtimeBase, APP) : p.join(state, 'run'),
    config: p.join(xdg('XDG_CONFIG_HOME') ?? p.join(home, '.config'), APP),
  };
}
