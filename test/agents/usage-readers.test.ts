import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { claudeAccount } from '../../src/agents/claude.ts';
import { CODEX_LOG_LIMITS, findCodexLog, readCodexUsage } from '../../src/agents/codex.ts';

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

describe('Claude Code account from the launch environment', () => {
  it('a cloud provider or a router comes from the variables Claude Code reads, a router as its host alone', () => {
    assert.deepEqual(claudeAccount({ CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_USE_BEDROCK: '1' }), { configDir: '/c', defaultDir: false, provider: { kind: 'cloud', cloud: 'Bedrock' } });
    assert.deepEqual(claudeAccount({ CLAUDE_CODE_USE_VERTEX: 'true', HOME: '/h' }).provider, { kind: 'cloud', cloud: 'Vertex AI' });
    assert.deepEqual(claudeAccount({ CLAUDE_CODE_USE_FOUNDRY: '1' }).provider, { kind: 'cloud', cloud: 'Foundry' });
    assert.deepEqual(claudeAccount({ ANTHROPIC_BASE_URL: 'https://key:sk-xyz@llm.corp.example/v1?k=1' }).provider, { kind: 'router', host: 'llm.corp.example' });
    assert.deepEqual(claudeAccount({ CLAUDE_CODE_USE_BEDROCK: '0' }).provider, { kind: 'plan' });
    assert.equal(claudeAccount({}).defaultDir, true);
  });
});
