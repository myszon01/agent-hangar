import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HangarPathError, resolveHangarPaths } from '../../src/platform/paths.ts';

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

  it('rejects a relative AGENT_HANGAR_HOME instead of resolving it against the cwd', () => {
    for (const [platform, value] of [
      ['linux', 'rel'],
      ['darwin', './h'],
      ['win32', 'rel'],
      ['win32', 'C:rel'],
      ['win32', '\\rel'],
      ['win32', '\\\\server'],
      ['win32', '\\\\server\\'],
      ['win32', '\\\\.\\pipe\\x'],
      ['win32', '\\\\?\\C:\\x'],
      ['win32', '//./pipe/x'],
    ] as const) {
      assert.throws(() => resolveHangarPaths({ platform, home: '/home/u', env: { AGENT_HANGAR_HOME: value } }), HangarPathError);
    }
  });

  it('accepts a UNC AGENT_HANGAR_HOME on Windows', () => {
    assert.equal(
      resolveHangarPaths({ platform: 'win32', home: 'C:\\Users\\u', env: { AGENT_HANGAR_HOME: '\\\\srv\\share\\h' } }).state,
      '\\\\srv\\share\\h\\state',
    );
  });

  it('falls back to the profile on Windows when LOCALAPPDATA and APPDATA are unset or relative', () => {
    const expected = {
      state: 'C:\\Users\\u\\AppData\\Local\\agent-hangar',
      runtime: 'C:\\Users\\u\\AppData\\Local\\agent-hangar\\run',
      config: 'C:\\Users\\u\\AppData\\Roaming\\agent-hangar',
    };
    assert.deepEqual(resolveHangarPaths({ platform: 'win32', home: 'C:\\Users\\u', env: {} }), expected);
    assert.deepEqual(
      resolveHangarPaths({ platform: 'win32', home: 'C:\\Users\\u', env: { LOCALAPPDATA: 'Local', APPDATA: 'D:rel' } }),
      expected,
    );
  });

  it('handles homes with spaces and non-ASCII characters', () => {
    assert.equal(
      resolveHangarPaths({ platform: 'darwin', home: '/Users/Zoë Smith', env: {} }).state,
      '/Users/Zoë Smith/Library/Application Support/agent-hangar',
    );
    assert.equal(
      resolveHangarPaths({ platform: 'win32', home: 'C:\\Users\\Zoë Smith', env: {} }).config,
      'C:\\Users\\Zoë Smith\\AppData\\Roaming\\agent-hangar',
    );
  });

  it('ignores XDG variables on macOS', () => {
    assert.equal(
      resolveHangarPaths({ platform: 'darwin', home: '/Users/u', env: { XDG_STATE_HOME: '/x', XDG_CONFIG_HOME: '/y' } }).config,
      '/Users/u/Library/Application Support/agent-hangar',
    );
  });

  it('rejects a relative home directory', () => {
    assert.throws(() => resolveHangarPaths({ platform: 'linux', home: 'u', env: {} }), HangarPathError);
  });
});
