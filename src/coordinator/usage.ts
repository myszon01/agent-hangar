/**
 * Account usage in the coordinator (docs/architecture.md, section 6.13): the accounts sessions were launched with,
 * the latest usage each reported, the panel's prefs, and the warning once per window and reset period. Kept in
 * `state/usage.json`, bounded; read back through sanitizeUsageFile.
 */
import path from 'node:path';
import { readFileBounded, writeFileAtomic } from '../platform/files.ts';
import type { AttentionSignal } from '../protocol/inbox.ts';
import {
  USAGE_FILE_LIMITS,
  WARNING_TEXT,
  sanitizeUsageFile,
  usageCard,
  warningTitle,
  warnWindows,
  windowsToWarn,
  type AccountRef,
  type StoredAccount,
  type UsageCardView,
  type UsagePrefs,
  type UsageReport,
} from '../protocol/usage.ts';
import { PROVIDER_WARNING_TEXT, providerCards, type ProviderAccount, type ProviderAnswer, type ProviderCardView, type ProviderView } from '../protocol/usage-provider.ts';
import type { EventLog } from './events.ts';

export interface UsageView {
  cards: UsageCardView[];
  prefs: UsagePrefs;
  /** The usage providers the loaded packs declare (and any turned on whose pack is gone), usage-provider/1. */
  providers: ProviderView[];
  providerCards: ProviderCardView[];
}

/** A provider as a pack declares it, for the panel (what the store knows; the run state is added here). */
export type DeclaredProvider = Omit<ProviderView, 'enabled' | 'lastRunMs' | 'lastError' | 'note' | 'updated'> & {
  /** What turning it on consents to: its pack's version and source (providerGrant). */
  grant: string;
};

/** Where a provider's pack stands after a load: loaded, there but refused or failed, or not there at all. */
export type ProviderPackState = 'loaded' | 'failed' | 'missing';

interface ProviderState {
  lastRunMs?: number;
  lastError?: string;
  note?: string;
  accounts?: ProviderAccount[];
  asOfMs?: number;
}

const AGENT_LABEL = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', pi: 'pi' } as const;

export class UsageManager {
  readonly #file: string;
  readonly #events: EventLog;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  /** Raises an inbox item on the session whose report crossed the threshold. */
  readonly #warn: (sessionId: string, signal: AttentionSignal) => void;
  /** An extension's report has no session: its warning goes to the latest running one, if any (section 6.13). */
  readonly #warnLatest: (signal: AttentionSignal) => boolean;
  #declared: () => DeclaredProvider[] = () => [];
  #onProviders: (enabled: readonly string[]) => void = () => {};
  readonly #providers = new Map<string, ProviderState>();
  readonly #providerWarned = new Map<string, string[]>();
  /** For each provider turned on, what the person consented to (its pack's version and source). */
  readonly #grants = new Map<string, string>();
  /** Turned off because its pack's version or source changed: the panel says "updated, turn on again". */
  readonly #updated = new Set<string>();
  #prefs: UsagePrefs;
  readonly #accounts = new Map<string, StoredAccount>();
  #writing: Promise<void> = Promise.resolve();
  #dirty = false;

  constructor(options: { state: string; events: EventLog; log: (line: string) => void; warn: (sessionId: string, signal: AttentionSignal) => void; warnLatest?: (signal: AttentionSignal) => boolean; now?: () => number }) {
    this.#warnLatest = options.warnLatest ?? (() => false);
    this.#file = path.join(options.state, 'usage.json');
    this.#events = options.events;
    this.#log = options.log;
    this.#warn = options.warn;
    this.#now = options.now ?? Date.now;
    this.#prefs = sanitizeUsageFile(undefined).prefs;
  }

  load(): void {
    let raw: unknown;
    try {
      const read = readFileBounded(this.#file, 512 * 1024);
      raw = read.ok ? JSON.parse(read.text) : undefined;
    } catch {
      raw = undefined;
    }
    const file = sanitizeUsageFile(raw);
    this.#prefs = file.prefs;
    for (const a of file.accounts) this.#accounts.set(a.account.key, a);
    for (const w of file.providerWarned) this.#providerWarned.set(w.key, w.warned);
    for (const g of file.providerGrants) this.#grants.set(g.key, g.grant);
  }

  /**
   * After a pack load: a provider turned on stays on only if its pack loaded, still declares it, and is the
   * version and source the person turned it on for. One whose pack is gone, or that it no longer declares, is
   * dropped; one whose pack changed is turned off and marked "updated". One whose pack is there but can't be used
   * (a refused pack, a failed fetch) stays on and never runs, so a network error doesn't take the choice away.
   */
  reconcileProviders(packState: (pack: string) => ProviderPackState): void {
    const declared = this.#declared();
    const keep: string[] = [];
    for (const key of this.#prefs.providers) {
      const state = packState(key.slice(0, key.lastIndexOf('/')));
      const d = declared.find((p) => p.key === key);
      if (state === 'failed') keep.push(key);
      else if (state === 'missing' || d === undefined) this.#log(`usage: provider ${key} turned off: no loaded pack declares it`);
      else if (this.#grants.get(key) !== d.grant) {
        this.#updated.add(key);
        this.#log(`usage: provider ${key} turned off: its pack changed since it was turned on`);
      } else keep.push(key);
    }
    if (keep.length === this.#prefs.providers.length) return;
    for (const key of this.#prefs.providers) {
      if (keep.includes(key)) continue;
      this.forgetProvider(key);
      this.#grants.delete(key);
    }
    this.#prefs = { ...this.#prefs, providers: keep };
    this.#save();
  }

  /** Where the panel's list of declared providers comes from (the pack store). */
  setProviderSource(declared: () => DeclaredProvider[], onProviders: (enabled: readonly string[]) => void): void {
    this.#declared = declared;
    this.#onProviders = onProviders;
  }

  /** A provider run's outcome: its accounts shown, or the error on its row; the warning as for an agent's report. */
  providerAnswer(key: string, label: string, answer: ProviderAnswer): void {
    if (!this.#prefs.providers.includes(key)) return;
    const state = this.#providers.get(key) ?? {};
    const now = this.#now();
    state.lastRunMs = now;
    if (!answer.ok) {
      state.lastError = answer.error;
    } else {
      delete state.lastError;
      if (answer.note !== undefined) state.note = answer.note;
      else delete state.note;
      state.accounts = answer.accounts;
      state.asOfMs = now;
      for (const account of answer.accounts) {
        const cardKey = `${key}#${account.id}`;
        const { warn, warned } = warnWindows(account.windows, this.#prefs.warnPercent, this.#providerWarned.get(cardKey) ?? [], now);
        this.#providerWarned.set(cardKey, warned.slice(-USAGE_FILE_LIMITS.maxWarned));
        for (const window of warn) {
          const title = `${label}: ${account.label}: ${window.label} at ${Math.round(window.usedPercent)}%`;
          this.#log(`usage: provider ${key} ${window.key} at ${window.usedPercent}%`);
          if (!this.#warnLatest({ type: 'usage-warning', title, text: PROVIDER_WARNING_TEXT })) {
            this.#log(`usage: no running session for the warning of ${key}; the card shows it`);
          }
        }
      }
      while (this.#providerWarned.size > USAGE_FILE_LIMITS.maxAccounts) this.#providerWarned.delete(this.#providerWarned.keys().next().value!);
    }
    this.#providers.set(key, state);
    this.#save();
    this.#publish();
  }

  /**
   * A provider turned off (or gone): its cards and last answer are forgotten. What it was warned about is kept
   * (bounded), so turning it off and on again doesn't warn twice for the same window and period.
   */
  forgetProvider(key: string): void {
    this.#providers.delete(key);
  }

  get prefs(): UsagePrefs {
    return { ...this.#prefs };
  }

  setPrefs(patch: Partial<UsagePrefs>): UsageView {
    const before = this.#prefs.providers;
    this.#prefs = { ...this.#prefs, ...patch };
    // Turning one on consents to its pack as it is now; turning it off forgets that.
    for (const key of this.#prefs.providers) {
      if (before.includes(key)) continue;
      this.#grants.set(key, this.#declared().find((d) => d.key === key)?.grant ?? '');
      this.#updated.delete(key);
    }
    for (const key of before) if (!this.#prefs.providers.includes(key)) this.#grants.delete(key);
    for (const key of [...this.#providers.keys()]) if (!this.#prefs.providers.includes(key)) this.forgetProvider(key);
    if (patch.providers !== undefined) this.#onProviders(this.#prefs.providers);
    this.#save();
    this.#publish();
    return this.view();
  }

  /** A session was launched with this account: it gets a card ("no data yet" until it reports). */
  register(account: AccountRef): void {
    const known = this.#accounts.get(account.key);
    if (known !== undefined) {
      known.usedMs = this.#now();
      this.#save();
      this.#publish();
      return;
    }
    // The oldest account without a report makes room first, then the oldest.
    if (this.#accounts.size >= USAGE_FILE_LIMITS.maxAccounts) {
      const victim = [...this.#accounts.values()].find((a) => a.report === undefined) ?? [...this.#accounts.values()][0]!;
      this.#accounts.delete(victim.account.key);
    }
    this.#accounts.set(account.key, { account, warned: [], usedMs: this.#now() });
    this.#save();
    this.#publish();
  }

  /** A report from a session of `account`: kept, shown, and warned about once per window and period. */
  report(account: AccountRef, report: UsageReport, sessionId: string): void {
    this.register(account);
    const stored = this.#accounts.get(account.key)!;
    stored.report = report;
    stored.asOfMs = this.#now();
    stored.usedMs = stored.asOfMs;
    const { warn, warned } = windowsToWarn(account, report, this.#prefs.warnPercent, stored.warned, this.#now());
    stored.warned = warned.slice(-USAGE_FILE_LIMITS.maxWarned);
    for (const window of warn) {
      this.#log(`usage: ${AGENT_LABEL[account.agent]} ${window.key} at ${window.usedPercent}%`);
      this.#warn(sessionId, { type: 'usage-warning', title: warningTitle(AGENT_LABEL[account.agent], window), text: WARNING_TEXT });
    }
    this.#save();
    this.#publish();
  }

  view(): UsageView {
    const now = this.#now();
    // A sign-in no session has used for a week has no card; it comes back with the next launch that uses it.
    const recent = [...this.#accounts.values()].filter((a) => now - (a.usedMs ?? a.asOfMs ?? now) < USAGE_FILE_LIMITS.unusedCardMs);
    const cards = recent.map((a) => usageCard(a.account, { report: a.report, asOfMs: a.asOfMs ?? null, prefs: this.#prefs, now }));
    const declared = this.#declared();
    const enabled = this.#prefs.providers;
    const providers: ProviderView[] = declared.map((d) => this.#providerView(d, enabled.includes(d.key)));
    // Turned on, but its pack is gone or no longer declares it: listed, so it can be turned off.
    for (const key of enabled) {
      if (declared.some((d) => d.key === key)) continue;
      const cut = key.lastIndexOf('/');
      providers.push(this.#providerView({ key, pack: key.slice(0, cut), id: key.slice(cut + 1), label: key.slice(cut + 1), script: '', intervalSeconds: 60, env: [], grant: '', unavailable: 'its pack isn\'t loaded or no longer declares it' }, true));
    }
    const providerCardViews = providers.flatMap((p) => {
      const state = this.#providers.get(p.key);
      return p.enabled && state?.accounts !== undefined && state.asOfMs !== undefined ? providerCards(p, state.accounts, state.asOfMs, this.#prefs.warnPercent, now, state.note) : [];
    });
    return { cards, prefs: this.prefs, providers, providerCards: providerCardViews };
  }

  #providerView(d: DeclaredProvider, enabled: boolean): ProviderView {
    const state = enabled ? this.#providers.get(d.key) : undefined;
    // The grant stays here: the view says what runs, not what was consented to.
    const { grant, ...declared } = d;
    void grant;
    return {
      ...declared,
      enabled,
      ...(state?.lastRunMs !== undefined && { lastRunMs: state.lastRunMs }),
      ...(state?.lastError !== undefined && { lastError: state.lastError }),
      ...(state?.note !== undefined && { note: state.note }),
      ...(!enabled && this.#updated.has(d.key) && { updated: true }),
    };
  }

  /** Tells the dashboard the usage view changed (a provider's answer, the packs reloaded). */
  publish(): void {
    this.#publish();
  }

  #publish(): void {
    this.#events.publish('usage.updated', this.view());
  }

  /** Resolves once what is saved so far is on disk (tests, shutdown). */
  flushed(): Promise<void> {
    return this.#writing;
  }

  /** One write at a time, each of the latest state, so bursts coalesce. Errors are logged. */
  #save(): void {
    this.#dirty = true;
    this.#writing = this.#writing.then(async () => {
      if (!this.#dirty) return;
      this.#dirty = false;
      await writeFileAtomic(this.#file, `${JSON.stringify({ v: 1, prefs: this.#prefs, accounts: [...this.#accounts.values()], providerWarned: [...this.#providerWarned].map(([key, warned]) => ({ key, warned })), providerGrants: [...this.#grants].map(([key, grant]) => ({ key, grant })) })}\n`, { ensureDir: true });
    }).catch((error: unknown) => this.#log(`usage: could not save ${this.#file}: ${error instanceof Error ? error.message : String(error)}`));
  }
}
