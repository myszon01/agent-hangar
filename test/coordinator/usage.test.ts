import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { EventLog } from '../../src/coordinator/events.ts';
import { UsageManager } from '../../src/coordinator/usage.ts';
import { accountKey, type AccountRef } from '../../src/protocol/usage.ts';

const state = mkdtempSync(path.join(tmpdir(), 'ah-usage-'));
after(() => rmSync(state, { recursive: true, force: true }));

const account = (configDir: string): AccountRef => ({ key: accountKey('claude', configDir, { kind: 'plan' }), agent: 'claude', configDir, defaultDir: false, provider: { kind: 'plan' } });

describe('usage cards', () => {
  it('a sign-in no session has used for a week has no card, and gets it back with the next launch', async () => {
    let now = Date.UTC(2027, 0, 1);
    const usage = new UsageManager({ state: path.join(state, 'a'), events: new EventLog('u'), log: () => {}, warn: () => {}, now: () => now });
    usage.register(account('/old'));
    usage.register(account('/current'));
    now += 6 * 86_400_000;
    usage.report(account('/current'), { windows: [{ key: 'five_hour', usedPercent: 10, resetsAtMs: now + 3600_000 }] }, 's1');
    assert.equal(usage.view().cards.length, 2, 'six days: still shown');
    now += 2 * 86_400_000;
    assert.deepEqual(usage.view().cards.map((c) => c.where), ['/current']);
    usage.register(account('/old'));
    assert.deepEqual(usage.view().cards.map((c) => c.where).sort(), ['/current', '/old']);
    await usage.flushed();
  });
});
