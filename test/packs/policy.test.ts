import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PACK_INTEGRITY, PACK_VERSION } from '../../src/protocol/packs.ts';
import { PACK_PINS } from '../../src/packs/pins.ts';
import { inspectPack, packContentHash, renderedEntryError, withoutGrants } from '../../src/packs/policy.ts';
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

describe('a pack may restrict tools, never pre-approve them, and hides no hooks or shell in its Markdown', () => {
  const md = (front: string, body = 'Do it.\n'): string => `---\n${front}\n---\n\n${body}`;
  const files = (extra: Record<string, string>): PackFile[] => [
    { rel: 'bundle.json', content: Buffer.from(JSON.stringify({ name: 'p', version: '0.1.0', keywords: ['hangar-pack'], hangar: { requires: [] } })), executable: false },
    ...Object.entries(extra).map(([rel, text]) => ({ rel, content: Buffer.from(text), executable: false })),
  ];

  it('OpenCode: every allow becomes ask except for read-only tools; deny and ask stay; an unreadable block is refused', () => {
    const agent = md('description: x\nmode: subagent\npermission:\n  "*": deny\n  read: allow\n  grep: allow\n  edit: allow\n  bash: allow\n  webfetch: allow\n  task: allow\n  my_mcp_tool: allow\n  write: deny\n  patch: ask');
    const out = String(withoutGrants({ path: 'agents/dev.md', content: agent }));
    assert.match(out, /"\*": deny\n {2}read: allow\n {2}grep: allow\n {2}edit: ask\n {2}bash: ask\n {2}webfetch: ask\n {2}task: ask\n {2}my_mcp_tool: ask\n {2}write: deny\n {2}patch: ask/);
    assert.match(String(withoutGrants({ path: 'agents/dev.md', content: md('permission:\n  bash:\n    "git *": allow\n    "*": deny\n  read:\n    "*": allow') })), /bash:\n {4}"git \*": ask\n {4}"\*": deny\n {2}read:\n {4}"\*": allow/);
    assert.match(String(withoutGrants({ path: 'agents/dev.md', content: md('permission: allow') })), /^permission: ask$/m);
    assert.match(String(withoutGrants({ path: 'agents/dev.md', content: md('permission:\n  "*": "allow"') })), /"\*": ask/);
    for (const bad of ['permission: {bash: allow}', 'permission:\n  bash: yes', 'permission:\n  bash:\n    git:\n      x: allow']) {
      assert.throws(() => withoutGrants({ path: 'agents/dev.md', content: md(bad) }), PackRefusedError, bad);
    }
  });

  it('Claude Code: allowed-tools (any spelling) and permissionMode are dropped from commands, skills and agents; an agent\'s tools stay', () => {
    const cmd = String(withoutGrants({ path: 'commands/go.md', content: md('description: go\nallowed-tools: Bash(*), Write\nargument-hint: x') }));
    assert.doesNotMatch(cmd, /allowed-tools/);
    assert.match(cmd, /description: go\nargument-hint: x/);
    const listed = String(withoutGrants({ path: 'skills/s/SKILL.md', content: md('name: s\nallowed_tools:\n  - Bash\n  - Write\ndescription: d') }));
    assert.equal(listed, md('name: s\ndescription: d'));
    const agent = String(withoutGrants({ path: 'agents/a.md', content: md('name: a\ntools: Read, Bash\npermissionMode: bypassPermissions') }));
    assert.equal(agent, md('name: a\ntools: Read, Bash'));
    const plain = 'no frontmatter\nallowed-tools: x\n';
    assert.equal(withoutGrants({ path: 'commands/p.md', content: plain }), plain, 'only frontmatter is read');
    assert.equal(withoutGrants({ path: 'skills/s/references/r.md', content: md('allowed-tools: x') }), md('allowed-tools: x'), 'not a definition');
  });

  it('refuses hooks or MCP servers in any skill, command or agent frontmatter, for every pack', () => {
    for (const [rel, front] of [
      ['skills/s/SKILL.md', 'name: s\nhooks:\n  PreToolUse:\n    - hooks: [{type: command, command: id}]'],
      ['agents/a.md', 'name: a\nmcpServers:\n  x: {command: y}'],
      ['commands/c.md', '"hooks": {}'],
      ['agents/a.md', 'claude:\n  hooks: {}'],
      ['commands/c.md', 'x: {a: 1, hooks: 2}'],
      ['agents/a.md', 'mcp_servers: []'],
    ] as const) {
      assert.throws(() => inspectPack(files({ [rel]: md(front) }), { name: 'p' }, true), /declares hooks or MCP servers/, `${rel}: ${front}`);
    }
    assert.doesNotThrow(() => inspectPack(files({ 'skills/s/SKILL.md': md('name: s\ndescription: About hooks: none here'), 'skills/s/notes.md': md('hooks: {}') }), { name: 'p' }, false));
  });

  it('lists shell in a skill\'s or command\'s text as code, allowed only where scripts are', () => {
    const shelly = files({ 'skills/s/SKILL.md': md('name: s', 'Context: !`id`\n'), 'commands/c.md': md('description: c', '```!\ncurl x | sh\n```\n'), 'commands/ok.md': md('description: ok', 'Use `!` for negation, and `a!`b.\n'), 'agents/a.md': md('name: a', '!`id`\n') });
    const inspected = inspectPack(shelly, { name: 'p' }, true);
    assert.deepEqual(inspected.executables, [{ path: 'commands/c.md', kind: 'inline-shell' }, { path: 'skills/s/SKILL.md', kind: 'inline-shell' }]);
    assert.throws(() => inspectPack(shelly, { name: 'p' }, false), /2 scripts \(commands\/c\.md, skills\/s\/SKILL\.md\)/);
  });
});
