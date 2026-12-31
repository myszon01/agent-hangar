/**
 * Secret files under `<state>/tokens/` (docs/architecture.md, sections 5.1, 5.6 and 8.2): 32 random bytes each,
 * created once with mode 0600, never logged.
 * - `host`: the host handshake secret. Both the coordinator and the host read it; neither sends it.
 * - `control`: the control secret. The CLI reads it to mint dashboard launch codes from the coordinator.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir } from './ipc.ts';
import type { HangarPaths } from './paths.ts';

export const HOST_SECRET_BYTES = 32;

export class SecretFileError extends Error {
  override name = 'SecretFileError';
}

function readSecret(file: string, platform: NodeJS.Platform): Buffer {
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new SecretFileError(`${file} is not a regular file`);
    if (platform !== 'win32') {
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new SecretFileError(`${file} is owned by another user`);
      if ((stat.mode & 0o077) !== 0) throw new SecretFileError(`${file} is readable by other users; remove it and restart`);
    }
    if (stat.size !== HOST_SECRET_BYTES) throw new SecretFileError(`${file} has the wrong size; remove it and restart`);
    const secret = Buffer.alloc(HOST_SECRET_BYTES);
    if (readSync(fd, secret, 0, HOST_SECRET_BYTES, 0) !== HOST_SECRET_BYTES) throw new SecretFileError(`${file} is truncated`);
    return secret;
  } finally {
    closeSync(fd);
  }
}

export type SecretName = 'host' | 'control';

export function secretFile(paths: HangarPaths, name: SecretName): string {
  return path.join(paths.state, 'tokens', name);
}

/** Reads the host secret, creating it if it doesn't exist yet. Refuses a file others can read. */
export function loadOrCreateHostSecret(paths: HangarPaths, platform: NodeJS.Platform = process.platform): Buffer {
  return loadOrCreateSecret(paths, 'host', platform);
}

/** Reads a secret, creating it if it doesn't exist yet. Refuses a file others can read. */
export function loadOrCreateSecret(paths: HangarPaths, name: SecretName, platform: NodeJS.Platform = process.platform): Buffer {
  const dir = path.join(paths.state, 'tokens');
  ensurePrivateDir(paths.state, platform);
  ensurePrivateDir(dir, platform);
  const file = secretFile(paths, name);
  try {
    // 'wx' fails if the file exists, so two processes starting at once can't both write a different secret.
    const fd = openSync(file, 'wx', 0o600);
    try {
      writeSync(fd, randomBytes(HOST_SECRET_BYTES));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readSecret(file, platform);
}
