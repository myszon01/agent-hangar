// Decides whether CI runs the tests for a pull request, from the files it changes (docs/architecture.md §13, "CI").
//
//   node scripts/ci-changes.mjs   < changed file names, one per line
//
// Prints the GitHub Actions output `run=…` on stdout. Plain Node, no dependencies: the `changes` job runs it
// before `npm ci`.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const isDoc = (file) => file.startsWith('docs/') || file.endsWith('.md');

/**
 * @param {string[]} files changed paths, relative to the repository root
 * @returns {{ run: boolean }} run: false only for a docs-only change, purely to save time
 */
export function classify(files) {
  const changed = files.map((f) => f.trim()).filter((f) => f !== '');
  // Nothing listed (an empty diff, or a diff we couldn't read) is not "docs only": run the tests.
  return { run: changed.length === 0 || !changed.every(isDoc) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const full = process.env.CI_FULL === 'true';
  const result = full ? { run: true } : classify(readFileSync(0, 'utf8').split('\n'));
  process.stdout.write(`run=${result.run}\n`);
}
