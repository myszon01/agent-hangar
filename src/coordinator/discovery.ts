/**
 * `<state>/coordinator.json` (docs/architecture.md, sections 2.2 and 4.1): written atomically once the
 * coordinator listens, removed when it stops (only if it is still ours). Readers validate it strictly
 * (`parseDiscoveryFile`) and then ask `GET /api/health` before trusting it: a stale file names a dead port.
 */
import { unlinkSync } from 'node:fs';
import path from 'node:path';
import { readFileBounded, writeFileAtomic } from '../platform/files.ts';
import type { HangarPaths } from '../platform/paths.ts';
import { HTTP_LIMITS, parseDiscoveryFile, type DiscoveryFile } from '../protocol/http.ts';

export function discoveryPath(paths: HangarPaths): string {
  return path.join(paths.state, 'coordinator.json');
}

export function readDiscovery(paths: HangarPaths): DiscoveryFile | undefined {
  const read = readFileBounded(discoveryPath(paths), HTTP_LIMITS.maxDiscoveryBytes);
  return read.ok ? parseDiscoveryFile(read.text) : undefined;
}

export function writeDiscovery(paths: HangarPaths, file: DiscoveryFile): Promise<void> {
  return writeFileAtomic(discoveryPath(paths), `${JSON.stringify(file, null, 2)}\n`, { ensureDir: true });
}

/** Removes coordinator.json if it still names this instance (a newer coordinator may have replaced it). */
export function removeDiscovery(paths: HangarPaths, instanceId: string): void {
  if (readDiscovery(paths)?.instanceId !== instanceId) return;
  try {
    unlinkSync(discoveryPath(paths));
  } catch {
    // Gone already.
  }
}
