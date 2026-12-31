import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextLaunchToken } from '../../web/src/launch-token.ts';

describe('the launch token a tab keeps', () => {
  it("is the new run's after a start, and stays the pending one when a start fails (a double-click, a 409)", async () => {
    assert.equal(await nextLaunchToken(undefined, Promise.resolve({ launchToken: 'new' })), 'new');
    const pending = nextLaunchToken(undefined, Promise.resolve({ launchToken: 'first' }));
    assert.equal(await nextLaunchToken(pending, Promise.reject(new Error('409 still_running'))), 'first');
    assert.equal(await nextLaunchToken(undefined, Promise.reject(new Error('502'))), undefined);
  });
});
