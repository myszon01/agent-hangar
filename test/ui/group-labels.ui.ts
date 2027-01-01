import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { groupSummary, groupSummaryForms, monogram, statusForms } from '../../web/src/group-labels.ts';
import { restoreWarning } from '../../web/src/restore-warning.ts';
import type { SessionView } from '../../src/protocol/session.ts';

describe('sidebar labels', () => {
  it('monograms take whole graphemes: a ZWJ emoji or an accented letter is never split', () => {
    assert.equal(monogram('checkout web'), 'CW');
    assert.equal(monogram('focus'), 'FO');
    assert.equal(monogram('👩‍💻 team'), '👩‍💻T');
    assert.equal(monogram('👩‍💻👨‍👩‍👧'), '👩‍💻👨‍👩‍👧');
    assert.equal(monogram('e\u0301cole'), 'E\u0301C');
  });

  it('a summary counts what is in a group, most urgent first', () => {
    const s = (status: SessionView['status'], attention: SessionView['attention']) => ({ status, attention }) as SessionView;
    assert.equal(groupSummary([]), 'empty');
    assert.equal(groupSummary([s('running', 'running'), s('running', 'needs-you'), s('running', 'running'), s('exited', 'idle')]), '◆ 1 need you · 2 working · 1 ended');
    assert.deepEqual(groupSummaryForms([s('exited', 'review'), s('exited', 'review'), s('running', 'idle')]), ['✓ 2 to review · 1 idle', '✓2 ○1', '✓2']);
    assert.deepEqual(groupSummaryForms([]), ['empty']);
    // A hidden session that needs you still counts, and the words say it is hidden.
    const hiddenWaiting = { ...s('running', 'needs-you'), hidden: true } as SessionView;
    assert.deepEqual(groupSummaryForms([hiddenWaiting, s('running', 'running')]), ['◆ 1 need you · 1 working (1 hidden)', '◆1 ◌1 (1 hidden)', '◆1 ◌1·h1', '◆1·h1']);
  });

  it('a status has a shorter form and an icon, never a cut word', () => {
    assert.deepEqual(statusForms('✓ Ready for review'), ['✓ Ready for review', '✓ Review', '✓']);
    assert.deepEqual(statusForms('? Status unknown'), ['? Status unknown', '? Unknown', '?']);
    assert.deepEqual(statusForms('◆ Needs you'), ['◆ Needs you', '◆']);
  });
});

describe('the restore warning', () => {
  it('says in words why a file was not read, what was reset and where the old file is', () => {
    assert.equal(
      restoreWarning({ file: 'groups.json', reason: 'not_json', backup: '/s/groups.json.corrupt-1' }),
      "groups.json couldn't be read (it isn't valid JSON). Your custom groups were reset; the old file is kept at /s/groups.json.corrupt-1.",
    );
    assert.equal(restoreWarning({ file: '/s/sessions.json', reason: 'future_schema' }), "sessions.json couldn't be read (a newer version of Hangar wrote it). The session list was reset.");
    assert.equal(restoreWarning({ file: 'x.json', reason: 'weird' }), "x.json couldn't be read (it could not be read). It was reset.");
    assert.equal(
      restoreWarning({ file: 'groups.json', reason: 'duplicate_names', renamed: [{ from: 'Focus', to: 'Focus (2)' }, { from: 'A B', to: 'A B (2)' }] }),
      'Some group names were changed so each is unique: a second group also named "Focus" is now "Focus (2)"; a second group also named "A B" is now "A B (2)".',
    );
  });
});
