import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { LaunchRefusedError } from '../../src/agents/adapter.ts';
import { PI_EXTENSION_FILE, checkPiSessionFile, parsePiHook, piAdapter, piExtensionSource } from '../../src/agents/pi.ts';
import { envAfterLoad, importSource, recorder, waitForCalls } from './hook-script.ts';

const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hangar-pi-')));
after(() => rmSync(root, { recursive: true, force: true }));
// The generated module reports only when Hangar's hook variables are set (it takes them at load); a test value.
process.env['AGENT_HANGAR_HOOK_TOKEN'] = 'test-token-not-a-secret-000000000000000000';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/pi-0.73.1-events.json', import.meta.url), 'utf8')) as { sessionFile: string; events: { type: string }[] };

function piHome(): { env: NodeJS.ProcessEnv; file: string } {
  const agentDir = mkdtempSync(path.join(root, 'agent-'));
  const dir = path.join(agentDir, 'sessions', '--w--');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '2026-12-31T09-00-00-000Z_01940000-0000-7000-8000-000000000000.jsonl');
  writeFileSync(file, '{"type":"session","version":3,"id":"01940000-0000-7000-8000-000000000000","timestamp":"2026-12-31T09:00:00.000Z","cwd":"/w"}\n');
  return { env: { PI_CODING_AGENT_DIR: agentDir }, file };
}

describe('pi adapter (@mariozechner/pi-coding-agent 0.73.1, section 6.6)', () => {
  it('launches with --extension, --session <file> and --model <name>, each value its own argument', () => {
    const adapter = piAdapter({ platform: 'linux' });
    const sessionDir = mkdtempSync(path.join(root, 's-'));
    const { env, file } = piHome();
    const base = { install: { executable: '/usr/bin/pi' }, sessionId: 's_x', cwd: root, sessionDir, notifyCommand: ['/n', '/notify.js'], env };
    const extension = path.join(sessionDir, PI_EXTENSION_FILE);
    assert.deepEqual(adapter.buildLaunch(base).argv, ['/usr/bin/pi', '--extension', extension]);
    assert.match(readFileSync(extension, 'utf8'), /export default function hangar/);
    assert.deepEqual(adapter.buildLaunch({ ...base, resume: { kind: 'pi', value: file }, model: 'anthropic/claude-sonnet-4-5:high' }).argv.slice(3), ['--session', file, '--model', 'anthropic/claude-sonnet-4-5:high']);
    assert.deepEqual(adapter.buildLaunch({ ...base, install: { executable: '/usr/bin/node', prefixArgs: ['/lib/pi/dist/cli.js'] } }).argv.slice(0, 2), ['/usr/bin/node', '/lib/pi/dist/cli.js']);
  });

  it('resumes only a pi session file inside pi\'s sessions folder', () => {
    const { env, file } = piHome();
    assert.equal(checkPiSessionFile(file, env), file);
    assert.equal(checkPiSessionFile(file, { PI_CODING_AGENT_DIR: '/elsewhere', PI_CODING_AGENT_SESSION_DIR: path.dirname(path.dirname(file)) }), file);
    const outside = path.join(root, 'outside.jsonl');
    writeFileSync(outside, '{"type":"session"}\n');
    const notPi = path.join(path.dirname(file), 'other.jsonl');
    writeFileSync(notPi, 'secret\n');
    const cases: [string, RegExp][] = [
      ['relative.jsonl', /absolute/],
      [path.join(path.dirname(file), 'missing.jsonl'), /gone|saved nothing/],
      [outside, /not inside/],
      [path.join(path.dirname(file), '..', '..', '..', path.basename(path.dirname(path.dirname(path.dirname(file)))), 'sessions', '--w--', '..', '..', '..', 'outside.jsonl'), /not inside|gone/],
      [notPi, /not a pi session/],
      [path.join(root, 'x.txt'), /absolute .jsonl/],
    ];
    if (process.platform !== 'win32') {
      const link = path.join(path.dirname(file), 'link.jsonl');
      symlinkSync(outside, link);
      cases.push([link, /not inside/]);
    }
    for (const [value, why] of cases) assert.throws(() => checkPiSessionFile(value, env), (e: unknown) => e instanceof LaunchRefusedError && why.test(e.message), value);
    assert.throws(() => piAdapter().buildLaunch({ install: { executable: 'pi' }, sessionId: 's', cwd: root, sessionDir: root, notifyCommand: [], env, resume: { kind: 'codex', value: file } }), LaunchRefusedError);
  });

  it('the extension turns pi\'s events into notify calls the parser reads (synthetic fixture from the 0.73.1 sources)', async () => {
    const dir = mkdtempSync(path.join(root, 'e-'));
    const rec = recorder(dir);
    const mod = await importSource(dir, 'extension.mjs', piExtensionSource(rec.notifyCommand));
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    (mod['default'] as (pi: unknown) => void)({ on: (name: string, fn: (event: unknown, ctx: unknown) => void) => handlers.set(name, fn) });
    const ctx = { sessionManager: { getSessionFile: () => fixture.sessionFile } };
    const want = [1, 1, 0, 1, 1, 0, 1, 1];
    let expected = 0;
    const calls: string[][] = [];
    for (const [i, event] of fixture.events.entries()) {
      handlers.get(event.type)?.(event, ctx);
      expected += want[i]!;
      const got = await waitForCalls(rec.calls, expected);
      assert.equal(got.length, expected, `after event ${i}`);
      if (want[i]) calls.push(got.at(-1)!);
    }
    assert.deepEqual(calls.map((c) => c[0]), ['pi:session-start', 'pi:agent-start', 'pi:question', 'pi:answered', 'pi:error', 'pi:agent-end']);
    const results = calls.map((c) => parsePiHook(c[0]!.slice('pi:'.length), JSON.parse(c[1]!)));
    assert.deepEqual(results[0], { signals: [{ type: 'session-started' }], conversation: { kind: 'pi', value: fixture.sessionFile } });
    assert.deepEqual(results[1]!.signals, [{ type: 'prompt-submitted' }]);
    assert.deepEqual(results[2]!.signals, [{ type: 'question', title: 'Which branch?', detail: { text: 'Which branch?' }, agentRequestId: 'toolu_01' }]);
    assert.deepEqual(results[3]!.signals, [{ type: 'tool-finished', agentRequestId: 'toolu_01' }]);
    assert.deepEqual(results[4]!.signals, [{ type: 'error', title: 'pi reported an error', text: '429 rate limited' }]);
    assert.equal(results[5]!.spendUsd, 0.0045 + 0.0005);
  });

  it('the parser ignores a session file that is not an absolute .jsonl path, and a bad spend', () => {
    for (const sessionFile of ['--fork', 'relative.jsonl', '/etc/passwd', 5]) assert.equal(parsePiHook('session-start', { sessionFile }).conversation, undefined);
    assert.equal(parsePiHook('agent-end', { spendUsd: Number.NaN }).spendUsd, undefined);
    assert.deepEqual(parsePiHook('agent-end', {}).signals, [{ type: 'turn-finished', title: 'pi finished its turn' }]);
  });

  it('the extension takes Hangar\'s hook variables out of the agent\'s environment when it loads: tools and nested agents never get the token', () => {
    const dir = mkdtempSync(path.join(root, 'env-'));
    assert.deepEqual(envAfterLoad(dir, 'extension.mjs', piExtensionSource(['/n'])), { left: [], child: [] });
  });
});
