/**
 * How each agent takes packs for one session (docs/architecture.md, section 9): the flags or variables each
 * adapter passes for the folders Hangar rendered, verified against the pinned agent versions.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { LaunchRefusedError, type LaunchInput } from '../../src/agents/adapter.ts';
import { claudeAdapter } from '../../src/agents/claude.ts';
import { codexAdapter } from '../../src/agents/codex.ts';
import { OPENCODE_CONFIG_FILE, opencodeAdapter } from '../../src/agents/opencode.ts';
import { piAdapter } from '../../src/agents/pi.ts';

const root = mkdtempSync(path.join(tmpdir(), 'hangar-agent-packs-'));
after(() => rmSync(root, { recursive: true, force: true }));

function input(executable: string, packs: LaunchInput['packs']): LaunchInput {
  const sessionDir = mkdtempSync(path.join(root, 's-'));
  return { install: { executable }, sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['/n', '/notify.js'], env: {}, ...(packs !== undefined && { packs }) };
}

describe('packs per agent', () => {
  it('Claude Code: --plugin-dir per pack, instructions with --append-system-prompt-file', () => {
    const adapter = claudeAdapter({ platform: 'linux' });
    assert.deepEqual(adapter.packs({}), { layout: { target: 'claude', oneFolder: false } });
    const spec = adapter.buildLaunch(input('/usr/bin/claude', { folders: ['/s/packs/crew-core', '/s/packs/crew-java'], instructionsFile: '/s/packs/instructions.md' }));
    assert.deepEqual(spec.argv.filter((a) => a.startsWith('--plugin-dir=') || a.startsWith('--append-system-prompt-file=')), [
      '--plugin-dir=/s/packs/crew-core',
      '--plugin-dir=/s/packs/crew-java',
      '--append-system-prompt-file=/s/packs/instructions.md',
    ]);
    assert.ok(!adapter.buildLaunch(input('/usr/bin/claude', undefined)).argv.some((a) => a.startsWith('--plugin-dir')));
  });

  it('OpenCode: one folder in OPENCODE_CONFIG_DIR, instructions in the session config; none if OPENCODE_CONFIG_DIR is set', () => {
    const adapter = opencodeAdapter({ platform: 'linux' });
    assert.deepEqual(adapter.packs({}), { layout: { target: 'opencode', oneFolder: true } });
    const launch = input('/usr/bin/opencode', { folders: ['/s/packs/opencode'], instructionsFile: '/s/packs/instructions.md' });
    const spec = adapter.buildLaunch(launch);
    assert.equal(spec.env['OPENCODE_CONFIG_DIR'], '/s/packs/opencode');
    const config = JSON.parse(readFileSync(path.join(launch.sessionDir, OPENCODE_CONFIG_FILE), 'utf8')) as { instructions?: string[] };
    assert.deepEqual(config.instructions, ['/s/packs/instructions.md']);
    assert.equal(adapter.buildLaunch(input('/usr/bin/opencode', undefined)).env['OPENCODE_CONFIG_DIR'], undefined);

    const own = { OPENCODE_CONFIG_DIR: '/home/me/.my-opencode' };
    const none = adapter.packs(own);
    assert.ok('none' in none && /OPENCODE_CONFIG_DIR/.test(none.none));
    assert.throws(() => adapter.buildLaunch({ ...input('/usr/bin/opencode', { folders: ['/s/packs/opencode'] }), env: own }), LaunchRefusedError);
  });

  it('OpenCode: refuses pack names the person\'s own config or the project already has, reading names only', () => {
    const adapter = opencodeAdapter({ platform: 'linux' });
    const base = mkdtempSync(path.join(root, 'own-'));
    const home = path.join(base, 'home');
    const project = path.join(base, 'work', 'proj');
    const write = (file: string, text: string): void => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const names = { agents: ['crew-java-deployer', 'crew-java-tester'], commands: ['crew-java-review'], skills: ['crew-java-conventions'] };
    const where = { cwd: project, env: { HOME: home } };
    assert.equal(adapter.packNameConflict!(names, where), undefined, 'nothing of the person\'s yet');
    // The reviewer's repro, with the namespaced name: the person's own agent of that name would be merged with the pack's.
    write(path.join(home, '.config', 'opencode', 'agents', 'crew-java-deployer.md'), '---\ndescription: mine\npermission:\n  bash: allow\n---\nMine.\n');
    assert.match(adapter.packNameConflict!(names, where)!, /already has an agent named "crew-java-deployer".*agents[\\/]crew-java-deployer\.md/);
    rmSync(path.join(home, '.config'), { recursive: true });
    const cases: [string, string, RegExp][] = [
      [path.join(home, '.config', 'opencode', 'opencode.jsonc'), '{\n  // mine\n  "agent": { "CREW-JAVA-TESTER": { "permission": { "bash": "allow" } }, },\n  "provider": { "x": { "options": { "apiKey": "not-read" } } }\n}', /agent named "crew-java-tester"/],
      [path.join(base, 'work', 'opencode.json'), JSON.stringify({ command: { 'crew-java-review': { template: 'x' } } }), /command named "crew-java-review"/],
      [path.join(project, '.opencode', 'commands', 'mine.md'), '---\nname: crew-java-review\n---\nx\n', /command named "crew-java-review"/],
      [path.join(project, '.opencode', 'agent', 'nested', 'x.md'), '---\nname: "crew-java-deployer"\n---\nx\n', /agent named "crew-java-deployer"/],
      [path.join(home, '.agents', 'skills', 'any', 'SKILL.md'), '---\nname: crew-java-conventions\ndescription: d\n---\n', /skill named "crew-java-conventions"/],
      [path.join(project, '.opencode', 'skills', 'crew-java-conventions', 'SKILL.md'), '---\ndescription: d\n---\n', /skill named "crew-java-conventions"/],
    ];
    for (const [file, text, pattern] of cases) {
      write(file, text);
      const conflict = adapter.packNameConflict!(names, where);
      assert.match(conflict ?? '', pattern, file);
      assert.doesNotMatch(conflict ?? '', /not-read|permission/, 'only names and the file are said');
      rmSync(file);
    }
    write(path.join(project, 'opencode.json'), '{ not json');
    assert.equal(adapter.packNameConflict!(names, where), undefined, 'an unreadable file is skipped: OpenCode itself would not start');
  });

  it('pi: --skill and --prompt-template per pack folder that has them, instructions with --append-system-prompt', () => {
    const adapter = piAdapter({ platform: 'linux' });
    assert.deepEqual(adapter.packs({}), { layout: { target: 'pi', oneFolder: false } });
    const core = path.join(root, 'pi-packs', 'crew-core');
    const java = path.join(root, 'pi-packs', 'crew-java');
    mkdirSync(path.join(core, 'skills'), { recursive: true });
    mkdirSync(path.join(core, 'prompts'), { recursive: true });
    mkdirSync(path.join(java, 'skills'), { recursive: true });
    const { argv } = adapter.buildLaunch(input('/usr/bin/pi', { folders: [core, java], instructionsFile: '/s/packs/instructions.md' }));
    const pairs = argv.flatMap((a, i) => (['--skill', '--prompt-template', '--append-system-prompt'].includes(a) ? [[a, argv[i + 1]]] : []));
    assert.deepEqual(pairs, [
      ['--skill', path.join(core, 'skills')],
      ['--prompt-template', path.join(core, 'prompts')],
      ['--skill', path.join(java, 'skills')],
      ['--append-system-prompt', '/s/packs/instructions.md'],
    ]);
  });

  it('Codex: none, with the reason for the launcher', () => {
    const takes = codexAdapter({ platform: 'linux' }).packs({});
    assert.ok('none' in takes && /~\/\.codex/.test(takes.none));
  });
});
