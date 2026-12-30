#!/usr/bin/env node
/**
 * agent-hangar command line. v0.1 subcommands are added slice by slice (docs/architecture.md, sections 2.1 and 14).
 */
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { HangarPathError, resolveHangarPaths } from '../platform/paths.ts';

export const HELP = `Usage: agent-hangar [command]

Commands:
  paths       Print the state, runtime and config directories
  --version   Print the version
  --help      Print this help

The coordinator, session host and notify commands are not built yet.
See docs/architecture.md.
`;

function readVersion(): string {
  // dist/cli/main.js and src/cli/main.ts are both two levels below the package root.
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

export function run(argv: readonly string[], io: Io): number {
  const [command] = argv;
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      io.out(HELP);
      return 0;
    case '--version':
    case '-v':
      io.out(`${readVersion()}\n`);
      return 0;
    case 'paths': {
      try {
        const paths = resolveHangarPaths({ platform: process.platform, env: process.env, home: homedir() });
        io.out(`${JSON.stringify(paths, null, 2)}\n`);
        return 0;
      } catch (error) {
        if (!(error instanceof HangarPathError)) throw error;
        io.err(`agent-hangar: ${error.message}\n`);
        return 1;
      }
    }
    default:
      io.err(`agent-hangar: unknown command "${command}"\n\n${HELP}`);
      return 2;
  }
}

function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    // npm and npx run bins through a symlink (or a .cmd shim on Windows), so compare real paths.
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = run(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
