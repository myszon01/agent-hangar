import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HELP, run } from '../../src/cli/main.ts';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

function capture(argv: string[]) {
  let out = '';
  let err = '';
  const code = run(argv, { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err };
}

describe('agent-hangar CLI', () => {
  it('prints help with no arguments', () => {
    assert.deepEqual(capture([]), { code: 0, out: HELP, err: '' });
  });

  it('prints the package version', () => {
    assert.deepEqual(capture(['--version']), { code: 0, out: `${pkg.version}\n`, err: '' });
  });

  it('accepts the short flags -h and -v', () => {
    assert.deepEqual(capture(['-h']), { code: 0, out: HELP, err: '' });
    assert.deepEqual(capture(['-v']), { code: 0, out: `${pkg.version}\n`, err: '' });
  });

  it('exits 1 with a message when AGENT_HANGAR_HOME is relative', () => {
    const saved = process.env['AGENT_HANGAR_HOME'];
    process.env['AGENT_HANGAR_HOME'] = 'relative/dir';
    try {
      const result = capture(['paths']);
      assert.equal(result.code, 1);
      assert.match(result.err, /AGENT_HANGAR_HOME must be an absolute path/);
    } finally {
      if (saved === undefined) delete process.env['AGENT_HANGAR_HOME'];
      else process.env['AGENT_HANGAR_HOME'] = saved;
    }
  });

  it('exits 2 on an unknown command', () => {
    const result = capture(['frobnicate']);
    assert.equal(result.code, 2);
    assert.match(result.err, /unknown command "frobnicate"/);
  });

  it('runs as a script', () => {
    const script = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
    const output = execFileSync(process.execPath, [script, 'paths'], {
      env: { ...process.env, AGENT_HANGAR_HOME: join(tmpdir(), 'agent-hangar-test-home') },
      encoding: 'utf8',
    });
    const paths = JSON.parse(output) as Record<string, string>;
    assert.deepEqual(Object.keys(paths), ['state', 'runtime', 'config']);
  });
});
