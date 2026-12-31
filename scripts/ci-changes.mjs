// Decides what CI runs for a pull request, from the files it changes (docs/architecture.md §13, "CI").
//
//   node scripts/ci-changes.mjs <labels as JSON array>   < changed file names, one per line
//
// Prints GitHub Actions outputs (`run=…`, `matrix=…`) on stdout. Plain Node, no dependencies: the `changes` job
// runs it before `npm ci`.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Paths whose behaviour differs between operating systems: a change here runs the Windows and macOS jobs. A
 * source file outside these that branches on the platform, or sets a file mode, fails
 * test/scripts/ci-changes.test.ts until it is listed.
 */
export const PLATFORM_SENSITIVE = [
  /^src\/(host|platform|agents|cli)\//,
  /^test\/(host|platform|agents|cli)\//,
  // Coordinator and protocol files with platform branches: file modes, signals, IPC endpoints, Windows paths.
  /^src\/coordinator\/(terminal[^/]*|launcher|main|sessions|hosts)\.ts$/,
  /^test\/coordinator\/(terminal[^/]*|launcher|main|sessions|hosts)\.test\.ts$/,
  /^src\/protocol\/groups\.ts$/,
  /^test\/protocol\/groups\.test\.ts$/,
  /^test\/coordinator\/fixtures\//,
  /^scripts\//,
  /^\.github\/workflows\//,
  /^(package|package-lock|npm-shrinkwrap)\.json$/,
];

/** Whether a change to `file` runs the Windows and macOS jobs. */
export const isPlatformSensitive = (file) => PLATFORM_SENSITIVE.some((re) => re.test(file));

const isDoc = (file) => file.startsWith('docs/') || file.endsWith('.md');

/**
 * @param {string[]} files changed paths, relative to the repository root
 * @param {{ full?: boolean }} options full: the whole matrix (push to main, workflow_dispatch, the `full-ci` label)
 * @returns {{ run: boolean, matrix: { include: { os: string, node: number }[] } }}
 */
export function classify(files, options = {}) {
  const ubuntu = [24, 26].map((node) => ({ os: 'ubuntu-latest', node }));
  if (options.full === true) {
    return { run: true, matrix: { include: ['ubuntu-latest', 'macos-latest', 'windows-latest'].flatMap((os) => [24, 26].map((node) => ({ os, node }))) } };
  }
  const changed = files.map((f) => f.trim()).filter((f) => f !== '');
  // Nothing listed (an empty diff, or a diff we couldn't read) is not "docs only": run the tests.
  if (changed.length > 0 && changed.every(isDoc)) return { run: false, matrix: { include: ubuntu } };
  const other = changed.length === 0 || changed.some(isPlatformSensitive);
  return { run: true, matrix: { include: other ? [...ubuntu, { os: 'windows-latest', node: 24 }, { os: 'macos-latest', node: 24 }] : ubuntu } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const labels = JSON.parse(process.argv[2] ?? '[]');
  const full = process.env.CI_FULL === 'true' || (Array.isArray(labels) && labels.includes('full-ci'));
  const result = classify(full ? [] : readFileSync(0, 'utf8').split('\n'), { full });
  process.stdout.write(`run=${result.run}\nmatrix=${JSON.stringify(result.matrix)}\n`);
}
