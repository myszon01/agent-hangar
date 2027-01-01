/**
 * Resolving an executable on PATH without a shell (docs/architecture.md, section 4.2): each PATH entry in order,
 * with PATHEXT on Windows. Only absolute PATH entries count, so a relative entry (or an empty one, which means
 * the current directory) can't make a launch pick up a file from the session's cwd.
 */
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

/** A PATH value with only its absolute entries: an empty or relative one would mean the current directory. */
export function absolutePathEntries(value: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const separator = platform === 'win32' ? ';' : ':';
  return value.split(separator).filter((dir) => dir !== '' && pathApi.isAbsolute(dir)).join(separator);
}

export function resolveExecutable(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  if (name === '' || name.includes('/') || name.includes('\\') || name.includes('\0')) return undefined;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const pathValue = (platform === 'win32' ? (env['Path'] ?? env['PATH']) : env['PATH']) ?? '';
  const extensions = platform === 'win32' ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e !== '') : [''];
  for (const dir of pathValue.split(platform === 'win32' ? ';' : ':')) {
    if (dir === '' || !pathApi.isAbsolute(dir)) continue;
    for (const ext of extensions) {
      const candidate = pathApi.join(dir, name + ext);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== 'win32') accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return undefined;
}
