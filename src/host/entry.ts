/**
 * The session host's entry in an installed copy (docs/architecture.md, section 8.4): `node <copy>/host/entry.js
 * --state <dir> --runtime <dir> --config <dir> --version-id <id>`. The coordinator passes the directories it
 * resolved, so a detached host never re-derives them from a different environment or working directory.
 * Imports only the host, platform and protocol modules, which are what a copy contains.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openLog } from '../platform/log.ts';
import { runHost } from './main.ts';

const USAGE = 'usage: entry.js --state <dir> --runtime <dir> --config <dir> --version-id <id>';

export function parseEntryArgs(argv: readonly string[], platform: NodeJS.Platform = process.platform):
  | { ok: true; paths: { state: string; runtime: string; config: string }; versionId: string }
  | { ok: false; error: string } {
  const values: Record<string, string> = {};
  const flags = ['--state', '--runtime', '--config', '--version-id'];
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    if (!flags.includes(flag) || value === undefined || flag in values) return { ok: false, error: USAGE };
    values[flag] = value;
  }
  if (flags.some((f) => !(f in values))) return { ok: false, error: USAGE };
  const p = platform === 'win32' ? path.win32 : path.posix;
  for (const flag of ['--state', '--runtime', '--config']) {
    if (!p.isAbsolute(values[flag]!) || values[flag]!.includes('\u0000')) return { ok: false, error: `${flag} must be an absolute path` };
  }
  if (!/^[0-9A-Za-z.+_-]{1,100}$/.test(values['--version-id']!)) return { ok: false, error: 'bad --version-id' };
  return {
    ok: true,
    paths: { state: values['--state']!, runtime: values['--runtime']!, config: values['--config']! },
    versionId: values['--version-id']!,
  };
}

function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const args = parseEntryArgs(process.argv.slice(2));
  if (!args.ok) {
    process.stderr.write(`agent-hangar host: ${args.error}\n`);
    process.exit(2);
  }
  // The host writes its own log, so it can rotate it while it runs (src/platform/log.ts); stderr, which the
  // starter points at the same file, only gets what Node prints when it dies.
  const log = openLog(path.join(args.paths.state, 'logs', 'host-v1.log'));
  const code = await runHost(args.paths, { log: (line) => log.line(line), versionId: args.versionId }).catch((error: unknown) => {
    log.line(`agent-hangar host: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  });
  await log.flush();
  // Exit even if a PTY's native handle still holds the loop; the sessions are shut down by now.
  process.exit(code);
}
