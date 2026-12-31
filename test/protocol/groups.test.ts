import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_GROUP_MODEL,
  bucketId,
  bucketKeyFor,
  bucketLabel,
  checkRevision,
  layoutGroups,
  replaceGroupModel,
  resolveMoveTarget,
  sanitizeGroupModel,
  type GroupModel,
} from '../../src/protocol/groups.ts';

const G1 = 'g_01JH0000000000000000000001';
const G2 = 'g_01JH0000000000000000000002';

describe('buckets', () => {
  it('keys a repository and its worktrees by the git common dir', () => {
    const main = bucketKeyFor({ cwd: '/src/app', gitCommonDir: '/src/app/.git' });
    const worktree = bucketKeyFor({ cwd: '/src/app-wt/feature', gitCommonDir: '/src/app/.git/' });
    assert.equal(main, worktree);
    assert.equal(main, 'git:/src/app/.git');
  });

  it('keys a directory outside a repository by its canonical cwd', () => {
    assert.equal(bucketKeyFor({ cwd: '/tmp/scratch/', gitCommonDir: null }), 'dir:/tmp/scratch');
    assert.equal(bucketKeyFor({ cwd: '/' }), 'dir:/');
  });

  it('folds case on Windows only', () => {
    assert.equal(bucketKeyFor({ cwd: 'C:\\Work\\App', platform: 'win32' }), 'dir:c:/work/app');
    assert.equal(bucketKeyFor({ cwd: 'C:\\Work\\App\\', platform: 'win32' }), bucketKeyFor({ cwd: 'c:/work/app', platform: 'win32' }));
    assert.notEqual(bucketKeyFor({ cwd: '/Src/App' }), bucketKeyFor({ cwd: '/src/app' }));
  });

  it('labels buckets by repository or folder name', () => {
    assert.equal(bucketLabel('git:/src/app/.git'), 'app');
    assert.equal(bucketLabel('git:/srv/repos/api.git'), 'api');
    assert.equal(bucketLabel('dir:/tmp/scratch'), 'scratch');
    assert.equal(bucketLabel('dir:/'), '/');
  });
});

describe('layoutGroups', () => {
  const model: GroupModel = { revision: 3, groups: [{ id: G2, name: 'Focus' }, { id: G1, name: 'Empty' }], collapsedBuckets: ['dir:/tmp/b'] };
  const sessions = [
    { id: 's_3', bucketKey: 'git:/src/zeta/.git', createdAt: '2026-12-30T10:00:03.000Z' },
    { id: 's_1', bucketKey: 'git:/src/alpha/.git', createdAt: '2026-12-30T10:00:01.000Z' },
    { id: 's_2', bucketKey: 'git:/src/alpha/.git', groupId: G2, createdAt: '2026-12-30T10:00:02.000Z' },
    { id: 's_0', bucketKey: 'git:/src/alpha/.git', createdAt: '2026-12-30T10:00:00.000Z' },
    { id: 's_4', bucketKey: 'dir:/tmp/b', groupId: 'g_01JH000000000000000000GONE', createdAt: '2026-12-30T10:00:04.000Z' },
  ];

  it('orders custom groups first, then buckets by label, sessions by creation', () => {
    const layout = layoutGroups(sessions, model);
    assert.deepEqual(
      layout.map((g) => [g.kind, g.name, g.sessionIds, g.collapsed]),
      [
        ['custom', 'Focus', ['s_2'], false],
        ['custom', 'Empty', [], false],
        ['auto', 'alpha', ['s_0', 's_1'], false],
        ['auto', 'b', ['s_4'], true],
        ['auto', 'zeta', ['s_3'], false],
      ],
    );
  });

  it('falls back to the bucket when a custom group was deleted', () => {
    const layout = layoutGroups(sessions, { ...model, groups: [] });
    assert.ok(layout.find((g) => g.name === 'alpha')!.sessionIds.includes('s_2'));
  });
});

describe('group moves and revisions', () => {
  const model: GroupModel = { revision: 7, groups: [{ id: G1, name: 'A' }], collapsedBuckets: [] };
  const session = { id: 's_1', bucketKey: 'git:/src/app/.git', createdAt: '2026-12-30T10:00:00.000Z' };

  it('accepts an existing custom group or the own bucket', () => {
    assert.deepEqual(resolveMoveTarget(session, G1, model), { ok: true, groupId: G1 });
    assert.deepEqual(resolveMoveTarget(session, null, model), { ok: true, groupId: undefined });
    assert.deepEqual(resolveMoveTarget(session, bucketId(session.bucketKey), model), { ok: true, groupId: undefined });
  });

  it('refuses unknown groups and another bucket', () => {
    assert.deepEqual(resolveMoveTarget(session, G2, model), { ok: false, error: 'unknown_group' });
    assert.deepEqual(resolveMoveTarget(session, bucketId('git:/src/other/.git'), model), { ok: false, error: 'unknown_group' });
    assert.deepEqual(resolveMoveTarget(session, undefined, model), { ok: false, error: 'unknown_group' });
  });

  it('checks If-Match revisions', () => {
    assert.deepEqual(checkRevision(model, '7'), { ok: true });
    assert.deepEqual(checkRevision(model, '"7"'), { ok: true });
    assert.deepEqual(checkRevision(model, 'W/"7"'), { ok: false, error: 'stale_revision', current: 7 }, 'a weak tag never matches (strong comparison)');
    assert.deepEqual(checkRevision(model, '6'), { ok: false, error: 'stale_revision', current: 7 });
    assert.deepEqual(checkRevision(model, '07'), { ok: false, error: 'stale_revision', current: 7 });
    assert.deepEqual(checkRevision(model, '*'), { ok: false, error: 'stale_revision', current: 7 });
    assert.deepEqual(checkRevision(model, undefined), { ok: false, error: 'missing_revision', current: 7 });
  });

  it('replace bumps the revision', () => {
    assert.equal(replaceGroupModel(model, EMPTY_GROUP_MODEL).revision, 8);
  });
});

describe('sanitizeGroupModel', () => {
  it('drops invalid and duplicate groups, bounds names and ignores unknown keys', () => {
    const model = sanitizeGroupModel({
      revision: 2,
      extra: true,
      groups: [
        { id: G1, name: '  Work  ', colour: 'blue', collapsed: true, x: 1 },
        { id: G1, name: 'dup' },
        { id: 'g_bad', name: 'bad id' },
        { id: G2, name: '\u0000' },
        { id: G2, name: 'y'.repeat(100), colour: '#fff' },
      ],
      collapsedBuckets: ['git:/a/.git', 'git:/a/.git', 'evil', 3],
    });
    assert.deepEqual(model, {
      revision: 2,
      groups: [
        { id: G1, name: 'Work', colour: 'blue', collapsed: true },
        { id: G2, name: `${'y'.repeat(59)}…` },
      ],
      collapsedBuckets: ['git:/a/.git'],
    });
  });

  it('returns an empty model for garbage', () => {
    assert.deepEqual(sanitizeGroupModel('nope'), EMPTY_GROUP_MODEL);
    assert.deepEqual(sanitizeGroupModel({ revision: -1, groups: 'x' }), EMPTY_GROUP_MODEL);
  });
});
