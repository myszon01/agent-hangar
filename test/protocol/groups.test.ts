import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_GROUP_MODEL,
  bucketId,
  bucketKeyFor,
  bucketLabel,
  checkRevision,
  createGroup,
  deleteGroup,
  groupNameError,
  layoutGroups,
  moveGroup,
  moveTargets,
  renameGroup,
  setGroupCollapsed,
  setGroupColour,
  stepMoveTarget,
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

describe('editing groups', () => {
  const G3 = 'g_01JH0000000000000000000003';
  const base: GroupModel = { revision: 7, groups: [{ id: G1, name: 'Focus' }, { id: G2, name: 'Later', colour: 'teal' }], collapsedBuckets: [] };

  it('names: required, at most 60 characters, no controls, unique ignoring case (except the group itself)', () => {
    assert.equal(groupNameError('  ', base), 'A group needs a name.');
    assert.equal(groupNameError('x'.repeat(61), base), 'At most 60 characters.');
    assert.equal(groupNameError('é'.repeat(60), base), undefined);
    assert.equal(groupNameError('a\u202Eb', base), 'Use letters, digits and punctuation only.');
    assert.equal(groupNameError('focus', base), 'Another group has this name.');
    assert.equal(groupNameError('FOCUS', base, G1), undefined, 'renaming a group to itself in another case');
  });

  it('create appends, trims and keeps the revision for If-Match; refuses bad names, reused IDs and the 101st group', () => {
    const next = createGroup(base, G3, '  Reviews  ', 'violet');
    assert.deepEqual(next.groups.at(-1), { id: G3, name: 'Reviews', colour: 'violet' });
    assert.equal(next.revision, 7);
    assert.throws(() => createGroup(base, G3, 'later'), /Another group/);
    assert.throws(() => createGroup(base, G1, 'New'), /new g_ ID/);
    assert.throws(() => createGroup(base, 'not-an-id', 'New'), /new g_ ID/);
    const full: GroupModel = { ...base, groups: Array.from({ length: 100 }, (_, i) => ({ id: `g_01JH00000000000000000${String(i).padStart(5, '0')}`, name: `g${i}` })) };
    assert.throws(() => createGroup(full, 'g_01JH0000000000000000000ZZZ', 'one more'), /at most 100/);
    assert.deepEqual(sanitizeGroupModel(next).groups, next.groups, 'what it makes survives the server');
  });

  it('rename, colour and collapse change one group; delete sends its sessions back to their buckets', () => {
    assert.equal(renameGroup(base, G1, ' Now ').groups[0]!.name, 'Now');
    assert.throws(() => renameGroup(base, G1, 'Later'), /Another group/);
    assert.deepEqual(setGroupColour(base, G2, null).groups[1], { id: G2, name: 'Later' });
    assert.deepEqual(setGroupColour(base, G1, 'orange').groups[0], { id: G1, name: 'Focus', colour: 'orange' });
    assert.deepEqual(setGroupCollapsed(base, G1, true).groups[0], { id: G1, name: 'Focus', collapsed: true });
    assert.deepEqual(setGroupCollapsed(setGroupCollapsed(base, G1, true), G1, false).groups[0], { id: G1, name: 'Focus' });
    const bucket = bucketId('git:/src/a/.git');
    assert.deepEqual(setGroupCollapsed(base, bucket, true).collapsedBuckets, ['git:/src/a/.git']);
    assert.deepEqual(setGroupCollapsed(setGroupCollapsed(base, bucket, true), bucket, false).collapsedBuckets, []);
    const gone = deleteGroup(base, G1);
    assert.deepEqual(gone.groups.map((g) => g.id), [G2]);
    const s = { id: 's_1', bucketKey: 'git:/src/a/.git', groupId: G1, createdAt: '2026-12-30T10:00:00.000Z' };
    assert.deepEqual(layoutGroups([s], gone).map((g) => [g.id, g.sessionIds]), [[G2, []], [bucket, ['s_1']]]);
  });

  it('moveGroup reorders custom groups, clamped at both ends', () => {
    const three = createGroup(base, G3, 'Third');
    assert.deepEqual(moveGroup(three, G3, 0).groups.map((g) => g.id), [G3, G1, G2]);
    assert.deepEqual(moveGroup(three, G1, 99).groups.map((g) => g.id), [G2, G3, G1]);
    assert.deepEqual(moveGroup(three, G2, -5).groups.map((g) => g.id), [G2, G1, G3]);
    assert.deepEqual(moveGroup(three, 'g_01JH000000000000000000GONE', 0).groups, three.groups);
  });

  it('a session moves between the custom groups and its own bucket, one step at a time, and stops at the ends', () => {
    const s = { id: 's_1', bucketKey: 'git:/src/a/.git', createdAt: '2026-12-30T10:00:00.000Z' };
    const bucket = bucketId(s.bucketKey);
    assert.deepEqual(moveTargets(s, base), [G1, G2, bucket]);
    assert.equal(stepMoveTarget(s, base, 1), undefined, 'already last (its bucket)');
    assert.equal(stepMoveTarget(s, base, -1), G2);
    assert.equal(stepMoveTarget({ ...s, groupId: G1 }, base, -1), undefined, 'already first');
    assert.equal(stepMoveTarget({ ...s, groupId: G1 }, base, 1), G2);
    // Every target is one the server accepts.
    for (const target of moveTargets(s, base)) assert.equal(resolveMoveTarget(s, target, base).ok, true, target);
  });
});
