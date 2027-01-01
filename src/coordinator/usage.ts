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
  windowsToWarn,
  type AccountRef,
  type StoredAccount,
  type UsageCardView,
  type UsagePrefs,
  type UsageReport,
} from '../protocol/usage.ts';
import type { EventLog } from './events.ts';

export interface UsageView {
  cards: UsageCardView[];
  prefs: UsagePrefs;
}

const AGENT_LABEL = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', pi: 'pi' } as const;

export class UsageManager {
  readonly #file: string;
  readonly #events: EventLog;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  /** Raises an inbox item on the session whose report crossed the threshold. */
  readonly #warn: (sessionId: string, signal: AttentionSignal) => void;
  #prefs: UsagePrefs;
  readonly #accounts = new Map<string, StoredAccount>();
  #writing: Promise<void> = Promise.resolve();
  #dirty = false;

  constructor(options: { state: string; events: EventLog; log: (line: string) => void; warn: (sessionId: string, signal: AttentionSignal) => void; now?: () => number }) {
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
  }

  get prefs(): UsagePrefs {
    return { ...this.#prefs };
  }

  setPrefs(patch: Partial<UsagePrefs>): UsageView {
    this.#prefs = { ...this.#prefs, ...patch };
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
    return { cards, prefs: this.prefs };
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
      await writeFileAtomic(this.#file, `${JSON.stringify({ v: 1, prefs: this.#prefs, accounts: [...this.#accounts.values()] })}\n`, { ensureDir: true });
    }).catch((error: unknown) => this.#log(`usage: could not save ${this.#file}: ${error instanceof Error ? error.message : String(error)}`));
  }
}
