import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  accountKey,
  codexRateLimitsFromTail,
  parseClaudeStatusline,
  parseUsagePrefsPatch,
  routerHost,
  sanitizeUsageFile,
  usageCard,
  windowsToWarn,
  DEFAULT_USAGE_PREFS,
  type AccountProvider,
  type AccountRef,
} from '../../src/protocol/usage.ts';

const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);
const inH = (h: number) => Math.floor((NOW + h * 3600_000) / 1000);
const acct = (agent: AccountRef['agent'], provider: AccountProvider = { kind: 'plan' }): AccountRef => ({ key: accountKey(agent, '/home/u/.x', provider), agent, configDir: '/home/u/.x', defaultDir: true, provider });

describe('Claude Code status line input', () => {
  it('reads the two plan windows and the estimate, nothing else', () => {
    const parsed = parseClaudeStatusline({
      session_id: 'x', transcript_path: '/secret/path', cost: { total_cost_usd: 0.42, total_lines_added: 3 },
      rate_limits: { five_hour: { used_percentage: 92.345, resets_at: inH(2) }, seven_day: { used_percentage: 40, resets_at: inH(100) } },
    }, NOW);
    assert.deepEqual(parsed, {
      costUsd: 0.42,
      usage: { windows: [{ key: 'five_hour', usedPercent: 92.3, resetsAtMs: inH(2) * 1000 }, { key: 'seven_day', usedPercent: 40, resetsAtMs: inH(100) * 1000 }] },
    });
    assert.ok(!JSON.stringify(parsed).includes('secret'));
  });

  it('drops a window past its reset, or with an implausible one, and clamps the percentage', () => {
    const parsed = parseClaudeStatusline({ rate_limits: {
      five_hour: { used_percentage: 50, resets_at: inH(-1) },
      seven_day: { used_percentage: 20, resets_at: inH(24 * 90) },
      spend_limit: { used_percentage: 1e9, resets_at: inH(5), used_usd: 'x', limit_usd: 100, period: 'monthly' },
    } }, NOW);
    assert.deepEqual(parsed.usage?.windows, [{ key: 'spend_limit', usedPercent: 1000, resetsAtMs: inH(5) * 1000, limitMicroUsd: 100_000_000, period: 'monthly' }]);
    assert.deepEqual(parseClaudeStatusline({ rate_limits: { five_hour: { used_percentage: -1, resets_at: inH(1) } }, cost: { total_cost_usd: -5 } }, NOW), { usage: { windows: [] } });
    assert.deepEqual(parseClaudeStatusline('nope', NOW), {});
  });
});

describe('Codex session log tail', () => {
  const tokenCount = (limits: unknown) => JSON.stringify({ timestamp: 't', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9 } }, rate_limits: limits } });
  const limits = (used: number) => ({ limit_id: 'codex', primary: { used_percent: used, window_minutes: 300, resets_at: inH(3) }, secondary: { used_percent: 10, window_minutes: 10_080, resets_at: inH(120) }, credits: { balance: '12' }, plan_type: 'plus' });

  it('keeps only the newest rate_limits numbers: every other line, and every other field, is dropped', () => {
    const SECRET = 'MY-PRIVATE-PROMPT-7f3a';
    const lines = [
      '{"cut line',
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${SECRET} "token_count" "rate_limits"` }] } }),
      tokenCount(limits(30)),
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: `${SECRET} {"type":"token_count","rate_limits":{}}` } }),
      tokenCount(limits(91.27)),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', arguments: SECRET } }),
    ];
    const report = codexRateLimitsFromTail(lines.join('\n'), true, NOW);
    assert.deepEqual(report, { plan: 'plus', windows: [
      { key: 'primary', usedPercent: 91.3, resetsAtMs: inH(3) * 1000, windowMinutes: 300 },
      { key: 'secondary', usedPercent: 10, resetsAtMs: inH(120) * 1000, windowMinutes: 10_080 },
    ] });
    assert.ok(!JSON.stringify(report).includes(SECRET));
    assert.ok(!JSON.stringify(report).includes('credits'));
  });

  it('a token count without rate_limits is an API-key sign-in; no token count at all is nothing', () => {
    assert.deepEqual(codexRateLimitsFromTail(tokenCount(null), false, NOW), { windows: [], apiKey: true });
    assert.equal(codexRateLimitsFromTail('{"type":"response_item"}\n', false, NOW), undefined);
    // A cut first line is never parsed, even if it looks complete.
    assert.equal(codexRateLimitsFromTail(tokenCount(limits(50)), true, NOW), undefined);
  });
});

describe('routers: only the host', () => {
  it('never keeps a path, a query or credentials', () => {
    assert.equal(routerHost('https://user:sk-abc@Gateway.Example.com:8443/v1/key=sk-123?token=x'), 'gateway.example.com');
    assert.equal(routerHost('ftp://example.com'), undefined);
    assert.equal(routerHost('not a url'), undefined);
  });
});

describe('usage cards', () => {
  const card = (account: AccountRef, report?: Parameters<typeof usageCard>[1]['report'], prefs = DEFAULT_USAGE_PREFS) => usageCard(account, { report, asOfMs: report === undefined ? null : NOW - 60_000, prefs, now: NOW });

  it('says why there is nothing to show, per case', () => {
    assert.equal(card(acct('claude')).state, 'no_data');
    assert.match(card(acct('claude')).note, /^No data yet/);
    assert.equal(card(acct('claude', { kind: 'cloud', cloud: 'Bedrock' })).note, 'Bedrock: no plan window, see your AWS console.');
    assert.equal(card(acct('claude', { kind: 'router', host: 'gw.example' })).title, 'Claude Code · Via router: gw.example');
    assert.equal(card(acct('claude', { kind: 'router', host: 'gw.example' })).note, 'Via router gw.example: usage and limits are in your router.');
    assert.equal(card(acct('opencode')).note, 'Not reported by OpenCode.');
    assert.equal(card(acct('pi')).note, 'Not reported by pi.');
    assert.equal(card(acct('codex'), { windows: [{ key: 'primary', usedPercent: 50, resetsAtMs: null }] }).state, 'off');
    const on = { ...DEFAULT_USAGE_PREFS, codexPlanLimits: true };
    assert.equal(card(acct('codex'), { windows: [], apiKey: true }, on).note, 'No plan window (API key): Codex answered without reporting one.');
    assert.match(card(acct('codex'), { windows: [], untestedVersion: '0.200.1' }, on).note, /tested with, not 0\.200\.1/);
  });

  it('marks a window near the limit in words, drops one past its reset, and a router shows only the gateway spend limit', () => {
    const c = card(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 90, resetsAtMs: NOW + 3600_000 }, { key: 'seven_day', usedPercent: 50, resetsAtMs: NOW - 1 }] });
    assert.equal(c.state, 'windows');
    assert.deepEqual(c.windows.map((w) => [w.key, w.near]), [['five_hour', true]]);
    const r = card(acct('claude', { kind: 'router', host: 'gw.example' }), { windows: [{ key: 'five_hour', usedPercent: 99, resetsAtMs: null }, { key: 'spend_limit', usedPercent: 20, resetsAtMs: null }] });
    assert.deepEqual(r.windows.map((w) => w.label), ['Spend limit set by your gateway']);
  });
});

describe('warning guard', () => {
  it('once per window and period; none for a cloud account; only the spend limit behind a router', () => {
    const report = { windows: [{ key: 'five_hour' as const, usedPercent: 91, resetsAtMs: NOW + 3600_000 }, { key: 'seven_day' as const, usedPercent: 89.9, resetsAtMs: NOW + 86_400_000 }] };
    const first = windowsToWarn(acct('claude'), report, 90, [], NOW);
    assert.deepEqual(first.warn.map((w) => w.key), ['five_hour']);
    // The same period reported a few seconds differently: no second warning.
    const again = { windows: [{ ...report.windows[0]!, resetsAtMs: NOW + 3600_000 + 4000 }] };
    assert.deepEqual(windowsToWarn(acct('claude'), again, 90, first.warned, NOW + 60_000).warn, []);
    // The next period warns again, once the window's own length has passed since the last warning.
    const next = { windows: [{ ...report.windows[0]!, resetsAtMs: NOW + 6 * 3600_000 }] };
    assert.equal(windowsToWarn(acct('claude'), next, 90, first.warned, NOW + 5 * 3600_000).warn.length, 1);
    assert.deepEqual(windowsToWarn(acct('claude', { kind: 'cloud', cloud: 'Vertex AI' }), report, 50, [], NOW).warn, []);
    assert.deepEqual(windowsToWarn(acct('claude', { kind: 'router', host: 'gw' }), report, 50, [], NOW).warn, []);
  });

  /** Reports every `stepMs` from NOW, counting warnings. */
  const run = (reports: { usedPercent: number; resetsAtMs: number | null; windowMinutes?: number; key?: 'five_hour' | 'primary' }[], stepMs: number, warned: string[] = []) => {
    let count = 0;
    reports.forEach((r, i) => {
      const out = windowsToWarn(acct(r.key === 'primary' ? 'codex' : 'claude'), { windows: [{ key: r.key ?? 'five_hour', usedPercent: r.usedPercent, resetsAtMs: r.resetsAtMs, ...(r.windowMinutes !== undefined && { windowMinutes: r.windowMinutes }) }] }, 90, warned, NOW + i * stepMs);
      count += out.warn.length;
      warned = out.warned;
    });
    return { count, warned };
  };

  it('a reset time that drifts from report to report is still one period: 50 drifting resets, one warning', () => {
    const drift = run(Array.from({ length: 50 }, (_, i) => ({ usedPercent: 92, resetsAtMs: NOW + 3600_000 + i * 600_000 })), 60_000);
    assert.equal(drift.count, 1);
    // A real reset (the window starts again low, then climbs) warns again, once the window's length has passed.
    const later = NOW + 5 * 3600_000;
    let r = windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 3, resetsAtMs: later + 5 * 3600_000 }] }, 90, drift.warned, later);
    assert.deepEqual(r.warn, []);
    r = windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 95, resetsAtMs: later + 5 * 3600_000 }] }, 90, r.warned, later + 60_000);
    assert.equal(r.warn.length, 1);
    const weekly = windowsToWarn(acct('codex'), { windows: [{ key: 'secondary', usedPercent: 95, resetsAtMs: NOW + 6 * 86_400_000, windowMinutes: 10_080 }] }, 90, [], NOW);
    assert.equal(windowsToWarn(acct('codex'), { windows: [{ key: 'secondary', usedPercent: 96, resetsAtMs: NOW + 7 * 86_400_000, windowMinutes: 10_080 }] }, 90, weekly.warned, NOW + 86_400_000).warn.length, 0, 'a day of drift in a week');
    assert.equal(windowsToWarn(acct('codex'), { windows: [{ key: 'secondary', usedPercent: 96, resetsAtMs: NOW + 13 * 86_400_000, windowMinutes: 10_080 }] }, 90, weekly.warned, NOW + 6 * 86_400_000 + 60_000).warn.length, 1);
  });

  it('resets that alternate, a missing reset, or a tiny window still give one warning per window length', () => {
    // Alternating by exactly half a window (2.5 h), every minute for 4 h, all before the old reset.
    assert.equal(run(Array.from({ length: 240 }, (_, i) => ({ usedPercent: 95, resetsAtMs: NOW + 5 * 3600_000 + (i % 2) * 9000_000 })), 60_000).count, 1);
    // A reset time and none, alternating, before that reset.
    assert.equal(run(Array.from({ length: 240 }, (_, i) => ({ usedPercent: 95, resetsAtMs: i % 2 === 0 ? NOW + 5 * 3600_000 : null })), 60_000).count, 1);
    // A 1-minute window whose reset moves on every 30 s: at most once an hour.
    // (Its stored reset stays ahead of the clock: a reset that really passes is the case below.)
    const tiny = run(Array.from({ length: 240 }, (_, i) => ({ key: 'primary' as const, usedPercent: 95, resetsAtMs: NOW + 60_000 + i * 30_000, windowMinutes: 1 })), 30_000);
    assert.equal(tiny.count, 2, '2 h of reports: twice');
    // Below the threshold and back, over and over: still at most once per window length.
    assert.equal(run(Array.from({ length: 240 }, (_, i) => ({ usedPercent: i % 2 === 0 ? 95 : 10, resetsAtMs: NOW + 5 * 3600_000 })), 60_000).count, 1);
  });

  it('a real reset (the clock passed the stored reset) warns again at once, whatever the rate limit', () => {
    const resets = NOW + 3600_000;
    const first = windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 92, resetsAtMs: resets }] }, 90, [], NOW);
    assert.equal(first.warn.length, 1);
    // Still before the reset, a report with a new reset 5 h on: the rate limit holds.
    assert.equal(windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 92, resetsAtMs: resets + 5 * 3600_000 }] }, 90, first.warned, resets - 60_000).warn.length, 0);
    // After it: the old window ended, so 92% of the new one is a new item.
    const after = windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 92, resetsAtMs: resets + 5 * 3600_000 }] }, 90, first.warned, resets + 60_000);
    assert.equal(after.warn.length, 1);
    assert.equal(windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 93, resetsAtMs: resets + 5 * 3600_000 }] }, 90, after.warned, resets + 120_000).warn.length, 0, 'then once for the new period');
    // A reset that passes within the 10-min floor: the new period's warning waits for the floor, it isn't lost.
    const T = NOW;
    const warnedAtT = windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 92, resetsAtMs: T + 40_000 }] }, 90, [], T);
    assert.equal(warnedAtT.warn.length, 1);
    const blocked = windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 92, resetsAtMs: T + 5 * 3600_000 }] }, 90, warnedAtT.warned, T + 80_000);
    assert.equal(blocked.warn.length, 0, 'within the floor');
    const pending = windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 92, resetsAtMs: T + 5 * 3600_000 }] }, 90, blocked.warned, T + 11 * 60_000);
    assert.equal(pending.warn.length, 1, 'the 2nd item once the floor is over');
    assert.equal(windowsToWarn(acct('claude'), { windows: [{ key: 'five_hour', usedPercent: 93, resetsAtMs: T + 5 * 3600_000 }] }, 90, pending.warned, T + 12 * 60_000).warn.length, 0, 'and only once');
    // A reporter whose resets are always just past still can't warn more than every 10 minutes.
    assert.ok(run(Array.from({ length: 120 }, (_, i) => ({ usedPercent: 95, resetsAtMs: NOW + i * 60_000 + 1000 })), 60_000).count <= 12);
  });
});

describe('prefs and the stored file', () => {
  it('a prefs patch takes only known keys with valid values', () => {
    assert.deepEqual(parseUsagePrefsPatch({ codexPlanLimits: true }), { codexPlanLimits: true });
    assert.deepEqual(parseUsagePrefsPatch({ warnPercent: 80 }), { warnPercent: 80 });
    assert.equal(parseUsagePrefsPatch({ warnPercent: 20 }), undefined);
    assert.equal(parseUsagePrefsPatch({ codexPlanLimits: 'yes' }), undefined);
    assert.equal(parseUsagePrefsPatch({ other: 1 }), undefined);
    assert.equal(parseUsagePrefsPatch({}), undefined);
  });

  it('usage.json read back: broken parts dropped, values clamped, keys recomputed', () => {
    const file = sanitizeUsageFile({ prefs: { codexPlanLimits: true, warnPercent: 7 }, accounts: [
      { account: { key: 'forged', agent: 'claude', configDir: '/c', defaultDir: false, provider: { kind: 'router', host: 'gw.example' } }, report: { windows: [{ key: 'five_hour', usedPercent: 5000, resetsAtMs: 1 }, { key: 'bogus' }] }, warned: ['five_hour~123', 'five_hour@123', 'x'.repeat(99)] },
      { account: { agent: 'codex', configDir: '/d', defaultDir: true, provider: { kind: 'router', host: 'https://x/y' } } },
      'junk',
    ] });
    assert.deepEqual(file.prefs, { codexPlanLimits: true, warnPercent: 90, providers: [] });
    assert.equal(file.accounts.length, 1);
    assert.equal(file.accounts[0]!.account.key, accountKey('claude', '/c', { kind: 'router', host: 'gw.example' }));
    assert.deepEqual(file.accounts[0]!.report, { windows: [{ key: 'five_hour', usedPercent: 1000, resetsAtMs: 1 }] });
    assert.deepEqual(file.accounts[0]!.warned, ['five_hour~123']);
  });
});
