import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { LaunchRefusedError } from '../../src/agents/adapter.ts';
import { OPENCODE_CONFIG_FILE, OPENCODE_PLUGIN_FILE, opencodeAdapter, opencodePluginSource, parseOpencodeHook, opencodeOfflineNpm } from '../../src/agents/opencode.ts';

const NPM_BACKOFF = { npm_config_fetch_retry_mintimeout: '1000', npm_config_fetch_retry_maxtimeout: '3000' };
import { envAfterLoad, importSource, recorder, waitForCalls } from './hook-script.ts';
import { classifyRisk, type RiskRequest } from '../../src/protocol/risk.ts';

const root = mkdtempSync(path.join(tmpdir(), 'hangar-opencode-'));
after(() => rmSync(root, { recursive: true, force: true }));
// The generated module reports only when Hangar's hook variables are set (it takes them at load); a test value.
process.env['AGENT_HANGAR_HOOK_TOKEN'] = 'test-token-not-a-secret-000000000000000000';
const SES = 'ses_7f3a2b1c0d9eAbCdEfGh123456';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/opencode-1.19.6-events.json', import.meta.url), 'utf8')) as { events: unknown[] };

describe('OpenCode adapter (opencode-ai 1.19.6, section 6.5)', () => {
  it('launches with a per-session plugin in OPENCODE_CONFIG, --session=<ses_…> and --model=<provider/model>', () => {
    const adapter = opencodeAdapter({ platform: 'linux' });
    const sessionDir = mkdtempSync(path.join(root, 's-'));
    const base = { install: { executable: '/usr/bin/opencode' }, sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['/n', '/notify.js'], env: {} };
    const spec = adapter.buildLaunch(base);
    assert.deepEqual(spec.argv, ['/usr/bin/opencode']);
    const configFile = path.join(sessionDir, OPENCODE_CONFIG_FILE);
    assert.deepEqual(spec.env, { OPENCODE_CONFIG: configFile, ...NPM_BACKOFF });
    const config = JSON.parse(readFileSync(configFile, 'utf8')) as { $schema: string; plugin: string[] };
    assert.equal(config.$schema, 'https://opencode.ai/config.json', 'OpenCode rewrites a config without one');
    assert.deepEqual(config.plugin, [pathToFileURL(path.join(sessionDir, OPENCODE_PLUGIN_FILE)).href]);
    if (process.platform !== 'win32') assert.equal(statSync(configFile).mode & 0o777, 0o600);

    const resumed = adapter.buildLaunch({ ...base, resume: { kind: 'opencode', value: SES }, model: 'anthropic/claude-sonnet-4-5' });
    assert.deepEqual(resumed.argv.slice(1), [`--session=${SES}`, '--model=anthropic/claude-sonnet-4-5']);
    for (const value of ['ses_x', '--continue', `${SES} `, 'ses_7F3A2B1C0D9EAbCdEfGh123456']) {
      assert.throws(() => adapter.buildLaunch({ ...base, resume: { kind: 'opencode', value } }), LaunchRefusedError, value);
    }
    assert.throws(() => adapter.buildLaunch({ ...base, model: 'sonnet' }), /provider\/model/);
  });

  it('shortens npm\'s retry backoff for OpenCode\'s background install, unless the person set npm\'s retry settings', () => {
    assert.deepEqual(opencodeOfflineNpm({}), NPM_BACKOFF);
    for (const key of ['npm_config_fetch_retries', 'NPM_CONFIG_FETCH_RETRY_MINTIMEOUT', 'npm_config_fetch-retry-maxtimeout']) assert.deepEqual(opencodeOfflineNpm({ [key]: '5' }), {}, key);
    assert.deepEqual(opencodeOfflineNpm({ npm_config_registry: 'https://r.example' }), NPM_BACKOFF);
  });

  it('keeps the user\'s own OPENCODE_CONFIG, and refuses rather than replace one of two', () => {
    const adapter = opencodeAdapter({ platform: 'linux' });
    const sessionDir = mkdtempSync(path.join(root, 's-'));
    const base = { install: { executable: '/usr/bin/opencode' }, sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['/n'] };
    const spec = adapter.buildLaunch({ ...base, env: { OPENCODE_CONFIG: '/home/u/my.json' } });
    assert.deepEqual(Object.keys(spec.env), ['OPENCODE_CONFIG_CONTENT', ...Object.keys(NPM_BACKOFF)]);
    assert.match(spec.env['OPENCODE_CONFIG_CONTENT']!, /opencode-plugin\.mjs/);
    assert.throws(() => adapter.buildLaunch({ ...base, env: { OPENCODE_CONFIG: '/a', OPENCODE_CONFIG_CONTENT: '{}' } }), LaunchRefusedError);
    assert.equal(adapter.notes!({ OPENCODE_CONFIG: '/a', OPENCODE_CONFIG_CONTENT: '{}' }).length, 1);
    assert.match(adapter.notes!({ OPENCODE_PURE: '1' })[0]!, /turns off plugins/);
    assert.deepEqual(adapter.notes!({}), []);
  });

  it('the plugin turns OpenCode\'s events into notify calls the parser reads (synthetic fixture from the 1.19.6 sources)', async () => {
    const dir = mkdtempSync(path.join(root, 'p-'));
    const rec = recorder(dir);
    const mod = await importSource(dir, 'plugin.mjs', opencodePluginSource(rec.notifyCommand));
    assert.deepEqual(Object.keys(mod), ['HangarPlugin'], 'OpenCode treats every export as a plugin');
    const hooks = (await (mod['HangarPlugin'] as () => Promise<{ event: (e: { event: unknown }) => Promise<void> }>)());
    let expected = 0;
    const want = [1, 1, 0, 1, 1, 0, 0, 0, 0, 1, 1]; // notify calls per fixture event: the subagent's are dropped
    const calls: string[][] = [];
    for (const [i, event] of fixture.events.entries()) {
      await hooks.event({ event });
      expected += want[i]!;
      const got = await waitForCalls(rec.calls, expected);
      assert.equal(got.length, expected, `after event ${i}`);
      if (want[i]) calls.push(got.at(-1)!);
    }
    assert.deepEqual(calls.map((c) => c[0]), ['opencode:session-start', 'opencode:prompt', 'opencode:permission', 'opencode:permission-replied', 'opencode:idle', 'opencode:error']);
    const results = calls.map((c) => parseOpencodeHook(c[0]!.slice('opencode:'.length), JSON.parse(c[1]!)));
    assert.deepEqual(results[0], { signals: [{ type: 'session-started' }], conversation: { kind: 'opencode', value: SES } });
    assert.deepEqual(results[1]!.signals, [{ type: 'prompt-submitted' }]);
    // A bash permission's one pattern is its command: shown, and rated, so "Why:" matches it.
    assert.deepEqual(results[2]!.signals, [{ type: 'permission', title: 'OpenCode asks to use bash', detail: { text: 'bash: rm -rf build', tool: 'bash', command: 'rm -rf build', note: 'as-reported' }, request: { tool: 'bash', command: 'rm -rf build' }, agentRequestId: 'per_01JH0000000000000000000000' }]);
    assert.equal(classifyRisk((results[2]!.signals[0] as { request: RiskRequest }).request), 'destructive');
    // Cut by the plugin (300), hidden characters, several patterns, or another permission: shown, not rated.
    // Partial information only raises: OpenCode drops `cd /other/repo &&` from its patterns, so what looks like a
    // read (or a local write) is not rated at all; only destructive and remote are.
    assert.equal(classifyRisk((parseOpencodeHook('permission', { permission: 'bash', patterns: ['git push origin main'] }).signals[0] as { request: RiskRequest }).request), 'touches-remote');
    for (const payload of [{ permission: 'bash', patterns: ['git status'] }, { permission: 'bash', patterns: ['ls'] }, { permission: 'bash', patterns: ['x'.repeat(300)] }, { permission: 'bash', patterns: ['ls\u200b'] }, { permission: 'bash', patterns: ['ls', 'rm x'] }, { permission: 'edit', patterns: ['a.ts'] }]) {
      assert.equal((parseOpencodeHook('permission', payload).signals[0] as { request?: RiskRequest }).request, undefined, JSON.stringify(payload).slice(0, 60));
    }
    assert.deepEqual(results[3]!.signals, [{ type: 'tool-finished', agentRequestId: 'per_01JH0000000000000000000000' }]);
    // The latest cost of each assistant message, the subagent's included: 0.03 + 0.01.
    assert.equal(results[4]!.spendUsd, 0.04);
    assert.deepEqual(results[4]!.signals, [{ type: 'turn-finished', title: 'OpenCode finished its turn' }]);
    assert.deepEqual(results[5]!.signals, [{ type: 'error', title: 'OpenCode reported APIError', text: 'overloaded' }]);
  });

  it('the parser bounds and checks what it is sent', () => {
    assert.equal(parseOpencodeHook('session-start', { sessionID: '--yolo' }).conversation, undefined);
    assert.equal(parseOpencodeHook('idle', { spendUsd: -1 }).spendUsd, undefined);
    assert.equal(parseOpencodeHook('idle', { spendUsd: Number.POSITIVE_INFINITY }).spendUsd, undefined);
    assert.equal(parseOpencodeHook('idle', { spendUsd: '5' }).spendUsd, undefined);
    assert.deepEqual(parseOpencodeHook('error', { name: 'MessageAbortedError' }).signals, [], 'Esc is not an error');
    const long = parseOpencodeHook('permission', { permission: 'x'.repeat(5000), id: 'per_' + 'a'.repeat(200) }).signals[0] as { title: string; agentRequestId?: string };
    assert.ok(long.title.length <= 400);
    assert.equal(long.agentRequestId, undefined);
    assert.deepEqual(parseOpencodeHook('unknown', {}).signals, []);
  });

  it('the plugin takes Hangar\'s hook variables out of the agent\'s environment when it loads: tools and nested agents never get the token', () => {
    const dir = mkdtempSync(path.join(root, 'env-'));
    assert.deepEqual(envAfterLoad(dir, 'plugin.mjs', opencodePluginSource(['/n'])), { left: [], child: [] });
  });

  it('only OpenCode\'s own startup gets the npm backoff: the plugin takes it out when it loads, and the agent\'s tools never see it', () => {
    const dir = mkdtempSync(path.join(root, 'npm-'));
    const sessionDir = mkdtempSync(path.join(root, 's-'));
    const spec = opencodeAdapter({ platform: 'linux' }).buildLaunch({ install: { executable: '/usr/bin/opencode' }, sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['/n'], env: {} });
    const names = Object.keys(NPM_BACKOFF);
    for (const n of names) assert.equal(spec.env[n], NPM_BACKOFF[n as keyof typeof NPM_BACKOFF], 'OpenCode starts with it');
    const plugin = readFileSync(path.join(sessionDir, OPENCODE_PLUGIN_FILE), 'utf8');
    const probe = path.join(dir, 'probe.mjs');
    writeFileSync(path.join(dir, 'plugin.mjs'), plugin);
    writeFileSync(probe, `await import('./plugin.mjs');
const { execFileSync } = await import('node:child_process');
const names = ${JSON.stringify(names)};
const child = JSON.parse(execFileSync(process.execPath, ['-e', 'console.log(JSON.stringify(' + JSON.stringify(names) + '.filter((k) => k in process.env)))'], { encoding: 'utf8' }));
console.log(JSON.stringify({ left: names.filter((k) => k in process.env), child, kept: process.env.npm_config_registry }));
`);
    const out = JSON.parse(execFileSync(process.execPath, [probe], { env: { ...process.env, ...spec.env, npm_config_registry: 'https://r.example/' }, encoding: 'utf8' })) as { left: string[]; child: string[]; kept: string };
    assert.deepEqual(out, { left: [], child: [], kept: 'https://r.example/' }, 'gone after load; the person\'s own npm settings stay');
    // When the person set npm's retry settings, Hangar adds nothing and the plugin removes nothing.
    const own = opencodeAdapter({ platform: 'linux' }).buildLaunch({ install: { executable: '/usr/bin/opencode' }, sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['/n'], env: { npm_config_fetch_retries: '5' } });
    assert.equal(Object.keys(own.env).some((k) => k.startsWith('npm_')), false);
    assert.match(readFileSync(path.join(sessionDir, OPENCODE_PLUGIN_FILE), 'utf8'), /for \(const name of \[\]\)/);
  });
});
