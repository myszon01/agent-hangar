import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { UnsafeDirectoryError, ensurePrivateDir, existingHostEndpoint, hostEndpoint } from '../../src/platform/ipc.ts';
import { existsSync } from 'node:fs';
import { HOST_SECRET_BYTES, SecretFileError, loadOrCreateHostSecret } from '../../src/platform/secret.ts';

const root = mkdtempSync(path.join(tmpdir(), 'ah-ipc-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const unix = process.platform !== 'win32';
const pathsUnder = (dir: string) => ({ state: path.join(dir, 'state'), runtime: path.join(dir, 'run'), config: path.join(dir, 'config') });

describe('ensurePrivateDir', { skip: !unix }, () => {
  it('creates a 0700 directory and tightens one with a loose mode', () => {
    const dir = path.join(root, 'private');
    ensurePrivateDir(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    chmodSync(dir, 0o755);
    ensurePrivateDir(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });

  it('refuses a symlink and a file', () => {
    const target = path.join(root, 'target');
    mkdirSync(target);
    const link = path.join(root, 'link');
    symlinkSync(target, link);
    assert.throws(() => ensurePrivateDir(link), UnsafeDirectoryError);
    const file = path.join(root, 'file');
    writeFileSync(file, '');
    assert.throws(() => ensurePrivateDir(file));
  });
});

describe('hostEndpoint', () => {
  it('uses host-v1.sock in the runtime directory when the path is short enough', { skip: !unix }, () => {
    const base = mkdtempSync('/tmp/ah-');
    try {
      assert.equal(hostEndpoint(pathsUnder(base)), path.join(base, 'run', 'host-v1.sock'));
      assert.equal(hostEndpoint(pathsUnder(base), 2), path.join(base, 'run', 'host-v2.sock'));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('falls back to a recorded short directory for a long runtime path, and replaces it if it is not ours', { skip: !unix }, () => {
    const deep = path.join(root, 'x'.repeat(60), 'y'.repeat(60));
    const paths = pathsUnder(deep);
    const first = hostEndpoint(paths);
    assert.ok(Buffer.byteLength(first) <= 104, first);
    assert.equal(readFileSync(path.join(paths.state, 'run-dir'), 'utf8').trim(), path.dirname(first));
    assert.equal(hostEndpoint(paths), first, 'reused while it is safe');
    chmodSync(path.dirname(first), 0o777);
    // A loose mode is tightened (we own it); a symlink in its place is refused and replaced.
    assert.equal(hostEndpoint(paths), first);
    rmSync(path.dirname(first), { recursive: true });
    symlinkSync(root, path.dirname(first));
    const second = hostEndpoint(paths);
    assert.notEqual(second, first);
    rmSync(path.dirname(first));
    rmSync(path.dirname(second), { recursive: true });
  });

  it('names a Windows pipe with a persisted random part', () => {
    const paths = pathsUnder(path.join(root, 'win'));
    const pipe = hostEndpoint(paths, 1, 'win32');
    assert.match(pipe, /^\\\\\.\\pipe\\agent-hangar-[0-9a-f]{32}-host-v1$/);
    assert.equal(hostEndpoint(paths, 1, 'win32'), pipe);
    assert.equal(hostEndpoint(paths, 2, 'win32'), pipe.replace(/v1$/, 'v2'));
  });

  it('existingHostEndpoint names the same endpoint, and creates nothing when there is none yet', () => {
    const win = pathsUnder(path.join(root, 'win-existing'));
    assert.equal(existingHostEndpoint(win, 1, 'win32'), undefined);
    assert.equal(existsSync(win.state), false, 'nothing created');
    assert.equal(existingHostEndpoint(win, 1, 'win32'), undefined);
    assert.equal(existingHostEndpoint(win, 1, 'win32') ?? hostEndpoint(win, 1, 'win32'), hostEndpoint(win, 1, 'win32'));
    assert.equal(existingHostEndpoint(win, 1, 'win32'), hostEndpoint(win, 1, 'win32'));
    if (!unix) return;
    const deep = pathsUnder(path.join(root, 'z'.repeat(60), 'w'.repeat(60)));
    assert.equal(existingHostEndpoint(deep), undefined, 'a long runtime path with no recorded folder yet');
    assert.equal(existsSync(deep.state), false);
    const made = hostEndpoint(deep);
    assert.equal(existingHostEndpoint(deep), made);
    rmSync(path.dirname(made), { recursive: true });
    const short = pathsUnder(mkdtempSync('/tmp/ah-'));
    assert.equal(existingHostEndpoint(short), path.join(short.runtime, 'host-v1.sock'));
    assert.equal(existsSync(short.runtime), false, 'the runtime folder is not made');
  });
});

describe('loadOrCreateHostSecret', () => {
  it('creates a 32-byte secret once and reads it back', () => {
    const paths = pathsUnder(path.join(root, 'secret'));
    const a = loadOrCreateHostSecret(paths);
    assert.equal(a.length, HOST_SECRET_BYTES);
    assert.deepEqual(loadOrCreateHostSecret(paths), a);
    if (unix) assert.equal(statSync(path.join(paths.state, 'tokens', 'host')).mode & 0o777, 0o600);
  });

  it('refuses a secret others can read, and one of the wrong size', { skip: !unix }, () => {
    const paths = pathsUnder(path.join(root, 'secret2'));
    loadOrCreateHostSecret(paths);
    const file = path.join(paths.state, 'tokens', 'host');
    chmodSync(file, 0o644);
    assert.throws(() => loadOrCreateHostSecret(paths), SecretFileError);
    chmodSync(file, 0o600);
    writeFileSync(file, 'short');
    assert.throws(() => loadOrCreateHostSecret(paths), SecretFileError);
  });
});
