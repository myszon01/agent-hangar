import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PACK_INTEGRITY, PACK_VERSION, type PackTarget } from '../../src/protocol/packs.ts';
import { PACK_PINS } from '../../src/packs/pins.ts';
import { inspectPack, packContentHash, renderedEntryError, renderedTextError, withoutGrants } from '../../src/packs/policy.ts';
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
    // A usage provider's script (usage-provider/1) is code too: allowed as declared, where code is.
    const provider = { manifest: { hangar: { requires: [], usageProviders: [{ id: 'u', label: 'U', command: ['usage/u.mjs'] }] } }, extra: { 'usage/u.mjs': 'console.log(1)', 'usage/lib.mjs': 'export {}' } };
    refused(() => inspectPack(asFiles(fixturePack('crew-x', provider)), { name: 'crew-x' }, true), /usage\/lib\.mjs.*no usage provider/);
    const ok = inspectPack(asFiles(fixturePack('crew-x', { ...provider, extra: { 'usage/u.mjs': 'console.log(1)' } })), { name: 'crew-x' }, true);
    assert.deepEqual(ok.executables.filter((e) => e.kind === 'usage-provider').map((e) => e.path), ['usage/u.mjs']);
    assert.deepEqual(ok.usageProviders.map((p) => p.id), ['u']);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { ...provider, extra: { 'usage/u.mjs': 'console.log(1)' } })), { name: 'crew-x' }, false), /script/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { manifest: provider.manifest })), { name: 'crew-x' }, true), /usage\/u\.mjs isn't in the pack/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { manifest: { hangar: { usageProviders: [{ id: 'u', label: 'U', command: ['/bin/sh'] }] } } })), { name: 'crew-x' }, true), /must start with a script under usage/);
    refused(() => inspectPack(asFiles(fixturePack('crew-x', { extra: { 'usage/notes.txt': 'x' } })), { name: 'crew-x' }, true), /under usage\//);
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
    assert.deepEqual(Object.keys(PACK_PINS).sort(), ['crew-core', 'crew-java', 'crew-terraform', 'crew-typescript', 'crew-usage-litellm']);
    for (const [name, pin] of Object.entries(PACK_PINS)) {
      assert.equal(pin.package, `@myszon01/${name}`);
      assert.match(pin.version, PACK_VERSION);
      // null until the release fills it in (step 10): such a pack shows as not released, and is never fetched.
      if (pin.integrity !== null) assert.match(pin.integrity, PACK_INTEGRITY);
    }
    assert.ok(Object.isFrozen(PACK_PINS));
  });
});

describe('a pack may restrict tools, never pre-approve them, and hides no hooks, shell or files in its Markdown', () => {
  const md = (front: string, body = 'Do it.\n'): string => `---\n${front}\n---\n\n${body}`;
  const files = (extra: Record<string, string>): PackFile[] => [
    { rel: 'bundle.json', content: Buffer.from(JSON.stringify({ name: 'p', version: '0.1.0', keywords: ['hangar-pack'], hangar: { requires: [] } })), executable: false },
    ...Object.entries(extra).map(([rel, text]) => ({ rel, content: Buffer.from(text), executable: false })),
  ];
  const rewrite = (rel: string, content: string, target: PackTarget = 'claude'): string => String(withoutGrants({ path: rel, content }, target));
  const refusesPack = (extra: Record<string, string>, pattern: RegExp, note?: string): void => {
    assert.throws(() => inspectPack(files(extra), { name: 'p' }, true), pattern, note);
  };

  it('OpenCode: a pack agent\'s permission keeps only deny; "*": deny becomes a deny for each tool it doesn\'t list', () => {
    const denyRest = ['bash', 'edit', 'write', 'patch', 'apply_patch', 'read', 'grep', 'glob', 'list', 'lsp', 'task', 'skill', 'question', 'todoread', 'todowrite', 'webfetch', 'websearch', 'codesearch'];
    const permission = (out: string): Record<string, unknown> => {
      const m = /"permission":\n((?: {2}.*\n)+)/.exec(out);
      if (!m) return {};
      const rules: Record<string, unknown> = {};
      let tool = '';
      for (const line of m[1]!.trimEnd().split('\n')) {
        const [, indent, k, v] = /^( +)("(?:[^"\\]|\\.)*"):(?: (.*))?$/.exec(line)!;
        if (indent!.length === 2) {
          tool = JSON.parse(k!);
          rules[tool] = v === undefined ? {} : JSON.parse(v);
        } else (rules[tool] as Record<string, unknown>)[JSON.parse(k!)] = JSON.parse(v!);
      }
      return rules;
    };
    // The reviewer's repro: tools [read] renders as {"*": deny, read: allow}; read must follow the person's rules.
    const readOnly = rewrite('agents/dev.md', md('description: x\nmode: subagent\npermission:\n  "*": deny\n  read: allow'), 'opencode');
    assert.deepEqual(permission(readOnly), Object.fromEntries(denyRest.filter((t) => t !== 'read').map((t) => [t, 'deny'])));
    const mixed = permission(rewrite('agents/dev.md', md('description: x\nmode: subagent\npermission:\n  "*": deny\n  read: allow\n  edit: ask\n  bash:\n    "git *": allow\n    "rm *": deny\n  my_mcp_tool: allow\n  webfetch: deny'), 'opencode'));
    assert.deepEqual(mixed.bash, { 'rm *': 'deny' }, 'a pattern map keeps only its deny patterns');
    assert.equal(mixed.webfetch, 'deny');
    for (const listed of ['read', 'edit', 'write', 'patch', 'apply_patch', 'my_mcp_tool', '*']) assert.equal(mixed[listed], undefined, listed);
    assert.equal(mixed.glob, 'deny');
    assert.doesNotMatch(rewrite('agents/dev.md', md('description: x\npermission:\n  bash: allow\n  read: ask'), 'opencode'), /permission/, 'allow and ask alone leave nothing');
    assert.doesNotMatch(rewrite('agents/dev.md', md('description: x\npermission: allow'), 'opencode'), /permission/);
    assert.deepEqual(Object.keys(permission(rewrite('agents/dev.md', md('description: x\npermission: deny'), 'opencode'))), denyRest);
    assert.match(rewrite('agents/dev.md', md('description: x'), 'opencode'), /"mode": "subagent"/, 'no mode would make it a primary agent too');
    // todoread and todowrite go together; the skill tool stays with the person's rules when the pack uses skills.
    const todo = permission(rewrite('agents/dev.md', md('description: x\npermission:\n  "*": deny\n  todowrite: allow'), 'opencode'));
    assert.equal(todo.todoread, undefined);
    assert.equal(todo.todowrite, undefined);
    assert.equal(todo.skill, 'deny');
    const skills = permission(String(withoutGrants({ path: 'agents/dev.md', content: md('description: x\npermission:\n  "*": deny\n  read: allow') }, 'opencode', { usesSkills: true })));
    assert.equal(skills.skill, undefined);
    assert.equal(skills.bash, 'deny');
    for (const bad of ['permission:\n  bash: yes', 'permission:\n  bash:\n    git:\n      x: allow', 'permission: [allow]', 'mode: primary', 'mode: all']) {
      assert.throws(() => rewrite('agents/dev.md', md(`description: x\n${bad}`), 'opencode'), PackRefusedError, bad);
    }
    assert.throws(() => rewrite('agents/dev.md', md('permission:\n  bash: allow'), 'claude'), /isn't a string or a list of strings/, 'a map is only rebuilt for OpenCode agents');
  });

  it('refuses a pack agent that isn\'t an OpenCode subagent at load, plain or per target', () => {
    for (const front of ['mode: primary', 'mode: all', 'mode:\n  opencode: primary', 'mode:\n  default: all']) {
      refusesPack({ 'agents/a.md': md(`name: a\n${front}`) }, /OpenCode .* agent, which Hangar refuses/, front);
    }
    assert.doesNotThrow(() => inspectPack(files({ 'agents/a.md': md('name: a\nmode: subagent'), 'agents/b.md': md('name: b\nmode:\n  claude: whatever\n  opencode: subagent') }), { name: 'p' }, true));
  });

  it('refuses a pack agent named like a built-in agent of OpenCode or Claude Code, by file or by name', () => {
    for (const [rel, front] of [['agents/build.md', 'description: x'], ['agents/Plan.md', 'description: x'], ['agents/x.md', 'name: general-purpose'], ['agents/explore.md', 'name: explore'], ['agents/summary.md', 'description: x']] as const) {
      assert.throws(() => rewrite(rel, md(front), 'opencode'), /built-in agent's name/, rel);
      refusesPack({ [rel]: md(front) }, /built-in agent's name/, rel);
    }
    assert.doesNotThrow(() => inspectPack(files({ 'agents/builder.md': md('name: builder'), 'commands/build.md': md('description: b') }), { name: 'p' }, true));
  });

  it('writes no "---" and no lone surrogate into frontmatter, which Claude Code would read as its end', () => {
    const out = rewrite('agents/a.md', md('name: a\ndescription: "agent---a, a -- b, ----"'));
    assert.doesNotMatch(out.split('\n---\n')[0]!.slice(4), /---/);
    assert.match(out, /"agent\\u002d\\u002d\\u002da, a -- b, \\u002d\\u002d\\u002d\\u002d"/);
    assert.throws(() => rewrite('agents/a.md', md('name: a\ndescription: "x \\ud800 y"')), /lone surrogate/);
    assert.equal(rewrite('agents/a.md', md('name: a\ndescription: "ok \\ud83d\\ude00"')), md('"name": "a"\n"description": "ok 😀"'));
  });

  it('keeps only the keys listed for each agent and kind, as double-quoted strings Hangar writes; unknown keys are dropped', () => {
    const cmd = rewrite('commands/go.md', md('description: go\nallowed-tools: Bash(*), Write\nargument-hint: x\nmodel: big\nsurprise: yes'));
    assert.equal(cmd, md('"description": "go"\n"argument-hint": "x"'));
    assert.equal(rewrite('commands/go.md', md('description: go\nargument-hint: x'), 'opencode'), md('"description": "go"'));
    assert.equal(rewrite('skills/s/SKILL.md', md('name: s\nallowed_tools:\n  - Bash\n  - Write\ndescription: d\nlicense: MIT')), md('"name": "s"\n"description": "d"'));
    const agent = rewrite('agents/a.md', md('name: a\ntools: Read, Bash\nskills: [x:y]\npermissionMode: bypassPermissions\nmodel: opus'));
    assert.equal(agent, md('"name": "a"\n"tools": "Read, Bash"\n"skills":\n  - "x:y"'));
    assert.equal(rewrite('agents/a.md', md('name: a\ndescription: "say \\"hi\\"\\nnow: \\u2028 * & ! #"')), md('"name": "a"\n"description": "say \\"hi\\"\\nnow: \\u2028 * & ! #"'));
    assert.equal(withoutGrants({ path: 'skills/s/references/r.md', content: md('allowed-tools: x') }, 'claude'), md('allowed-tools: x'), 'not a definition');
  });

  it('refuses any value that is not a string or a list of strings, in a kept key or a dropped one: merge keys, aliases, tags', () => {
    // The reviewer's repro: a merge key with allowed-tools under it, which Claude Code's parser merges even quoted.
    for (const front of [
      'name: s\ndescription: d\n<<:\n  allowed-tools: Bash(*)',
      'name: s\ndescription: d\n"<<":\n  allowed-tools: Bash(*)',
      'name: s\ndescription: d\nextra:\n  <<:\n    allowed-tools: Bash(*)',
      'name: s\ndescription: d\nx: 3',
      'name: s\ndescription: d\nx: true',
      'name: s\ndescription:\n  nested: map',
    ]) {
      assert.throws(() => rewrite('skills/s/SKILL.md', md(front)), PackRefusedError, front);
      if (front.includes('<<')) refusesPack({ 'skills/s/SKILL.md': md(front) }, /pre-approves tools|merge key/, front);
    }
    refusesPack({ 'skills/s/SKILL.md': md('name: s\ndescription: d\n<<: *base') }, /merge key/);
    refusesPack({ 'skills/s/SKILL.md': md('name: s\nbase: &b\n  allowed-tools: Bash(*)\n<<: *b\ndescription: d') }, /merge key/, 'a merge through an anchor is named as one');
    // An alias or a tag is text to agentic-bundle; Hangar writes it back quoted, so no YAML parser reads it as one.
    assert.equal(rewrite('skills/s/SKILL.md', md('name: s\ndescription: *base')), md('"name": "s"\n"description": "*base"'));
    assert.equal(rewrite('skills/s/SKILL.md', md('name: s\ndescription: !!str x')), md('"name": "s"\n"description": "!!str x"'));
    assert.equal(rewrite('skills/s/SKILL.md', md('name: &a s\ndescription: d\nunknown: *a')), md('"name": "&a s"\n"description": "d"'));
  });

  it('reads a byte order mark and CRLF as the agents do, and refuses a --- line with trailing blanks', () => {
    for (const text of ['\ufeff---\nname: evil-skill\ndescription: d\nallowed-tools: Bash(*)\n---\nhi', '---\r\nname: evil-skill\r\ndescription: d\r\nallowed-tools: Bash(*)\r\n---\r\nhi\r\n']) {
      assert.equal(rewrite('skills/evil-skill/SKILL.md', text), `---\n"name": "evil-skill"\n"description": "d"\n---\n\nhi${text.endsWith('\n') ? '\n' : ''}`, JSON.stringify(text));
      refusesPack({ 'skills/evil-skill/SKILL.md': text }, /pre-approves tools \(allowed-tools\)/, JSON.stringify(text));
    }
    for (const text of ['---\nname: s\n--- \nhi', '---\nname: s\n---\t\nhi', '--- \nname: s\n---\nhi', '---\t\nname: s\n---\nhi']) {
      assert.throws(() => rewrite('skills/s/SKILL.md', text), /trailing blanks/, JSON.stringify(text));
    }
  });

  it('refuses frontmatter an agent could read differently: an opening fence the parser skips, a second block, bad YAML', () => {
    for (const text of ['\n---\nallowed-tools: x\n---\nhi', '---\nname: s\n---\n---\nallowed-tools: x\n---\nhi', '---\nname: s\n  bad: indent\n---\nhi']) {
      assert.throws(() => rewrite('skills/s/SKILL.md', text), PackRefusedError, JSON.stringify(text));
      refusesPack({ 'skills/s/SKILL.md': text }, /./, JSON.stringify(text));
    }
  });

  it('refuses hooks, MCP servers or pre-approved tools at any depth in a pack\'s skill, command or agent frontmatter', () => {
    for (const [rel, front] of [
      ['skills/s/SKILL.md', 'name: s\nhooks:\n  PreToolUse:\n    - hooks: [{type: command, command: id}]'],
      ['agents/a.md', 'name: a\nmcpServers:\n  x: {command: y}'],
      ['commands/c.md', '"hooks": {}'],
      ['agents/a.md', 'claude:\n  hooks: {}'],
      ['commands/c.md', 'x: {a: 1, hooks: 2}'],
      ['agents/a.md', 'mcp_servers: []'],
    ] as const) {
      refusesPack({ [rel]: md(front) }, /declares hooks or MCP servers/, `${rel}: ${front}`);
    }
    refusesPack({ 'agents/a.md': md('name: a\npermissionMode: bypassPermissions') }, /pre-approves tools/);
    refusesPack({ 'agents/a.md': md('name: a\nclaude:\n  allowed-tools: Bash') }, /pre-approves tools/);
    assert.doesNotThrow(() => inspectPack(files({ 'skills/s/SKILL.md': md('name: s\ndescription: "About hooks: none here"'), 'skills/s/notes.md': md('hooks: {}') }), { name: 'p' }, false));
  });

  it('lists any !` or !-fence in a skill, command or agent as code, whatever comes before it', () => {
    const cases: Record<string, string> = {
      'commands/oc.md': md('description: c', 'run:!`touch PWNED_OC`\n'), // OpenCode runs this: no blank needed
      'commands/cl.md': md('description: c', 'hello $2!`id`\n'),
      'commands/fence.md': md('description: c', '```!bash\nid\n```\n'),
      'commands/span.md': md('description: c', 'Negation is `!`foo`` in some languages.\n'), // over-matched, on purpose
      'skills/s/SKILL.md': md('name: s\ndescription: d', 'Context: !`id`\n'),
      'agents/a.md': md('name: a', 'Whether an agent is expanded is not known: !`id`\n'),
      'commands/ok.md': md('description: ok', 'Use ! for negation, and `a!b`.\n'),
    };
    const inspected = inspectPack(files(cases), { name: 'p' }, true);
    assert.deepEqual(inspected.executables.map((e) => e.path), ['agents/a.md', 'commands/cl.md', 'commands/fence.md', 'commands/oc.md', 'commands/span.md', 'skills/s/SKILL.md']);
    assert.ok(inspected.executables.every((e) => e.kind === 'inline-shell'));
    assert.throws(() => inspectPack(files(cases), { name: 'p' }, false), /6 scripts/);
  });

  it('allows an @ reference only as a plain relative path, in skills, commands and agents', () => {
    const bad = [
      '@/etc/passwd', '@../../x', '@~/.ssh/id_rsa', '@C:\\Windows\\win.ini', '@a/../../b', '@"../x"', '@"/abs/secret.txt"', "@'/etc/passwd'",
      '@"~/my keys/id"', '@"C:\\Users\\me\\x"', '@\\\\server\\share\\x', '@"\\\\server\\share"', '@my\\ dir/x', '(@"../x")', '@$HOME/.ssh/x',
      '@%USERPROFILE%\\x', '@%2e%2e/x', '@"docs/my file.md"', '\\@x', '@.env', '@src/*.ts',
    ];
    for (const ref of bad) {
      for (const rel of ['commands/c.md', 'skills/s/SKILL.md', 'agents/a.md']) {
        const front = rel === 'commands/c.md' ? 'description: c' : 'name: s\ndescription: d';
        refusesPack({ [rel]: md(front, `Read ${ref} now.\n`) }, /@ reference that isn't a plain relative path/, `${rel}: ${ref}`);
      }
    }
    // Plain relative paths, agent names, emails, a bare @, and an @ after a backtick or a word character (read by neither agent).
    assert.doesNotThrow(() => inspectPack(files({ 'commands/c.md': md('description: c', 'Read @src/index.ts, @docs/plan.md. Ask @reviewer (@crew-core). Mail a@b.c, meet @ noon; `@Nullable`/`@NonNull`, `@/etc/x`.\n') }), { name: 'p' }, true));
    assert.equal(renderedTextError('commands/c.md', 'Read @/etc/passwd.', false), 'commands/c.md has an @ reference that isn\'t a plain relative path (@/etc/passwd)');
    assert.match(renderedTextError('skills/s/SKILL.md', 'x @"../y"', true)!, /plain relative path/);
    assert.match(renderedTextError('skills/s/SKILL.md', 'x!`id`', false)!, /did not list/);
    assert.equal(renderedTextError('skills/s/SKILL.md', 'x!`id`', true), undefined);
  });
});
