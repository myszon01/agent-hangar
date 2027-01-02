import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PACK_LIMITS } from '../../src/protocol/packs.ts';
import { readPackFolder } from '../../src/packs/folder.ts';
import { PackRefusedError, readPackTarball } from '../../src/packs/tarball.ts';
import { fixturePack, packTarball, pax, tarball, writeFixture } from './fixture-packs.ts';

const refused = (fn: () => unknown, pattern: RegExp) => assert.throws(fn, (e: unknown) => e instanceof PackRefusedError && pattern.test(e.message));

describe('pack tarballs', () => {
  it('reads the files under package/, with the executable bit', () => {
    const files = readPackTarball(packTarball(fixturePack('crew-x', { scripts: true })));
    const byPath = new Map(files.map((f) => [f.rel, f]));
    assert.ok(byPath.has('bundle.json'));
    assert.ok(byPath.has('package.json'));
    assert.equal(byPath.get('skills/crew-x-skill/scripts/run.mjs')!.executable, true);
    assert.equal(byPath.get('AGENTS.md')!.executable, false);
    assert.equal(byPath.get('AGENTS.md')!.content.toString(), '# crew-x\n\nWork carefully.\n');
  });

  it('reads long names from the ustar prefix and from pax path records, and skips folders', () => {
    const long = `package/${'d/'.repeat(5)}${'n'.repeat(95)}.md`;
    const files = readPackTarball(tarball([{ name: 'package/skills/', type: '5' }, { name: long, content: 'a' }, pax({ path: 'package/from-pax.md' }), { name: 'ignored', content: 'b' }]));
    assert.deepEqual(files.map((f) => f.rel), [long.slice('package/'.length), 'from-pax.md']);
  });

  for (const [what, entry, pattern] of [
    ['a symbolic link', { name: 'package/link', type: '2', linkname: '/etc/passwd' }, /link/],
    ['a hard link', { name: 'package/link', type: '1', linkname: 'package/bundle.json' }, /link/],
    ['a device', { name: 'package/dev', type: '3' }, /other than files/],
    ['a FIFO', { name: 'package/fifo', type: '6' }, /other than files/],
    ['a path that climbs out', { name: 'package/../evil.md', content: 'x' }, /\.\./],
    ['an absolute path', { name: '/etc/evil', content: 'x' }, /package|absolute/],
    ['a path outside package/', { name: 'other/evil.md', content: 'x' }, /package/],
    ['a backslash', { name: 'package/a\\..\\b', content: 'x' }, /backslash/],
    ['a Windows drive', { name: 'package/C:/x', content: 'x' }, /absolute/],
    ['a bad checksum', { name: 'package/a.md', content: 'x', badChecksum: true }, /checksum/],
  ] as const) {
    it(`refuses ${what}`, () => refused(() => readPackTarball(tarball([entry])), pattern));
  }

  it('refuses a pax link or a pax path that climbs out', () => {
    refused(() => readPackTarball(tarball([pax({ linkpath: '/etc/passwd' }), { name: 'package/a', content: 'x' }])), /link/);
    refused(() => readPackTarball(tarball([pax({ path: 'package/../../x' }), { name: 'package/a', content: 'x' }])), /\.\./);
  });

  it('refuses the same path twice, also differing only in case, and a file that is also a folder', () => {
    refused(() => readPackTarball(tarball([{ name: 'package/a.md', content: 'x' }, { name: 'package/a.md', content: 'y' }])), /twice/);
    refused(() => readPackTarball(tarball([{ name: 'package/A.md', content: 'x' }, { name: 'package/a.md', content: 'y' }])), /twice/);
    refused(() => readPackTarball(tarball([{ name: 'package/a', content: 'x' }, { name: 'package/a/b', content: 'y' }])), /folder/);
  });

  it('caps the file count, a file\'s size, and the tarball', () => {
    const many = Array.from({ length: PACK_LIMITS.maxFiles + 1 }, (_, i) => ({ name: `package/f${i}.md`, content: 'x' }));
    refused(() => readPackTarball(tarball(many)), /files/);
    refused(() => readPackTarball(tarball([{ name: 'package/big.md', content: Buffer.alloc(PACK_LIMITS.maxFileBytes + 1) }])), /large|over/);
    refused(() => readPackTarball(Buffer.alloc(PACK_LIMITS.maxTarballBytes + 1)), /over/);
    refused(() => readPackTarball(Buffer.from('not gzip')), /gzip/);
  });

  it('names the file cap, not the unpacked size, for a tarball of 50,000 files', () => {
    const entries = Array.from({ length: 50_000 }, (_, i) => ({ name: `package/f/${i}.md`, content: '' }));
    const tgz = tarball(entries);
    assert.ok(tgz.length <= PACK_LIMITS.maxTarballBytes, `packed ${tgz.length} bytes`);
    refused(() => readPackTarball(tgz), new RegExp(`more than ${PACK_LIMITS.maxFiles} files`));
  });
});

describe('pack folders (development)', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hangar-pack-folder-'));
  after(() => rmSync(root, { recursive: true, force: true }));

  it('reads a folder in path order, skipping .git and node_modules', () => {
    const dir = writeFixture(path.join(root, 'crew-a'), fixturePack('crew-a', { extra: { '.git/HEAD': 'x', 'node_modules/x/index.js': 'x' } }));
    const rels = readPackFolder(dir).map((f) => f.rel);
    assert.deepEqual(rels, [...rels].sort());
    assert.ok(rels.includes('bundle.json'));
    assert.ok(!rels.some((r) => r.startsWith('.git/') || r.startsWith('node_modules/')));
  });

  it('refuses a symbolic link inside the folder', (t) => {
    const dir = writeFixture(path.join(root, 'crew-b'), fixturePack('crew-b'));
    writeFileSync(path.join(root, 'outside.md'), 'secret');
    try {
      symlinkSync(path.join(root, 'outside.md'), path.join(dir, 'skills', 'link.md'));
    } catch {
      t.skip('this system does not let this user make symbolic links');
      return;
    }
    refused(() => readPackFolder(dir), /link/);
  });

  it('refuses a folder that is itself a link, or not a folder', (t) => {
    writeFixture(path.join(root, 'crew-c'), fixturePack('crew-c'));
    refused(() => readPackFolder(path.join(root, 'outside-missing')), /folder|read/);
    mkdirSync(path.join(root, 'links'), { recursive: true });
    try {
      symlinkSync(path.join(root, 'crew-c'), path.join(root, 'links', 'crew-c'), 'dir');
    } catch {
      t.skip('this system does not let this user make symbolic links');
      return;
    }
    refused(() => readPackFolder(path.join(root, 'links', 'crew-c')), /link|folder/);
  });

  it('refuses a FIFO without waiting on it', { skip: process.platform === 'win32' }, () => {
    const dir = writeFixture(path.join(root, 'fifo', 'crew-f'), fixturePack('crew-f'));
    execFileSync('mkfifo', [path.join(dir, 'pipe.md')]);
    refused(() => readPackFolder(dir), /other than files and folders \(pipe\.md\)/);
  });

  it('refuses a hard link, as a tarball does (NTFS hard links too)', () => {
    const dir = writeFixture(path.join(root, 'hard', 'crew-h'), fixturePack('crew-h'));
    const outside = path.join(root, 'hard', 'outside.md');
    writeFileSync(outside, 'outside');
    linkSync(outside, path.join(dir, 'notes.md'));
    refused(() => readPackFolder(dir), /hard link \(notes\.md\)/);
  });
});
