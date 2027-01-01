import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { claudeAccount } from '../../src/agents/claude.ts';
import { CODEX_LOG_LIMITS, codexVersion, findCodexLog, findCodexLogEntry, readCodexLogTail, readCodexUsage } from '../../src/agents/codex.ts';

const home = mkdtempSync(path.join(os.tmpdir(), 'hangar-codex-home-'));
after(() => rmSync(home, { recursive: true, force: true }));
const THREAD = '0199a0b1-c2d3-7e4f-8a9b-0c1d2e3f4a5b';
const now = Date.now();

function log(daysAgo: number, thread: string, lines: string[]): string {
  const d = new Date(now - daysAgo * 86_400_000);
  const dir = path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2027-01-01T10-00-00-${thread}.jsonl`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}
const tokenCount = (used: number) => JSON.stringify({ timestamp: 't', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: Math.floor(now / 1000) + 3600 }, plan_type: 'pro' } } });

describe("Codex plan limits from its session log", () => {
  it('finds the thread\'s log (a few days back too) and reads the newest snapshot', () => {
    const file = log(2, THREAD, [JSON.stringify({ type: 'session_meta', payload: { cwd: '/private' } }), tokenCount(40), tokenCount(93)]);
    log(0, '0199a0b1-c2d3-7e4f-8a9b-ffffffffffff', [tokenCount(5)]);
    assert.equal(findCodexLog(home, THREAD, now), file);
    const report = readCodexUsage({ env: { CODEX_HOME: home }, conversation: { kind: 'codex', value: THREAD }, version: '0.180.0', now });
    assert.deepEqual(report, { plan: 'pro', windows: [{ key: 'primary', usedPercent: 93, resetsAtMs: (Math.floor(now / 1000) + 3600) * 1000, windowMinutes: 300 }] });
  });

  it('reads nothing for an untested version or an unknown one, nor for a thread ID that is not a UUID', () => {
    const input = { env: { CODEX_HOME: home }, conversation: { kind: 'codex' as const, value: THREAD }, now };
    assert.equal(readCodexUsage({ ...input, version: '0.181.0' }), 'untested');
    assert.equal(readCodexUsage({ ...input, version: undefined }), 'untested');
    assert.equal(findCodexLog(home, '../../etc', now), undefined);
  });

  it('reads a bounded tail of a big log, never the whole file', () => {
    const thread = '0199a0b1-c2d3-7e4f-8a9b-aaaaaaaaaaaa';
    const filler = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(1000) } });
    log(0, thread, [tokenCount(70), ...Array.from({ length: Math.ceil(CODEX_LOG_LIMITS.tailBytes / 1000) + 10 }, () => filler)]);
    // The only snapshot is before the tail: nothing found, not the whole file read.
    const report = readCodexUsage({ env: { CODEX_HOME: home }, conversation: { kind: 'codex', value: thread }, version: '0.180.0', now });
    assert.equal(report, undefined);
  });
});

describe('the Codex log reader against a swapped file', { skip: process.platform === 'win32' && 'FIFOs and O_NOFOLLOW' }, () => {
  it('reads nothing, at once, when the log is swapped for a FIFO, a symlink or another file after it was found', () => {
    const thread = '0199a0b1-c2d3-7e4f-8a9b-bbbbbbbbbbbb';
    const file = log(0, thread, [tokenCount(50)]);
    const entry = findCodexLogEntry(home, thread, now)!;
    assert.ok(readCodexLogTail(entry)?.text.includes('token_count'));
    const aside = `${file}.aside`;
    renameSync(file, aside);
    // A FIFO with no writer: opening it blocking would freeze the coordinator.
    execFileSync('mkfifo', [file]);
    const started = Date.now();
    assert.equal(readCodexLogTail(entry), undefined);
    assert.ok(Date.now() - started < 1000);
    rmSync(file);
    symlinkSync(aside, file);
    assert.ok(lstatSync(file).isSymbolicLink());
    assert.equal(readCodexLogTail(entry), undefined, 'a symlink is not followed');
    rmSync(file);
    writeFileSync(file, `${tokenCount(99)}\n`);
    assert.equal(readCodexLogTail(entry), undefined, 'not the file that was found');
    // A FIFO found by the search itself is never a candidate.
    rmSync(file);
    execFileSync('mkfifo', [file]);
    assert.equal(findCodexLog(home, thread, now), undefined);
  });
});

describe('the Codex version probe', { skip: process.platform === 'win32' && 'a POSIX shell script as the fake codex' }, () => {
  it('runs off the event loop and ends the whole group at 2 s: a codex that ignores SIGTERM leaves nothing behind', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'hangar-codex-probe-'));
    try {
      const pidFile = path.join(dir, 'grandchild.pid');
      const script = path.join(dir, 'codex.sh');
      // Ignores SIGTERM, and a grandchild keeps stdout open.
      writeFileSync(script, `trap '' TERM\nsh -c 'echo $$ > "${pidFile}"; exec sleep 60' &\nsleep 60\n`);
      let ticks = 0;
      const ticker = setInterval(() => ticks++, 50);
      const started = Date.now();
      const version = await codexVersion({ executable: '/bin/sh', prefixArgs: [script] }, { PATH: process.env['PATH'] ?? '' });
      clearInterval(ticker);
      const took = Date.now() - started;
      assert.equal(version, undefined);
      assert.ok(took >= 1900 && took < 3000, `${took} ms`);
      assert.ok(ticks >= 30, `the event loop kept running (${ticks} ticks)`);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      const until = Date.now() + 2000;
      let alive = true;
      while (alive && Date.now() < until) {
        try {
          process.kill(pid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          alive = false;
        }
      }
      assert.equal(alive, false, 'no process left');
      // A well-behaved one answers.
      writeFileSync(script, 'echo "codex-cli 0.180.0"\n');
      assert.equal(await codexVersion({ executable: '/bin/sh', prefixArgs: [script] }, { PATH: process.env['PATH'] ?? '' }), '0.180.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Claude Code account from the launch environment', () => {
  it('a cloud provider or a router comes from the variables Claude Code reads, a router as its host alone', () => {
    assert.deepEqual(claudeAccount({ CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_USE_BEDROCK: '1' }), { configDir: '/c', defaultDir: false, provider: { kind: 'cloud', cloud: 'Bedrock' } });
    assert.deepEqual(claudeAccount({ CLAUDE_CODE_USE_VERTEX: 'true', HOME: '/h' }).provider, { kind: 'cloud', cloud: 'Vertex AI' });
    assert.deepEqual(claudeAccount({ CLAUDE_CODE_USE_FOUNDRY: '1' }).provider, { kind: 'cloud', cloud: 'Foundry' });
    assert.deepEqual(claudeAccount({ ANTHROPIC_BASE_URL: 'https://key:sk-xyz@llm.corp.example/v1?k=1' }).provider, { kind: 'router', host: 'llm.corp.example' });
    assert.deepEqual(claudeAccount({ CLAUDE_CODE_USE_BEDROCK: '0' }).provider, { kind: 'plan' });
    // Anthropic's own API is a direct connection, however it is written.
    for (const url of ['https://api.anthropic.com', 'https://api.anthropic.com/', 'https://api.anthropic.com/v1', 'https://API.anthropic.com:443/v1/']) assert.deepEqual(claudeAccount({ ANTHROPIC_BASE_URL: url }).provider, { kind: 'plan' }, url);
    for (const url of ['http://api.anthropic.com', 'https://api.anthropic.com.evil.example', 'https://api.anthropic.com:8443']) assert.equal(claudeAccount({ ANTHROPIC_BASE_URL: url }).provider.kind, 'router', url);
    assert.equal(claudeAccount({}).defaultDir, true);
  });
});
