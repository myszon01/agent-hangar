/**
 * The session host's IPC endpoint and the files around it (docs/architecture.md, sections 5.1 and 8.1).
 *
 * - Unix: a socket `host-v<major>.sock` in the runtime directory. The directory must be ours: a real directory
 *   (not a symlink), owned by our UID, mode 0700. When its path is too long for a socket (about 104 bytes), a
 *   short directory is created with mkdtemp under the OS temp dir and its path recorded in `<state>/run-dir`.
 * - Windows: a named pipe `\\.\pipe\agent-hangar-<random>-host-v<major>`, with the random part kept in
 *   `<state>/pipe-id`, so another user can't guess the name and squat it first.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { HangarPaths } from './paths.ts';

/** sun_path is 104 bytes on macOS and 108 on Linux, including the terminating NUL. */
const MAX_SOCKET_PATH_BYTES = 100;

export class UnsafeDirectoryError extends Error {
  override name = 'UnsafeDirectoryError';
}

/**
 * Creates `dir` (mode 0700) if missing, then checks it is safe to hold a socket or secret: a directory, not a
 * symlink, owned by us, with no group or other permissions. On Windows only the type checks apply (no modes or
 * UIDs); the directories live under %LOCALAPPDATA%, which is per-user by default.
 */
export function ensurePrivateDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UnsafeDirectoryError(`${dir} is not a plain directory`);
  if (platform === 'win32') return;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new UnsafeDirectoryError(`${dir} is owned by another user`);
  if ((stat.mode & 0o077) !== 0) {
    // A directory we just created with a permissive umask: tighten it. One created by someone else was refused above.
    chmodSync(dir, 0o700);
    if ((lstatSync(dir).mode & 0o077) !== 0) throw new UnsafeDirectoryError(`${dir} is accessible to other users`);
  }
}

function readSmallFile(file: string): string | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) return undefined;
    return readFileSync(file, 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** The directory that holds the Unix socket, following the short-path fallback of section 8.1. */
export function socketDirectory(paths: HangarPaths, platform: NodeJS.Platform = process.platform): string {
  const name = 'host-v1.sock';
  if (Buffer.byteLength(path.join(paths.runtime, name)) <= MAX_SOCKET_PATH_BYTES) {
    ensurePrivateDir(paths.runtime, platform);
    return paths.runtime;
  }
  ensurePrivateDir(paths.state, platform);
  const recordFile = path.join(paths.state, 'run-dir');
  const recorded = readSmallFile(recordFile);
  if (recorded !== undefined && path.isAbsolute(recorded)) {
    try {
      ensurePrivateDir(recorded, platform);
      return recorded;
    } catch {
      // Not ours any more (or gone): make a new one below, never reuse it.
    }
  }
  const fresh = mkdtempSync(path.join(tmpdir(), 'ah-'));
  ensurePrivateDir(fresh, platform);
  writeFileSync(recordFile, `${fresh}\n`, { mode: 0o600 });
  return fresh;
}

/**
 * The host's endpoint as hostEndpoint would name it, but only when that needs nothing created (doctor, status):
 * undefined when no host can have been started here yet. Reads only; makes no folder and writes no record.
 */
export function existingHostEndpoint(paths: HangarPaths, major = 1, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'win32') {
    const id = readSmallFile(path.join(paths.state, 'pipe-id'));
    return id !== undefined && /^[0-9a-f]{32}$/.test(id) ? `\\\\.\\pipe\\agent-hangar-${id}-host-v${major}` : undefined;
  }
  const name = `host-v${major}.sock`;
  if (Buffer.byteLength(path.join(paths.runtime, 'host-v1.sock')) <= MAX_SOCKET_PATH_BYTES) return path.join(paths.runtime, name);
  const recorded = readSmallFile(path.join(paths.state, 'run-dir'));
  return recorded !== undefined && path.isAbsolute(recorded) ? path.join(recorded, name) : undefined;
}

/** The host's endpoint for a protocol major version: a socket path on Unix, a pipe name on Windows. */
export function hostEndpoint(paths: HangarPaths, major = 1, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    ensurePrivateDir(paths.state, platform);
    const file = path.join(paths.state, 'pipe-id');
    let id = readSmallFile(file);
    if (id === undefined || !/^[0-9a-f]{32}$/.test(id)) {
      id = randomBytes(16).toString('hex');
      writeFileSync(file, `${id}\n`, { mode: 0o600 });
    }
    return `\\\\.\\pipe\\agent-hangar-${id}-host-v${major}`;
  }
  return path.join(socketDirectory(paths, platform), `host-v${major}.sock`);
}
