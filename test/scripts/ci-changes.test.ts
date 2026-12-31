import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { classify, isPlatformSensitive } from '../../scripts/ci-changes.mjs';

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
    assert.deepEqual(os(['web/src/App.tsx', 'src/protocol/inbox.ts', 'src/coordinator/inbox.ts', 'test/ui/dashboard.ui.ts', 'docs/x.md']), ['ubuntu-latest/24', 'ubuntu-latest/26']);
  });

  it('Windows and macOS on Node 24 for platform-sensitive paths', () => {
    for (const file of ['src/host/pty.ts', 'src/platform/files.ts', 'src/agents/pi.ts', 'src/cli/notify.ts', 'src/coordinator/terminal.ts', 'test/agents/pi.test.ts', 'test/coordinator/fixtures/fake-agent.mjs', 'scripts/pack-smoke.mjs', '.github/workflows/ci.yml', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json']) {
      assert.deepEqual(os(['web/src/App.tsx', file]), ['ubuntu-latest/24', 'ubuntu-latest/26', 'windows-latest/24', 'macos-latest/24'], file);
    }
    assert.deepEqual(os(['src/coordinator/terminal/x.ts']), ['ubuntu-latest/24', 'ubuntu-latest/26'], 'terminal* is a file in src/coordinator, not a folder');
    for (const file of ['src/coordinator/launcher.ts', 'src/coordinator/main.ts', 'src/coordinator/sessions.ts', 'src/coordinator/hosts.ts', 'src/protocol/groups.ts', 'test/coordinator/sessions.test.ts', 'test/protocol/groups.test.ts']) {
      assert.ok(isPlatformSensitive(file), file);
    }
  });

  it('every source file with platform-specific code is on the platform-sensitive list', () => {
    // Platform branches, Windows names and pipes, and file modes (0o6xx, 0o7xx). A file that matches only by
    // coincidence (pure logic, such as a command name) goes on ALLOWED with the reason.
    const PLATFORM_CODE = /process\.platform|['"]win32['"]|\\\\\.\\pipe|\b0o[67][0-7]{2}\b/;
    const ALLOWED = new Map<string, string>([]);
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const files = (dir: string): string[] => readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
    const found = files('src').filter((f) => /\.(ts|mts|js|mjs)$/.test(f) && PLATFORM_CODE.test(readFileSync(path.join(root, f), 'utf8')));
    assert.ok(found.includes('src/protocol/groups.ts') && found.includes('src/platform/ipc.ts'), `the scan finds platform code: ${found.join(', ')}`);
    const missing = found.filter((f) => !isPlatformSensitive(f) && !ALLOWED.has(f));
    assert.deepEqual(missing, [], 'add these to PLATFORM_SENSITIVE in scripts/ci-changes.mjs (or to ALLOWED, with the reason)');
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
