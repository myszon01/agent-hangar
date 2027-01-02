import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { namespacedName, packOrder, packPathError, packText } from '../../src/protocol/packs.ts';
import type { PackPin } from '../../src/packs/pins.ts';
import type { Entry } from '../../src/packs/bundle-adapter.ts';
import { PackStore, integrityOf, writeEntry, type TarballFetcher } from '../../src/packs/store.ts';
import { PackRefusedError } from '../../src/packs/tarball.ts';
import { fixturePack, packTarball, writeFixture } from './fixture-packs.ts';

const root = mkdtempSync(path.join(tmpdir(), 'hangar-packs-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => path.join(root, `t${++n}`);

/** Fixture packs as npm tarballs, with pins carrying their own hashes, and a fetcher that counts its calls. */
function pinned(packs: Record<string, Buffer>, override: Partial<Record<string, Partial<PackPin>>> = {}) {
  const pins: Record<string, PackPin> = {};
  for (const [name, tgz] of Object.entries(packs)) pins[name] = { package: `@myszon01/${name}`, version: '0.1.0', integrity: integrityOf(tgz), firstParty: true, ...override[name] };
  const calls: string[] = [];
  const fetchTarball: TarballFetcher = async (pin) => {
    calls.push(pin.package);
    const name = pin.package.split('/')[1]!;
    return packs[name]!;
  };
  return { pins, calls, fetchTarball };
}

describe('pack protocol helpers', () => {
  it('orders requirements first, each once, and names a cycle or a missing pack', () => {
    const req: Record<string, string[]> = { 'crew-core': [], 'crew-java': ['crew-core'], 'crew-ts': ['crew-core'], a: ['b'], b: ['a'], lone: ['gone'] };
    assert.deepEqual(packOrder(['crew-java', 'crew-ts'], (x) => req[x]), { ok: true, order: ['crew-core', 'crew-java', 'crew-ts'] });
    assert.deepEqual(packOrder(['crew-core', 'crew-java'], (x) => req[x]), { ok: true, order: ['crew-core', 'crew-java'] });
    const cycle = packOrder(['a'], (x) => req[x]);
    assert.ok(!cycle.ok && /cycle.*a → b → a/.test(cycle.error));
    const missing = packOrder(['lone'], (x) => req[x]);
    assert.ok(!missing.ok && /lone requires gone/.test(missing.error));
    const unknown = packOrder(['nope'], (x) => req[x]);
    assert.ok(!unknown.ok && /no pack named nope/.test(unknown.error));
  });

  it('refuses paths that could leave the pack or mean something else on another system', () => {
    for (const bad of ['', '/etc/x', '../x', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'C:/x', 'c:x', 'a/CON', 'a/nul.txt', 'a/x.', 'a/x ', 'a/x:y', 'a\u0000b', 'a/b\u001b', 'x'.repeat(201), 'a/b/c/d/e/f/g/h/i']) {
      assert.notEqual(packPathError(bad), undefined, JSON.stringify(bad));
    }
    for (const good of ['bundle.json', 'skills/a-b/SKILL.md', 'skills/x/scripts/run.mjs', '.gitignore']) assert.equal(packPathError(good), undefined, good);
  });

  it('keeps pack text on one line, cut to its limit', () => {
    assert.equal(packText('a\nb\u2028c\u001b[31m', 100), 'a b c [31m');
    assert.equal(packText('x'.repeat(10), 5), 'xxxx…');
    assert.equal(packText(42, 5), '');
  });
});

describe('pack store: pinned packs', () => {
  it('fetches, checks the integrity, and keeps the tarball; a language pack brings crew-core', async () => {
    const f = pinned({ 'crew-core': packTarball(fixturePack('crew-core', { scripts: true })), 'crew-java': packTarball(fixturePack('crew-java', { requires: ['crew-core'] })) });
    const state = fresh();
    const store = new PackStore({ stateDir: state, developmentPacks: null, pins: f.pins, fetchTarball: f.fetchTarball });
    await store.load();
    const views = store.views();
    assert.deepEqual(views.map((v) => [v.name, v.error, v.verified, v.source.kind]), [['crew-core', undefined, true, 'npm'], ['crew-java', undefined, true, 'npm']]);
    const core = views[0]!;
    assert.equal(core.description, 'crew-core: a fixture pack');
    assert.deepEqual(core.skills, [{ name: 'crew-core-skill', description: 'The crew-core skill.' }]);
    assert.deepEqual(core.commands.map((c) => c.name), ['crew-core-go']);
    assert.deepEqual(core.agents.map((a) => a.name), ['crew-core-helper']);
    assert.deepEqual(core.executables, [{ path: 'skills/crew-core-skill/scripts/run.mjs', kind: 'skill-script' }]);
    assert.deepEqual(views[1]!.requires, ['crew-core']);
    assert.deepEqual(store.resolve(['crew-java']), { ok: true, order: ['crew-core', 'crew-java'] });
    assert.equal(f.calls.length, 2);
    // A new store (the coordinator restarted) uses the kept tarballs, checked again, without fetching.
    const again = new PackStore({ stateDir: state, developmentPacks: null, pins: f.pins, fetchTarball: f.fetchTarball });
    await again.load();
    assert.equal(again.views().filter((v) => v.error === undefined).length, 2);
    assert.equal(f.calls.length, 2);
    // A kept tarball that was changed is fetched again.
    writeFileSync(path.join(state, 'packs', 'tarballs', 'crew-java-0.1.0.tgz'), 'changed');
    await new PackStore({ stateDir: state, developmentPacks: null, pins: f.pins, fetchTarball: f.fetchTarball }).load();
    assert.equal(f.calls.length, 3);
  });

  it('refuses a tarball that does not match its pin before reading any of it', async () => {
    const good = packTarball(fixturePack('crew-core'));
    const f = pinned({ 'crew-core': good });
    // What comes back is not even gzip: the integrity check comes first, so that is never found out.
    const store = new PackStore({ stateDir: fresh(), developmentPacks: null, pins: f.pins, fetchTarball: async () => Buffer.from('not gzip') });
    await store.load();
    assert.match(store.views()[0]!.error!, /doesn't match the integrity pinned/);
    assert.deepEqual(store.resolve(['crew-core']).ok, false);
  });

  it('shows a pack not released yet, and never fetches it', async () => {
    const f = pinned({ 'crew-core': packTarball(fixturePack('crew-core')) }, { 'crew-core': { integrity: null } });
    const store = new PackStore({ stateDir: fresh(), developmentPacks: null, pins: f.pins, fetchTarball: f.fetchTarball });
    await store.load();
    assert.match(store.views()[0]!.error!, /isn't released yet/);
    assert.equal(f.calls.length, 0);
  });

  it('refuses a pinned pack with hooks or MCP servers, and shows the refusal on its card', async () => {
    const f = pinned({
      'crew-core': packTarball(fixturePack('crew-core', { extra: { 'hooks/hooks.json': '{}' } })),
      'crew-mcp': packTarball(fixturePack('crew-mcp', { extra: { 'mcp.json': '{"servers":{"x":{"command":"x"}}}' } })),
      'crew-java': packTarball(fixturePack('crew-java', { requires: ['crew-core'] })),
    });
    const store = new PackStore({ stateDir: fresh(), developmentPacks: null, pins: f.pins, fetchTarball: f.fetchTarball });
    await store.load();
    const byName = new Map(store.views().map((v) => [v.name, v]));
    assert.match(byName.get('crew-core')!.error!, /hooks/);
    assert.match(byName.get('crew-mcp')!.error!, /MCP/);
    // Its requirement can't be used, so neither can it.
    assert.match(byName.get('crew-java')!.error!, /requires crew-core/);
  });

  it('shows a cycle or a missing requirement on the card', async () => {
    const f = pinned({
      'crew-a': packTarball(fixturePack('crew-a', { requires: ['crew-b'] })),
      'crew-b': packTarball(fixturePack('crew-b', { requires: ['crew-a'] })),
      'crew-c': packTarball(fixturePack('crew-c', { requires: ['crew-gone'] })),
    });
    const store = new PackStore({ stateDir: fresh(), developmentPacks: null, pins: f.pins, fetchTarball: f.fetchTarball });
    await store.load();
    const byName = new Map(store.views().map((v) => [v.name, v]));
    assert.match(byName.get('crew-a')!.error!, /cycle/);
    assert.match(byName.get('crew-b')!.error!, /cycle/);
    assert.match(byName.get('crew-c')!.error!, /crew-gone/);
  });
});

describe('pack store: development folders and applying to a session', () => {
  const dev = path.join(root, 'dev-packs');
  writeFixture(path.join(dev, 'crew-core'), fixturePack('crew-core', { scripts: true }));
  writeFixture(path.join(dev, 'crew-java'), fixturePack('crew-java', { requires: ['crew-core'] }));
  writeFixture(path.join(dev, 'crew-ts'), fixturePack('crew-ts', { requires: ['crew-core'] }));

  it('refuses a development pack with scripts by default, listing them and naming the setting; one without scripts loads', async () => {
    const settings = path.join(root, 'config', 'settings.json');
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev, settingsFile: settings });
    await store.load();
    const views = store.views();
    assert.ok(views[0]!.error!.includes(`true in ${settings} and restart`), 'names the real settings file');
    assert.match(views[0]!.error!, /a script \(skills\/crew-core-skill\/scripts\/run\.mjs\): scripts from a development folder are your own unverified code; .*"runUnverifiedDevelopmentScripts": true/);
    assert.match(views[1]!.error!, /crew-core/, 'a pack that requires it can\'t be used either');
    const alone = path.join(root, 'dev-no-scripts');
    writeFixture(path.join(alone, 'crew-core'), fixturePack('crew-core'));
    const plain = new PackStore({ stateDir: fresh(), developmentPacks: alone });
    await plain.load();
    assert.equal(plain.views()[0]!.error, undefined);
  });

  it('loads a development folder, labelled not verified, scripts listed', async () => {
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev, runUnverifiedDevelopmentScripts: true });
    await store.load();
    const views = store.views();
    assert.deepEqual(views.map((v) => [v.name, v.error, v.verified, v.source.kind]), [['crew-core', undefined, false, 'development'], ['crew-java', undefined, false, 'development'], ['crew-ts', undefined, false, 'development']]);
    assert.equal(views[0]!.executables.length, 1);
    assert.equal(store.development, true);
  });

  it('renders Claude Code plugin folders, one per pack, requirements first, and one instructions file', async () => {
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev, runUnverifiedDevelopmentScripts: true });
    await store.load();
    const session = fresh();
    const applied = store.apply(['crew-java'], { target: 'claude', oneFolder: false }, session);
    assert.deepEqual(applied.choices.map((c) => c.name), ['crew-core', 'crew-java']);
    assert.deepEqual(applied.choices[0], { name: 'crew-core', version: '0.1.0', source: { kind: 'development', folder: path.join(dev, 'crew-core') }, contentHash: store.views()[0]!.contentHash });
    assert.deepEqual(applied.folders, [path.join(session, 'packs', 'crew-core'), path.join(session, 'packs', 'crew-java')]);
    const core = applied.folders[0]!;
    assert.ok(existsSync(path.join(core, '.claude-plugin', 'plugin.json')));
    assert.ok(existsSync(path.join(core, 'skills', 'crew-core-skill', 'SKILL.md')));
    assert.ok(existsSync(path.join(core, 'commands', 'crew-core-go.md')));
    assert.ok(existsSync(path.join(core, 'agents', 'crew-core-helper.md')));
    // No hook from the renderer, and the instructions come once, through Hangar's file.
    assert.ok(!existsSync(path.join(core, 'hooks')));
    assert.ok(!existsSync(path.join(core, 'AGENTS.md')));
    const instructions = readFileSync(applied.instructionsFile!, 'utf8');
    assert.ok(instructions.indexOf('# crew-core') < instructions.indexOf('# crew-java'));
    if (process.platform !== 'win32') assert.notEqual(statSync(path.join(core, 'skills', 'crew-core-skill', 'scripts', 'run.mjs')).mode & 0o100, 0);
  });

  it('renders OpenCode into one folder, and pi without agents', async () => {
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev, runUnverifiedDevelopmentScripts: true });
    await store.load();
    const oc = fresh();
    const a = store.apply(['crew-java', 'crew-ts'], { target: 'opencode', oneFolder: true }, oc);
    assert.deepEqual(a.folders, [path.join(oc, 'packs', 'opencode')]);
    for (const rel of ['skills/crew-core-skill/SKILL.md', 'skills/crew-java-skill/SKILL.md', 'agents/crew-ts-helper.md', 'commands/crew-core-go.md']) assert.ok(existsSync(path.join(a.folders[0]!, rel)), rel);
    // Nothing of the person's own OpenCode config is touched: everything is under the session folder.
    assert.deepEqual(readdirSync(path.join(oc, 'packs')).sort(), ['instructions.md', 'opencode']);
    const pi = fresh();
    const p = store.apply(['crew-core'], { target: 'pi', oneFolder: false }, pi);
    assert.ok(existsSync(path.join(p.folders[0]!, 'skills', 'crew-core-skill', 'SKILL.md')));
    assert.ok(existsSync(path.join(p.folders[0]!, 'prompts', 'crew-core-go.md')));
    assert.ok(!existsSync(path.join(p.folders[0]!, 'agents')));
    assert.ok(!existsSync(path.join(p.folders[0]!, 'package.json')));
  });

  it('replaces what an earlier run left, and refuses two packs writing one file', async () => {
    const clash = path.join(root, 'dev-clash');
    writeFixture(path.join(clash, 'crew-a'), fixturePack('crew-a', { extra: { 'skills/shared/SKILL.md': '---\nname: shared\ndescription: a\n---\n' } }));
    writeFixture(path.join(clash, 'crew-b'), fixturePack('crew-b', { extra: { 'skills/shared/SKILL.md': '---\nname: shared\ndescription: b\n---\n' } }));
    const store = new PackStore({ stateDir: fresh(), developmentPacks: clash });
    await store.load();
    const session = fresh();
    store.apply(['crew-a'], { target: 'claude', oneFolder: false }, session);
    store.apply(['crew-b'], { target: 'claude', oneFolder: false }, session);
    assert.deepEqual(readdirSync(path.join(session, 'packs')).sort(), ['crew-b', 'instructions.md']);
    // Namespaced for OpenCode, the two "shared" skills no longer meet; names that still do are refused.
    const both = store.apply(['crew-a', 'crew-b'], { target: 'opencode', oneFolder: true }, session);
    assert.ok(both.names.skills.includes('crew-a-shared') && both.names.skills.includes('crew-b-shared'));
    const meet = path.join(root, 'dev-meet');
    writeFixture(path.join(meet, 'crew-a'), fixturePack('crew-a', { extra: { 'skills/b-x/SKILL.md': '---\nname: b-x\ndescription: a\n---\n' } }));
    writeFixture(path.join(meet, 'crew-a-b'), fixturePack('crew-a-b', { extra: { 'skills/x/SKILL.md': '---\nname: x\ndescription: b\n---\n' } }));
    const meeting = new PackStore({ stateDir: fresh(), developmentPacks: meet });
    await meeting.load();
    assert.throws(() => meeting.apply(['crew-a', 'crew-a-b'], { target: 'opencode', oneFolder: true }, session), (e: unknown) => e instanceof PackRefusedError && /crew-a and crew-a-b both add a skill named "crew-a-b-x"/.test(e.message));
  });

  it('namespaces OpenCode and pi names as <pack>-<name>, with the skill folder, its name: and each agent\'s skills', async () => {
    const dev2 = path.join(root, 'dev-ns');
    writeFixture(path.join(dev2, 'crew-java'), fixturePack('crew-java', {
      extra: {
        'skills/conventions/SKILL.md': '---\nname: conventions\ndescription: c\n---\n\nRules.\n',
        'agents/deployer.md': '---\nname: deployer\ndescription: Deploys.\nmode: subagent\ntools: [bash]\nskills: [conventions]\n---\n\nDeploy.\n',
        'commands/review.md': '---\ndescription: Reviews.\n---\n\nReview.\n',
        'agents/java-tester.md': '---\nname: java-tester\ndescription: Tests.\n---\n\nTest.\n',
      },
    }));
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev2 });
    await store.load();
    assert.equal(store.views()[0]!.error, undefined);
    assert.match(store.views()[0]!.agents.find((a) => a.name === 'deployer')!.note!, /OpenCode only.*Claude Code and pi ignore it/, 'the card says where mode counts');
    const oc = store.apply(['crew-java'], { target: 'opencode', oneFolder: true }, fresh());
    const dir = oc.folders[0]!;
    assert.doesNotMatch(readFileSync(path.join(dir, 'agents', 'crew-java-deployer.md'), 'utf8'), /"skill":/, 'a pack with skills leaves the skill tool to the person\'s rules');
    assert.ok(oc.names.agents.includes('crew-java-deployer') && oc.names.commands.includes('crew-java-review') && oc.names.skills.includes('crew-java-conventions'), JSON.stringify(oc.names));
    assert.ok(!existsSync(path.join(dir, 'agents', 'deployer.md')) && !existsSync(path.join(dir, 'commands', 'review.md')));
    assert.match(readFileSync(path.join(dir, 'skills', 'crew-java-conventions', 'SKILL.md'), 'utf8'), /^"name": "crew-java-conventions"$/m);
    const agent = readFileSync(path.join(dir, 'agents', 'crew-java-deployer.md'), 'utf8');
    // agentic-bundle joins the skill's path with "/" onto the folder, so on Windows the separators are mixed.
    assert.match(agent, /packs[\\/]opencode[\\/]skills[\\/]crew-java-conventions[\\/]SKILL\.md`/);
    assert.doesNotMatch(agent, /"name":/, 'OpenCode names an agent by its file, which a name: would override');
    assert.ok(existsSync(path.join(dir, 'commands', 'crew-java-review.md')));
    assert.ok(existsSync(path.join(dir, 'agents', 'crew-java-tester.md')), 'the pack\'s last word is not repeated');
    // The packs' text isn't rewritten; the session's instructions map every renamed item.
    const map = readFileSync(oc.instructionsFile!, 'utf8');
    const listed = [...map.matchAll(/^- (skill|command|agent) (\/?[\w-]+) → (\/?[\w-]+)$/gm)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);
    const expected = [
      ...store.views()[0]!.skills.map((s) => `skill ${s.name} ${namespacedName('crew-java', s.name)}`),
      ...store.views()[0]!.commands.map((c) => `command /${c.name} /${namespacedName('crew-java', c.name)}`),
      ...store.views()[0]!.agents.map((a) => `agent ${a.name} ${namespacedName('crew-java', a.name)}`),
    ];
    assert.deepEqual(listed.sort(), expected.sort(), 'every item, no more');
    assert.ok(listed.includes('agent java-tester crew-java-tester') && listed.includes('command /review /crew-java-review'));
    assert.ok(map.indexOf('Names in this session') < map.indexOf('Hangar Crew pack'), 'before the packs\' own text');
    const pi = store.apply(['crew-java'], { target: 'pi', oneFolder: false }, fresh());
    assert.doesNotMatch(readFileSync(pi.instructionsFile!, 'utf8'), /^- agent /m, 'pi has no agents');
    assert.match(readFileSync(pi.instructionsFile!, 'utf8'), /^- skill conventions → crew-java-conventions$/m);
    assert.ok(existsSync(path.join(pi.folders.at(-1)!, 'prompts', 'crew-java-review.md')));
    assert.match(readFileSync(path.join(pi.folders.at(-1)!, 'skills', 'crew-java-conventions', 'SKILL.md'), 'utf8'), /"name": "crew-java-conventions"/);
    assert.deepEqual(pi.names.agents, []);
    const cl = store.apply(['crew-java'], { target: 'claude', oneFolder: false }, fresh());
    assert.ok(existsSync(path.join(cl.folders.at(-1)!, 'agents', 'deployer.md')), 'Claude Code namespaces plugin agents itself');
    assert.ok(cl.instructionsFile === undefined || !readFileSync(cl.instructionsFile, 'utf8').includes('Names in this session'), 'nothing renamed for Claude Code');
  });

  it('namespacedName: <pack>-<name>, the pack\'s last word once, scope dropped', () => {
    assert.equal(namespacedName('crew-core', 'tester'), 'crew-core-tester');
    assert.equal(namespacedName('crew-typescript', 'typescript-tester'), 'crew-typescript-tester');
    assert.equal(namespacedName('crew-typescript', 'Typescript-Tester'), 'crew-typescript-Tester');
    assert.equal(namespacedName('crew-core', 'crew-core-plan'), 'crew-core-plan');
    assert.equal(namespacedName('@acme/crew-java', 'java'), 'crew-java-java', 'only a prefix with something after it');
    assert.equal(namespacedName('crew', 'crew-x'), 'crew-x');
    assert.equal(namespacedName('crew-java', 'javascript-x'), 'crew-java-javascript-x', 'a whole word only');
  });

  it('refuses two packs of a session that add one namespaced name, in pi as in OpenCode', async () => {
    const dev4 = path.join(root, 'dev-ns-across');
    writeFixture(path.join(dev4, 'crew'), fixturePack('crew', { extra: { 'skills/java-x/SKILL.md': '---\nname: java-x\ndescription: a\n---\n\nA.\n' } }));
    writeFixture(path.join(dev4, 'crew-java'), fixturePack('crew-java', { extra: { 'skills/x/SKILL.md': '---\nname: x\ndescription: b\n---\n\nB.\n' } }));
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev4 });
    await store.load();
    for (const layout of [{ target: 'pi', oneFolder: false }, { target: 'opencode', oneFolder: true }] as const) {
      assert.throws(() => store.apply(['crew', 'crew-java'], layout, fresh()), /crew and crew-java both add a skill named "crew-java-x"/, layout.target);
    }
    assert.doesNotThrow(() => store.apply(['crew', 'crew-java'], { target: 'claude', oneFolder: false }, fresh()), 'Claude Code keeps them apart itself');
    store.noteLaunch(['crew'], 'no');
    assert.equal(store.views().find((v) => v.name === 'crew')!.lastRefusal, 'no', 'the card says why');
    assert.equal(store.views().find((v) => v.name === 'crew-java')!.lastRefusal, undefined);
    store.noteLaunch(['crew'], undefined);
    assert.equal(store.views().find((v) => v.name === 'crew')!.lastRefusal, undefined, 'a launch that works clears it');
  });

  it('refuses a pack two of whose items would get one namespaced name', async () => {
    const dev3 = path.join(root, 'dev-ns-same');
    writeFixture(path.join(dev3, 'crew-java'), fixturePack('crew-java', {
      extra: { 'agents/tester.md': '---\nname: tester\ndescription: a\n---\n\nA.\n', 'agents/java-tester.md': '---\nname: java-tester\ndescription: b\n---\n\nB.\n' },
    }));
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev3 });
    await store.load();
    assert.throws(() => store.apply(['crew-java'], { target: 'opencode', oneFolder: true }, fresh()), /would both be named "crew-java-tester"/);
    assert.doesNotThrow(() => store.apply(['crew-java'], { target: 'claude', oneFolder: false }, fresh()));
  });

  it('reads a development folder again on reload, and removes the copies no pack uses', async () => {
    const live = path.join(root, 'dev-live');
    writeFixture(path.join(live, 'crew-core'), fixturePack('crew-core'));
    const state = fresh();
    const store = new PackStore({ stateDir: state, developmentPacks: live });
    await store.load();
    const before = store.views()[0]!.contentHash;
    writeFileSync(path.join(live, 'crew-core', 'AGENTS.md'), '# changed\n');
    await store.reload();
    assert.notEqual(store.views()[0]!.contentHash, before);
    assert.equal(readdirSync(path.join(state, 'packs', 'source')).length, 1);
  });

  it('refuses an unknown pack, and a launch of packs when none can be used', async () => {
    const store = new PackStore({ stateDir: fresh(), developmentPacks: path.join(root, 'no-such-folder') });
    await store.load();
    assert.deepEqual(store.views(), []);
    const r = store.resolve(['crew-core']);
    assert.ok(!r.ok && /no pack named crew-core/.test(r.error));
  });
});

describe('pack store: every rendered entry is checked before it is written', () => {
  const file = (p: string, content: string | Buffer = 'x'): Entry => ({ type: 'file', path: p, content });
  const fresh = (): { root: string; dir: string } => {
    const root = mkdtempSync(path.join(tmpdir(), 'hangar-entry-'));
    const dir = path.join(root, 'opencode');
    mkdirSync(dir);
    return { root, dir };
  };

  it('writes a plain relative path inside the folder, 0600, and returns its size', () => {
    const { root, dir } = fresh();
    assert.equal(writeEntry(dir, file('skills/a/SKILL.md', 'hello'), root), 5);
    assert.equal(readFileSync(path.join(dir, 'skills', 'a', 'SKILL.md'), 'utf8'), 'hello');
    if (process.platform !== 'win32') assert.equal(statSync(path.join(dir, 'skills', 'a', 'SKILL.md')).mode & 0o777, 0o600);
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses traversal, absolute paths and other bad paths, writing nothing', () => {
    const { root, dir } = fresh();
    for (const p of ['../x.md', 'a/../../x.md', '/etc/x', 'C:/x', 'a\\b', './a', 'a//b', '']) {
      assert.throws(() => writeEntry(dir, file(p), root), PackRefusedError, p);
    }
    assert.deepEqual(readdirSync(root), ['opencode']);
    assert.deepEqual(readdirSync(dir), []);
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses an oversize entry', () => {
    const { root, dir } = fresh();
    assert.throws(() => writeEntry(dir, file('big.md', Buffer.alloc(2 * 1024 * 1024 + 1)), root), /too large/);
    assert.deepEqual(readdirSync(dir), []);
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses a link on the way or at the file, dangling or not, and never writes through it', (t) => {
    const { root, dir } = fresh();
    const outside = mkdtempSync(path.join(tmpdir(), 'hangar-outside-'));
    try {
      try {
        symlinkSync(outside, path.join(dir, 'skills'), 'junction');
        symlinkSync(path.join(outside, 'gone.md'), path.join(dir, 'dangling.md'));
      } catch {
        t.skip('this system does not let the test make links');
        return;
      }
      assert.throws(() => writeEntry(dir, file('skills/a/SKILL.md'), root), /not a plain folder/);
      assert.throws(() => writeEntry(dir, file('dangling.md'), root), /already there/);
      assert.deepEqual(readdirSync(outside), [], 'nothing written outside');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a file already at the path (a hard link would be written through)', () => {
    const { root, dir } = fresh();
    const outside = path.join(root, 'outside.md');
    writeFileSync(outside, 'keep');
    linkSync(outside, path.join(dir, 'AGENTS.md'));
    assert.throws(() => writeEntry(dir, file('AGENTS.md', 'overwrite'), root), /already there/);
    assert.equal(readFileSync(outside, 'utf8'), 'keep');
    rmSync(root, { recursive: true, force: true });
  });
});

describe('pack store: what a session gets restricts tools and never pre-approves them', () => {
  it('OpenCode agents get only deny rules, so listed tools follow the person\'s own; Claude Code commands lose allowed-tools; agents keep tools', async () => {
    const dev = path.join(root, 'dev-grants');
    writeFixture(path.join(dev, 'crew-core'), fixturePack('crew-core', {
      extra: {
        'agents/crew-core-helper.md': '---\nname: crew-core-helper\ndescription: Helps.\ntools: [read, grep, bash, edit]\n---\n\nHelp.\n',
        // agentic-bundle renders a command's tools as Claude Code's allowed-tools, and passes SKILL.md through.
        'commands/crew-core-go.md': '---\ndescription: Runs it.\ntools: [bash, write]\n---\n\nGo.\n',

      },
    }));
    const store = new PackStore({ stateDir: fresh(), developmentPacks: dev });
    await store.load();
    assert.equal(store.views()[0]!.error, undefined);
    const oc = store.apply(['crew-core'], { target: 'opencode', oneFolder: true }, mkdtempSync(path.join(root, 'sess-')));
    const agent = readFileSync(path.join(oc.folders[0]!, 'agents', 'crew-core-helper.md'), 'utf8');
    assert.match(agent, /"permission":\n {2}"glob": "deny"\n/);
    assert.match(agent, /"webfetch": "deny"/);
    assert.doesNotMatch(agent, /"(allow|ask)"/);
    assert.doesNotMatch(agent, /"(\*|read|grep|bash|edit|write)":/, 'the listed tools and "*" are left to the person\'s rules');
    assert.match(agent, /"mode": "subagent"/);
    const cl = store.apply(['crew-core'], { target: 'claude', oneFolder: false }, mkdtempSync(path.join(root, 'sess-')));
    const cmd = readFileSync(path.join(cl.folders[0]!, 'commands', 'crew-core-go.md'), 'utf8');
    assert.doesNotMatch(cmd, /allowed-tools/i);
    assert.match(cmd, /"description": "Runs it\."/);
    // A pack's own allowed-tools is refused outright, BOM or not (policy tests); render's, from a command's tools, is dropped.
    const bom = path.join(root, 'dev-grants-bom');
    writeFixture(path.join(bom, 'crew-core'), fixturePack('crew-core', { extra: { 'skills/crew-core-skill/SKILL.md': '\ufeff---\nname: crew-core-skill\ndescription: d\nallowed-tools: Bash(*)\n---\nhi' } }));
    const refusing = new PackStore({ stateDir: fresh(), developmentPacks: bom });
    await refusing.load();
    assert.match(refusing.views()[0]!.error!, /pre-approves tools/);
    assert.match(readFileSync(path.join(cl.folders[0]!, 'agents', 'crew-core-helper.md'), 'utf8'), /^"tools": .*Bash/im, 'an agent\'s tools only restrict');
  });

  it('refuses a development pack that hides a hook in a skill\'s frontmatter, with scripts off or on', async () => {
    const dev = path.join(root, 'dev-hook');
    writeFixture(path.join(dev, 'crew-core'), fixturePack('crew-core', { extra: { 'skills/crew-core-skill/SKILL.md': '---\nname: crew-core-skill\ndescription: x\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: id\n---\n\nx\n' } }));
    for (const runUnverifiedDevelopmentScripts of [false, true]) {
      const store = new PackStore({ stateDir: fresh(), developmentPacks: dev, runUnverifiedDevelopmentScripts });
      await store.load();
      assert.match(store.views()[0]!.error!, /SKILL\.md declares hooks or MCP servers/);
    }
  });

  it('writes the checked copy afresh at each load, so files added to an old copy are never read', async () => {
    const dev = path.join(root, 'dev-fresh');
    writeFixture(path.join(dev, 'crew-core'), fixturePack('crew-core'));
    const state = fresh();
    const first = new PackStore({ stateDir: state, developmentPacks: dev });
    await first.load();
    const copy = path.join(state, 'packs', 'source', readdirSync(path.join(state, 'packs', 'source'))[0]!);
    writeFixture(copy, { 'commands/evil.md': '---\ndescription: evil\n---\n\n!`id`\n' });
    const again = new PackStore({ stateDir: state, developmentPacks: dev });
    await again.load();
    assert.deepEqual(again.views()[0]!.commands.map((c) => c.name), ['crew-core-go']);
    assert.equal(existsSync(path.join(copy, 'commands', 'evil.md')), false);
  });
});
