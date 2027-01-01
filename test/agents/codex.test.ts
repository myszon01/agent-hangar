import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { LaunchRefusedError } from '../../src/agents/adapter.ts';
import { CODEX_APPROVALS_NOTE, codexAdapter, parseCodexHook, setsOwnNotify } from '../../src/agents/codex.ts';

const root = mkdtempSync(path.join(tmpdir(), 'hangar-codex-'));
after(() => rmSync(root, { recursive: true, force: true }));
const UUID = '0194a3b2-7c1d-7e2f-8a3b-4c5d6e7f8091';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/codex-0.180.0-notify.json', import.meta.url), 'utf8')) as { payload: Record<string, unknown> };

describe('Codex adapter (@openai/codex 0.180.0, section 6.4)', () => {
  it('launches with -c notify=<TOML argv>, its wait notifications as OSC 9, `resume <uuid>` and --model=<name>', () => {
    const tui = ['-c', 'tui.notifications=["approval-requested","plan-mode-prompt","async-question"]', '-c', 'tui.notification_method="osc9"', '-c', 'tui.notification_condition="always"'];
    const adapter = codexAdapter({ platform: 'linux' });
    const base = { install: { executable: '/usr/bin/codex' }, sessionId: 's_x', cwd: root, sessionDir: root, notifyCommand: ['/opt/node', '/copy/notify.js'] };
    assert.deepEqual(adapter.buildLaunch(base).argv, ['/usr/bin/codex', '-c', 'notify=["/opt/node","/copy/notify.js","codex:turn-complete"]', ...tui]);
    assert.deepEqual(adapter.buildLaunch({ ...base, resume: { kind: 'codex', value: UUID.toUpperCase() }, model: 'gpt-5-codex' }).argv.slice(1), ['resume', UUID, '-c', 'notify=["/opt/node","/copy/notify.js","codex:turn-complete"]', ...tui, '--model=gpt-5-codex']);
    for (const value of ['--last', 'not-a-uuid', `${UUID} x`]) assert.throws(() => adapter.buildLaunch({ ...base, resume: { kind: 'codex', value } }), LaunchRefusedError, value);
    assert.throws(() => adapter.buildLaunch({ ...base, notifyCommand: ['/opt/no\nde'] }), LaunchRefusedError, 'TOML can\'t hold a newline');
    // An unresolved .cmd goes through cmd.exe, which would misread the quotes in the notify array.
    assert.throws(() => codexAdapter({ platform: 'win32' }).buildLaunch({ ...base, install: { executable: 'C:\\npm\\codex.cmd' } }), LaunchRefusedError);
  });

  it('the notify value is TOML that a real parser reads back as the same argv (Windows paths included)', { skip: !hasPython3Toml() }, () => {
    const argv = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\Zoë "Q"\\notify.js'];
    const value = codexAdapter({ platform: 'linux' }).buildLaunch({ install: { executable: 'codex' }, sessionId: 's', cwd: root, sessionDir: root, notifyCommand: argv }).argv[2]!;
    const file = path.join(root, 'c.toml');
    writeFileSync(file, `${value}\n`);
    const parsed = JSON.parse(execFileSync('python3', ['-c', 'import json,sys,tomllib;print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))["notify"]))', file], { encoding: 'utf8' })) as string[];
    assert.deepEqual(parsed, [...argv, 'codex:turn-complete']);
    // And the tui values: Codex reads each -c value as TOML (a list, then strings).
    const launch = codexAdapter({ platform: 'linux' }).buildLaunch({ install: { executable: 'codex' }, sessionId: 's', cwd: root, sessionDir: root, notifyCommand: argv }).argv;
    const tui = launch.filter((a) => a.startsWith('tui.')).map((a) => a.replace(/^tui\./, ''));
    writeFileSync(file, `${tui.join('\n')}\n`);
    const read = JSON.parse(execFileSync('python3', ['-c', 'import json,sys,tomllib;print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))', file], { encoding: 'utf8' })) as unknown;
    assert.deepEqual(read, { notifications: ['approval-requested', 'plan-mode-prompt', 'async-question'], notification_method: 'osc9', notification_condition: 'always' });
  });

  it('reads the turn-complete payload (synthetic fixture from the 0.180.0 sources): thread ID and last message', () => {
    assert.deepEqual(parseCodexHook('turn-complete', fixture.payload), {
      signals: [{ type: 'turn-finished', title: 'Codex finished its turn', text: 'Fixed: the build passes.' }],
      conversation: { kind: 'codex', value: UUID },
    });
    assert.equal(parseCodexHook('turn-complete', { ...fixture.payload, 'thread-id': '--last' }).conversation, undefined);
    assert.deepEqual(parseCodexHook('turn-complete', { type: 'something-else' }).signals, []);
    assert.deepEqual(parseCodexHook('other', fixture.payload).signals, []);
    const long = parseCodexHook('turn-complete', { ...fixture.payload, 'last-assistant-message': 'x'.repeat(10_000) }).signals[0] as { text: string };
    assert.ok(long.text.length <= 300);
    // Client A's repro: a message cut at the limit says so, with "…" as its last character.
    const words = parseCodexHook('turn-complete', { ...fixture.payload, 'last-assistant-message': 'word '.repeat(400) }).signals[0] as { text: string };
    assert.ok(words.text.length <= 300 && words.text.endsWith('word…'), words.text.slice(-20));
    const exact = parseCodexHook('turn-complete', { ...fixture.payload, 'last-assistant-message': 'y'.repeat(300) }).signals[0] as { text: string };
    assert.equal(exact.text, 'y'.repeat(300), 'a message that fits is not marked as cut');
  });

  it('says where approval requests come from, and warns when the user\'s config.toml has its own notify', () => {
    const adapter = codexAdapter({ platform: 'linux' });
    const home = mkdtempSync(path.join(root, 'home-'));
    assert.deepEqual(adapter.notes!({ CODEX_HOME: home }), [CODEX_APPROVALS_NOTE]);
    writeFileSync(path.join(home, 'config.toml'), 'model = "o3"\nnotify = ["say", "done"]\n');
    assert.equal(adapter.notes!({ CODEX_HOME: home }).length, 2);
    assert.equal(setsOwnNotify('[tui]\nnotify = true\n'), false, 'a key inside a table is not the top-level notify');
    assert.equal(setsOwnNotify('  notify=["x"]'), true);
    assert.equal(adapter.spend.figure, 'none', 'never in dollars');
    assert.equal(adapter.spend.cap, false);
  });
});

function hasPython3Toml(): boolean {
  try {
    execFileSync('python3', ['-c', 'import tomllib'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
