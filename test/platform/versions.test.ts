import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { lstatSync, lutimesSync, symlinkSync } from 'node:fs';
import {
  VERSIONS_LIMITS,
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
    chmodSync(dir, 0o755);
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, name.name);
      if (name.isDirectory()) unlock(p);
      else if (name.isFile()) chmodSync(p, 0o644);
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

    assert.deepEqual(collectVersions(paths, { keep: [c.id], minAgeMs: 0 }), [b.id]);
    assert.ok(existsSync(a.dir) && existsSync(c.dir) && !existsSync(b.dir));
    assert.ok(!existsSync(path.join(versionsDirectory(paths), `${b.id}.json`)));

    removeVersionRef(paths, 'host:v1');
    assert.deepEqual(collectVersions(paths, { keep: [c.id], minAgeMs: 0 }), [], 'still used by a session');
    removeVersionRef(paths, 'session:s_1');
    assert.deepEqual(collectVersions(paths, { keep: [c.id], minAgeMs: 0 }), [a.id]);
  });

  it('a damaged refs.json collects nothing', () => {
    const paths = fresh();
    installVersion(paths, '1.0.0', files);
    writeFileSync(path.join(versionsDirectory(paths), 'refs.json'), '{"schema":1,"refs":[');
    assert.throws(() => collectVersions(paths), VersionInstallError);
    assert.equal(readdirSync(versionsDirectory(paths)).filter((f) => !f.endsWith('.json')).length, 1);
  });

  const withCopies = () => {
    const paths = fresh();
    const a = installVersion(paths, '1.0.0', files);
    const other = path.join(root, `extra-${n}.js`);
    writeFileSync(other, `export const e = ${n};\n`);
    const b = installVersion(paths, '1.1.0', [...files, { relative: 'extra.js', source: other }]);
    return { paths, a, b, refs: path.join(versionsDirectory(paths), 'refs.json') };
  };

  for (const [what, text] of [
    ['an entry that is not a string', '{"schema":1,"refs":{"ID":[42,null]}}'],
    ['an empty reference', '{"schema":1,"refs":{"ID":[""]}}'],
    ['a list that is not an array', '{"schema":1,"refs":{"ID":"host:v1"}}'],
    ['a bad version id', '{"schema":1,"refs":{"../x":["host:v1"]}}'],
    ['a wrong schema', '{"schema":2,"refs":{}}'],
    ['no schema', '{"refs":{}}'],
    ['a bad use time', '{"schema":1,"refs":{},"used":{"ID":"yesterday"}}'],
    ['an array', '[]'],
    ['truncated JSON', '{"schema":1,"refs":{'],
  ] as const) {
    it(`refs.json with ${what} is damage: nothing is collected`, () => {
      const { paths, a, b, refs } = withCopies();
      writeFileSync(refs, text.replaceAll('ID', a.id));
      assert.throws(() => collectVersions(paths, { minAgeMs: 0 }), VersionInstallError);
      assert.throws(() => addVersionRef(paths, b.id, 'host:v1'), VersionInstallError, 'and is not overwritten by a write either');
      assert.ok(existsSync(a.dir) && existsSync(b.dir));
    });
  }

  it('a missing refs.json while copies exist collects nothing', () => {
    const { paths, a, b } = withCopies();
    const lines: string[] = [];
    assert.deepEqual(collectVersions(paths, { minAgeMs: 0, log: (l) => lines.push(l) }), []);
    assert.ok(existsSync(a.dir) && existsSync(b.dir));
    assert.match(lines.join('\n'), /missing/);
  });

  it('never deletes a kept copy (the live host reports it) or a young one, and logs every deletion', () => {
    const { paths, a, b } = withCopies();
    addVersionRef(paths, b.id, 'host:v1');
    removeVersionRef(paths, 'host:v1');
    assert.deepEqual(collectVersions(paths), [], 'both were installed or used just now');
    const later = Date.now() + VERSIONS_LIMITS.minAgeMs + 60_000;
    const lines: string[] = [];
    assert.deepEqual(collectVersions(paths, { keep: [a.id], now: () => later, log: (l) => lines.push(l) }), [b.id]);
    assert.ok(existsSync(a.dir) && !existsSync(b.dir));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, new RegExp(`removing unused copy ${b.id}`));
  });

  it('concurrent writers keep every reference (refs.lock)', { timeout: 60_000 }, () => {
    const { paths, a } = withCopies();
    const script = `
      import { addVersionRef } from ${JSON.stringify(new URL('../../src/platform/versions.ts', import.meta.url).href)};
      const [state, id, tag] = process.argv.slice(1);
      const paths = { state, runtime: state, config: state };
      for (let i = 0; i < 150; i++) addVersionRef(paths, id, tag + ':' + i);
    `;
    const writers = ['x', 'y', 'z'].map((tag) =>
      import('node:child_process').then(({ spawn }) =>
        new Promise<number | null>((resolve) => spawn(process.execPath, ['--input-type=module', '-e', script, paths.state, a.id, tag], { stdio: 'inherit' }).on('exit', resolve)),
      ),
    );
    return Promise.all(writers).then((codes) => {
      assert.deepEqual(codes, [0, 0, 0]);
      assert.equal(readRefs(paths)[a.id]!.length, 450);
      assert.ok(!existsSync(path.join(versionsDirectory(paths), 'refs.lock')));
    });
  });

  it('a lock left by a dead process is taken over', () => {
    const { paths, a } = withCopies();
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    writeFileSync(path.join(versionsDirectory(paths), 'refs.lock'), JSON.stringify({ pid: Number(dead), startedAt: 0, nonce: 'x' }));
    addVersionRef(paths, a.id, 'host:v1');
    assert.deepEqual(readRefs(paths)[a.id], ['host:v1']);
  });

  it('removal never follows a planted symlink', { skip: !unix }, () => {
    const { paths } = withCopies();
    const dir = versionsDirectory(paths);
    const outside = path.join(root, `outside-${n}`);
    mkdirSync(outside);
    const precious = path.join(outside, 'precious.txt');
    writeFileSync(precious, 'keep me');
    chmodSync(precious, 0o444);
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    // A leftover that is itself a symlink to an outside directory, and one that contains such links.
    symlinkSync(outside, path.join(dir, '.tmp-link'));
    const broken = path.join(dir, '.broken-x');
    mkdirSync(broken);
    symlinkSync(outside, path.join(broken, 'dir-link'));
    symlinkSync(precious, path.join(broken, 'file-link'));
    utimesSync(broken, twoHoursAgo, twoHoursAgo);
    lutimesSync(path.join(dir, '.tmp-link'), twoHoursAgo, twoHoursAgo);
    addVersionRef(paths, 'unused-0000000000000000', 'x'); // so refs.json exists
    collectVersions(paths, { minAgeMs: 0 });
    assert.ok(!existsSync(path.join(dir, '.tmp-link')) && !existsSync(broken), 'the leftovers are gone');
    assert.equal(readFileSync(precious, 'utf8'), 'keep me');
    assert.equal(statSync(precious).mode & 0o777, 0o444, 'and the outside file kept its mode');
    assert.ok(lstatSync(outside).isDirectory());
  });

  it('copies are read-only, directories included, and a lost executable bit fails verification', { skip: !unix }, () => {
    const paths = fresh();
    const tool = path.join(root, `tool-${n}`);
    writeFileSync(tool, '#!/bin/sh\n');
    chmodSync(tool, 0o755);
    const copy = installVersion(paths, '1.0.0', [...files, { relative: 'bin/spawn-helper', source: tool }]);
    assert.equal(statSync(copy.dir).mode & 0o777, 0o555);
    assert.equal(statSync(path.join(copy.dir, 'host')).mode & 0o777, 0o555);
    const helper = path.join(copy.dir, 'bin', 'spawn-helper');
    assert.equal(statSync(helper).mode & 0o777, 0o555);
    assert.ok(verifyVersion(paths, copy.id));
    chmodSync(helper, 0o444);
    assert.equal(verifyVersion(paths, copy.id), undefined);
    assert.equal(installVersion(paths, '1.0.0', [...files, { relative: 'bin/spawn-helper', source: tool }]).id, copy.id, 'reinstalling repairs it');
    assert.equal(statSync(helper).mode & 0o777, 0o555);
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
