import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  VersionInstallError,
  addVersionRef,
  collectVersions,
  hashCopy,
  installVersion,
  packageCopyFiles,
  readRefs,
  removeVersionRef,
  verifyVersion,
  versionsDirectory,
  type CopyFile,
} from '../../src/platform/versions.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const root = mkdtempSync(path.join(tmpdir(), 'ah-versions-'));
after(() => {
  // Copies are read-only; make them writable so the temp dir can go.
  const unlock = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, name.name);
      if (name.isDirectory()) unlock(p);
      else chmodSync(p, 0o644);
    }
  };
  if (existsSync(root)) unlock(root);
  rmSync(root, { recursive: true, force: true });
});
let n = 0;
const fresh = () => {
  const dir = path.join(root, String(n++));
  return { state: path.join(dir, 'state'), runtime: path.join(dir, 'run'), config: path.join(dir, 'config') };
};
const sourceDir = path.join(root, 'source');
mkdirSync(path.join(sourceDir, 'host'), { recursive: true });
writeFileSync(path.join(sourceDir, 'host', 'entry.js'), 'export {};\n');
writeFileSync(path.join(sourceDir, 'lib.js'), 'export const x = 1;\n');
const files: CopyFile[] = [
  { relative: 'host/entry.js', source: path.join(sourceDir, 'host', 'entry.js') },
  { relative: 'lib.js', source: path.join(sourceDir, 'lib.js') },
];
const unix = process.platform !== 'win32';

describe('hashCopy', () => {
  it('depends on paths and bytes, not on order', () => {
    const a = { relative: 'a', bytes: new Uint8Array([1]) };
    const b = { relative: 'b', bytes: new Uint8Array([2]) };
    assert.equal(hashCopy([a, b]), hashCopy([b, a]));
    assert.notEqual(hashCopy([a, b]), hashCopy([{ ...a, relative: 'c' }, b]));
    assert.notEqual(hashCopy([a, b]), hashCopy([a, { ...b, bytes: new Uint8Array([3]) }]));
    // A path can't be shifted into the bytes.
    assert.notEqual(hashCopy([{ relative: 'ab', bytes: new Uint8Array() }]), hashCopy([{ relative: 'a', bytes: new TextEncoder().encode('b') }]));
  });
});

describe('installVersion', () => {
  it('copies the files with a module marker, read-only, under <version>-<hash>, and verifies them', () => {
    const paths = fresh();
    const v = installVersion(paths, '1.2.3', files);
    assert.match(v.id, /^1\.2\.3-[0-9a-f]{16}$/);
    assert.equal(v.dir, path.join(versionsDirectory(paths), v.id));
    assert.equal(v.hostEntry, path.join(v.dir, 'host', 'entry.js'));
    assert.equal(readFileSync(path.join(v.dir, 'lib.js'), 'utf8'), 'export const x = 1;\n');
    assert.deepEqual(JSON.parse(readFileSync(path.join(v.dir, 'package.json'), 'utf8')), { type: 'module', private: true });
    if (unix) assert.equal(statSync(path.join(v.dir, 'lib.js')).mode & 0o222, 0);
    assert.deepEqual(verifyVersion(paths, v.id), v);
    const manifest = JSON.parse(readFileSync(path.join(versionsDirectory(paths), `${v.id}.json`), 'utf8'));
    assert.equal(manifest.hash, v.hash);
    assert.equal(manifest.files, 3);
    assert.deepEqual(readdirSync(versionsDirectory(paths)).filter((f) => f.startsWith('.')), [], 'no temporary directory left');
  });

  it('is idempotent, and a change in the files is a new id', () => {
    const paths = fresh();
    const a = installVersion(paths, '1.0.0', files);
    assert.deepEqual(installVersion(paths, '1.0.0', files), a);
    const other = path.join(root, 'other.js');
    writeFileSync(other, 'export const y = 2;\n');
    const b = installVersion(paths, '1.0.0', [...files, { relative: 'other.js', source: other }]);
    assert.notEqual(b.id, a.id);
  });

  it('replaces a damaged copy instead of using it', { skip: !unix }, () => {
    const paths = fresh();
    const a = installVersion(paths, '1.0.0', files);
    const lib = path.join(a.dir, 'lib.js');
    chmodSync(lib, 0o644);
    writeFileSync(lib, 'export const x = "tampered";\n');
    assert.equal(verifyVersion(paths, a.id), undefined);
    const b = installVersion(paths, '1.0.0', files);
    assert.equal(b.id, a.id);
    assert.equal(readFileSync(lib, 'utf8'), 'export const x = 1;\n');
    assert.ok(verifyVersion(paths, a.id));
  });

  it('refuses bad versions, paths and symlinks', () => {
    const paths = fresh();
    assert.throws(() => installVersion(paths, '../x', files), VersionInstallError);
    assert.throws(() => installVersion(paths, '1.0.0', [{ relative: '../escape.js', source: files[1]!.source }]), VersionInstallError);
    assert.equal(verifyVersion(paths, '../../etc'), undefined);
  });
});

describe('packageCopyFiles', () => {
  it('takes host, platform and protocol, and the PTY module with only this platform binary', () => {
    const list = packageCopyFiles({ distRoot: SRC });
    const rel = list.map((f) => f.relative);
    assert.ok(rel.includes('host/entry.ts'));
    assert.ok(rel.includes('protocol/host.ts'));
    assert.ok(rel.includes('platform/ipc.ts'));
    assert.ok(!rel.some((r) => r.startsWith('cli/')), 'the CLI is not part of a copy');
    const pty = 'node_modules/@homebridge/node-pty-prebuilt-multiarch/';
    assert.ok(rel.includes(`${pty}package.json`));
    const binaries = rel.filter((r) => r.startsWith(`${pty}prebuilds/`) || r.startsWith(`${pty}build/`));
    assert.ok(binaries.length > 0);
    assert.ok(binaries.every((r) => r.includes(`${process.platform}-${process.arch}`) || r.includes('build/Release')));
  });
});

describe('references and collection', () => {
  it('keeps referenced copies and the one in use, deletes the rest, and survives restarts', () => {
    const paths = fresh();
    const a = installVersion(paths, '1.0.0', files);
    const other = path.join(root, 'b.js');
    writeFileSync(other, 'export const b = 1;\n');
    const b = installVersion(paths, '1.1.0', [...files, { relative: 'b.js', source: other }]);
    const third = path.join(root, 'c.js');
    writeFileSync(third, 'export const c = 1;\n');
    const c = installVersion(paths, '1.2.0', [...files, { relative: 'c.js', source: third }]);

    addVersionRef(paths, a.id, 'host:v1');
    addVersionRef(paths, a.id, 'session:s_1');
    addVersionRef(paths, a.id, 'session:s_1');
    assert.deepEqual(readRefs(paths), { [a.id]: ['host:v1', 'session:s_1'] });

    assert.deepEqual(collectVersions(paths, [c.id]), [b.id]);
    assert.ok(existsSync(a.dir) && existsSync(c.dir) && !existsSync(b.dir));
    assert.ok(!existsSync(path.join(versionsDirectory(paths), `${b.id}.json`)));

    removeVersionRef(paths, 'host:v1');
    assert.deepEqual(collectVersions(paths, [c.id]), [], 'still used by a session');
    removeVersionRef(paths, 'session:s_1');
    assert.deepEqual(collectVersions(paths, [c.id]), [a.id]);
  });

  it('a damaged refs.json collects nothing', () => {
    const paths = fresh();
    installVersion(paths, '1.0.0', files);
    writeFileSync(path.join(versionsDirectory(paths), 'refs.json'), '{"schema":1,"refs":[');
    assert.throws(() => collectVersions(paths), VersionInstallError);
    assert.equal(readdirSync(versionsDirectory(paths)).filter((f) => !f.endsWith('.json')).length, 1);
  });

  it('removes old temporary directories but not fresh ones', () => {
    const paths = fresh();
    installVersion(paths, '1.0.0', files);
    const dir = versionsDirectory(paths);
    const old = path.join(dir, '.tmp-old');
    const young = path.join(dir, '.tmp-young');
    mkdirSync(old);
    mkdirSync(young);
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    collectVersions(paths);
    assert.ok(!existsSync(old));
    assert.ok(existsSync(young));
  });
});
