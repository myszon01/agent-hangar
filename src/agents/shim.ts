/**
 * Finding an agent's executable, shared by the adapters (docs/architecture.md, section 10). On Windows an npm
 * install is a `.cmd` shim; it is resolved to what it runs, so the agent is spawned directly and never through
 * cmd.exe. Only when that fails is the `.cmd` itself used, and then only with arguments cmd.exe can't misread.
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { firstUnsafeBatchArgument, isBatchFile } from '../protocol/argv.ts';
import { resolveExecutable } from '../platform/which.ts';
import { LaunchRefusedError, type AgentInstall } from './adapter.ts';

/**
 * npm's cmd-shim on Windows (`claude.cmd`) ends in `"%_prog%" "%dp0%\node_modules\…\cli.js" %*`, or names an
 * `.exe` the same way. Its target is resolved so the agent is spawned directly, never through cmd.exe. The
 * target must exist inside the shim's own directory.
 */
export function resolveNpmShim(shim: string, env: NodeJS.ProcessEnv): AgentInstall | undefined {
  let text: string;
  try {
    text = readFileSync(shim, 'utf8');
  } catch {
    return undefined;
  }
  const dir = path.win32.dirname(shim);
  const targets = [...text.matchAll(/"%dp0%\\([^"%]+)"/g)].map((m) => m[1]!).filter((t) => !/^node\.exe$/i.test(t));
  const target = targets.at(-1);
  if (target === undefined || target.split(/[\\/]/).includes('..')) return undefined;
  const file = path.win32.join(dir, target);
  try {
    if (!statSync(file).isFile()) return undefined;
  } catch {
    return undefined;
  }
  if (/\.exe$/i.test(file)) return { executable: file };
  if (!/\.(c|m)?js$/i.test(file)) return undefined;
  const bundledNode = path.win32.join(dir, 'node.exe');
  let node: string | undefined;
  try {
    if (statSync(bundledNode).isFile()) node = bundledNode;
  } catch {
    node = resolveExecutable('node', env, 'win32');
  }
  if (node === undefined) return undefined;
  return { executable: node, prefixArgs: [file] };
}

/** The agent's executable on PATH, a Windows npm shim resolved to what it runs. */
export function detectAgent(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): AgentInstall | undefined {
  const found = resolveExecutable(command, env, platform);
  if (found === undefined) return undefined;
  if (platform === 'win32' && isBatchFile(found)) return resolveNpmShim(found, env) ?? { executable: found };
  return { executable: found };
}

/** An unresolved `.cmd` runs through cmd.exe: refuse arguments it could misread (the step-5 metacharacter rule). */
export function refuseUnsafeBatch(command: string, label: string, install: AgentInstall, args: readonly string[], platform: NodeJS.Platform): void {
  if (platform !== 'win32' || !isBatchFile(install.executable)) return;
  const bad = firstUnsafeBatchArgument(args);
  if (bad !== undefined) {
    throw new LaunchRefusedError(`${command} is a .cmd file that couldn't be resolved, and the argument ${JSON.stringify(bad)} can't be passed through cmd.exe safely; install ${label}'s native build or a standard npm shim`);
  }
}
