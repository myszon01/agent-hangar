import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { EventLog } from '../../src/coordinator/events.ts';
import { UsageManager } from '../../src/coordinator/usage.ts';
import { ProviderRunner, providerEnv } from '../../src/coordinator/usage-providers.ts';
import { PackStore } from '../../src/packs/store.ts';
import { providerMayRead } from '../../src/protocol/usage-provider.ts';
import type { AttentionSignal } from '../../src/protocol/inbox.ts';
import { fixturePack, writeFixture } from '../packs/fixture-packs.ts';

const root = mkdtempSync(path.join(tmpdir(), 'hangar-usage-providers-'));
after(() => rmSync(root, { recursive: true, force: true }));

// A provider that records what it was given (stdin, env, cwd, args) and answers as FAKE_ANSWER says.
const SCRIPT = `import { appendFileSync } from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const seen = { input, args: process.argv.slice(2), cwd: process.cwd(), names: Object.keys(process.env), mine: process.env.MY_PROVIDER_SETTING };
  appendFileSync(process.env.FAKE_SEEN, JSON.stringify(seen) + '\\n');
  const mode = process.env.FAKE_ANSWER;
  if (mode === 'hang') { setInterval(() => {}, 1000); return; }
  if (mode === 'garbage') { process.stdout.write('nope'); return; }
  const resetsAt = Math.round(Date.now() / 1000) + 3600;
  process.stdout.write(JSON.stringify({ protocol: 'usage-provider/1', accounts: [{ id: 'team-a', label: 'key team-a', spend: { usd: 95, budgetUsd: 100, resetsAt } }] }));
});
`;

function setup(name: string, env: Record<string, string>) {
  const dev = path.join(root, name);
  writeFixture(path.join(dev, 'crew-usage-fake'), fixturePack('crew-usage-fake', {
    bare: true,
    manifest: { hangar: { requires: [], usageProviders: [{ id: 'fake', label: 'Fake proxy', command: ['usage/fake.mjs', '--flag'], env: ['FAKE_SEEN', 'FAKE_ANSWER', 'MY_PROVIDER_SETTING'] }] } },
    extra: { 'usage/fake.mjs': SCRIPT },
  }));
  const packs = new PackStore({ stateDir: path.join(root, `${name}-state`), developmentPacks: dev, runUnverifiedDevelopmentScripts: true });
  const warnings: AttentionSignal[] = [];
  const usage = new UsageManager({ state: path.join(root, `${name}-usage`), events: new EventLog('u'), log: () => {}, warn: () => {}, warnLatest: (s) => (warnings.push(s), true) });
  const seen = path.join(root, `${name}-seen.jsonl`);
  appendFileSync(seen, '');
  const runner = new ProviderRunner({ packs, usage, env: { ...process.env, ...env, FAKE_SEEN: seen, AGENT_HANGAR_HOOK_TOKEN: 'secret', MY_PROVIDER_SETTING: 'kept', AWS_SECRET_ACCESS_KEY: 'not-for-it', GITHUB_TOKEN: 'not-for-it' }, log: () => {} });
  runner.follow();
  const seenRuns = () => readFileSync(seen, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { input: string; args: string[]; cwd: string; names: string[]; mine: string });
  return { packs, usage, runner, warnings, seenRuns };
}

describe('usage providers (usage-provider/1)', () => {
  it('runs only once turned on, from the checked copy, with the version line and an allowlist of the environment', async () => {
    const { packs, usage, runner, warnings, seenRuns } = setup('on', { FAKE_ANSWER: 'ok' });
    await packs.load();
    const listed = usage.view().providers;
    assert.deepEqual(listed.map((p) => [p.key, p.enabled, p.script]), [['crew-usage-fake/fake', false, 'usage/fake.mjs']]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seenRuns().length, 0, 'never run before the person turns it on');
    usage.setPrefs({ providers: ['crew-usage-fake/fake'] });
    await new Promise((r) => setTimeout(r, 50));
    await runner.idle();
    const [run] = seenRuns();
    assert.equal(run!.input, 'usage-provider/1\n');
    assert.deepEqual(run!.args, ['--flag']);
    // Only the allowlist and what it declared. The OS layer adds a few on its own: macOS's __CF_USER_TEXT_ENCODING, and
    // on Windows libuv's required variables (user and system folder names, never a secret).
    const declared = ['FAKE_SEEN', 'FAKE_ANSWER', 'MY_PROVIDER_SETTING'];
    const systemAdded = new Set(['__CF_USER_TEXT_ENCODING', 'HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME', 'WINDIR', 'PATH', 'SYSTEMROOT', 'TEMP', 'USERPROFILE']);
    for (const n of run!.names) assert.ok(providerMayRead(n, declared, process.platform === 'win32') || systemAdded.has(n.toUpperCase()), `${n} reached it`);
    assert.ok(!run!.names.includes('AWS_SECRET_ACCESS_KEY') && !run!.names.includes('GITHUB_TOKEN') && !run!.names.includes('AGENT_HANGAR_HOOK_TOKEN'));
    assert.equal(run!.mine, 'kept', 'a variable it declared');
    assert.ok(run!.cwd.includes(`${path.sep}source${path.sep}crew-usage-fake-`), run!.cwd);
    const view = usage.view();
    assert.equal(view.providerCards.length, 1);
    assert.equal(view.providerCards[0]!.source, 'Reported by crew-usage-fake, third-party');
    assert.equal(view.providerCards[0]!.windows[0]!.usedPercent, 95);
    assert.equal(warnings.length, 1, 'past 90%: one warning');
    assert.match(warnings[0]!.type === 'usage-warning' ? warnings[0]!.title : '', /^Fake proxy: key team-a: Budget at 95%$/);
    // Off: stopped, and its cards forgotten.
    usage.setPrefs({ providers: [] });
    assert.equal(usage.view().providerCards.length, 0);
    assert.equal(usage.view().providers[0]!.enabled, false);
    runner.stop();
  });

  it('says on the row why an answer was dropped, ends a hung one at 10 s, and refuses a changed copy', { timeout: 30_000 }, async () => {
    const garbage = setup('garbage', { FAKE_ANSWER: 'garbage' });
    await garbage.packs.load();
    garbage.usage.setPrefs({ providers: ['crew-usage-fake/fake'] });
    await new Promise((r) => setTimeout(r, 50));
    await garbage.runner.idle();
    assert.equal(garbage.usage.view().providers[0]!.lastError, 'its answer is not JSON');
    assert.equal(garbage.usage.view().providerCards.length, 0);
    garbage.runner.stop();

    const hang = setup('hang', { FAKE_ANSWER: 'hang' });
    await hang.packs.load();
    const started = Date.now();
    hang.usage.setPrefs({ providers: ['crew-usage-fake/fake'] });
    await new Promise((r) => setTimeout(r, 50));
    await hang.runner.idle();
    assert.equal(hang.usage.view().providers[0]!.lastError, 'it didn\'t answer within 10 s');
    assert.ok(Date.now() - started < 15_000);
    hang.runner.stop();

    const changed = setup('changed', { FAKE_ANSWER: 'ok' });
    await changed.packs.load();
    const copies = path.join(root, 'changed-state', 'packs', 'source');
    const copy = readdirSync(copies).find((n) => n.startsWith('crew-usage-fake-'))!;
    appendFileSync(path.join(copies, copy, 'usage', 'fake.mjs'), '\n// added by another process\n');
    changed.usage.setPrefs({ providers: ['crew-usage-fake/fake'] });
    await new Promise((r) => setTimeout(r, 50));
    await changed.runner.idle();
    assert.match(changed.usage.view().providers[0]!.lastError ?? '', /checked copy of crew-usage-fake changed on disk/);
    assert.equal(changed.seenRuns().length, 0, 'it never ran');
    changed.runner.stop();
  });

  it('lists a provider turned on whose pack is gone, so it can be turned off', () => {
    const usage = new UsageManager({ state: path.join(root, 'gone'), events: new EventLog('u'), log: () => {}, warn: () => {} });
    usage.setPrefs({ providers: ['crew-gone/x'] });
    const [p] = usage.view().providers;
    assert.equal(p!.enabled, true);
    assert.match(p!.unavailable ?? '', /isn't loaded/);
  });

  it('providerEnv passes the allowlist and the declared names only', () => {
    const env = { AGENT_HANGAR_HOME: '/x', AGENT_HANGAR_HOOK_TOKEN: 't', HOME: '/h', LITELLM_PROXY_URL: 'u', LITELLM_API_KEY: 'k', OPENAI_API_KEY: 'o', Path: 'C:\\bin' };
    assert.deepEqual(providerEnv(env, ['LITELLM_PROXY_URL'], 'linux'), { HOME: '/h', LITELLM_PROXY_URL: 'u' });
    assert.deepEqual(providerEnv(env, ['LITELLM_PROXY_URL'], 'win32'), { HOME: '/h', LITELLM_PROXY_URL: 'u', Path: 'C:\\bin' });
  });

  it('a provider from a development folder runs only with runUnverifiedDevelopmentScripts', async () => {
    const dev = path.join(root, 'no-scripts');
    writeFixture(path.join(dev, 'crew-usage-fake'), fixturePack('crew-usage-fake', { bare: true, manifest: { hangar: { requires: [], usageProviders: [{ id: 'fake', label: 'Fake', command: ['usage/fake.mjs'] }] } }, extra: { 'usage/fake.mjs': SCRIPT } }));
    const packs = new PackStore({ stateDir: path.join(root, 'no-scripts-state'), developmentPacks: dev });
    const usage = new UsageManager({ state: path.join(root, 'no-scripts-usage'), events: new EventLog('u'), log: () => {}, warn: () => {} });
    const runner = new ProviderRunner({ packs, usage, env: process.env, log: () => {} });
    runner.follow();
    await packs.load();
    const [view] = packs.views();
    assert.match(view!.error ?? '', /usage\/fake\.mjs.*runUnverifiedDevelopmentScripts/);
    assert.equal(runner.declared().length, 0, 'a refused pack offers no provider');
    // Turned on anyway (the API takes any <pack>/<id>): it is refused at the run, and never runs.
    usage.setPrefs({ providers: ['crew-usage-fake/fake'] });
    await new Promise((r) => setTimeout(r, 50));
    await runner.idle();
    const [row] = usage.view().providers;
    // Its pack is there but refused: the choice stays (a failed fetch mustn't take it away), and it never runs.
    assert.deepEqual(usage.prefs.providers, ['crew-usage-fake/fake']);
    assert.match(row!.unavailable ?? '', /isn't loaded or no longer declares it/);
    assert.match(row!.lastError ?? '', /the pack crew-usage-fake can't be used: .*runUnverifiedDevelopmentScripts/);
    runner.stop();
  });

  it('consent: a provider no pack declares is dropped after a load; a changed pack is turned off and marked updated', async () => {
    const { packs, usage, runner, seenRuns } = setup('consent', { FAKE_ANSWER: 'ok' });
    await packs.load();
    usage.setPrefs({ providers: ['crew-usage-fake/fake', 'crew-gone/x'] });
    await new Promise((r) => setTimeout(r, 50));
    await runner.idle();
    assert.deepEqual(usage.prefs.providers, ['crew-usage-fake/fake'], 'crew-gone/x has no pack: dropped, not kept for a pack that appears later');
    assert.equal(seenRuns().length, 1);
    // The pack changes version on disk, and is read again: the provider is off until turned on again.
    const manifest = path.join(root, 'consent', 'crew-usage-fake', 'bundle.json');
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('"version":"0.1.0"', '"version":"0.1.1"'));
    await packs.reload();
    assert.deepEqual(usage.prefs.providers, []);
    const [row] = usage.view().providers;
    assert.equal(row!.updated, true);
    assert.equal(row!.enabled, false);
    assert.equal(usage.view().providerCards.length, 0);
    usage.setPrefs({ providers: ['crew-usage-fake/fake'] });
    await new Promise((r) => setTimeout(r, 50));
    await runner.idle();
    assert.equal(usage.view().providers[0]!.updated, undefined, 'turned on again: consent to 0.1.1');
    assert.deepEqual(usage.prefs.providers, ['crew-usage-fake/fake']);
    await packs.reload();
    assert.deepEqual(usage.prefs.providers, ['crew-usage-fake/fake'], 'the same version again: still on');
    runner.stop();
  });

  it('a slow pack load never turns back on a provider turned off meanwhile', async () => {
    const { packs, usage, runner, seenRuns } = setup('race', { FAKE_ANSWER: 'ok' });
    await packs.load();
    // The load the "on" waits for is slow (say a reload for GET /api/packs); the one after "off" is quick, so the
    // earlier one finishes last, with a provider list that is out of date by then.
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const realLoad = packs.load.bind(packs);
    let calls = 0;
    packs.load = () => (++calls === 1 ? slow.then(realLoad) : realLoad());
    usage.setPrefs({ providers: ['crew-usage-fake/fake'] }); // on: waits for the slow load
    usage.setPrefs({ providers: [] }); // off again: its quick load settles first
    await new Promise((r) => setTimeout(r, 50));
    release();
    await slow;
    await new Promise((r) => setTimeout(r, 100));
    await runner.idle();
    assert.deepEqual(usage.prefs.providers, []);
    assert.equal(seenRuns().length, 0, 'it never ran');
    assert.equal(usage.view().providers[0]!.enabled, false);
    runner.stop();
  });

  it('turning a provider off and on again does not warn twice for the same period', async () => {
    const { packs, usage, runner, warnings, seenRuns } = setup('rewarn', { FAKE_ANSWER: 'ok' });
    await packs.load();
    for (let i = 0; i < 3; i++) {
      usage.setPrefs({ providers: ['crew-usage-fake/fake'] });
      await new Promise((r) => setTimeout(r, 50));
      await runner.idle();
      usage.setPrefs({ providers: [] });
    }
    assert.equal(seenRuns().length, 3, 'it ran each time it was turned on');
    assert.equal(warnings.length, 1, 'one warning for the period, not one per toggle');
    runner.stop();
  });
});
