import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveHangarPaths } from '../../src/platform/paths.ts';

describe('resolveHangarPaths', () => {
  it('uses XDG directories on Linux', () => {
    assert.deepEqual(
      resolveHangarPaths({
        platform: 'linux',
        home: '/home/u',
        env: { XDG_STATE_HOME: '/s', XDG_RUNTIME_DIR: '/run/user/1000', XDG_CONFIG_HOME: '/c' },
      }),
      { state: '/s/agent-hangar', runtime: '/run/user/1000/agent-hangar', config: '/c/agent-hangar' },
    );
  });

  it('falls back to ~/.local/state and ignores empty or relative XDG values on Linux', () => {
    assert.deepEqual(
      resolveHangarPaths({ platform: 'linux', home: '/home/u', env: { XDG_STATE_HOME: 'rel', XDG_CONFIG_HOME: ' ' } }),
      {
        state: '/home/u/.local/state/agent-hangar',
        runtime: '/home/u/.local/state/agent-hangar/run',
        config: '/home/u/.config/agent-hangar',
      },
    );
  });

  it('uses Application Support on macOS', () => {
    const state = '/Users/u/Library/Application Support/agent-hangar';
    assert.deepEqual(resolveHangarPaths({ platform: 'darwin', home: '/Users/u', env: {} }), {
      state,
      runtime: `${state}/run`,
      config: state,
    });
  });

  it('uses LOCALAPPDATA and APPDATA on Windows', () => {
    assert.deepEqual(
      resolveHangarPaths({
        platform: 'win32',
        home: 'C:\\Users\\u',
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
      }),
      {
        state: 'C:\\Users\\u\\AppData\\Local\\agent-hangar',
        runtime: 'C:\\Users\\u\\AppData\\Local\\agent-hangar\\run',
        config: 'C:\\Users\\u\\AppData\\Roaming\\agent-hangar',
      },
    );
  });

  it('puts everything under AGENT_HANGAR_HOME when set', () => {
    assert.deepEqual(resolveHangarPaths({ platform: 'linux', home: '/home/u', env: { AGENT_HANGAR_HOME: '/tmp/h' } }), {
      state: '/tmp/h/state',
      runtime: '/tmp/h/run',
      config: '/tmp/h/config',
    });
    assert.equal(
      resolveHangarPaths({ platform: 'win32', home: 'C:\\Users\\u', env: { AGENT_HANGAR_HOME: 'D:\\h' } }).state,
      'D:\\h\\state',
    );
  });
});
