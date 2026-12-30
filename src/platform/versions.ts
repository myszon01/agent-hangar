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
 *   nobody refers to, so an upgrade never pulls code out from under a live session.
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
  rmSync,
  statSync,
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

/**
 * The content hash of a copy: SHA-256 over every file's relative path, size and bytes, in path order. The marker
 * `package.json` the copy gets is part of the list like any other file.
 */
export function hashCopy(files: readonly { relative: string; bytes: Uint8Array }[]): string {
  const hash = createHash('sha256');
  hash.update('agent-hangar.copy.v1\0');
  for (const file of [...files].sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))) {
    hash.update(`${file.relative}\0${file.bytes.byteLength}\0`);
    hash.update(file.bytes);
  }
  return hash.digest('hex');
}

/** Makes the copy's `.js` files load as ES modules without the package's own package.json. */
const MARKER = { relative: 'package.json', bytes: new TextEncoder().encode('{"type":"module","private":true}\n') };

function readCopy(dir: string): { relative: string; bytes: Uint8Array }[] {
  const files: CopyFile[] = [];
  walk(dir, '', () => true, files);
  if (files.length > VERSIONS_LIMITS.maxFiles) throw new VersionInstallError(`${dir} has too many files`);
  return files.map((f) => ({ relative: f.relative, bytes: readFileSync(f.source) }));
}

function setReadOnly(dir: string, readOnly: boolean): void {
  for (const name of readdirSync(dir)) {
    const target = path.join(dir, name);
    const stat = lstatSync(target);
    if (stat.isDirectory()) setReadOnly(target, readOnly);
    else if (stat.isFile()) chmodSync(target, readOnly ? stat.mode & 0o555 : (stat.mode | 0o200) & 0o777);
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
    if (typeof m['files'] !== 'number' || typeof m['installedAt'] !== 'string') return undefined;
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
  if (manifest === undefined || !existsSync(dir)) return undefined;
  try {
    return hashCopy(readCopy(dir)) === manifest.hash ? installed(paths, id, manifest.hash) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Installs (or finds) the copy of these files for `version`. Idempotent: an existing copy with the same id that
 * verifies is used as is; one that doesn't verify is moved aside and replaced.
 */
export function installVersion(paths: HangarPaths, version: string, files: readonly CopyFile[], now: () => Date = () => new Date()): InstalledVersion {
  if (!/^[0-9A-Za-z.+_-]{1,64}$/.test(version)) throw new VersionInstallError(`unusable version "${version}"`);
  if (files.length + 1 > VERSIONS_LIMITS.maxFiles) throw new VersionInstallError('too many files to copy');
  const sources = files.map((f) => ({ relative: f.relative, bytes: readFileSync(f.source) }));
  const hash = hashCopy([...sources, MARKER]);
  const id = `${version}-${hash.slice(0, 16)}`;
  const root = versionsDirectory(paths);
  ensurePrivateDir(paths.state);
  ensurePrivateDir(root);

  const existing = verifyVersion(paths, id);
  if (existing !== undefined) return existing;

  const temp = path.join(root, `.tmp-${randomBytes(6).toString('hex')}`);
  try {
    for (const file of [...sources, MARKER]) {
      if (file.relative.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new VersionInstallError(`bad path in copy: ${file.relative}`);
      }
      const target = path.join(temp, ...file.relative.split('/'));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.bytes, { flag: 'wx' });
    }
    // Executables keep their mode (the PTY module's spawn-helper on macOS).
    for (const file of files) {
      const mode = statSync(file.source).mode;
      if ((mode & 0o111) !== 0) chmodSync(path.join(temp, ...file.relative.split('/')), mode & 0o777);
    }
    if (hashCopy(readCopy(temp)) !== hash) throw new VersionInstallError('the copy does not match its source (it changed while copying?)');
    setReadOnly(temp, true);

    const dir = path.join(root, id);
    if (existsSync(dir)) {
      // A copy with this id that doesn't verify (damaged, or a crash between rename and manifest): set it aside.
      const aside = path.join(root, `.broken-${id}-${randomBytes(4).toString('hex')}`);
      renameSync(dir, aside);
      removeTree(aside);
    }
    renameSync(temp, dir);
    const manifest: VersionManifest = { id, version, hash, files: sources.length + 1, installedAt: now().toISOString() };
    writeAtomic(manifestPath(paths, id), `${JSON.stringify(manifest, null, 2)}\n`);
    return installed(paths, id, hash);
  } catch (error) {
    removeTree(temp);
    throw error;
  }
}

function removeTree(dir: string): void {
  if (!existsSync(dir)) return;
  try {
    setReadOnly(dir, false);
  } catch {
    // Best effort; rmSync reports what it can't remove.
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

function writeAtomic(file: string, text: string): void {
  const temp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
  writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}

// --- References -------------------------------------------------------------------------------------------------

export type VersionRefs = Record<string, string[]>;

function refsPath(paths: HangarPaths): string {
  return path.join(versionsDirectory(paths), 'refs.json');
}

/** Reads refs.json. A missing file is empty; a damaged one is an error, so nothing gets collected by mistake. */
export function readRefs(paths: HangarPaths): VersionRefs {
  let text: string;
  try {
    text = readFileSync(refsPath(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok || !isRecord(parsed.value) || parsed.value['schema'] !== 1 || !isRecord(parsed.value['refs'])) {
    throw new VersionInstallError(`${refsPath(paths)} is damaged; not collecting any version`);
  }
  const refs: VersionRefs = {};
  for (const [id, list] of Object.entries(parsed.value['refs'])) {
    if (!isId(id) || !Array.isArray(list)) throw new VersionInstallError(`${refsPath(paths)} is damaged; not collecting any version`);
    refs[id] = list.filter((r): r is string => typeof r === 'string' && r.length > 0 && r.length <= VERSIONS_LIMITS.maxRefLength);
  }
  return refs;
}

function writeRefs(paths: HangarPaths, refs: VersionRefs): void {
  ensurePrivateDir(versionsDirectory(paths));
  const clean: VersionRefs = {};
  for (const id of Object.keys(refs).sort()) if (refs[id]!.length > 0) clean[id] = [...new Set(refs[id])].sort();
  writeAtomic(refsPath(paths), `${JSON.stringify({ schema: 1, refs: clean }, null, 2)}\n`);
}

const checkRef = (ref: string) => {
  if (ref.length === 0 || ref.length > VERSIONS_LIMITS.maxRefLength) throw new VersionInstallError('bad version reference');
};

/** Records that `ref` (e.g. `host:v1`, `session:<id>`) uses copy `id`. */
export function addVersionRef(paths: HangarPaths, id: string, ref: string): void {
  checkRef(ref);
  if (!isId(id)) throw new VersionInstallError(`bad version id "${id}"`);
  const refs = readRefs(paths);
  const list = refs[id] ?? [];
  if (!list.includes(ref)) {
    if (list.length >= VERSIONS_LIMITS.maxRefsPerVersion) throw new VersionInstallError(`too many references to ${id}`);
    refs[id] = [...list, ref];
    writeRefs(paths, refs);
  }
}

/** Drops `ref` from every copy (a ref names one user, which uses one copy at a time). */
export function removeVersionRef(paths: HangarPaths, ref: string): void {
  checkRef(ref);
  const refs = readRefs(paths);
  let changed = false;
  for (const id of Object.keys(refs)) {
    const kept = refs[id]!.filter((r) => r !== ref);
    if (kept.length !== refs[id]!.length) {
      refs[id] = kept;
      changed = true;
    }
  }
  if (changed) writeRefs(paths, refs);
}

/**
 * Deletes copies that nothing refers to, except `keep` (the copy this coordinator is about to use), and leftover
 * temporary directories. Returns the ids it deleted. A damaged refs.json deletes nothing.
 */
export function collectVersions(paths: HangarPaths, keep: readonly string[] = []): string[] {
  const root = versionsDirectory(paths);
  if (!existsSync(root)) return [];
  const refs = readRefs(paths);
  const removed: string[] = [];
  for (const name of readdirSync(root)) {
    const target = path.join(root, name);
    if (name.startsWith('.tmp-') || name.startsWith('.broken-')) {
      // Only ones old enough that no install is still writing them.
      if (Date.now() - lstatSync(target).mtimeMs > 60 * 60 * 1000) removeTree(target);
      continue;
    }
    if (!isId(name) || !lstatSync(target).isDirectory()) continue;
    if (keep.includes(name) || (refs[name]?.length ?? 0) > 0) continue;
    removeTree(target);
    rmSync(manifestPath(paths, name), { force: true });
    removed.push(name);
  }
  return removed;
}
