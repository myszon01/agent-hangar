/**
 * Fetching a pinned pack's tarball (docs/architecture.md, section 9): `npm pack <package>@<exact version>`, as an
 * argument array with no shell, no install and no script run, into a fresh folder. Only the bytes come back; the
 * store checks them against the integrity pinned in Hangar's source before anything in them is read.
 */
import { statSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PACK_LIMITS, PACK_NAME, PACK_VERSION } from '../protocol/packs.ts';
import { runBounded } from '../platform/process.ts';
import { detectAgent } from '../agents/shim.ts';
import type { PackPin } from './pins.ts';
import { PackRefusedError } from './tarball.ts';
import type { TarballFetcher } from './store.ts';

const NPM_TIMEOUT_MS = 60_000;
/** The registry every pin is published to; set on the command line, so no `.npmrc` can point npm elsewhere. */
export const PACK_REGISTRY = 'https://registry.npmjs.org/';
const SCOPED = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

export function npmPackFetcher(options: { env: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): TarballFetcher {
  const platform = options.platform ?? process.platform;
  return async (pin: PackPin, into: string): Promise<Buffer> => {
    // Exact names only: never a range, a tag such as "latest", a URL or a path.
    if (!SCOPED.test(pin.package) || !PACK_NAME.test(pin.package.split('/')[1]!) || !PACK_VERSION.test(pin.version)) {
      throw new PackRefusedError('its pin is not an exact npm package and version');
    }
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(options.env)) if (!key.startsWith('AGENT_HANGAR_')) env[key] = value;
    env['npm_config_ignore_scripts'] = 'true';
    env['npm_config_fund'] = 'false';
    env['npm_config_audit'] = 'false';
    env['npm_config_update_notifier'] = 'false';
    const npm = detectAgent('npm', env, platform);
    if (npm === undefined) throw new PackRefusedError('npm was not found on PATH, so the pack could not be downloaded');
    if (platform === 'win32' && /\.(cmd|bat)$/i.test(npm.executable)) throw new PackRefusedError('npm is a .cmd file that could not be resolved, so Hangar will not run it');
    // Run in the fresh, empty folder (never a project's, whose .npmrc could change the registry), with the registry
    // named for the package's scope as well: a `@scope:registry` in a user's .npmrc would beat a plain --registry.
    const scope = pin.package.split('/')[0]!;
    const args = [
      ...(npm.prefixArgs ?? []),
      'pack',
      `${pin.package}@${pin.version}`,
      '--json',
      '--ignore-scripts',
      `--registry=${PACK_REGISTRY}`,
      `--${scope}:registry=${PACK_REGISTRY}`,
      '--pack-destination',
      into,
    ];
    for (const key of Object.keys(env)) if (/^npm_config_(registry|.*:registry)$/i.test(key) || /^npm_config_@/i.test(key)) delete env[key];
    const out = await runBounded(npm.executable, args, { env, cwd: into, timeoutMs: NPM_TIMEOUT_MS, maxBytes: 256 * 1024 });
    if (out === undefined) throw new PackRefusedError(`npm pack ${pin.package}@${pin.version} failed or took longer than ${NPM_TIMEOUT_MS / 1000} s`);
    let filename: unknown;
    try {
      const parsed: unknown = JSON.parse(out);
      filename = Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === 'object' && parsed[0] !== null ? (parsed[0] as Record<string, unknown>)['filename'] : undefined;
    } catch {
      filename = undefined;
    }
    if (typeof filename !== 'string' || !/^[A-Za-z0-9@._-]+\.tgz$/.test(filename)) throw new PackRefusedError('npm pack did not say which file it wrote');
    const file = path.join(into, filename);
    const size = statSync(file).size;
    if (size > PACK_LIMITS.maxTarballBytes) throw new PackRefusedError(`its tarball is larger than ${PACK_LIMITS.maxTarballBytes / 1024 / 1024} MiB`);
    return readFileSync(file);
  };
}
