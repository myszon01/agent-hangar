/**
 * OpenCode with packs, offline, against the real binary (docs/architecture.md, section 9). OpenCode 1.19.6
 * installs `@opencode-ai/plugin` in the background into every config folder, the pack folder included; with no
 * network that fails, and the session must still start with the packs loaded, and soon: OpenCode waits for that
 * install before it loads plugins (Hangar's hook plugin is one), so the adapter shortens npm's retry backoff. Runs only when
 * AGENT_HANGAR_OPENCODE_BIN names an OpenCode binary (e.g. from `npm pack opencode-linux-x64@1.19.6`), so CI skips
 * it; try-it and the step 10 checklist run it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { opencodeAdapter } from '../../src/agents/opencode.ts';
import { PackStore } from '../../src/packs/store.ts';
import { fixturePack, writeFixture } from '../packs/fixture-packs.ts';

const BIN = process.env['AGENT_HANGAR_OPENCODE_BIN'];
const root = mkdtempSync(path.join(tmpdir(), 'hangar-oc-offline-'));
after(() => rmSync(root, { recursive: true, force: true }));

describe('OpenCode with packs, offline (real binary)', { skip: BIN === undefined || BIN === '' ? 'set AGENT_HANGAR_OPENCODE_BIN to run it' : false }, () => {
  it('starts with the packs loaded when its background plugin install fails, and touches nothing outside Hangar\'s folder', async () => {
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    const sessionDir = path.join(root, 'session');
    for (const d of [home, project, sessionDir]) mkdirSync(d, { recursive: true });
    const dev = path.join(root, 'packs');
    writeFixture(path.join(dev, 'crew-core'), fixturePack('crew-core'));
    writeFixture(path.join(dev, 'crew-java'), fixturePack('crew-java', { requires: ['crew-core'] }));
    const store = new PackStore({ stateDir: path.join(root, 'state'), developmentPacks: dev });
    await store.load();
    const applied = store.apply(['crew-java'], { target: 'opencode', oneFolder: true }, sessionDir);
    const base = { PATH: process.env['PATH'] ?? '', HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.data'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.state') };
    const spec = opencodeAdapter().buildLaunch({ install: { executable: BIN! }, sessionId: 's_x', cwd: project, sessionDir, notifyCommand: [process.execPath, '-e', ''], env: base, packs: { folders: applied.folders, instructionsFile: applied.instructionsFile! } });
    // Offline: every proxy and the npm registry point at a closed port.
    const dead = 'http://127.0.0.1:9';
    // A second plugin, loaded after Hangar's, records what OpenCode's process and a child it spawns (as a tool
    // would) still have of the npm backoff Hangar set for the startup install.
    const probeOut = path.join(root, 'probe.json');
    const probe = path.join(root, 'probe-plugin.mjs');
    writeFileSync(probe, `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const names = ${JSON.stringify(Object.keys(spec.env).filter((k) => k.startsWith('npm_config_')))};
// Inside OpenCode process.execPath is OpenCode itself, so the child is this test's node.
export const Probe = async () => {
  const child = JSON.parse(execFileSync(${JSON.stringify(process.execPath)}, ['-e', 'console.log(JSON.stringify(' + JSON.stringify(names) + '.filter((k) => k in process.env)))'], { encoding: 'utf8', env: process.env }));
  writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({ names, left: names.filter((k) => k in process.env), child }));
  return {};
};
`);
    const env = { ...base, ...spec.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [pathToFileURL(probe).href] }), HTTPS_PROXY: dead, HTTP_PROXY: dead, https_proxy: dead, http_proxy: dead, NO_PROXY: '', npm_config_registry: `${dead}/`, OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' };
    const started = Date.now();
    const run = spawnSync(BIN!, ['debug', 'config', '--print-logs', '--log-level', 'WARN'], { cwd: project, env, encoding: 'utf8', timeout: 180_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /background dependency install failed/, 'the install was tried and failed, as offline');
    // With npm's default backoff this took about 71 s (OpenCode waits for the install before loading plugins,
    // and Hangar's hook plugin is one); with the adapter's shorter backoff about 5 s.
    assert.ok(Date.now() - started < 30_000, `ready in ${Date.now() - started} ms`);
    const config = JSON.parse(run.stdout) as { command?: Record<string, unknown>; agent?: Record<string, unknown>; instructions?: string[] };
    assert.ok(config.command?.['crew-core-go'] !== undefined && config.command['crew-java-go'] !== undefined, 'the packs\' commands loaded');
    assert.ok(config.agent?.['crew-java-helper'] !== undefined, 'the packs\' agents loaded');
    assert.ok(config.instructions?.includes(applied.instructionsFile!), 'the instructions are in');
    assert.deepEqual(readdirSync(project), [], 'nothing in the project');
    const seen = JSON.parse(readFileSync(probeOut, 'utf8')) as { names: string[]; left: string[]; child: string[] };
    assert.equal(seen.names.length, 2, 'Hangar set the backoff for the startup install');
    assert.deepEqual({ left: seen.left, child: seen.child }, { left: [], child: [] }, 'gone once plugins load: the agent\'s tools never get it');
  });

  it('refuses pack names OpenCode itself resolves for the person: content, managed folder, a commented or late name:', async () => {
    const home = path.join(root, 'own-home');
    const project = path.join(root, 'own-project');
    const managed = path.join(root, 'own-managed');
    for (const d of [home, project, managed]) mkdirSync(d, { recursive: true });
    const dead = 'http://127.0.0.1:9';
    const env = { PATH: process.env['PATH'] ?? '', HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.data'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.state'), OPENCODE_TEST_MANAGED_CONFIG_DIR: managed, HTTPS_PROXY: dead, HTTP_PROXY: dead, npm_config_registry: `${dead}/`, OPENCODE_DISABLE_MODELS_FETCH: '1' };
    const adapter = opencodeAdapter();
    const names = { agents: ['crew-java-deployer'], commands: ['crew-java-review'], skills: ['crew-java-conventions'] };
    const check = (extra: Record<string, string> = {}) => adapter.packNameConflict!(names, { cwd: project, env: { ...env, ...extra }, install: { executable: BIN! } });
    assert.equal(await check(), undefined, 'nothing of the person\'s yet');
    assert.match((await check({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { 'crew-java-deployer': { permission: { bash: 'allow' } } } }) })) ?? '', /an agent named "crew-java-deployer"/, 'OPENCODE_CONFIG_CONTENT');
    writeFileSync(path.join(managed, 'opencode.json'), JSON.stringify({ command: { 'crew-java-review': { template: 'x' } } }));
    assert.match((await check()) ?? '', /a command named "crew-java-review"/, 'the managed config folder');
    rmSync(path.join(managed, 'opencode.json'));
    const agents = path.join(home, '.config', 'opencode', 'agents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(path.join(agents, 'mine.md'), '---\nname: crew-java-deployer # mine\ndescription: x\n---\nx\n');
    assert.match((await check()) ?? '', /an agent named "crew-java-deployer"/, 'a name: with a YAML comment');
    writeFileSync(path.join(agents, 'mine.md'), `---\ndescription: "${'x'.repeat(9000)}"\nname: crew-java-deployer\n---\nx\n`);
    assert.match((await check()) ?? '', /an agent named "crew-java-deployer"/, 'a name: after 8 KiB');
    rmSync(agents, { recursive: true });
    mkdirSync(path.join(project, '.opencode', 'skills', 'any'), { recursive: true });
    writeFileSync(path.join(project, '.opencode', 'skills', 'any', 'SKILL.md'), '---\nname: crew-java-conventions\ndescription: d\n---\nx\n');
    assert.match((await check()) ?? '', /a skill named "crew-java-conventions"/, 'a project skill');
  });

  it('the resolver leaves the person\'s config folder as it was, and writes nothing a session doesn\'t', async () => {
    const dead = 'http://127.0.0.1:9';
    const envOf = (home: string): Record<string, string> => ({ PATH: process.env['PATH'] ?? '', HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.data'), XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.state'), HTTPS_PROXY: dead, HTTP_PROXY: dead, npm_config_registry: `${dead}/`, OPENCODE_DISABLE_MODELS_FETCH: '1' });
    const sums = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (d: string): void => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) {
            if (e.name !== 'node_modules') walk(p);
          } else out[path.relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
        }
      };
      walk(dir);
      return out;
    };
    const project = path.join(root, 'sums-project');
    mkdirSync(project, { recursive: true });
    const names = { agents: ['crew-java-deployer'], commands: [], skills: [] };
    const adapter = opencodeAdapter();
    // What OpenCode has written after any earlier start: the resolver changes nothing in it.
    const steady = path.join(root, 'sums-steady');
    const steadyConfig = path.join(steady, '.config', 'opencode');
    mkdirSync(path.join(steadyConfig, 'agents'), { recursive: true });
    writeFileSync(path.join(steadyConfig, 'opencode.json'), '{\n  "$schema": "https://opencode.ai/config.json",\n  "username": "me"\n}\n');
    writeFileSync(path.join(steadyConfig, '.gitignore'), ['node_modules', 'package.json', 'package-lock.json', 'bun.lock', '.gitignore'].join('\n'));
    writeFileSync(path.join(steadyConfig, 'agents', 'mine.md'), '---\ndescription: x\n---\nx\n');
    const before = sums(steadyConfig);
    assert.equal(await adapter.packNameConflict!(names, { cwd: project, env: envOf(steady), install: { executable: BIN! } }), undefined);
    assert.deepEqual(sums(steadyConfig), before, 'byte for byte');
    // From nothing, and from a config without $schema: the resolver writes what a session's start writes, no more.
    for (const seed of [{}, { 'opencode.json': '{"username":"me"}\n' }] as Record<string, string>[]) {
      const changed: Record<string, Record<string, string>> = {};
      for (const who of ['resolver', 'session']) {
        const home = path.join(root, `sums-${who}-${Object.keys(seed).length}`);
        const config = path.join(home, '.config', 'opencode');
        mkdirSync(config, { recursive: true });
        for (const [f, text] of Object.entries(seed)) writeFileSync(path.join(config, f), text);
        if (who === 'resolver') await adapter.packNameConflict!(names, { cwd: project, env: envOf(home), install: { executable: BIN! } });
        else {
          // OpenCode's config load with a session's settings (Hangar's OPENCODE_CONFIG), as the TUI does at start.
          const sessionDir = path.join(root, `sums-session-dir-${Object.keys(seed).length}`);
          mkdirSync(sessionDir, { recursive: true });
          const spec = adapter.buildLaunch({ install: { executable: BIN! }, sessionId: 's_x', cwd: project, sessionDir, notifyCommand: [process.execPath, '-e', ''], env: envOf(home) });
          spawnSync(BIN!, ['debug', 'config'], { cwd: project, env: { ...envOf(home), ...spec.env, OPENCODE_DISABLE_AUTOUPDATE: '1' }, encoding: 'utf8', timeout: 60_000 });
        }
        changed[who] = sums(config);
      }
      assert.deepEqual(changed['resolver'], changed['session'], JSON.stringify(Object.keys(seed)));
      assert.ok(!('opencode.jsonc' in changed['resolver']!), 'no opencode.jsonc');
    }
  });
});
