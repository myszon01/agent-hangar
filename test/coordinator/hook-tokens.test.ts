import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { HookTokens } from '../../src/coordinator/auth.ts';

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const S1 = 's_01JH0000000000000000000001';
const S2 = 's_01JH0000000000000000000002';

describe('HookTokens', () => {
  it('checks a token against its own session only, keeps only hashes, and survives a restart', async () => {
    const file = path.join(temp('ah-hooks-'), 'tokens', 'hooks.json');
    const tokens = new HookTokens(file);
    const t1 = tokens.issue(S1);
    const t2 = tokens.issue(S2);
    assert.match(t1, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(tokens.check(S1, t1), true);
    assert.equal(tokens.check(S1, t2), false, "another session's token");
    assert.equal(tokens.check('s_01JH0000000000000000000003', t1), false, 'an unknown session');
    await tokens.flush();
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(t1) && !text.includes(t2), 'no token on disk, only its hash');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

    const again = new HookTokens(file);
    again.load();
    assert.equal(again.check(S1, t1), true, 'an agent still running after a restart keeps reporting');
    const t1b = again.issue(S1);
    assert.equal(again.check(S1, t1), false, 'a new spawn replaces the previous token');
    assert.equal(again.check(S1, t1b), true);
    again.revoke(S1);
    assert.equal(again.check(S1, t1b), false);
  });
});
