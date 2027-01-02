import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter, AgentAdapters } from '../../src/agents/adapter.ts';
import { runAsync } from '../../src/cli/main.ts';
import { commandCwd, homeAliases, renderReport, runDoctor, tildeAll, tildePath, versionToken, type DoctorInputs } from '../../src/cli/doctor.ts';

const root = mkdtempSync(path.join(tmpdir(), 'hangar-doctor-'));
after(() => rmSync(root, { recursive: true, force: true }));

const PLANTED = 'planted-value-7Qx9';

/** A fake agent: `node script <record> --version` records the names of its environment, then prints `answer`. */
function fakeAgent(kind: string, label: string, record: string, behaviour: 'ok' | 'hang' | 'missing'): AgentAdapter {
  const script = path.join(root, `${kind}.cjs`);
  writeFileSync(script, `require('node:fs').writeFileSync(process.argv[2], JSON.stringify({ names: Object.keys(process.env), args: process.argv.slice(3), cwd: process.cwd() }));
if (${JSON.stringify(behaviour)} === 'hang') setInterval(() => {}, 1000);
else process.stdout.write(${JSON.stringify(`${label} 1.2.3-beta.1 (built in ${root}, key ${PLANTED})\n`)});`);
  return {
    kind,
    label,
    detect: async () => (behaviour === 'missing' ? undefined : { executable: process.execPath, prefixArgs: [script, record] }),
  } as unknown as AgentAdapter;
}

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      out.push(`${p} ${e.isDirectory() ? 'd' : statSync(p).size} ${statSync(p).mtimeMs} ${(statSync(p).mode & 0o777).toString(8)}`);
    }
  };
  walk(dir);
  return out.sort();
}

describe('agent-hangar doctor', () => {
  it('checks without writing anything, runs --version with the allowlist only, and prints no home path or value', async () => {
    const home = path.join(root, 'home-of-someone');
    const hangar = path.join(home, 'hangar');
    mkdirSync(path.join(hangar, 'state'), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(hangar, 'config'), { recursive: true });
    writeFileSync(path.join(hangar, 'config', 'settings.json'), JSON.stringify({ v: 1, developmentPacks: path.join(home, 'secret-dev-packs'), runUnverifiedDevelopmentScripts: true }));
    mkdirSync(path.join(home, 'secret-dev-packs', 'crew-usage-litellm'), { recursive: true });
    writeFileSync(path.join(home, 'secret-dev-packs', 'crew-usage-litellm', 'bundle.json'), '{}');
    writeFileSync(path.join(hangar, 'state', 'usage.json'), JSON.stringify({ v: 1, prefs: { providers: ['crew-usage-litellm/litellm'] } }));
    const record = path.join(root, 'claude-record.json');
    const adapters: AgentAdapters = new Map([
      ['claude', fakeAgent('claude', 'Claude Code', record, 'ok')],
      ['codex', fakeAgent('codex', 'Codex', path.join(root, 'none.json'), 'missing')],
    ]) as unknown as AgentAdapters;
    const env = { PATH: process.env['PATH'], HOME: home, USERPROFILE: home, AGENT_HANGAR_HOME: hangar, PLANTED_SECRET: PLANTED, NODE_OPTIONS: '--no-warnings', GITHUB_TOKEN: PLANTED, ...(process.platform === 'win32' && { SystemRoot: process.env['SystemRoot'], SystemDrive: process.env['SystemDrive'], PATHEXT: process.env['PATHEXT'] }) };
    const inputs: DoctorInputs = { version: '0.1.0', adapters, env, platform: process.platform, arch: process.arch, nodeVersion: 'v24.9.0', home, ptyError: () => `the terminal module failed to load from ${home}${path.sep}node_modules\nReinstall it.` };
    const before = snapshot(root);
    const report = await runDoctor(inputs);
    const after_ = snapshot(root).filter((l) => !l.startsWith(record));
    assert.deepEqual(after_, before.filter((l) => !l.startsWith(record)), 'doctor wrote nothing (only the fake agent wrote its record)');

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.get('node')!.status, 'ok');
    assert.equal(byId.get('pty')!.status, 'fail');
    assert.equal(byId.get('agent:claude')!.status, 'ok');
    assert.match(byId.get('agent:claude')!.detail, /^1\.2\.3-beta\.1 \(/, 'only the version token of the answer');
    assert.equal(byId.get('agent:codex')!.status, 'warn');
    assert.equal(byId.get('coordinator')!.detail, 'not running (`agent-hangar start` starts it)');
    assert.equal(byId.get('development-packs')!.status, 'warn');
    assert.match(byId.get('development-packs')!.detail, /runUnverifiedDevelopmentScripts/);
    assert.match(byId.get('usage-providers')!.detail, /crew-usage-litellm\/litellm/);

    const seen = JSON.parse(readFileSync(record, 'utf8')) as { names: string[]; args: string[]; cwd: string };
    assert.deepEqual(seen.args, ['--version']);
    for (const name of ['PLANTED_SECRET', 'NODE_OPTIONS', 'GITHUB_TOKEN', 'AGENT_HANGAR_HOME']) assert.ok(!seen.names.includes(name), `${name} not passed to --version`);
    assert.ok(seen.names.includes('PATH'));
    // A folder no other user can write to, and no project: / (the system drive's root on Windows).
    assert.equal(seen.cwd, process.platform === 'win32' ? `${process.env['SystemDrive'] ?? 'C:'}\\` : '/', 'run outside any project');

    for (const json of [true, false]) {
      const out = renderReport(report, json, home, process.platform);
      assert.ok(!out.includes(home), `no home path (${json ? 'json' : 'text'})`);
      assert.ok(!out.includes(JSON.stringify(home).slice(1, -1)), 'not even JSON-escaped');
      assert.ok(!out.includes(PLANTED), 'no value from the environment or from an agent\'s output');
      assert.ok(!out.includes('secret-dev-packs'), 'nothing from settings.json but whether it is on');
      if (json) assert.equal((JSON.parse(out) as { checks: unknown[] }).checks.length, report.checks.length);
    }
    assert.match(renderReport(report, false, home, process.platform), /FAIL {2}Terminal module: the terminal module failed to load from ~/);
  });

  it('fails an old Node and no agent at all; a hung --version ends at 5 s; a coordinator of another version warns', { timeout: 20_000 }, async () => {
    const home = path.join(root, 'home-2');
    const adapters = new Map([
      ['claude', fakeAgent('claude', 'Claude Code', path.join(root, 'hang.json'), 'hang')],
      ['pi', fakeAgent('pi', 'pi', path.join(root, 'none2.json'), 'missing')],
    ]) as unknown as AgentAdapters;
    const started = Date.now();
    const report = await runDoctor({
      version: '0.1.0', adapters, env: { PATH: process.env['PATH'], AGENT_HANGAR_HOME: path.join(home, 'h') }, platform: process.platform, arch: process.arch, nodeVersion: 'v22.11.0', home, ptyError: () => undefined,
      health: async () => ({ state: 'answers', pid: 42, port: 4317, url: 'http://127.0.0.1:4317/', version: '0.0.9', startedAt: '2027-01-01T00:00:00Z' }),
    });
    assert.ok(Date.now() - started < 10_000);
    const byId = new Map(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.get('node')!.status, 'fail');
    assert.match(byId.get('agent:claude')!.detail, /didn't finish within 5 s/);
    assert.equal(byId.get('agents'), undefined, 'one agent was found, if not working');
    const none = await runDoctor({ version: '0.1.0', adapters: new Map([['pi', fakeAgent('pi', 'pi', path.join(root, 'none3.json'), 'missing')]]) as unknown as AgentAdapters, env: { PATH: process.env['PATH'], AGENT_HANGAR_HOME: path.join(home, 'h') }, platform: process.platform, arch: process.arch, nodeVersion: 'v24.0.0', home, ptyError: () => undefined, health: async () => ({ state: 'none' }) });
    assert.equal(none.checks.find((c) => c.id === 'agents')!.status, 'fail');
    assert.equal(byId.get('coordinator')!.status, 'warn');
    assert.match(byId.get('coordinator')!.detail, /running version 0\.0\.9.*this command is 0\.1\.0/);
  });

  it('macOS: a spawn-helper without its executable bit fails; Windows: no Git Bash warns for Claude Code', async () => {
    const home = path.join(root, 'home-3');
    const helper = path.join(root, 'spawn-helper');
    writeFileSync(helper, '');
    chmodSync(helper, 0o644);
    const adapters = new Map([['claude', fakeAgent('claude', 'Claude Code', path.join(root, 'none4.json'), 'missing')]]) as unknown as AgentAdapters;
    const base = { version: '0.1.0', adapters, env: { PATH: '', AGENT_HANGAR_HOME: path.join(home, 'h') }, arch: 'arm64', nodeVersion: 'v24.0.0', home, ptyError: () => undefined, health: async () => ({ state: 'none' as const }), hostUp: async () => false };
    const mac = await runDoctor({ ...base, platform: 'darwin', spawnHelper: () => helper });
    if (process.platform !== 'win32') {
      assert.equal(mac.checks.find((c) => c.id === 'spawn-helper')!.status, 'fail');
      chmodSync(helper, 0o755);
      assert.equal((await runDoctor({ ...base, platform: 'darwin', spawnHelper: () => helper })).checks.find((c) => c.id === 'spawn-helper')!.status, 'ok');
    }
    const win = await runDoctor({ ...base, platform: 'win32', env: { Path: '', AGENT_HANGAR_HOME: 'C:\\h' } });
    assert.equal(win.checks.find((c) => c.id === 'git-bash')!.status, 'warn');
    assert.equal(win.checks.find((c) => c.id === 'host')!.detail, 'not running (the coordinator starts it with the first session)');
  });

  it('shows the home folder as ~ only as a whole path component', () => {
    assert.equal(tildePath('/home/ann/bin/claude', '/home/ann', 'linux'), '~/bin/claude');
    assert.equal(tildePath('/home/anna/bin', '/home/ann', 'linux'), '/home/anna/bin');
    assert.equal(tildePath('C:\\Users\\Ann\\AppData\\x', 'c:\\users\\ann', 'win32'), '~\\AppData\\x');
    assert.equal(tildeAll('from /home/ann/x and "/home/ann", not /home/anna', '/home/ann', 'linux'), 'from ~/x and "~", not /home/<user>', 'another user: not ~, and no name');
    assert.equal(versionToken('codex-cli 0.58.0\n'), '0.58.0');
    assert.equal(versionToken('2.1.3 (Claude Code)'), '2.1.3');
    assert.equal(versionToken('no version here'), undefined);
    assert.equal(versionToken('v1.2.3'), '1.2.3');
    assert.equal(versionToken('pi v0.9.1'), '0.9.1');
    assert.equal(versionToken('1.2.3+sk-ant-api03-XXXX'), '1.2.3');
    assert.equal(versionToken('1.0.0-beta.2 (x)'), '1.0.0-beta.2');
    assert.equal(versionToken('proxy http://10.1.2.3:8080 refused'), undefined);
    assert.equal(versionToken('connect to 192.168.1.20 failed'), undefined);
  });

  it('home redaction covers its other spellings, and other users\' folders', () => {
    const real = mkdtempSync(path.join(root, 'realhome-'));
    const link = path.join(root, 'linkhome');
    symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    const aliases = homeAliases(`${link}/`, { HOME: `${link}//.` }, process.platform);
    assert.ok(aliases.includes(realpathSync(real)), 'the real path');
    assert.ok(aliases.includes(path.normalize(link)), 'the normalized path');
    const text = `a ${realpathSync(real)}/x b ${link}/y c ${path.normalize(`${link}//.`)}`;
    const out = tildeAll(text, aliases, process.platform);
    assert.ok(!out.includes(real) && !out.includes(link), out);
    // Windows forms, matched case-insensitively.
    const win = homeAliases('C:\\Users\\Ann', {}, 'win32');
    assert.ok(win.includes('/c/Users/Ann') && win.includes('C:/Users/Ann'));
    assert.equal(tildeAll('x c:\\users\\ann\\a, /c/users/ann/b, C:/Users/Ann/c', win, 'win32'), 'x ~\\a, ~/b, ~/c');
    // Anyone else's folder (an 8.3 short name too) shows no name.
    assert.equal(tildeAll('at C:\\Users\\ANNSMI~1\\x and /home/bob/y', win, 'win32'), 'at C:\\Users\\<user>\\x and /home/<user>/y');
    assert.equal(commandCwd('linux', {}), '/');
    assert.equal(commandCwd('win32', { SystemDrive: 'D:' }), 'D:\\');
  });

  it('the CLI prints JSON with no home path and no planted value, and writes nothing', { timeout: 60_000 }, async () => {
    const home = path.join(root, 'cli-home');
    mkdirSync(home);
    const before = snapshot(home);
    const main = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
    const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_HANGAR_HOME: path.join(home, 'hangar'), PLANTED_SECRET: PLANTED };
    const { code, stdout } = await new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(process.execPath, [main, 'doctor', '--json'], { env, timeout: 50_000 }, (error, stdout) => resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout }));
    });
    assert.ok(code === 0 || code === 1, `exit ${code}`);
    const report = JSON.parse(stdout) as { checks: { id: string; status: string }[] };
    assert.ok(report.checks.some((c) => c.id === 'node'));
    assert.ok(!stdout.includes(home) && !stdout.includes(JSON.stringify(home).slice(1, -1)));
    assert.ok(!stdout.includes(PLANTED));
    assert.deepEqual(snapshot(home), before, 'nothing created under the home or AGENT_HANGAR_HOME');
  });
  it('settings.json that is not JSON, a missing development folder and a usage extension without its pack each warn', async () => {
    const home = path.join(root, 'settings-home');
    const hangar = path.join(home, 'h');
    mkdirSync(path.join(hangar, 'config'), { recursive: true });
    mkdirSync(path.join(hangar, 'state'), { recursive: true });
    const base = { version: '0.1.0', adapters: new Map() as unknown as AgentAdapters, env: { PATH: '', AGENT_HANGAR_HOME: hangar }, platform: process.platform, arch: process.arch, nodeVersion: 'v24.0.0', home, ptyError: () => undefined, health: async () => ({ state: 'none' as const }), hostUp: async () => false };
    const byId = async (pins: DoctorInputs['pins'] = {}) => new Map((await runDoctor({ ...base, pins })).checks.map((c) => [c.id, c]));

    writeFileSync(path.join(hangar, 'config', 'settings.json'), '{ not json');
    let checks = await byId();
    assert.equal(checks.get('settings')!.status, 'warn');
    assert.match(checks.get('settings')!.detail, /settings\.json is ignored \(.+\); Hangar uses the defaults/);
    assert.ok(!checks.get('settings')!.detail.includes(home) || renderReport({ version: '', platform: '', checks: [checks.get('settings')!] }, false, home, process.platform).includes('~'));

    writeFileSync(path.join(hangar, 'config', 'settings.json'), JSON.stringify({ developmentPacks: path.join(home, 'gone') }));
    writeFileSync(path.join(hangar, 'state', 'usage.json'), JSON.stringify({ v: 1, prefs: { providers: ['crew-usage-litellm/litellm'] } }));
    checks = await byId();
    assert.equal(checks.get('development-packs')!.status, 'warn');
    assert.match(checks.get('development-packs')!.detail, /folder is missing or holds no pack/);
    assert.equal(checks.get('usage-providers')!.status, 'warn', 'its pack is gone');
    assert.match(checks.get('usage-providers')!.fix!, /Turn it off in Account usage/);

    // Released pins: an unreleased one (no integrity) doesn't count as there.
    writeFileSync(path.join(hangar, 'config', 'settings.json'), '{}');
    checks = await byId({ 'crew-usage-litellm': { version: '0.1.0', integrity: null } } as unknown as DoctorInputs['pins']);
    assert.equal(checks.get('usage-providers')!.status, 'warn');
    assert.equal(checks.get('config')!.status, 'ok');
  });

  it('a file or a bad record in place of a folder fails a check, never throws; status and doctor print JSON, no stack, no home', { timeout: 120_000 }, async () => {
    const main = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
    const cli = (home: string, args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_HANGAR_HOME: path.join(home, 'hangar') };
      execFile(process.execPath, [main, ...args], { env, timeout: 50_000 }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr }));
    });
    const layouts: [string, string | undefined, (hangar: string) => void][] = [
      ['state is a file', 'state', (h) => writeFileSync(path.join(h, 'state'), 'x')],
      ['config is a file', 'config', (h) => writeFileSync(path.join(h, 'config'), 'x')],
      ['runtime is a file', 'runtime', (h) => writeFileSync(path.join(h, 'run'), 'x')],
      ['coordinator.json is a folder', undefined, (h) => mkdirSync(path.join(h, 'state', 'coordinator.json'), { recursive: true })],
      ['coordinator.json is not JSON', undefined, (h) => { mkdirSync(path.join(h, 'state'), { recursive: true }); writeFileSync(path.join(h, 'state', 'coordinator.json'), '{ nope'); }],
    ];
    const unprivileged = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    if (unprivileged) layouts.push(['state cannot be entered', 'state', (h) => { mkdirSync(path.join(h, 'state'), { recursive: true }); chmodSync(path.join(h, 'state'), 0o000); }]);
    for (const [name, failing, make] of layouts) {
      const home = mkdtempSync(path.join(root, 'broken-'));
      mkdirSync(path.join(home, 'hangar'));
      make(path.join(home, 'hangar'));
      try {
        for (const args of [['doctor', '--json'], ['doctor'], ['status', '--json'], ['status']]) {
          const r = await cli(home, args);
          const all = r.stdout + r.stderr;
          assert.ok(!/\n\s+at /.test(all), `${name}, ${args.join(' ')}: no stack\n${all}`);
          assert.ok(!all.includes(home), `${name}, ${args.join(' ')}: no home path\n${all}`);
          if (args[1] === '--json') assert.doesNotThrow(() => JSON.parse(r.stdout), `${name}, ${args.join(' ')}: JSON\n${r.stdout}`);
          if (args[0] === 'status') assert.equal(r.code, 1, `${name}: status exits 1`);
          if (args[0] === 'doctor' && failing !== undefined) {
            assert.equal(r.code, 1, `${name}: doctor exits 1`);
            if (args[1] === '--json') {
              const report = JSON.parse(r.stdout) as { checks: { id: string; status: string; detail: string }[] };
              const check = report.checks.find((c) => c.id === failing);
              assert.equal(check?.status, 'fail', `${name}: ${JSON.stringify(report.checks)}`);
              assert.match(check!.detail, /^~/, 'the ~ path');
            }
          }
        }
      } finally {
        // Only the unreadable layout changed a mode; put it back so the temporary folder can be removed.
        if (name === 'state cannot be entered') chmodSync(path.join(home, 'hangar', 'state'), 0o700);
      }
    }
  });

  it('every command but help and --version refuses a Node.js older than 24, first', async () => {
    for (const command of [['start', '--no-open'], ['open'], ['host'], ['doctor'], ['status'], ['stop'], ['paths']]) {
      let err = '';
      const code = await runAsync(command, { out: () => {}, err: (t) => { err += t; }, nodeVersion: 'v22.11.0' });
      assert.equal(code, 1, command.join(' '));
      assert.equal(err, 'agent-hangar: Agent Hangar needs Node.js 24 or newer; this is v22.11.0.\n');
    }
    let out = '';
    assert.equal(await runAsync(['--version'], { out: (t) => { out += t; }, err: () => {}, nodeVersion: 'v22.11.0' }), 0);
    assert.match(out, /^\d+\.\d+\.\d+/);
  });
});
