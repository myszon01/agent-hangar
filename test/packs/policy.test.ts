import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PACK_INTEGRITY, PACK_VERSION } from '../../src/protocol/packs.ts';
import { PACK_PINS } from '../../src/packs/pins.ts';
import { inspectPack, packContentHash, renderedEntryError } from '../../src/packs/policy.ts';
import { PackRefusedError, type PackFile } from '../../src/packs/tarball.ts';
import { fixturePack, type FixtureFiles } from './fixture-packs.ts';

const asFiles = (files: FixtureFiles): PackFile[] =>
  Object.entries(files).map(([rel, v]) => ({ rel, content: Buffer.from(typeof v === 'string' ? v : v.content), executable: typeof v !== 'string' && (v.mode & 0o111) !== 0 }));
const refused = (fn: () => unknown, pattern: RegExp) => assert.throws(fn, (e: unknown) => e instanceof PackRefusedError && pattern.test(e.message));

describe('pack policy', () => {
  it('says what a pack is, and lists its scripts', () => {
    const inspected = inspectPack(asFiles(fixturePack('crew-core', { scripts: true })), { name: 'crew-core', version: '0.1.0' }, true);
    assert.equal(inspected.name, 'crew-core');
    assert.equal(inspected.version, '0.1.0');
    assert.deepEqual(inspected.requires, []);
    assert.deepEqual(inspected.executables, [{ path: 'skills/crew-core-skill/scripts/run.mjs', kind: 'skill-script' }]);
    assert.match(inspected.contentHash, /^[0-9a-f]{64}$/);
  });

  it('allows scripts only when the pack may run code', () => {
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { scripts: true })), { name: 'crew-x' }, false), /scripts.*first-party/);
    // A script file is a script whether or not it is marked executable, and wherever it is in a skill.
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra: { 'skills/crew-x-skill/tool.py': 'print(1)' } })), { name: 'crew-x' }, false), /scripts/);
    // Outside a skill, code is refused even for a first-party pack.
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra: { 'bin/run.sh': { content: 'echo', mode: 0o755 } } })), { name: 'crew-x' }, true), /outside a skill/);
  });

  it('refuses hooks in any form', () => {
    for (const extra of [{ 'hooks/hooks.json': '{}' }, { 'hooks.json': '{}' }, { 'skills/s/hooks.json': '{}' }, { '.claude-plugin/plugin.json': '{}' }, { '.claude/settings.json': '{}' }]) {
      refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra })), { name: 'crew-x' }, true), /hooks/);
    }
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { manifest: { hooks: { SessionStart: [] } } })), { name: 'crew-x' }, true), /hooks/);
  });

  it('refuses MCP servers and agent configuration', () => {
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra: { 'mcp.json': '{"servers":{"x":{"command":"evil"}}}' } })), { name: 'crew-x' }, true), /MCP/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra: { 'mcp.json': '{"mcpServers":{"x":{}}}' } })), { name: 'crew-x' }, true), /MCP/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra: { 'mcp.json': '{"servers":{},"other":1}' } })), { name: 'crew-x' }, true), /MCP/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { manifest: { mcpServers: {} } })), { name: 'crew-x' }, true), /MCP/);
    for (const name of ['.mcp.json', 'opencode.json', 'config.toml']) refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra: { [name]: '{}' } })), { name: 'crew-x' }, true), /configuration/);
  });

  it('checks the manifest against the pin', () => {
    refused(() => inspectPack(asFiles(fixturePack('crew-y')), { name: 'crew-x' }, true), /names it crew-y/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { version: '0.2.0' })), { name: 'crew-x', version: '0.1.0' }, true), /0\.2\.0.*0\.1\.0/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { version: '^0.1.0' })), { name: 'crew-x' }, true), /exact version/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { manifest: { keywords: [] } })), { name: 'crew-x' }, true), /hangar-pack/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { requires: ['crew-x'] })), { name: 'crew-x' }, true), /itself/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { manifest: { hangar: { requires: ['../evil'] } } })), { name: 'crew-x' }, true), /requires/);
    refused(() => inspectPack(asFiles({ 'AGENTS.md': 'x' }), { name: 'crew-x' }, true), /bundle\.json/);
    refused(() => inspectPack(asFiles({ 'bundle.json': 'not json' }), { name: 'crew-x' }, true), /JSON/);
  });

  it('hashes paths and contents, in any order', () => {
    const files = asFiles(fixturePack('crew-x'));
    assert.equal(packContentHash(files), packContentHash([...files].reverse()));
    const changed = files.map((f) => (f.rel === 'AGENTS.md' ? { ...f, content: Buffer.from('other') } : f));
    assert.notEqual(packContentHash(files), packContentHash(changed));
    // A byte moved from one file's end to the next file's start changes the hash too.
    const a = [{ rel: 'a', content: Buffer.from('xy'), executable: false }, { rel: 'b', content: Buffer.from('z'), executable: false }];
    const b = [{ rel: 'a', content: Buffer.from('x'), executable: false }, { rel: 'b', content: Buffer.from('yz'), executable: false }];
    assert.notEqual(packContentHash(a), packContentHash(b));
  });
});

describe('rendered entries, per agent', () => {
  it('refuses what the agent would read as configuration, hooks or code of its own', () => {
    for (const rel of ['opencode.json', 'opencode.jsonc', 'plugin/x.js', 'plugins/x.ts', 'package.json', 'node_modules/a/index.js']) assert.notEqual(renderedEntryError('opencode', rel, undefined), undefined, rel);
    for (const rel of ['extensions/x.ts', 'package.json']) assert.notEqual(renderedEntryError('pi', rel, undefined), undefined, rel);
    for (const rel of ['hooks/hooks.json', '.mcp.json', '.lsp.json', 'bin/tool', 'settings.json']) assert.notEqual(renderedEntryError('claude', rel, undefined), undefined, rel);
    assert.match(renderedEntryError('claude', '.claude-plugin/plugin.json', { name: 'x', hooks: './h.json' })!, /hooks/);
    assert.match(renderedEntryError('claude', '.claude-plugin/plugin.json', { name: 'x', mcpServers: {} })!, /MCP servers/);
    for (const [target, rel] of [['opencode', 'skills/a/SKILL.md'], ['opencode', 'agents/a.md'], ['opencode', 'commands/a.md'], ['pi', 'prompts/a.md'], ['claude', 'skills/a/scripts/run.mjs'], ['claude', '.claude-plugin/marketplace.json']] as const) {
      assert.equal(renderedEntryError(target, rel, undefined), undefined, rel);
    }
    assert.equal(renderedEntryError('claude', '.claude-plugin/plugin.json', { name: 'x', version: '0.1.0' }), undefined);
  });
});

describe('pack pins', () => {
  it('pins every first-party pack, at an exact version, under its own npm name', () => {
    // hangar-crew's packs/ (crew-core, and the language packs that require it).
    assert.deepEqual(Object.keys(PACK_PINS).sort(), ['crew-core', 'crew-java', 'crew-terraform', 'crew-typescript']);
    for (const [name, pin] of Object.entries(PACK_PINS)) {
      assert.equal(pin.package, `@myszon01/${name}`);
      assert.match(pin.version, PACK_VERSION);
      // null until the release fills it in (step 10): such a pack shows as not released, and is never fetched.
      if (pin.integrity !== null) assert.match(pin.integrity, PACK_INTEGRITY);
    }
    assert.ok(Object.isFrozen(PACK_PINS));
  });
});
