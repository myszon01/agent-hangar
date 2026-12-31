/**
 * Launcher pages (docs/architecture.md, section 5.6, item 2): a launch code must never be on a command line, so
 * the CLI writes `<runtime>/open-<random>.html` (0600, in the user-only runtime directory), a page that moves
 * the browser to `http://127.0.0.1:<port>/#code=<code>`, and opens that file. The coordinator deletes the page
 * when the code is exchanged or expires, and sweeps leftovers on start.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir } from '../platform/ipc.ts';
import { LAUNCHER_FILE_PATTERN } from '../protocol/http.ts';

export function newLauncherName(): string {
  return `open-${randomBytes(16).toString('hex')}.html`;
}

/** The page's HTML. The URL is built from a port and a code that were both validated, then JSON-encoded. */
export function launcherHtml(url: string): string {
  const target = JSON.stringify(url).replaceAll('<', '\\u003c');
  return `<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Agent Hangar</title>
<p>Opening Agent Hangar…</p>
<script>location.replace(${target});</script>
`;
}

export function writeLauncherPage(runtimeDir: string, name: string, url: string): string {
  if (!LAUNCHER_FILE_PATTERN.test(name)) throw new Error('bad launcher name');
  ensurePrivateDir(runtimeDir);
  const file = path.join(runtimeDir, name);
  writeFileSync(file, launcherHtml(url), { flag: 'wx', mode: 0o600 });
  return file;
}

export function removeLauncherPage(runtimeDir: string, name: string): void {
  if (!LAUNCHER_FILE_PATTERN.test(name)) return;
  try {
    unlinkSync(path.join(runtimeDir, name));
  } catch {
    // Gone already.
  }
}

/** Deletes leftover launcher pages (their codes died with the previous coordinator). Returns how many. */
export function sweepLauncherPages(runtimeDir: string): number {
  let names: string[];
  try {
    names = readdirSync(runtimeDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!LAUNCHER_FILE_PATTERN.test(name)) continue;
    removeLauncherPage(runtimeDir, name);
    removed++;
  }
  return removed;
}
