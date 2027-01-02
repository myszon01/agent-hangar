/**
 * Account usage (docs/architecture.md, section 6.13): the plan windows an agent reports about its own account, for
 * the sidebar's Account usage panel and the warning at a threshold. Pure, shared with the dashboard.
 *
 * Only what an agent reports locally and documents, or (Codex, opt-in) writes to its own session log: Hangar never
 * reads an agent's credentials and never calls a provider. Every payload is untrusted: validated, clamped, and
 * anything unexpected dropped.
 */
import { isRecord } from './json.ts';
import type { AgentKind } from './session.ts';

export type UsageWindowKey = 'five_hour' | 'seven_day' | 'spend_limit' | 'primary' | 'secondary';

export interface UsageWindow {
  key: UsageWindowKey;
  /** 0 to 1000 (a spend limit can pass 100), to one decimal. */
  usedPercent: number;
  /** Epoch milliseconds, or null when the agent gave none. */
  resetsAtMs: number | null;
  /** Codex: the window's length. */
  windowMinutes?: number;
  /** A gateway's spend limit, when it reports the dollars. */
  usedMicroUsd?: number;
  limitMicroUsd?: number;
  period?: 'daily' | 'weekly' | 'monthly';
}

/** One report: the windows it carried (each may be absent), and the plan when the agent names it. */
export interface UsageReport {
  windows: UsageWindow[];
  plan?: string;
  /** Codex signed in with an API key: there is no plan window to show. */
  apiKey?: true;
  /** The reader wasn't verified against this agent version, so nothing was read. */
  untestedVersion?: string;
}

export const USAGE_LIMITS = {
  maxPercent: 1000,
  /** A reset more than this far ahead is not plausible for a 7-day window (or a monthly gateway period). */
  maxResetAheadMs: 40 * 24 * 3600_000,
  maxWindowMinutes: 60 * 24 * 40,
  maxUsd: 10_000_000,
  warnPercent: { min: 50, max: 100, default: 90 },
} as const;

function percent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(Math.min(value, USAGE_LIMITS.maxPercent) * 10) / 10;
}

/** Epoch seconds → ms, if plausible: not over a day in the past (it's dropped once passed) nor 40 days ahead. */
function resetMs(value: unknown, now: number): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  const ms = value * 1000;
  if (ms < now - 24 * 3600_000 || ms > now + USAGE_LIMITS.maxResetAheadMs) return undefined;
  return ms;
}

function usd(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > USAGE_LIMITS.maxUsd) return undefined;
  return Math.round(value * 1e6);
}

/** A window from `{used_percentage|used_percent, resets_at}`; undefined (dropped) if anything is off, or passed. */
function window(key: UsageWindowKey, raw: unknown, now: number, percentKey: 'used_percentage' | 'used_percent'): UsageWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const used = percent(raw[percentKey]);
  const resets = resetMs(raw['resets_at'], now);
  if (used === undefined || resets === undefined) return undefined;
  // A window whose reset has passed says nothing about now (Claude Code and Codex drop it too).
  if (resets !== null && resets <= now) return undefined;
  return { key, usedPercent: used, resetsAtMs: resets };
}

/**
 * Claude Code's status line input (code.claude.com/docs/en/statusline): `rate_limits.five_hour` and `.seven_day`
 * ({used_percentage 0-100, resets_at epoch seconds}), each optional, and a gateway's `spend_limit` (the same, plus
 * optional used_usd, limit_usd, period). Present only for Pro/Max/Ultra or behind a gateway with a spend limit, and
 * only after the first answer. Also `cost.total_cost_usd`, Claude Code's own estimate at list price, which starts
 * again at /clear. Nothing else of the input is read.
 */
export function parseClaudeStatusline(payload: unknown, now: number): { usage?: UsageReport; costUsd?: number } {
  const out: { usage?: UsageReport; costUsd?: number } = {};
  if (!isRecord(payload)) return out;
  if (isRecord(payload['cost'])) {
    const cost = payload['cost']['total_cost_usd'];
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost <= 1_000_000) out.costUsd = cost;
  }
  const limits = payload['rate_limits'];
  if (!isRecord(limits)) return out;
  const windows: UsageWindow[] = [];
  for (const key of ['five_hour', 'seven_day'] as const) {
    const w = window(key, limits[key], now, 'used_percentage');
    if (w !== undefined) windows.push(w);
  }
  const spend = window('spend_limit', limits['spend_limit'], now, 'used_percentage');
  if (spend !== undefined && isRecord(limits['spend_limit'])) {
    const raw = limits['spend_limit'];
    const used = usd(raw['used_usd']);
    const limit = usd(raw['limit_usd']);
    if (used !== undefined) spend.usedMicroUsd = used;
    if (limit !== undefined && limit > 0) spend.limitMicroUsd = limit;
    if (raw['period'] === 'daily' || raw['period'] === 'weekly' || raw['period'] === 'monthly') spend.period = raw['period'];
    windows.push(spend);
  }
  out.usage = { windows };
  return out;
}

const PLAN_PATTERN = /^[a-z][a-z0-9_]{0,23}$/;

/**
 * Codex's `rate_limits` from one `token_count` event of its session log (codex-rs protocol.rs, RateLimitSnapshot at
 * 0.180.0): `primary` and `secondary` ({used_percent, window_minutes, resets_at epoch seconds}), `plan_type`.
 * Nothing else of the snapshot is kept (not credits, not the spend-control strings).
 */
export function parseCodexRateLimits(raw: unknown, now: number): UsageReport | undefined {
  if (!isRecord(raw)) return undefined;
  const windows: UsageWindow[] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const w = window(key, raw[key], now, 'used_percent');
    if (w === undefined) continue;
    const minutes = (raw[key] as Record<string, unknown>)['window_minutes'];
    if (typeof minutes === 'number' && Number.isInteger(minutes) && minutes > 0 && minutes <= USAGE_LIMITS.maxWindowMinutes) w.windowMinutes = minutes;
    windows.push(w);
  }
  const report: UsageReport = { windows };
  const plan = raw['plan_type'];
  if (typeof plan === 'string' && PLAN_PATTERN.test(plan)) report.plan = plan;
  return report;
}

/**
 * The last `rate_limits` in the tail of a Codex session log, reading nothing else: each line is looked at only
 * for `{"type":"event_msg","payload":{"type":"token_count","rate_limits":{...}}}` and dropped at once; only the
 * validated numbers of the newest snapshot come back. The first line of a tail may be cut, and is skipped.
 */
export function codexRateLimitsFromTail(tail: string, cut: boolean, now: number): UsageReport | undefined {
  const lines = tail.split('\n');
  if (cut) lines.shift();
  let answered = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    // A cheap test before parsing anything: only token_count lines can matter.
    if (!line.includes('"token_count"')) continue;
    answered = true;
    if (!line.includes('"rate_limits"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed['type'] !== 'event_msg' || !isRecord(parsed['payload'])) continue;
    const payload = parsed['payload'];
    if (payload['type'] !== 'token_count' || !isRecord(payload['rate_limits'])) continue;
    return parseCodexRateLimits(payload['rate_limits'], now);
  }
  // Codex answered (it counted tokens) but wrote no plan snapshot: signed in with an API key, which has no plan
  // window. Inferred, since Hangar doesn't read Codex's credentials.
  return answered ? { windows: [], apiKey: true } : undefined;
}

/** Where an account's usage lives: its plan (reported by the agent), a cloud provider's console, or a router. */
export type AccountProvider = { kind: 'plan' } | { kind: 'cloud'; cloud: 'Bedrock' | 'Vertex AI' | 'Foundry' } | { kind: 'router'; host: string };

/** An agent's sign-in as Hangar can tell it without reading credentials: the agent and its config folder. */
export interface AccountRef {
  key: string;
  agent: AgentKind;
  /** The agent's config folder (CLAUDE_CONFIG_DIR, CODEX_HOME, or the default), shown when not the default. */
  configDir: string;
  defaultDir: boolean;
  provider: AccountProvider;
}

export function accountKey(agent: AgentKind, configDir: string, provider: AccountProvider): string {
  const where = provider.kind === 'plan' ? 'plan' : provider.kind === 'cloud' ? `cloud:${provider.cloud}` : `router:${provider.host}`;
  return `${agent}\0${configDir}\0${where}`;
}

const CLOUDS = ['Bedrock', 'Vertex AI', 'Foundry'] as const;

/** An account read back from disk: rebuilt from checked parts, its key recomputed (never trusted as stored). */
export function sanitizeAccountRef(raw: unknown, agent: AgentKind): AccountRef | undefined {
  if (!isRecord(raw) || typeof raw['configDir'] !== 'string' || raw['configDir'].length > 4096 || raw['configDir'].includes('\0') || typeof raw['defaultDir'] !== 'boolean') return undefined;
  const p = raw['provider'];
  let provider: AccountProvider;
  if (!isRecord(p)) return undefined;
  if (p['kind'] === 'plan') provider = { kind: 'plan' };
  else if (p['kind'] === 'cloud' && CLOUDS.includes(p['cloud'] as (typeof CLOUDS)[number])) provider = { kind: 'cloud', cloud: p['cloud'] as (typeof CLOUDS)[number] };
  else if (p['kind'] === 'router' && typeof p['host'] === 'string' && (p['host'] === 'a custom address' || HOST_PATTERN.test(p['host']))) provider = { kind: 'router', host: p['host'] };
  else return undefined;
  return { key: accountKey(agent, raw['configDir'], provider), agent, configDir: raw['configDir'], defaultDir: raw['defaultDir'], provider };
}

const HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$|^\[[0-9a-f:.]{2,45}\]$/;

/** The host of a router URL, and only the host: never its path, query, user or password, which can carry keys. */
/**
 * Whether ANTHROPIC_BASE_URL names Anthropic's own API (https://api.anthropic.com, any path, a trailing slash or
 * `/v1`), which is a direct connection, not a router: its plan windows still apply.
 */
export function isOfficialAnthropicUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.anthropic.com' && (parsed.port === '' || parsed.port === '443') && parsed.username === '' && parsed.password === '';
  } catch {
    return false;
  }
}

export function routerHost(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const host = parsed.hostname.toLowerCase();
  return HOST_PATTERN.test(host) && host.length <= 253 ? host : undefined;
}

/** What the panel shows for one account. */
export type UsageCardState = 'windows' | 'no_data' | 'not_reported' | 'off' | 'api_key' | 'cloud' | 'router';

export interface UsageWindowView extends UsageWindow {
  label: string;
  /** At or past the warning threshold. */
  near: boolean;
}

export interface UsageCardView {
  key: string;
  agent: AgentKind;
  title: string;
  /** The config folder, when not the agent's default. */
  where: string | null;
  state: UsageCardState;
  /** One line for the card when it has no windows (or about its source). */
  note: string;
  windows: UsageWindowView[];
  asOfMs: number | null;
  plan: string | null;
}

export interface UsagePrefs {
  /** Codex plan limits from its session log (unofficial): off unless the person turns it on. */
  codexPlanLimits: boolean;
  /** Warn once per window and reset period at this percentage. */
  warnPercent: number;
  /** The usage providers the person turned on (`<pack>/<id>`, usage-provider/1): none unless they do. */
  providers: string[];
}

export const DEFAULT_USAGE_PREFS: UsagePrefs = Object.freeze({ codexPlanLimits: false, warnPercent: USAGE_LIMITS.warnPercent.default, providers: [] as string[] });

const MAX_PROVIDERS = 20;
// Kept here rather than imported, so usage.ts stays free of usage-provider.ts (which imports it).
const PROVIDER_KEY = /^(?:@[a-z0-9][a-z0-9._-]{0,60}\/)?[a-z0-9][a-z0-9._-]{0,80}\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

function providerList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PROVIDERS || !value.every((k): k is string => typeof k === 'string' && k.length <= 200 && PROVIDER_KEY.test(k))) return undefined;
  return [...new Set(value)];
}

export function isWarnPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= USAGE_LIMITS.warnPercent.min && value <= USAGE_LIMITS.warnPercent.max;
}

/** A prefs change from the dashboard: only known keys, valid values; undefined if nothing valid. */
export function parseUsagePrefsPatch(body: unknown): Partial<UsagePrefs> | undefined {
  if (!isRecord(body)) return undefined;
  const out: Partial<UsagePrefs> = {};
  for (const key of Object.keys(body)) if (key !== 'codexPlanLimits' && key !== 'warnPercent' && key !== 'providers') return undefined;
  if ('providers' in body) {
    const list = providerList(body['providers']);
    if (list === undefined) return undefined;
    out.providers = list;
  }
  if ('codexPlanLimits' in body) {
    if (typeof body['codexPlanLimits'] !== 'boolean') return undefined;
    out.codexPlanLimits = body['codexPlanLimits'];
  }
  if ('warnPercent' in body) {
    if (!isWarnPercent(body['warnPercent'])) return undefined;
    out.warnPercent = body['warnPercent'];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export const CODEX_PLAN_LIMITS_LABEL = 'Read Codex plan limits from its local session log (unofficial)';
export const CODEX_PLAN_LIMITS_NOTE = 'That file also holds your conversation with Codex: Hangar reads only the plan-limit numbers from it and keeps nothing else.';

const WINDOW_LABEL: Record<UsageWindowKey, string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  spend_limit: 'Spend limit set by your gateway',
  primary: 'Primary limit',
  secondary: 'Secondary limit',
};

/** "5-hour limit", or for Codex its own window length: "5-hour limit", "Weekly limit", "90-minute limit". */
export function windowLabel(w: UsageWindow): string {
  if ((w.key === 'primary' || w.key === 'secondary') && w.windowMinutes !== undefined) {
    if (w.windowMinutes === 10_080) return 'Weekly limit';
    if (w.windowMinutes % 1440 === 0) return `${w.windowMinutes / 1440}-day limit`;
    if (w.windowMinutes % 60 === 0) return `${w.windowMinutes / 60}-hour limit`;
    return `${w.windowMinutes}-minute limit`;
  }
  return WINDOW_LABEL[w.key];
}

const AGENT_LABEL: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', pi: 'pi' };

/** The card for an account, from what is known of it. `report` is the latest, `asOfMs` when it came. */
export function usageCard(account: AccountRef, input: { report: UsageReport | undefined; asOfMs: number | null; prefs: UsagePrefs; now: number }): UsageCardView {
  const agent = AGENT_LABEL[account.agent];
  const base = { key: account.key, agent: account.agent, title: agent, where: account.defaultDir ? null : account.configDir, windows: [] as UsageWindowView[], asOfMs: input.asOfMs, plan: null as string | null };
  const p = account.provider;
  if (p.kind === 'cloud') {
    const console = p.cloud === 'Bedrock' ? 'your AWS console' : p.cloud === 'Vertex AI' ? 'your Google Cloud console' : 'your Azure portal';
    return { ...base, title: `${agent} on ${p.cloud}`, state: 'cloud', note: `${p.cloud}: no plan window, see ${console}.`, asOfMs: null };
  }
  const live = (input.report?.windows ?? []).filter((w) => w.resetsAtMs === null || w.resetsAtMs > input.now);
  const windows = live.map((w) => ({ ...w, label: windowLabel(w), near: w.usedPercent >= input.prefs.warnPercent }));
  if (p.kind === 'router') {
    // Only a gateway's own spend limit is worth showing; usage and limits are the router's.
    const spend = windows.filter((w) => w.key === 'spend_limit');
    return { ...base, title: `${agent} · Via router: ${p.host}`, state: spend.length > 0 ? 'windows' : 'router', note: `Via router ${p.host}: usage and limits are in your router.`, windows: spend, asOfMs: spend.length > 0 ? input.asOfMs : null };
  }
  if (account.agent === 'opencode' || account.agent === 'pi') {
    return { ...base, state: 'not_reported', note: `Not reported by ${agent}.`, asOfMs: null };
  }
  if (account.agent === 'codex' && !input.prefs.codexPlanLimits) {
    return { ...base, state: 'off', note: 'Not reported by Codex. Its plan limits can be read from its session log: turn that on below.', asOfMs: null };
  }
  if (input.report?.untestedVersion !== undefined) return { ...base, state: 'not_reported', note: `Not reported: Hangar reads the session log only of the Codex versions it was tested with, not ${input.report.untestedVersion}.`, asOfMs: null };
  if (input.report?.apiKey === true) return { ...base, state: 'api_key', note: 'No plan window (API key): Codex answered without reporting one.', asOfMs: input.asOfMs };
  const plan = input.report?.plan ?? null;
  if (windows.length === 0) {
    const note = input.report === undefined
      ? 'No data yet: it arrives once a session of this account has had an answer.'
      : account.agent === 'claude'
        ? 'No plan window reported: Claude Code reports them only for Pro, Max and Ultra plans.'
        : 'No plan window reported by Codex.';
    return { ...base, state: 'no_data', note, plan };
  }
  return { ...base, state: 'windows', note: account.agent === 'codex' ? 'From Codex\'s session log (unofficial).' : 'As reported by Claude Code.', windows, plan };
}

/** "resets 14:20 (in 2 h 10 min)"; "resets Mon 09:00" more than a day ahead. `locale` formatting is the caller's. */
export function resetText(resetsAtMs: number | null, now: number, clock: (ms: number, withDay: boolean) => string): string {
  if (resetsAtMs === null) return 'no reset time reported';
  const minutes = Math.max(0, Math.round((resetsAtMs - now) / 60_000));
  const inText = minutes < 60 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${Math.round(minutes / 1440)} days`;
  return `resets ${clock(resetsAtMs, minutes >= 24 * 60)} (in ${inText})`;
}

/** "updated just now", "updated 3 min ago", "updated 2 h ago". */
export function updatedText(asOfMs: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - asOfMs) / 60_000);
  if (minutes < 1) return 'updated just now';
  if (minutes < 120) return `updated ${minutes} min ago`;
  return `updated ${Math.floor(minutes / 60)} h ago`;
}

/** A window's length, for telling a new period from the same one reported with a drifting reset time. */
function windowMs(w: WarnableWindow): number {
  if (w.windowMinutes !== undefined) return w.windowMinutes * 60_000;
  if (w.key === 'five_hour') return 5 * 3600_000;
  if (w.key === 'seven_day') return 7 * 86_400_000;
  return 3600_000;
}

/**
 * The warning (maintainer decision: a warning only, no pause): once per window and period, when a report shows a
 * window at or past the threshold. `warned` holds `<window>~<reset in minutes>~<warned at, in minutes>` per window,
 * with `~r` once a report below the threshold re-armed it. The same period is recognised even if its reset time
 * drifts. Once the clock has passed the stored reset (and 10 min since the last warning), the period really ended
 * and the window starts over. While the stored reset is still ahead, a window warns again only once its reset has
 * moved on by half a window or more, or after a re-arm, and at most once per its own length, at least an hour (so
 * resets alternating by half a window, or a 1-minute window, can't crowd the inbox); a report with no reset time
 * changes nothing. Returns the windows to warn about and the new `warned` list. Cloud and router accounts have no plan
 * window and so no warning, except a gateway's spend limit.
 */
export function windowsToWarn(account: AccountRef, report: UsageReport, warnPercent: number, warned: readonly string[], now: number): { warn: UsageWindow[]; warned: string[] } {
  if (account.provider.kind === 'cloud') return warnWindows([], warnPercent, warned, now);
  const windows = account.provider.kind === 'router' ? report.windows.filter((w) => w.key === 'spend_limit') : report.windows;
  return warnWindows(windows, warnPercent, warned, now);
}

/** What the warning reads of a window: an agent's, or an extension's (usage-provider/1). */
export interface WarnableWindow {
  key: string;
  usedPercent: number;
  resetsAtMs: number | null;
  windowMinutes?: number;
}

/** The warning's rule (windowsToWarn) for any reporter's windows, keyed `[a-z0-9_]{1,20}`. */
export function warnWindows<W extends WarnableWindow>(windows: readonly W[], warnPercent: number, warned: readonly string[], now: number): { warn: W[]; warned: string[] } {
  const last = new Map<string, { reset: number | null; at: number; armed: boolean }>();
  for (const entry of warned) {
    const m = /^([a-z0-9_]{1,20})~(\d{1,16}|none)(?:~(\d{1,16}))?(~r)?$/.exec(entry);
    if (m !== null) last.set(m[1]!, { reset: m[2] === 'none' ? null : Number(m[2]) * 60_000, at: m[3] === undefined ? 0 : Number(m[3]) * 60_000, armed: m[4] !== undefined });
  }
  const warn: W[] = [];
  {
    for (const w of windows) {
      const previous = last.get(w.key);
      if (w.usedPercent < warnPercent) {
        if (previous !== undefined) previous.armed = true;
        continue;
      }
      // A real reset: the clock has passed the stored reset, so that period truly ended, and the window starts over
      // (maintainer decision: one item per window per reset). Only the clock decides this, not the reporter; the
      // 10-minute floor bounds a reporter whose resets are always just past.
      const pastReset = previous !== undefined && previous.reset !== null && now >= previous.reset;
      const ended = pastReset && now - previous!.at >= 600_000;
      if (previous === undefined || ended) {
        warn.push(w);
        last.set(w.key, { reset: w.resetsAtMs, at: now, armed: false });
        continue;
      }
      // No reset time in this report: no news about the period.
      const reset = w.resetsAtMs ?? previous.reset;
      const samePeriod = previous.reset === null || reset === null ? previous.reset === reset : Math.abs(reset - previous.reset) < windowMs(w) / 2;
      const rested = now - previous.at >= Math.max(windowMs(w), 3600_000);
      if ((previous.armed || !samePeriod) && rested) {
        warn.push(w);
        last.set(w.key, { reset, at: now, armed: false });
      } else if (!pastReset) {
        // Follow the drift, so the period is compared with its latest reset time.
        previous.reset = reset;
      }
      // Past the stored reset but within the floor: the old reset is kept, so the new period's warning is pending,
      // not lost; the first report at or past the threshold once the floor is over gives it (client A, 8c).
    }
  }
  const next = [...last].map(([key, e]) => `${key}~${e.reset === null ? 'none' : Math.round(e.reset / 60_000)}~${Math.round(e.at / 60_000)}${e.armed ? '~r' : ''}`);
  return { warn, warned: next };
}

export function warningTitle(agentLabel: string, w: UsageWindow): string {
  return `${agentLabel}: ${windowLabel(w)} at ${Math.round(w.usedPercent)}%`;
}

export const WARNING_TEXT = 'A warning only: Hangar doesn\'t pause or stop anything. Usage is as the agent reports it.';

/** What the coordinator keeps per account (state/usage.json). */
export interface StoredAccount {
  account: AccountRef;
  report?: UsageReport;
  asOfMs?: number;
  /** When a session last launched with it or reported for it. */
  usedMs?: number;
  /** Windows already warned about, as `<window>~<reset>~<warned at>[~r]`, in minutes (windowsToWarn). */
  warned: string[];
}

export interface UsageFile {
  prefs: UsagePrefs;
  accounts: StoredAccount[];
  /** Per usage-provider card (`<provider>#<account>`): the windows already warned about, as in StoredAccount. */
  providerWarned: { key: string; warned: string[] }[];
  /** What the person consented to for each provider turned on: its pack's version and source (providerGrant). */
  providerGrants: { key: string; grant: string }[];
}

/** `unusedCardMs`: a sign-in no session has used or reported for this long has no card (client A, 8c). */
export const USAGE_FILE_LIMITS = { maxAccounts: 50, maxWarned: 20, unusedCardMs: 7 * 86_400_000 } as const;

const WINDOW_KEYS: readonly UsageWindowKey[] = ['five_hour', 'seven_day', 'spend_limit', 'primary', 'secondary'];

function storedWindow(raw: unknown): UsageWindow | undefined {
  if (!isRecord(raw) || !WINDOW_KEYS.includes(raw['key'] as UsageWindowKey)) return undefined;
  const used = percent(raw['usedPercent']);
  const resets = raw['resetsAtMs'];
  if (used === undefined || !(resets === null || (typeof resets === 'number' && Number.isSafeInteger(resets) && resets > 0))) return undefined;
  const w: UsageWindow = { key: raw['key'] as UsageWindowKey, usedPercent: used, resetsAtMs: resets };
  const micro = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= USAGE_LIMITS.maxUsd * 1e6;
  if (typeof raw['windowMinutes'] === 'number' && Number.isInteger(raw['windowMinutes']) && raw['windowMinutes'] > 0 && raw['windowMinutes'] <= USAGE_LIMITS.maxWindowMinutes) w.windowMinutes = raw['windowMinutes'];
  if (micro(raw['usedMicroUsd'])) w.usedMicroUsd = raw['usedMicroUsd'] as number;
  if (micro(raw['limitMicroUsd'])) w.limitMicroUsd = raw['limitMicroUsd'] as number;
  if (raw['period'] === 'daily' || raw['period'] === 'weekly' || raw['period'] === 'monthly') w.period = raw['period'];
  return w;
}

/** A `warned` list read back (windowsToWarn's entries), bounded. */
export function sanitizeWarned(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && /^[a-z0-9_]{1,20}~(\d{1,16}|none)(~\d{1,16}(~r)?)?$/.test(k)).slice(-USAGE_FILE_LIMITS.maxWarned) : [];
}

/** state/usage.json read back: every part checked, unknown or broken parts dropped, sizes bounded. */
export function sanitizeUsageFile(raw: unknown): UsageFile {
  const out: UsageFile = { prefs: { ...DEFAULT_USAGE_PREFS, providers: [] }, accounts: [], providerWarned: [], providerGrants: [] };
  if (!isRecord(raw)) return out;
  if (isRecord(raw['prefs'])) {
    if (typeof raw['prefs']['codexPlanLimits'] === 'boolean') out.prefs.codexPlanLimits = raw['prefs']['codexPlanLimits'];
    if (isWarnPercent(raw['prefs']['warnPercent'])) out.prefs.warnPercent = raw['prefs']['warnPercent'];
    const providers = providerList(raw['prefs']['providers']);
    if (providers !== undefined) out.prefs.providers = providers;
  }
  for (const w of Array.isArray(raw['providerWarned']) ? raw['providerWarned'].slice(0, USAGE_FILE_LIMITS.maxAccounts) : []) {
    if (isRecord(w) && typeof w['key'] === 'string' && w['key'].length <= 260 && /^[@a-z0-9._/-]+#[a-z0-9_-]{1,40}$/.test(w['key'])) out.providerWarned.push({ key: w['key'], warned: sanitizeWarned(w['warned']) });
  }
  for (const g of Array.isArray(raw['providerGrants']) ? raw['providerGrants'].slice(0, 20) : []) {
    // A grant that doesn't read back is no grant: its provider is asked about again.
    if (isRecord(g) && typeof g['key'] === 'string' && out.prefs.providers.includes(g['key']) && typeof g['grant'] === 'string' && g['grant'].length <= 600) out.providerGrants.push({ key: g['key'], grant: g['grant'] });
  }
  const seen = new Set<string>();
  for (const a of Array.isArray(raw['accounts']) ? raw['accounts'].slice(0, USAGE_FILE_LIMITS.maxAccounts) : []) {
    if (!isRecord(a) || !isRecord(a['account'])) continue;
    const agent = a['account']['agent'];
    if (agent !== 'claude' && agent !== 'codex' && agent !== 'opencode' && agent !== 'pi') continue;
    const account = sanitizeAccountRef(a['account'], agent);
    if (account === undefined || seen.has(account.key)) continue;
    seen.add(account.key);
    const stored: StoredAccount = { account, warned: [] };
    if (isRecord(a['report']) && Array.isArray(a['report']['windows'])) {
      const report: UsageReport = { windows: a['report']['windows'].slice(0, WINDOW_KEYS.length).map(storedWindow).filter((w): w is UsageWindow => w !== undefined) };
      if (typeof a['report']['plan'] === 'string' && PLAN_PATTERN.test(a['report']['plan'])) report.plan = a['report']['plan'];
      if (a['report']['apiKey'] === true) report.apiKey = true;
      if (typeof a['report']['untestedVersion'] === 'string' && /^[0-9.]{1,20}$|^unknown$/.test(a['report']['untestedVersion'])) report.untestedVersion = a['report']['untestedVersion'];
      stored.report = report;
    }
    if (typeof a['asOfMs'] === 'number' && Number.isSafeInteger(a['asOfMs']) && a['asOfMs'] > 0) stored.asOfMs = a['asOfMs'];
    if (typeof a['usedMs'] === 'number' && Number.isSafeInteger(a['usedMs']) && a['usedMs'] > 0) stored.usedMs = a['usedMs'];
    if (Array.isArray(a['warned'])) stored.warned = sanitizeWarned(a['warned']);
    out.accounts.push(stored);
  }
  return out;
}
