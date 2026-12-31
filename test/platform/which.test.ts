import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { resolveExecutable } from '../../src/platform/which.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'ah-which-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('resolveExecutable', () => {
  it('finds an executable on absolute PATH entries only, in order', { skip: process.platform === 'win32' }, () => {
    const tool = path.join(dir, 'tool');
    writeFileSync(tool, '#!/bin/sh\n');
    chmodSync(tool, 0o755);
    writeFileSync(path.join(dir, 'plain'), '');
    assert.equal(resolveExecutable('tool', { PATH: `relative:${dir}` }, 'linux'), tool);
    assert.equal(resolveExecutable('tool', { PATH: 'relative::.' }, 'linux'), undefined, 'relative and empty entries are skipped');
    assert.equal(resolveExecutable('plain', { PATH: dir }, 'linux'), undefined, 'not executable');
    assert.equal(resolveExecutable('../tool', { PATH: dir }, 'linux'), undefined, 'no paths');
    assert.equal(resolveExecutable('', { PATH: dir }, 'linux'), undefined);
  });

  it('uses PATHEXT on Windows', () => {
    const shim = path.join(dir, 'agent.CMD');
    writeFileSync(shim, '@echo off\n');
    const found = resolveExecutable('agent', { Path: dir, PATHEXT: '.EXE;.CMD' }, 'win32');
    if (process.platform === 'win32') assert.equal(found?.toLowerCase(), shim.toLowerCase());
    else assert.equal(found, undefined, 'a POSIX path is not an absolute win32 PATH entry');
  });
});
