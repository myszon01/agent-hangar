/**
 * `usage-provider/1` (docs/architecture.md, section 6.13): how a pack declares a usage provider, and what its command
 * may answer. Pure, shared with the dashboard. Hangar runs an enabled provider's command on an interval (pull mode:
 * the extension never connects to Hangar) and reads one JSON object from its stdout. The answer is untrusted:
 * validated, clamped, bounded, and anything unexpected dropped; a malformed answer is dropped whole and said on the
 * card.
 */
import { isRecord } from './json.ts';
import { USAGE_LIMITS, type UsageWindow } from './usage.ts';

export const USAGE_PROVIDER_PROTOCOL = 'usage-provider/1';

export const USAGE_PROVIDER_LIMITS = {
  maxPerPack: 4,
  maxArgs: 8,
  maxArgChars: 200,
  maxLabelChars: 60,
  /** Seconds between runs: at most once a minute, at least once an hour. */
  minIntervalSeconds: 60,
  maxIntervalSeconds: 3600,
  timeoutMs: 10_000,
  maxOutputBytes: 64 * 1024,
  maxAccounts: 10,
  maxWindows: 6,
  maxNoteChars: 200,
  maxRate: 100_000_000,
  /** Environment variables a provider may ask for by name, beyond the base set (PROVIDER_BASE_ENV). */
  maxEnv: 8,
} as const;

/**
 * What a provider's process gets of the person's environment: an allowlist, never "everything but Hangar's own", so
 * their other secrets (cloud keys, tokens) never reach it. Finding the keychain (HOME, XDG_*, D-Bus, Windows'
 * profile folders), the network through their proxy, and the locale; plus the names the provider declares.
 */
export const PROVIDER_BASE_ENV: readonly string[] = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG', 'TZ',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
];

/**
 * Whether the variable `name` (as the person's environment spells it) may reach a provider that declared `declared`.
 * `caseInsensitive` on Windows, where `Path` is `PATH`.
 */
export function providerMayRead(name: string, declared: readonly string[], caseInsensitive: boolean): boolean {
  const norm = (n: string) => (caseInsensitive ? n.toUpperCase() : n);
  const n = norm(name);
  if (n.startsWith('AGENT_HANGAR_')) return false;
  if (PROVIDER_BASE_ENV.some((allowed) => norm(allowed) === n) || /^LC_[A-Z_]{1,30}$/.test(n)) return true;
  // A declared name, checked again here: one the declaration couldn't ask for never passes.
  return declared.some((d) => norm(d) === n && deniedEnvName(d) === undefined);
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Why a provider may not ask for `name`, or undefined if it may: names in the base set (already given, and PATH or
 * HOME redirected would change what it runs), and the families that load code or change how a program or TLS
 * behaves (NODE_OPTIONS, LD_PRELOAD, DYLD_INSERT_LIBRARIES, BASH_ENV, …).
 */
export function deniedEnvName(name: string): string | undefined {
  const n = name.toUpperCase();
  if (PROVIDER_BASE_ENV.some((b) => b.toUpperCase() === n) || n.startsWith('LC_')) return 'is given to every provider already';
  if (/^(?:NODE_|NPM_|LD_|DYLD_|AGENT_HANGAR_|GIT_|SSH_|OPENSSL_|SSL_CERT_|PYTHON|PERL|RUBY)/.test(n)) return 'can change what the program loads or trusts';
  if (['BASH_ENV', 'ENV', 'GCONV_PATH'].includes(n) || n.endsWith('_PRELOAD')) return 'can change what the program loads or trusts';
  return undefined;
}

/** Names Hangar's own cards use: a provider's id or label may not read like one of them (compared on letters and digits). */
const RESERVED_NAMES = ['claude', 'claudecode', 'codex', 'opencode', 'pi', 'agenthangar', 'hangar'];

function reservedName(text: string): boolean {
  // Letters that only look Latin (Cyrillic с in "сlaude") are not caught: a known limit, with the "third-party" line
  // on every card as the backstop (§9).
  return RESERVED_NAMES.includes(text.normalize('NFKC').replace(UNSAFE, '').toLowerCase().replace(/[^a-z0-9]+/g, ''));
}

/** What a pack's `bundle.json` says under `hangar.usageProviders`, checked. */
export interface UsageProviderDecl {
  /** Unique in the pack: `[a-z0-9-]{1,40}`. */
  id: string;
  label: string;
  /** The script, a path inside the pack under `usage/`, run with Hangar's own Node. */
  script: string;
  args: string[];
  intervalSeconds: number;
  /** Variables of the person's environment it asks for by name, beyond PROVIDER_BASE_ENV. */
  env: string[];
}

const PROVIDER_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const SCRIPT_PATH = /^usage\/[A-Za-z0-9._-]{1,80}\.(?:mjs|cjs|js)$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
/**
 * Control characters, line separators, zero-width and format characters, the bidirectional marks and overrides,
 * variation selectors and tag characters: anything that could make text read otherwise than it is, or hide part of
 * it. Applied after NFKC, which folds compatibility forms (fullwidth letters, ligatures) into plain ones.
 */
// eslint-disable-next-line no-control-regex, no-misleading-character-class
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]+/gu;

/** One line of plain text, or undefined. */
function line(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.normalize('NFKC').replace(UNSAFE, ' ').replace(/ {2,}/g, ' ').trim();
  if (text === '') return undefined;
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** `hangar.usageProviders` from a pack's bundle.json; throws an Error naming what's wrong. */
export function parseUsageProviderDecls(raw: unknown): UsageProviderDecl[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > USAGE_PROVIDER_LIMITS.maxPerPack) throw new Error(`"hangar.usageProviders" is not a list of at most ${USAGE_PROVIDER_LIMITS.maxPerPack}`);
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const at = `"hangar.usageProviders"[${i}]`;
    if (!isRecord(entry)) throw new Error(`${at} is not an object`);
    for (const key of Object.keys(entry)) if (!['id', 'label', 'command', 'intervalSeconds', 'env'].includes(key)) throw new Error(`${at} has an unknown key ${JSON.stringify(key.slice(0, 40))}`);
    const { id, command } = entry;
    if (typeof id !== 'string' || !PROVIDER_ID.test(id)) throw new Error(`${at} has no valid id`);
    if (reservedName(id)) throw new Error(`${at} has the id ${id}, which reads like one of Hangar's own cards`);
    if (seen.has(id)) throw new Error(`${at} repeats the id ${id}`);
    seen.add(id);
    const label = line(entry['label'], USAGE_PROVIDER_LIMITS.maxLabelChars);
    if (label === undefined) throw new Error(`${at} has no label`);
    if (reservedName(label)) throw new Error(`${at} has the label ${JSON.stringify(label)}, which reads like one of Hangar's own cards`);
    if (!Array.isArray(command) || command.length < 1 || command.length > USAGE_PROVIDER_LIMITS.maxArgs + 1) throw new Error(`${at} "command" is not [script, …up to ${USAGE_PROVIDER_LIMITS.maxArgs} arguments]`);
    const [script, ...args] = command as unknown[];
    if (typeof script !== 'string' || !SCRIPT_PATH.test(script) || script.split('/').some((p) => p === '..' || p === '.')) throw new Error(`${at} "command" must start with a script under usage/ (.mjs, .cjs or .js)`);
    for (const a of args) {
      if (typeof a !== 'string' || a.length > USAGE_PROVIDER_LIMITS.maxArgChars || CONTROL.test(a)) throw new Error(`${at} "command" has an argument that isn't a short single-line string`);
    }
    const interval = entry['intervalSeconds'] ?? USAGE_PROVIDER_LIMITS.minIntervalSeconds;
    if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < USAGE_PROVIDER_LIMITS.minIntervalSeconds || interval > USAGE_PROVIDER_LIMITS.maxIntervalSeconds) {
      throw new Error(`${at} "intervalSeconds" must be a whole number from ${USAGE_PROVIDER_LIMITS.minIntervalSeconds} to ${USAGE_PROVIDER_LIMITS.maxIntervalSeconds}`);
    }
    const env = entry['env'] ?? [];
    if (!Array.isArray(env) || env.length > USAGE_PROVIDER_LIMITS.maxEnv || env.some((n) => typeof n !== 'string' || !ENV_NAME.test(n)) || new Set(env).size !== env.length) {
      throw new Error(`${at} "env" must be a list of at most ${USAGE_PROVIDER_LIMITS.maxEnv} different variable names (A-Z, 0-9, _)`);
    }
    for (const n of env as string[]) {
      const why = deniedEnvName(n);
      if (why !== undefined) throw new Error(`${at} "env" asks for ${n}, which ${why}`);
    }
    return { id, label, script, args: args as string[], intervalSeconds: interval, env: env as string[] };
  });
}

/** `<pack>/<id>`: how the prefs and the API name a provider. */
export function providerKey(pack: string, id: string): string {
  return `${pack}/${id}`;
}

const PROVIDER_KEY = /^(?:@[a-z0-9][a-z0-9._-]{0,60}\/)?[a-z0-9][a-z0-9._-]{0,80}\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export function isProviderKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && PROVIDER_KEY.test(value);
}

/** A window an extension reports: its own key and label, as a card shows it and the warning reads it. */
export interface ProviderWindow extends Omit<UsageWindow, 'key'> {
  key: string;
  label: string;
}

export interface ProviderAccount {
  /** The extension's name for it, unique in one answer: `[a-z0-9_-]{1,40}`. */
  id: string;
  label: string;
  windows: ProviderWindow[];
  /** Spend in the current budget period, in micro-USD, and the budget when there is one. */
  spend?: { usedMicroUsd: number; budgetMicroUsd?: number; resetsAtMs: number | null };
  /** Rate limits it reports (requests and tokens a minute). */
  limits?: { rpm?: number; tpm?: number };
}

export type ProviderAnswer = { ok: true; accounts: ProviderAccount[]; note?: string } | { ok: false; error: string };

const ACCOUNT_ID = /^[a-z0-9_-]{1,40}$/;
const WINDOW_KEY = /^[a-z0-9_]{1,20}$/;

function percent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(Math.min(value, USAGE_LIMITS.maxPercent) * 10) / 10;
}

/** Epoch seconds → ms, if plausible: not passed (it would be dropped) nor more than 40 days ahead. null if absent. */
function resetMs(value: unknown, now: number): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  const ms = value * 1000;
  if (ms <= now || ms > now + USAGE_LIMITS.maxResetAheadMs) return undefined;
  return ms;
}

function microUsd(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > USAGE_LIMITS.maxUsd) return undefined;
  return Math.round(value * 1e6);
}

function rate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= USAGE_PROVIDER_LIMITS.maxRate ? value : undefined;
}

/**
 * A provider's stdout, parsed: one JSON object of at most 64 KiB, `{ protocol: "usage-provider/1", accounts: [...] }`
 * or `{ protocol, error }`. A part that doesn't fit is dropped (a window with a bad percentage, a passed reset); an
 * answer that isn't the shape at all is an error for the card. Spend with a budget also becomes a `budget` window, so
 * the warning reads it like any other.
 */
export function parseProviderAnswer(stdout: string, now: number): ProviderAnswer {
  if (new TextEncoder().encode(stdout).length > USAGE_PROVIDER_LIMITS.maxOutputBytes) return { ok: false, error: `its answer is over ${USAGE_PROVIDER_LIMITS.maxOutputBytes / 1024} KiB` };
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { ok: false, error: 'its answer is not JSON' };
  }
  if (!isRecord(raw) || raw['protocol'] !== USAGE_PROVIDER_PROTOCOL) return { ok: false, error: `its answer is not ${USAGE_PROVIDER_PROTOCOL}` };
  if ('error' in raw) return { ok: false, error: line(raw['error'], USAGE_PROVIDER_LIMITS.maxNoteChars) ?? 'it reported an error' };
  if (!Array.isArray(raw['accounts'])) return { ok: false, error: 'its answer has no accounts' };
  const accounts: ProviderAccount[] = [];
  const ids = new Set<string>();
  for (const a of raw['accounts'].slice(0, USAGE_PROVIDER_LIMITS.maxAccounts)) {
    if (!isRecord(a) || typeof a['id'] !== 'string' || !ACCOUNT_ID.test(a['id']) || ids.has(a['id'])) continue;
    const label = line(a['label'], USAGE_PROVIDER_LIMITS.maxLabelChars);
    if (label === undefined) continue;
    ids.add(a['id']);
    const account: ProviderAccount = { id: a['id'], label, windows: [] };
    const keys = new Set<string>();
    for (const w of Array.isArray(a['windows']) ? a['windows'].slice(0, USAGE_PROVIDER_LIMITS.maxWindows) : []) {
      if (!isRecord(w) || typeof w['key'] !== 'string' || !WINDOW_KEY.test(w['key']) || w['key'] === 'budget' || keys.has(w['key'])) continue;
      const used = percent(w['usedPercent']);
      const resets = resetMs(w['resetsAt'], now);
      const wlabel = line(w['label'], USAGE_PROVIDER_LIMITS.maxLabelChars) ?? w['key'];
      if (used === undefined || resets === undefined) continue;
      keys.add(w['key']);
      const window: ProviderWindow = { key: w['key'], label: wlabel, usedPercent: used, resetsAtMs: resets };
      if (typeof w['windowMinutes'] === 'number' && Number.isInteger(w['windowMinutes']) && w['windowMinutes'] > 0 && w['windowMinutes'] <= USAGE_LIMITS.maxWindowMinutes) window.windowMinutes = w['windowMinutes'];
      account.windows.push(window);
    }
    if (isRecord(a['spend'])) {
      const used = microUsd(a['spend']['usd']);
      const budget = a['spend']['budgetUsd'] === undefined || a['spend']['budgetUsd'] === null ? undefined : microUsd(a['spend']['budgetUsd']);
      const resets = resetMs(a['spend']['resetsAt'], now);
      if (used !== undefined && resets !== undefined) {
        account.spend = { usedMicroUsd: used, ...(budget !== undefined && budget > 0 && { budgetMicroUsd: budget }), resetsAtMs: resets };
        if (budget !== undefined && budget > 0) {
          account.windows.push({ key: 'budget', label: 'Budget', usedPercent: percent((used / budget) * 100)!, resetsAtMs: resets, usedMicroUsd: used, limitMicroUsd: budget });
        }
      }
    }
    if (isRecord(a['limits'])) {
      const rpm = rate(a['limits']['rpm']);
      const tpm = rate(a['limits']['tpm']);
      if (rpm !== undefined || tpm !== undefined) account.limits = { ...(rpm !== undefined && { rpm }), ...(tpm !== undefined && { tpm }) };
    }
    accounts.push(account);
  }
  const note = line(raw['note'], USAGE_PROVIDER_LIMITS.maxNoteChars);
  return { ok: true, accounts, ...(note !== undefined && { note }) };
}

/** What the panel lists for each provider a loaded pack declares. */
export interface ProviderView {
  key: string;
  pack: string;
  id: string;
  label: string;
  /** The script it runs, a path in the pack, and how often. */
  script: string;
  intervalSeconds: number;
  /** The variables of the person's environment it asked for, beyond the base set. */
  env: string[];
  enabled: boolean;
  /** Why it can't run now, e.g. the pack isn't loaded or may not run code. */
  unavailable?: string;
  /** It was on, and its pack's version or source changed since: off until the person turns it on again. */
  updated?: boolean;
  /** The last run's outcome: when, and what went wrong if it did. */
  lastRunMs?: number;
  lastError?: string;
  /** The extension's own one-line note from its last answer. */
  note?: string;
}

export interface ProviderCardView {
  /** `<provider key>#<account id>`. */
  key: string;
  provider: string;
  title: string;
  /** "Reported by <pack>, third-party". */
  source: string;
  windows: (ProviderWindow & { near: boolean })[];
  spend?: ProviderAccount['spend'];
  limits?: ProviderAccount['limits'];
  /** The extension's note from the same answer (say, where its key came from). */
  note?: string;
  asOfMs: number;
}

export const PROVIDER_WARNING_TEXT = 'A warning only: Hangar doesn\'t pause or stop anything. Usage is as the extension reports it (third-party).';

/** What turning a provider on consents to: its pack at this version from this source. A change asks again. */
export function providerGrant(version: string, source: { kind: string; package?: string; version?: string; integrity?: string; folder?: string }): string {
  return source.kind === 'npm' ? `${version} npm ${source.package ?? ''}@${source.version ?? ''} ${source.integrity ?? ''}` : `${version} development ${source.folder ?? ''}`;
}

export function providerSource(pack: string): string {
  return `Reported by ${pack}, third-party`;
}

/** The cards for one provider's last good answer: windows whose reset has passed are dropped. */
export function providerCards(provider: ProviderView, accounts: readonly ProviderAccount[], asOfMs: number, warnPercent: number, now: number, note?: string): ProviderCardView[] {
  return accounts.map((a) => ({
    key: `${provider.key}#${a.id}`,
    provider: provider.key,
    title: `${provider.label}: ${a.label}`,
    source: providerSource(provider.pack),
    windows: a.windows.filter((w) => w.resetsAtMs === null || w.resetsAtMs > now).map((w) => ({ ...w, near: w.usedPercent >= warnPercent })),
    ...(a.spend !== undefined && { spend: a.spend }),
    ...(a.limits !== undefined && { limits: a.limits }),
    ...(note !== undefined && { note }),
    asOfMs,
  }));
}
