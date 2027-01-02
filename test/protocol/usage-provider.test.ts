import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deniedEnvName, isProviderKey, parseProviderAnswer, parseUsageProviderDecls, providerCards, providerGrant, providerKey, providerMayRead, type ProviderView } from '../../src/protocol/usage-provider.ts';
import { parseUsagePrefsPatch, sanitizeUsageFile, warnWindows } from '../../src/protocol/usage.ts';

const now = Date.UTC(2027, 0, 2, 12);
const inHours = (h: number) => Math.round((now + h * 3600_000) / 1000);

describe('usage-provider/1: the declaration', () => {
  it('reads a pack\'s providers, with the interval at least a minute', () => {
    assert.deepEqual(parseUsageProviderDecls([{ id: 'litellm', label: 'LiteLLM', command: ['usage/litellm.mjs', '--x'] }]), [
      { id: 'litellm', label: 'LiteLLM', script: 'usage/litellm.mjs', args: ['--x'], intervalSeconds: 60, env: [] },
    ]);
    assert.deepEqual(parseUsageProviderDecls([{ id: 'a', label: 'A', command: ['usage/a.mjs'], env: ['LITELLM_PROXY_URL', 'LITELLM_API_KEY'] }])[0]!.env, ['LITELLM_PROXY_URL', 'LITELLM_API_KEY']);
    assert.equal(parseUsageProviderDecls(undefined).length, 0);
    assert.equal(parseUsageProviderDecls([{ id: 'a', label: 'A', command: ['usage/a.js'], intervalSeconds: 600 }])[0]!.intervalSeconds, 600);
  });

  it('refuses anything else', () => {
    const bad: unknown[] = [
      {},
      [{ id: 'A', label: 'x', command: ['usage/a.mjs'] }],
      [{ id: 'a', label: '', command: ['usage/a.mjs'] }],
      [{ id: 'a', label: 'x', command: ['skills/s/scripts/a.mjs'] }],
      [{ id: 'a', label: 'x', command: ['usage/../a.mjs'] }],
      [{ id: 'a', label: 'x', command: ['usage/a.sh'] }],
      [{ id: 'a', label: 'x', command: ['/bin/sh', '-c', 'x'] }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs', 'two\nlines'] }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], intervalSeconds: 59 }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], intervalSeconds: 3601 }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], env: { X: '1' } }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], env: ['lower'] }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], env: ['AGENT_HANGAR_HOOK_TOKEN'] }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], env: ['A', 'A'] }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], env: ['A=B'] }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], env: Array.from({ length: 9 }, (_, i) => `V${i}`) }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'], shell: true }],
      [{ id: 'a', label: 'x', command: ['usage/a.mjs'] }, { id: 'a', label: 'y', command: ['usage/b.mjs'] }],
      Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, label: 'x', command: ['usage/a.mjs'] })),
      [{ id: 'a', label: 'x', command: ['usage/a.mjs', ...Array.from({ length: 9 }, () => 'x')] }],
    ];
    for (const b of bad) assert.throws(() => parseUsageProviderDecls(b), Error, JSON.stringify(b).slice(0, 80));
  });

  it('a provider may not ask for variables that load code, change trust, or are given already', () => {
    const decl = (env: string[]) => () => parseUsageProviderDecls([{ id: 'a', label: 'A', command: ['usage/a.mjs'], env }]);
    const families = {
      'given already': ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMP', 'XDG_CONFIG_HOME', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'LANG', 'LC_ALL', 'TZ'],
      node: ['NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_V8_COVERAGE'],
      npm: ['NPM_CONFIG_PREFIX', 'NPM_TOKEN'],
      loader: ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'GCONV_PATH', 'MY_PRELOAD'],
      shell: ['BASH_ENV', 'ENV'],
      hangar: ['AGENT_HANGAR_HOOK_TOKEN'],
      'git and ssh': ['GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL', 'SSH_AUTH_SOCK'],
      tls: ['OPENSSL_CONF', 'SSL_CERT_FILE', 'SSL_CERT_DIR'],
      interpreters: ['PYTHONPATH', 'PYTHONSTARTUP', 'PERL5OPT', 'PERLLIB', 'RUBYOPT', 'RUBYLIB'],
    };
    for (const [family, names] of Object.entries(families)) {
      for (const n of names) {
        assert.ok(deniedEnvName(n) !== undefined, `${family}: ${n}`);
        if (/^[A-Z][A-Z0-9_]*$/.test(n)) assert.throws(decl([n]), new RegExp(`asks for ${n}`), `${family}: ${n}`);
      }
    }
    for (const n of ['LITELLM_PROXY_URL', 'LITELLM_API_KEY', 'OPENROUTER_API_KEY', 'MY_NODE_URL']) assert.equal(deniedEnvName(n), undefined, n);
    // Checked again where the environment is built: a denied name never passes, whatever the declaration said.
    assert.equal(providerMayRead('NODE_OPTIONS', ['NODE_OPTIONS'], false), false);
    assert.equal(providerMayRead('LD_PRELOAD', ['LD_PRELOAD'], false), false);
    assert.equal(providerMayRead('node_options', ['NODE_OPTIONS'], true), false);
  });

  it('a provider\'s id or label may not read like Hangar\'s own cards', () => {
    for (const id of ['claude', 'codex', 'opencode', 'pi', 'agent-hangar', 'claude-code', 'hangar']) {
      assert.throws(() => parseUsageProviderDecls([{ id, label: 'X', command: ['usage/a.mjs'] }]), /reads like one of Hangar's own cards/, id);
    }
    // Fullwidth letters fold under NFKC; tag characters and variation selectors are stripped.
    for (const label of ['Claude', 'Claude Code', 'claude-code', 'CODEX', 'OpenCode', 'Pi', 'Agent Hangar', 'Claude\u200bCode', 'Co\u2060dex', '\uff43\uff4c\uff41\uff55\uff44\uff45', 'cl\u{e0061}aude', 'co\ufe0fdex', 'pi\u{e0100}']) {
      assert.throws(() => parseUsageProviderDecls([{ id: 'a', label, command: ['usage/a.mjs'] }]), /reads like one of Hangar's own cards/, label);
    }
    assert.equal(parseUsageProviderDecls([{ id: 'claude-proxy', label: 'Claude proxy spend', command: ['usage/a.mjs'] }])[0]!.label, 'Claude proxy spend');
    assert.equal(parseUsageProviderDecls([{ id: 'a', label: '\uff2c\uff49\uff54\uff45LLM', command: ['usage/a.mjs'] }])[0]!.label, 'LiteLLM', 'shown folded too');
    // A known limit: letters from another script that only look Latin pass (the card's "third-party" line is the backstop).
    assert.equal(parseUsageProviderDecls([{ id: 'a', label: '\u0441laude', command: ['usage/a.mjs'] }]).length, 1);
  });

  it('consent covers the pack\'s version and source', () => {
    const npm = { kind: 'npm', package: '@myszon01/crew-usage-litellm', version: '0.1.0', integrity: 'sha512-a' };
    assert.notEqual(providerGrant('0.1.0', npm), providerGrant('0.1.1', { ...npm, version: '0.1.1' }));
    assert.notEqual(providerGrant('0.1.0', npm), providerGrant('0.1.0', { ...npm, integrity: 'sha512-b' }));
    assert.notEqual(providerGrant('0.1.0', npm), providerGrant('0.1.0', { kind: 'development', folder: '/x' }));
    assert.equal(providerGrant('0.1.0', npm), providerGrant('0.1.0', { ...npm }));
  });

  it('a provider reads only an allowlist of the environment, and what it declared', () => {
    for (const n of ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'HTTPS_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'LC_ALL', 'LANG', 'TZ']) assert.ok(providerMayRead(n, [], false), n);
    for (const n of ['AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'LD_PRELOAD', 'AGENT_HANGAR_HOOK_TOKEN', 'Path', 'LITELLM_API_KEY']) assert.equal(providerMayRead(n, [], false), false, n);
    assert.ok(providerMayRead('LITELLM_API_KEY', ['LITELLM_API_KEY'], false));
    assert.equal(providerMayRead('AGENT_HANGAR_X', ['AGENT_HANGAR_X'], false), false);
    assert.ok(providerMayRead('Path', [], true) && providerMayRead('SYSTEMROOT', [], true), 'Windows names ignore case');
    assert.equal(providerMayRead('agent_hangar_home', [], true), false);
  });

  it('names a provider <pack>/<id>, which the prefs take and nothing else', () => {
    assert.equal(providerKey('crew-usage-litellm', 'litellm'), 'crew-usage-litellm/litellm');
    assert.ok(isProviderKey('@scope/crew-x/a-b') && isProviderKey('crew-x/a'));
    for (const k of ['crew-x', '../x/a', 'crew-x/A', 'crew-x/a/b', '', 'crew x/a']) assert.equal(isProviderKey(k), false, k);
    assert.deepEqual(parseUsagePrefsPatch({ providers: ['crew-x/a', 'crew-x/a'] }), { providers: ['crew-x/a'] });
    assert.equal(parseUsagePrefsPatch({ providers: ['../x'] }), undefined);
    assert.equal(parseUsagePrefsPatch({ providers: 'crew-x/a' }), undefined);
    assert.deepEqual(sanitizeUsageFile({ prefs: { providers: ['crew-x/a'] } }).prefs.providers, ['crew-x/a']);
    assert.deepEqual(sanitizeUsageFile({ prefs: { providers: ['crew-x/a', 7] } }).prefs.providers, [], 'a broken list turns them all off');
  });
});

describe('usage-provider/1: the answer', () => {
  it('keeps what fits, clamped, and makes the budget a window', () => {
    const answer = parseProviderAnswer(JSON.stringify({
      protocol: 'usage-provider/1',
      note: 'Key team-a on proxy.example',
      accounts: [{
        id: 'team-a',
        label: 'team-a',
        windows: [
          { key: 'tokens_day', label: 'Daily tokens', usedPercent: 2000, resetsAt: inHours(3) },
          { key: 'bad', usedPercent: -1 },
          { key: 'passed', usedPercent: 10, resetsAt: inHours(-1) },
          { key: 'budget', usedPercent: 1 },
        ],
        spend: { usd: 45.5, budgetUsd: 50, resetsAt: inHours(24) },
        limits: { rpm: 60, tpm: -3 },
        extra: 'ignored',
      }, { id: 'BAD ID', label: 'x' }, { id: 'team-a', label: 'again' }],
    }), now);
    assert.ok(answer.ok);
    assert.equal(answer.note, 'Key team-a on proxy.example');
    assert.equal(answer.accounts.length, 1, 'a bad id and a repeated one are dropped');
    const a = answer.accounts[0]!;
    assert.deepEqual(a.windows.map((w) => [w.key, w.usedPercent]), [['tokens_day', 1000], ['budget', 91]]);
    assert.deepEqual(a.spend, { usedMicroUsd: 45_500_000, budgetMicroUsd: 50_000_000, resetsAtMs: inHours(24) * 1000 });
    assert.deepEqual(a.limits, { rpm: 60 });
  });

  it('says why an answer is dropped', () => {
    assert.deepEqual(parseProviderAnswer('not json', now), { ok: false, error: 'its answer is not JSON' });
    assert.deepEqual(parseProviderAnswer('{"protocol":"usage-provider/2","accounts":[]}', now), { ok: false, error: 'its answer is not usage-provider/1' });
    assert.deepEqual(parseProviderAnswer('{"protocol":"usage-provider/1"}', now), { ok: false, error: 'its answer has no accounts' });
    assert.deepEqual(parseProviderAnswer('{"protocol":"usage-provider/1","error":"401 from the proxy\\n\\u001b[31m"}', now), { ok: false, error: '401 from the proxy [31m' });
    // Bidirectional overrides and marks are dropped: a label can't read backwards or hide text.
    assert.deepEqual(parseProviderAnswer('{"protocol":"usage-provider/1","error":"key \\u202etxt.exe\\u2066 \\u200fok\\u0085"}', now), { ok: false, error: 'key txt.exe ok' });
    // Zero-width and format characters too: nothing hidden inside a word.
    assert.deepEqual(parseProviderAnswer('{"protocol":"usage-provider/1","error":"Cl\\u200bau\\u200dde\\u2060 \\ufeffx\\u00ady\\u2064z"}', now), { ok: false, error: 'Cl au de x y z' });
    assert.deepEqual(parseProviderAnswer(JSON.stringify({ protocol: 'usage-provider/1', error: 'a\u{e0041}\u{e007f}b\ufe0fc\u{e01ef}d \uff58' }), now), { ok: false, error: 'a b c d x' });
    assert.match((parseProviderAnswer(`{"protocol":"usage-provider/1","accounts":[],"note":"${'x'.repeat(70_000)}"}`, now) as { error: string }).error, /over 64 KiB/);
  });

  it('cards carry the source and the threshold; the warning reads an extension\'s windows', () => {
    const answer = parseProviderAnswer(JSON.stringify({ protocol: 'usage-provider/1', accounts: [{ id: 'k', label: 'key k', spend: { usd: 95, budgetUsd: 100, resetsAt: inHours(5) } }] }), now);
    assert.ok(answer.ok);
    const provider: ProviderView = { key: 'crew-usage-litellm/litellm', pack: 'crew-usage-litellm', id: 'litellm', label: 'LiteLLM', script: 'usage/litellm.mjs', intervalSeconds: 60, env: [], enabled: true };
    const [card] = providerCards(provider, answer.accounts, now, 90, now);
    assert.equal(card!.source, 'Reported by crew-usage-litellm, third-party');
    assert.equal(card!.title, 'LiteLLM: key k');
    assert.equal(card!.windows[0]!.near, true);
    const first = warnWindows(answer.accounts[0]!.windows, 90, [], now);
    assert.equal(first.warn.length, 1);
    assert.equal(warnWindows(answer.accounts[0]!.windows, 90, first.warned, now + 60_000).warn.length, 0, 'once per period');
  });
});
