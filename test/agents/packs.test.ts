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

  it('OpenCode: refuses pack names that OpenCode itself resolves for the person, and fails closed', async () => {
    // A stand-in for `opencode debug config` / `debug skill`: prints what FAKE_OC says, as the real one would.
    const fake = path.join(root, 'fake-opencode.mjs');
    writeFileSync(fake, [
      "const [sub] = process.argv.slice(3); const mode = process.env.FAKE_OC ?? '';",
      "if (mode === 'fail') process.exit(3);",
      "if (mode === 'hang') setTimeout(() => {}, 60_000);",
      "else if (mode === 'garbage') process.stdout.write('not json {');",
      "else if (sub === 'config') process.stdout.write(JSON.stringify({ provider: { x: { options: { apiKey: 'sk-secret' } } }, agent: mode === 'agent' ? { 'CREW-JAVA-DEPLOYER': {} } : { mine: {} }, mode: mode === 'mode' ? { 'crew-java-deployer': {} } : {}, command: mode === 'command' ? { 'crew-java-review': { template: 'sk-secret' } } : {} }));",
      "else process.stdout.write(JSON.stringify([{ name: mode === 'skill' ? 'crew-java-conventions' : 'customize-opencode', content: 'sk-secret' }]));",
    ].join('\n'));
    const adapter = opencodeAdapter({ platform: 'linux', resolveTimeoutMs: 1500 });
    const names = { agents: ['crew-java-deployer'], commands: ['crew-java-review'], skills: ['crew-java-conventions'] };
    const check = (mode: string) => adapter.packNameConflict!(names, { cwd: root, env: { PATH: process.env['PATH'], FAKE_OC: mode }, install: { executable: process.execPath, prefixArgs: [fake] } });
    assert.equal(await check(''), undefined, 'no overlap');
    for (const [mode, pattern] of [['agent', /an agent named "crew-java-deployer"/], ['mode', /an agent named "crew-java-deployer"/], ['command', /a command named "crew-java-review"/], ['skill', /a skill named "crew-java-conventions"/]] as const) {
      const conflict = await check(mode);
      assert.match(conflict ?? '', pattern, mode);
      assert.doesNotMatch(conflict!, /secret/, 'nothing but the name is said');
    }
    for (const [mode, pattern] of [['fail', /couldn't check .*debug config" failed \(exit 3\)/], ['hang', /didn't finish within 2 s/], ['garbage', /printed something Hangar can't read/]] as const) {
      assert.match((await check(mode)) ?? '', pattern, mode);
    }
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
