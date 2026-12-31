import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { classify } from '../../scripts/ci-changes.mjs';

const os = (files: string[], options?: { full?: boolean }) => {
  const r = classify(files, options);
  return r.run ? r.matrix.include.map((m) => `${m.os}/${m.node}`) : 'skip';
};

describe('ci-changes: what CI runs for a pull request', () => {
  it('docs only skips the tests; an empty diff does not', () => {
    assert.equal(os(['docs/try-it.md', 'README.md', 'web/NOTES.md']), 'skip');
    assert.deepEqual(os([]), ['ubuntu-latest/24', 'ubuntu-latest/26', 'windows-latest/24', 'macos-latest/24']);
  });

  it('ubuntu only for code that behaves the same on every OS', () => {
    assert.deepEqual(os(['web/src/App.tsx', 'src/protocol/inbox.ts', 'src/coordinator/sessions.ts', 'test/ui/dashboard.ui.ts', 'docs/x.md']), ['ubuntu-latest/24', 'ubuntu-latest/26']);
  });

  it('Windows and macOS on Node 24 for platform-sensitive paths', () => {
    for (const file of ['src/host/pty.ts', 'src/platform/files.ts', 'src/agents/pi.ts', 'src/cli/notify.ts', 'src/coordinator/terminal.ts', 'test/agents/pi.test.ts', 'test/coordinator/fixtures/fake-agent.mjs', 'scripts/pack-smoke.mjs', '.github/workflows/ci.yml', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json']) {
      assert.deepEqual(os(['web/src/App.tsx', file]), ['ubuntu-latest/24', 'ubuntu-latest/26', 'windows-latest/24', 'macos-latest/24'], file);
    }
    assert.deepEqual(os(['src/coordinator/terminal/x.ts']), ['ubuntu-latest/24', 'ubuntu-latest/26'], 'terminal* is a file in src/coordinator, not a folder');
  });

  it('the full matrix for push to main, workflow_dispatch and the full-ci label', () => {
    assert.equal(os(['docs/x.md'], { full: true }).length, 6);
    const script = fileURLToPath(new URL('../../scripts/ci-changes.mjs', import.meta.url));
    const out = (labels: string, input: string, env: NodeJS.ProcessEnv = {}) => execFileSync(process.execPath, [script, labels], { input, encoding: 'utf8', env: { ...process.env, CI_FULL: '', ...env } });
    assert.match(out('["full-ci"]', 'docs/x.md\n'), /^run=true\nmatrix=\{"include":\[.{0,400}"windows-latest","node":26\}\]\}\n$/);
    assert.equal(out('[]', 'docs/x.md\n'), 'run=false\nmatrix={"include":[{"os":"ubuntu-latest","node":24},{"os":"ubuntu-latest","node":26}]}\n');
    assert.match(out('[]', '', { CI_FULL: 'true' }), /macos-latest","node":26/);
  });
});
