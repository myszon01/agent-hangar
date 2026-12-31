import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { classify } from '../../scripts/ci-changes.mjs';

describe('ci-changes: whether CI runs the tests for a pull request', () => {
  it('docs only skips them; any other change, or an empty diff, runs them', () => {
    assert.equal(classify(['docs/try-it.md', 'README.md', 'web/NOTES.md']).run, false);
    assert.equal(classify([]).run, true);
    assert.equal(classify(['\n', ' ']).run, true);
    assert.equal(classify(['docs/x.md', 'src/protocol/inbox.ts']).run, true);
    assert.equal(classify(['.github/workflows/ci.yml']).run, true);
  });

  it('prints the Actions output; push to main and workflow_dispatch always run', () => {
    const script = fileURLToPath(new URL('../../scripts/ci-changes.mjs', import.meta.url));
    const out = (input: string, env: NodeJS.ProcessEnv = {}) => execFileSync(process.execPath, [script], { input, encoding: 'utf8', env: { ...process.env, CI_FULL: '', ...env } });
    assert.equal(out('docs/x.md\n'), 'run=false\n');
    assert.equal(out('docs/x.md\nsrc/host/pty.ts\n'), 'run=true\n');
    assert.equal(out('docs/x.md\n', { CI_FULL: 'true' }), 'run=true\n');
  });
});
