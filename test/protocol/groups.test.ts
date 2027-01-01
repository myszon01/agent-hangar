import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPTY_GROUP_MODEL,
  bucketId,
  bucketKeyFor,
  bucketLabel,
  checkGroupName,
  checkRevision,
  createGroup,
  deleteGroup,
  groupNameError,
  groupWriteError,
  layoutGroups,
  uniqueGroupNames,
  moveGroup,
  moveTargets,
  renameGroup,
  setGroupCollapsed,
  setGroupColour,
  stepMoveTarget,
  replaceGroupModel,
  resolveMoveTarget,
  sanitizeGroupModel,
  sanitizeGroupModelDetailed,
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
        { id: G2, name: 'y'.repeat(60) },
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
    assert.match(groupNameError('a\u202Eb', base)!, /^Use visible characters only/);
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
    assert.throws(() => createGroup(full, 'g_01JH0000000000000000000ZZZ', 'one more'), /You have 100 groups/);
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

describe('the group name rule (shared by the dashboard and the coordinator)', () => {
  const VISIBLE = /Use visible characters only/;
  it('normalises to NFC and trims, and compares ignoring case', () => {
    assert.deepEqual(checkGroupName('  Focus  '), { ok: true, name: 'Focus' });
    assert.deepEqual(checkGroupName('focus', [{ name: 'Focus' }]), { ok: false, error: 'Another group has this name.' });
    const nfd = 'Cafe\u0301';
    const nfc = 'Caf\u00e9';
    assert.deepEqual(checkGroupName(nfd), { ok: true, name: nfc }, 'stored as NFC');
    assert.deepEqual(checkGroupName(nfd, [{ name: nfc }]), { ok: false, error: 'Another group has this name.' });
    assert.deepEqual(checkGroupName('CAFÉ', [{ name: nfd }]), { ok: false, error: 'Another group has this name.' });
  });

  it('counts code points: 60 is the most, emoji included', () => {
    assert.equal(checkGroupName('x'.repeat(60)).ok, true);
    assert.deepEqual(checkGroupName('x'.repeat(61)), { ok: false, error: 'At most 60 characters.' });
    assert.equal(checkGroupName('🚀'.repeat(31)).ok, true, '31 emoji are 62 UTF-16 units but 31 characters');
    assert.equal(checkGroupName('🚀'.repeat(60)).ok, true);
    assert.equal(checkGroupName('🚀'.repeat(61)).ok, false);
    assert.equal(checkGroupName('👩\u200D💻 team').ok, true, 'ZWJ sequences are allowed');
  });

  it('refuses empty, control, bidi, zero-width and filler characters, so a lookalike cannot pass', () => {
    for (const bad of ['', '   ', '\u3164', '\u115F\u1160', '\uFFA0', '\u00AD']) assert.equal(checkGroupName(bad).ok, false, JSON.stringify(bad));
    for (const bad of ['Focus\u3164', 'Fo\u00ADcus', 'Focus\u2062', 'a\u202Eb', 'a\u200Bb', 'a\u2066b', 'a\u0007b', 'a\u0085b', 'Fo\uFEFFcus']) {
      const check = checkGroupName(bad, [{ name: 'Focus' }]);
      assert.equal(check.ok, false, JSON.stringify(bad));
      assert.match((check as { error: string }).error, VISIBLE);
    }
    assert.deepEqual(checkGroupName(42), { ok: false, error: 'A group needs a name.' });
  });

  it('joiners, variation selectors and tags only inside emoji; lookalikes count as the same name', () => {
    const focus = [{ name: 'Focus' }];
    for (const spoof of ['Focus\u200D', '\u200DFocus', 'Fo\u200Dcus', 'Focus\uFE0F', 'Focus\uFE0E', 'Focus\u{E0041}', 'Focus\u{E0041}\u{E007F}', '\u0301Focus', 'Focus \u0301', 'Focus\u200C']) {
      assert.equal(checkGroupName(spoof, focus).ok, false, JSON.stringify(spoof));
      assert.equal(checkGroupName(spoof).ok, false, `${JSON.stringify(spoof)} is refused on its own too`);
    }
    for (const fine of ['👩\u200D💻', '👩🏽\u200D💻 team', '🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}', '❤\uFE0F ops', '1\uFE0F\u20E3', 'मेरी\u200Cटीम', 'नमस्ते', '\u{1F1F5}\u{1F1F1}']) {
      assert.deepEqual(checkGroupName(fine), { ok: true, name: fine.normalize('NFC') }, JSON.stringify(fine));
    }
    // Selector or not, the same emoji is the same name.
    assert.deepEqual(checkGroupName('❤\uFE0F ops', [{ name: '❤ ops' }]), { ok: false, error: 'Another group has this name.' });
    assert.deepEqual(checkGroupName('Team', [{ name: 'Te\u200Cam' }]), { ok: false, error: 'Another group has this name.' });
  });

  it('blank-looking characters and piles of marks are refused; long input is refused before any scan', () => {
    for (const bad of ['Focus\u2800', '\u2800', 'Fo\uFFFCcus', 'a\uFFFD', `x${'\u0301'.repeat(5)}`, `x${'\u0301'.repeat(50)}`]) assert.equal(checkGroupName(bad).ok, false, JSON.stringify(bad));
    assert.equal(checkGroupName(`x${'\u0300\u0301\u0302\u0303'}`).ok, true, 'four marks on a letter are fine');
    assert.equal(checkGroupName('Tiếng Việt').ok, true);
    const flood = `🏴${'\u{E0067}'.repeat(15000)}`;
    // Timed as the best of three, so one stall of a busy CI runner isn't read as work that grows with the input
    // (which would take seconds, not tens of milliseconds).
    let loaded: ReturnType<typeof sanitizeGroupModel> | undefined;
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      assert.deepEqual(checkGroupName(flood), { ok: false, error: 'At most 60 characters.' });
      assert.equal(checkGroupName('x'.repeat(100_000)).ok, false);
      loaded = sanitizeGroupModel({ revision: 1, groups: [{ id: G1, name: flood }, { id: G2, name: `${'\u0301'.repeat(30000)}ok` }], collapsedBuckets: [] });
      best = Math.min(best, performance.now() - start);
    }
    assert.ok(best < 50, `took ${Math.round(best)} ms`);
    assert.deepEqual(loaded!.groups.map((g) => g.name), ['🏴'], 'the flag without its tags; the marks alone are nothing');
  });

  it('names that count as the same get " (2)", " (3)"... after the first, within 60 characters', () => {
    const { groups, renamed } = uniqueGroupNames([
      { id: G1, name: 'Focus' },
      { id: G2, name: 'focus' },
      { id: 'g_01JH0000000000000000000003', name: 'Focus (2)' },
      { id: 'g_01JH0000000000000000000004', name: 'A B' },
      { id: 'g_01JH0000000000000000000005', name: 'a b' },
      { id: 'g_01JH0000000000000000000006', name: 'x'.repeat(60) },
      { id: 'g_01JH0000000000000000000007', name: 'X'.repeat(60) },
    ]);
    assert.deepEqual(groups.map((g) => g.name), ['Focus', 'focus (3)', 'Focus (2)', 'A B', 'a b (2)', 'x'.repeat(60), `${'X'.repeat(56)} (2)`]);
    assert.deepEqual(renamed[0], { from: 'focus', to: 'focus (3)' });
    assert.equal(uniqueGroupNames([{ id: G1, name: 'One' }]).renamed.length, 0);
    // The one whose stored name was already clean keeps it, wherever it is.
    const loaded = sanitizeGroupModelDetailed({ revision: 1, groups: [{ id: G1, name: 'Focus\u200D' }, { id: G2, name: 'Focus' }], collapsedBuckets: [] });
    assert.deepEqual(loaded.clean, [false, true]);
    assert.deepEqual(uniqueGroupNames(loaded.model.groups, loaded.clean).groups.map((g) => g.name), ['Focus (2)', 'Focus']);
  });

  it('spaces of any kind collapse to one, before trimming and comparing, and that is what is stored', () => {
    assert.deepEqual(checkGroupName('A  B'), { ok: true, name: 'A B' });
    assert.deepEqual(checkGroupName('\u3000A\u00A0\u2003B\u3000'), { ok: true, name: 'A B' });
    assert.deepEqual(checkGroupName('A\u00A0B', [{ name: 'a b' }]), { ok: false, error: 'Another group has this name.' });
    assert.equal(checkGroupName('A\tB').ok, false, 'a tab is a control, not a space');
    assert.equal(checkGroupName('A\nB').ok, false);
    const current: GroupModel = { revision: 1, groups: [], collapsedBuckets: [] };
    assert.match(groupWriteError(current, { groups: [{ id: G1, name: 'A  B' }, { id: G2, name: 'A\u00A0B' }] })!, /Another group has this name/);
    assert.deepEqual(sanitizeGroupModel({ revision: 1, groups: [{ id: G1, name: 'A  \u3000B' }], collapsedBuckets: [] }).groups.map((g) => g.name), ['A B']);
  });

  it('the coordinator checks new and renamed groups of a PUT, not names already stored', () => {
    const current: GroupModel = { revision: 1, groups: [{ id: G1, name: 'Focus' }], collapsedBuckets: [] };
    assert.equal(groupWriteError(current, { groups: [{ id: G1, name: 'Focus' }, { id: G2, name: 'Later' }] }), undefined);
    assert.match(groupWriteError(current, { groups: [{ id: G1, name: 'Focus' }, { id: G2, name: 'focus' }] })!, /"focus": Another group has this name\./);
    assert.match(groupWriteError(current, { groups: [{ id: G1, name: 'Focus' }, { id: G2, name: 'Focus\u3164' }] })!, VISIBLE);
    assert.match(groupWriteError(current, { groups: [{ id: G1, name: 'x'.repeat(61) }] })!, /At most 60/);
    const hundred = Array.from({ length: 101 }, (_, i) => ({ id: `g_01JH00000000000000000${String(i).padStart(5, '0')}`, name: `g${i}` }));
    assert.match(groupWriteError(current, { groups: hundred })!, /You have 100 groups, the most Hangar keeps/);
    // An old file's duplicate names don't block other edits: only changed names are checked.
    const old: GroupModel = { revision: 1, groups: [{ id: G1, name: 'Dup' }, { id: G2, name: 'dup' }], collapsedBuckets: [] };
    assert.equal(groupWriteError(old, { groups: [{ id: G1, name: 'Dup', collapsed: true }, { id: G2, name: 'dup' }] }), undefined);
  });

  it('a stored name keeps its emoji and loses what the rule refuses', () => {
    const loaded = sanitizeGroupModel({ revision: 1, groups: [{ id: G1, name: '🚀'.repeat(31) }, { id: G2, name: 'Fo\u202Ecus\u3164' }], collapsedBuckets: [] });
    assert.deepEqual(loaded.groups.map((g) => g.name), ['🚀'.repeat(31), 'Focus']);
  });
});
