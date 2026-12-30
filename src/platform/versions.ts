/**
 * Installed copies (docs/architecture.md, section 8.4). `npx agent-hangar` runs from npm's cache, which can be
 * cleaned or replaced at any time, so the code a running session depends on (the session host, and later the
 * notify and decide hooks) is copied into `<state>/versions/<id>/` and started from there.
 *
 * - `<id>` is `<package version>-<first 16 hex of the content hash>`, so two builds of one version (a development
 *   checkout) never share a directory.
 * - A copy is written to a temporary directory, verified against the hash of its source, made read-only and
 *   renamed into place: a reader never sees a half-written copy. `<id>.json` next to it records the hash.
 * - `refs.json` lists who uses each copy (a host, a session's hook config). `collectVersions` deletes only copies
 *   nobody refers to, that no live host reports running, and that weren't installed or used in the last 24 h, so an
 *   upgrade never pulls code out from under a live session. Any doubt (a damaged or missing refs.json) deletes
 *   nothing. Every change to refs.json, and collection, runs under `refs.lock`.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJsonStrict } from '../protocol/json.ts';
import { ensurePrivateDir } from './ipc.ts';
import type { HangarPaths } from './paths.ts';

/** The PTY module a copy carries; must match src/host/backends/pty.ts. */
const PTY_PACKAGE = '@homebridge/node-pty-prebuilt-multiarch';

export const VERSIONS_LIMITS = {
  /** A copy with more files than this is refused (the real one has a few dozen). */
  maxFiles: 2000,
  maxRefsPerVersion: 1000,
  maxRefLength: 200,
  /** A copy installed or last used more recently than this is never collected. */
  minAgeMs: 24 * 60 * 60 * 1000,
  /** How long to wait for refs.lock, and the age after which a lock is taken to be left by a crash. */
  lockWaitMs: 10_000,
  staleLockMs: 5 * 60 * 1000,
} as const;

export class VersionInstallError extends Error {
  override name = 'VersionInstallError';
}

/** One file of a copy: its path inside the copy (always with `/`) and where it comes from. */
export interface CopyFile {
  relative: string;
  source: string;
}

export interface InstalledVersion {
  id: string;
  dir: string;
  hash: string;
  /** The host entry inside the copy. */
  hostEntry: string;
}

export interface VersionManifest {
  id: string;
  version: string;
  hash: string;
  files: number;
  installedAt: string;
}

const isId = (value: string) => /^[0-9A-Za-z.+_-]{1,64}-[0-9a-f]{16}$/.test(value);

export function versionsDirectory(paths: HangarPaths): string {
  return path.join(paths.state, 'versions');
}

/** Files below `dir`, recursively, sorted, as copy-relative paths with `/`. Skips source maps. */
function walk(dir: string, prefix: string, keep: (relative: string) => boolean, out: CopyFile[]): void {
  for (const name of readdirSync(dir).sort()) {
    const source = path.join(dir, name);
    const relative = prefix === '' ? name : `${prefix}/${name}`;
    const stat = lstatSync(source);
    if (stat.isSymbolicLink()) throw new VersionInstallError(`refusing to copy a symlink: ${source}`);
    if (stat.isDirectory()) walk(source, relative, keep, out);
    else if (stat.isFile() && !name.endsWith('.map') && keep(relative)) out.push({ relative, source });
  }
}

/**
 * What a copy of this package holds, found from this module's own location (`dist/platform/versions.js` in the
 * package; `src/platform/versions.ts` in a checkout, where the copy can't be made because `dist` is the build).
 * - `host/`, `platform/` and `protocol/` from `dist` (the host entry and everything it imports);
 * - the PTY module's `package.json`, `lib/` and the prebuilt binary for this platform and architecture only, or
 *   its `build/Release` if it was compiled here.
 */
export function packageCopyFiles(options: { distRoot?: string; platform?: NodeJS.Platform; arch?: string } = {}): CopyFile[] {
  const distRoot = options.distRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  // A checkout's src/ works too (Node runs the .ts files directly); tests use that.
  if (hostEntryName(distRoot) === undefined) throw new VersionInstallError(`no host entry under ${distRoot}; run \`npm run build\` first`);
  const files: CopyFile[] = [];
  for (const part of ['host', 'platform', 'protocol']) walk(path.join(distRoot, part), part, () => true, files);

  const require = createRequire(path.join(distRoot, 'host', 'entry'));
  let ptyRoot: string;
  try {
    ptyRoot = path.dirname(require.resolve(`${PTY_PACKAGE}/package.json`));
  } catch {
    throw new VersionInstallError(`${PTY_PACKAGE} is not installed next to ${distRoot}`);
  }
  const ptyPrefix = `node_modules/${PTY_PACKAGE}`;
  files.push({ relative: `${ptyPrefix}/package.json`, source: path.join(ptyRoot, 'package.json') });
  walk(path.join(ptyRoot, 'lib'), `${ptyPrefix}/lib`, () => true, files);
  const prebuilds = path.join(ptyRoot, 'prebuilds', `${platform}-${arch}`);
  const built = path.join(ptyRoot, 'build', 'Release');
  if (existsSync(prebuilds)) walk(prebuilds, `${ptyPrefix}/prebuilds/${platform}-${arch}`, () => true, files);
  else if (existsSync(built)) walk(built, `${ptyPrefix}/build/Release`, (r) => /\.(node|dll|exe)$/.test(r) || r.endsWith('/spawn-helper'), files);
  else throw new VersionInstallError(`${PTY_PACKAGE} has no binary for ${platform}-${arch}`);
  return files;
}

/** One file as hashed: the executable bit is part of the content (a spawn-helper that lost +x must not verify). */
export interface HashedFile {
  relative: string;
  bytes: Uint8Array;
  executable?: boolean;
}

/**
 * The content hash of a copy: SHA-256 over every file's relative path, size, executable bit and bytes, in path
 * order. The marker `package.json` the copy gets is part of the list like any other file.
 */
export function hashCopy(files: readonly HashedFile[]): string {
  const hash = createHash('sha256');
  hash.update('agent-hangar.copy.v2\0');
  for (const file of [...files].sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))) {
    hash.update(`${file.relative}\0${file.bytes.byteLength}\0${file.executable === true ? 'x' : '-'}\0`);
    hash.update(file.bytes);
  }
  return hash.digest('hex');
}

/** Windows has no executable bit; elsewhere any x bit counts. */
const isExecutable = (mode: number) => process.platform !== 'win32' && (mode & 0o111) !== 0;

/** Makes the copy's `.js` files load as ES modules without the package's own package.json. */
const MARKER: HashedFile = { relative: 'package.json', bytes: new TextEncoder().encode('{"type":"module","private":true}\n') };

function readCopy(dir: string): HashedFile[] {
  const files: CopyFile[] = [];
  walk(dir, '', () => true, files);
  if (files.length > VERSIONS_LIMITS.maxFiles) throw new VersionInstallError(`${dir} has too many files`);
  return files.map((f) => ({ relative: f.relative, bytes: readFileSync(f.source), executable: isExecutable(lstatSync(f.source).mode) }));
}

/**
 * Read-only (files 0444 or 0555, directories 0555) or writable again (for removal). Never follows a symlink:
 * every entry is lstat'ed, and only real files and directories are touched.
 */
function setReadOnly(target: string, readOnly: boolean): void {
  const stat = lstatSync(target);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if (!readOnly) chmodSync(target, 0o700);
    for (const name of readdirSync(target)) setReadOnly(path.join(target, name), readOnly);
    if (readOnly) chmodSync(target, 0o555);
  } else if (stat.isFile()) {
    chmodSync(target, readOnly ? stat.mode & 0o555 : (stat.mode | 0o200) & 0o777);
  }
}

function manifestPath(paths: HangarPaths, id: string): string {
  return path.join(versionsDirectory(paths), `${id}.json`);
}

function readManifest(paths: HangarPaths, id: string): VersionManifest | undefined {
  try {
    const parsed = parseJsonStrict(readFileSync(manifestPath(paths, id), 'utf8'));
    if (!parsed.ok || !isRecord(parsed.value)) return undefined;
    const m = parsed.value;
    if (m['id'] !== id || typeof m['version'] !== 'string' || typeof m['hash'] !== 'string' || !/^[0-9a-f]{64}$/.test(m['hash'])) return undefined;
    if (typeof m['files'] !== 'number' || typeof m['installedAt'] !== 'string' || Number.isNaN(Date.parse(m['installedAt']))) return undefined;
    return { id, version: m['version'], hash: m['hash'], files: m['files'], installedAt: m['installedAt'] };
  } catch {
    return undefined;
  }
}

function hostEntryName(root: string): string | undefined {
  return ['entry.js', 'entry.ts'].find((name) => existsSync(path.join(root, 'host', name)));
}

function installed(paths: HangarPaths, id: string, hash: string): InstalledVersion {
  const dir = path.join(versionsDirectory(paths), id);
  return { id, dir, hash, hostEntry: path.join(dir, 'host', hostEntryName(dir) ?? 'entry.js') };
}

/** Recomputes a copy's hash and compares it with its manifest. */
export function verifyVersion(paths: HangarPaths, id: string): InstalledVersion | undefined {
  if (!isId(id)) return undefined;
  const manifest = readManifest(paths, id);
  const dir = path.join(versionsDirectory(paths), id);
  if (manifest === undefined) return undefined;
  try {
    if (!lstatSync(dir).isDirectory()) return undefined;
    return hashCopy(readCopy(dir)) === manifest.hash ? installed(paths, id, manifest.hash) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Installs (or finds) the copy of these files for `version`. Idempotent: an existing copy with the same id that
 * verifies is used as is; one that doesn't verify is moved aside and replaced. Runs under refs.lock, so a
 * concurrent collection can't remove the copy while it is being installed.
 */
export function installVersion(paths: HangarPaths, version: string, files: readonly CopyFile[], now: () => Date = () => new Date()): InstalledVersion {
  if (!/^[0-9A-Za-z.+_-]{1,64}$/.test(version)) throw new VersionInstallError(`unusable version "${version}"`);
  if (files.length + 1 > VERSIONS_LIMITS.maxFiles) throw new VersionInstallError('too many files to copy');
  const sources: HashedFile[] = files.map((f) => ({ relative: f.relative, bytes: readFileSync(f.source), executable: isExecutable(statSync(f.source).mode) }));
  const hash = hashCopy([...sources, MARKER]);
  const id = `${version}-${hash.slice(0, 16)}`;
  const root = versionsDirectory(paths);
  ensurePrivateDir(paths.state);
  ensurePrivateDir(root);

  return withVersionsLock(paths, () => {
    const existing = verifyVersion(paths, id);
    if (existing !== undefined) return existing;

    const temp = path.join(root, `.tmp-${randomBytes(6).toString('hex')}`);
    try {
      for (const file of [...sources, MARKER]) {
        if (file.relative.split('/').some((part) => part === '' || part === '.' || part === '..')) {
          throw new VersionInstallError(`bad path in copy: ${file.relative}`);
        }
        const target = path.join(temp, ...file.relative.split('/'));
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, file.bytes, { flag: 'wx', mode: file.executable === true ? 0o755 : 0o644 });
      }
      if (hashCopy(readCopy(temp)) !== hash) throw new VersionInstallError('the copy does not match its source (it changed while copying?)');

      const dir = path.join(root, id);
      if (existsSync(dir) || isSymlink(dir)) {
        // A copy with this id that doesn't verify (damaged, or a crash between rename and manifest): set it aside.
        const aside = path.join(root, `.broken-${id}-${randomBytes(4).toString('hex')}`);
        renameSync(dir, aside);
        removeTree(aside);
      }
      renameSync(temp, dir);
      // Read-only after the rename (renaming a read-only directory needs write permission on it on some systems).
      setReadOnly(dir, true);
      const manifest: VersionManifest = { id, version, hash, files: sources.length + 1, installedAt: now().toISOString() };
      writeAtomic(manifestPath(paths, id), `${JSON.stringify(manifest, null, 2)}\n`);
      return installed(paths, id, hash);
    } catch (error) {
      removeTree(temp);
      throw error;
    }
  });
}

function isSymlink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Removes a file or directory tree without ever following a symlink: a symlink (to a file or a directory) is
 * unlinked itself, only real directories are entered, and a mode is changed only after lstat says what it is.
 */
function removeTree(target: string): void {
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(target);
    } catch {
      rmdirSync(target); // a Windows directory symlink or junction
    }
    return;
  }
  if (!stat.isDirectory()) {
    if (process.platform === 'win32') chmodSync(target, 0o666); // Windows can't delete a read-only file
    unlinkSync(target);
    return;
  }
  chmodSync(target, 0o700);
  for (const name of readdirSync(target)) removeTree(path.join(target, name));
  rmdirSync(target);
}

function writeAtomic(file: string, text: string): void {
  const temp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}

// --- The lock -------------------------------------------------------------------------------------------------

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Runs `fn` holding `<versions>/refs.lock`, created with O_EXCL and holding this process's PID and start time.
 * A lock is taken to be left by a crash when its process is gone, or it is older than staleLockMs (a reused PID;
 * the work done under the lock takes milliseconds). Waits up to lockWaitMs, then throws.
 */
export function withVersionsLock<T>(paths: HangarPaths, fn: () => T, waitMs: number = VERSIONS_LIMITS.lockWaitMs): T {
  const root = versionsDirectory(paths);
  ensurePrivateDir(paths.state);
  ensurePrivateDir(root);
  const lock = path.join(root, 'refs.lock');
  const token = JSON.stringify({ pid: process.pid, startedAt: Math.round(Date.now() - process.uptime() * 1000), nonce: randomBytes(8).toString('hex') });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if (!isBusy(error)) throw error;
    }
    if (lockIsStale(lock)) {
      try {
        unlinkSync(lock);
      } catch {
        // Someone else cleared it first.
      }
      sleepSync(1);
      continue;
    }
    if (Date.now() > deadline) throw new VersionInstallError(`timed out waiting for ${lock}`);
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    releaseLock(lock, token);
  }
}

/**
 * EEXIST: someone holds the lock. On Windows a file that another process is deleting, or has open, also refuses
 * to be created or deleted for a moment (EPERM, EACCES, EBUSY).
 */
function isBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'));
}

function releaseLock(lock: string, token: string): void {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if (readFileSync(lock, 'utf8') !== token) return; // taken over as stale: not ours to delete
      unlinkSync(lock);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || !isBusy(error)) return;
      sleepSync(10);
    }
  }
}

function lockIsStale(lock: string): boolean {
  let text: string;
  let age: number;
  try {
    text = readFileSync(lock, 'utf8');
    age = Date.now() - lstatSync(lock).mtimeMs;
  } catch {
    return false; // gone already: the next attempt creates it
  }
  if (age > VERSIONS_LIMITS.staleLockMs) return true;
  const parsed = parseJsonStrict(text);
  if (!parsed.ok || !isRecord(parsed.value) || typeof parsed.value['pid'] !== 'number') return age > 2000; // half-written, or garbage
  return !processAlive(parsed.value['pid']);
}

// --- References -------------------------------------------------------------------------------------------------

export type VersionRefs = Record<string, string[]>;

interface RefsFile {
  refs: VersionRefs;
  /** When each copy was last referenced or released (ISO), for the minimum age before collection. */
  used: Record<string, string>;
}

function refsPath(paths: HangarPaths): string {
  return path.join(versionsDirectory(paths), 'refs.json');
}

const damaged = (paths: HangarPaths, why: string) => new VersionInstallError(`${refsPath(paths)} is damaged (${why}); not collecting any version`);

/**
 * Reads refs.json strictly: anything that doesn't validate is damage, and an error, so nothing gets collected on
 * a guess. A missing file is `undefined`.
 */
function readRefsFile(paths: HangarPaths): RefsFile | undefined {
  let text: string;
  try {
    text = readFileSync(refsPath(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok || !isRecord(parsed.value)) throw damaged(paths, 'not a JSON object');
  const { schema, refs, used } = parsed.value;
  if (schema !== 1 || !isRecord(refs) || (used !== undefined && !isRecord(used))) throw damaged(paths, 'bad shape');
  const out: RefsFile = { refs: {}, used: {} };
  for (const [id, list] of Object.entries(refs)) {
    if (!isId(id) || !Array.isArray(list) || list.length > VERSIONS_LIMITS.maxRefsPerVersion) throw damaged(paths, `bad entry ${JSON.stringify(id).slice(0, 80)}`);
    for (const ref of list) {
      if (typeof ref !== 'string' || ref.length === 0 || ref.length > VERSIONS_LIMITS.maxRefLength) throw damaged(paths, `bad reference in ${id}`);
    }
    out.refs[id] = [...(list as string[])];
  }
  for (const [id, when] of Object.entries(used ?? {})) {
    if (!isId(id) || typeof when !== 'string' || Number.isNaN(Date.parse(when))) throw damaged(paths, `bad use time for ${JSON.stringify(id).slice(0, 80)}`);
    out.used[id] = when;
  }
  return out;
}

/** The references in refs.json (empty when there is none). Throws when it is damaged. */
export function readRefs(paths: HangarPaths): VersionRefs {
  return readRefsFile(paths)?.refs ?? {};
}

function writeRefs(paths: HangarPaths, file: RefsFile): void {
  ensurePrivateDir(versionsDirectory(paths));
  const refs: VersionRefs = {};
  for (const id of Object.keys(file.refs).sort()) if (file.refs[id]!.length > 0) refs[id] = [...new Set(file.refs[id])].sort();
  const used: Record<string, string> = {};
  for (const id of Object.keys(file.used).sort()) used[id] = file.used[id]!;
  writeAtomic(refsPath(paths), `${JSON.stringify({ schema: 1, refs, used }, null, 2)}\n`);
}

const checkRef = (ref: string) => {
  if (ref.length === 0 || ref.length > VERSIONS_LIMITS.maxRefLength) throw new VersionInstallError('bad version reference');
};

/** Records that `ref` (e.g. `host:v1`, `session:<id>`) uses copy `id`. */
export function addVersionRef(paths: HangarPaths, id: string, ref: string, now: () => Date = () => new Date()): void {
  checkRef(ref);
  if (!isId(id)) throw new VersionInstallError(`bad version id "${id}"`);
  withVersionsLock(paths, () => {
    const file = readRefsFile(paths) ?? { refs: {}, used: {} };
    const list = file.refs[id] ?? [];
    if (!list.includes(ref) && list.length >= VERSIONS_LIMITS.maxRefsPerVersion) throw new VersionInstallError(`too many references to ${id}`);
    file.refs[id] = list.includes(ref) ? list : [...list, ref];
    file.used[id] = now().toISOString();
    writeRefs(paths, file);
  });
}

/** Drops `ref` from every copy (a ref names one user, which uses one copy at a time). */
export function removeVersionRef(paths: HangarPaths, ref: string, now: () => Date = () => new Date()): void {
  checkRef(ref);
  withVersionsLock(paths, () => {
    const file = readRefsFile(paths);
    if (file === undefined) return;
    let changed = false;
    for (const id of Object.keys(file.refs)) {
      const kept = file.refs[id]!.filter((r) => r !== ref);
      if (kept.length !== file.refs[id]!.length) {
        file.refs[id] = kept;
        file.used[id] = now().toISOString();
        changed = true;
      }
    }
    if (changed) writeRefs(paths, file);
  });
}

export interface CollectOptions {
  /** Copies never to delete: the one about to be used, and every copy a live host reports in `info`. */
  keep?: readonly string[];
  minAgeMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Deletes copies that nothing refers to, that aren't in `keep`, and that were neither installed nor used within
 * minAgeMs, plus leftover temporary directories older than an hour. Returns the ids it deleted.
 *
 * Deletes nothing when in doubt: refs.json damaged (throws), or missing while copies exist (a lost file, not an
 * empty list). A copy whose manifest can't be read is left alone (its age is unknown). Use `collectUnusedCopies`
 * in src/host/launch.ts, which adds the live hosts' copies to `keep`.
 */
export function collectVersions(paths: HangarPaths, options: CollectOptions = {}): string[] {
  const root = versionsDirectory(paths);
  if (!existsSync(root)) return [];
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const minAge = options.minAgeMs ?? VERSIONS_LIMITS.minAgeMs;
  const keep = new Set(options.keep ?? []);
  return withVersionsLock(paths, () => {
    // Leftovers of interrupted installs, old enough that no install is still writing them (installs hold the lock
    // too, so this is belt and braces).
    for (const name of readdirSync(root)) {
      const target = path.join(root, name);
      if ((name.startsWith('.tmp-') || name.startsWith('.broken-')) && now() - lstatSync(target).mtimeMs > 60 * 60 * 1000) {
        log(`removing leftover ${target}`);
        removeTree(target);
      }
    }
    const file = readRefsFile(paths);
    const copies = readdirSync(root).filter((name) => isId(name) && !isSymlink(path.join(root, name)));
    if (file === undefined && copies.length > 0) {
      log(`${refsPath(paths)} is missing but ${copies.length} cop${copies.length === 1 ? 'y exists' : 'ies exist'}; not collecting any version`);
      return [];
    }
    const removed: string[] = [];
    for (const name of copies) {
      const target = path.join(root, name);
      if (keep.has(name) || (file!.refs[name]?.length ?? 0) > 0) continue;
      const manifest = readManifest(paths, name);
      if (manifest === undefined) continue;
      const lastUse = Math.max(Date.parse(manifest.installedAt), Date.parse(file!.used[name] ?? '1970-01-01T00:00:00Z'));
      if (now() - lastUse < minAge) continue;
      log(`removing unused copy ${name} (last used ${new Date(lastUse).toISOString()})`);
      removeTree(target);
      try {
        unlinkSync(manifestPath(paths, name));
      } catch {
        // Already gone.
      }
      removed.push(name);
    }
    return removed;
  });
}
