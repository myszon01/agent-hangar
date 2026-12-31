import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { groupSummary, monogram } from '../../web/src/group-labels.ts';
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
  });
});
