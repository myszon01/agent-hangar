/**
 * Usage-provider extensions in the coordinator (docs/architecture.md, section 6.13, `usage-provider/1`): Hangar runs
 * each provider the person turned on, from its pack's checked copy, on an interval, and reads one answer from its
 * stdout. Pull mode: the extension never connects to Hangar, so there is no listener or token for it; turning it off
 * stops it at once (an answer still on its way is dropped) and forgets its cards.
 *
 * Each run: Hangar's own Node with the script and its declared arguments (an argument array, no shell), the pack's
 * checked copy as the cwd, an allowlist of the person's environment (what it needs to find the keychain and the
 * network, and the names it declares; never Hangar's own variables or their other secrets), the line `usage-provider/1` on
 * stdin and nothing else, in its own process group (its tree on Windows), ended with everything it started at 10 s
 * or past 64 KiB of output. At most one run of a provider at a time, and never more often than once a minute.
 */
import { runBoundedDetailed, type BoundedResult } from '../platform/process.ts';
import { USAGE_PROVIDER_LIMITS, USAGE_PROVIDER_PROTOCOL, parseProviderAnswer, providerGrant, providerKey, providerMayRead, type ProviderAnswer } from '../protocol/usage-provider.ts';
import type { PackStore } from '../packs/store.ts';
import type { DeclaredProvider, UsageManager } from './usage.ts';

type Runner = typeof runBoundedDetailed;

interface Running {
  timer: ReturnType<typeof setInterval>;
  abort: AbortController;
  busy: boolean;
}

/** What the runner needs of the pack store. */
export type ProviderPacks = Pick<PackStore, 'views' | 'load' | 'providerRun' | 'onLoaded'>;

export interface ProviderRunnerOptions {
  packs: ProviderPacks;
  usage: UsageManager;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** Tests: a stand-in for the bounded run. */
  run?: Runner;
  /** Tests: seconds between runs, instead of each provider's own. */
  intervalMs?: (declaredSeconds: number) => number;
}

/** The environment a provider gets: an allowlist of the person's (PROVIDER_BASE_ENV, LC_*, and what it declared). */
export function providerEnv(env: NodeJS.ProcessEnv, declared: readonly string[], platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && providerMayRead(key, declared, platform === 'win32')) out[key] = value;
  return out;
}

/** What the card says for a run that didn't answer. */
export function runError(result: Exclude<BoundedResult, { kind: 'ok' }>): string {
  switch (result.kind) {
    case 'timeout':
      return `it didn't answer within ${USAGE_PROVIDER_LIMITS.timeoutMs / 1000} s`;
    case 'too-big':
      return `its answer is over ${USAGE_PROVIDER_LIMITS.maxOutputBytes / 1024} KiB`;
    case 'failed':
      return `it failed${result.code !== null ? ` (exit ${result.code})` : ''}`;
    case 'not-started':
      return 'it could not be started';
    case 'aborted':
      return 'it was stopped';
  }
}

export class ProviderRunner {
  readonly #o: ProviderRunnerOptions;
  readonly #running = new Map<string, Running>();

  constructor(options: ProviderRunnerOptions) {
    this.#o = options;
  }

  /** The providers the loaded packs declare, for the panel. */
  declared(): DeclaredProvider[] {
    return this.#o.packs.views().flatMap((pack) =>
      pack.usageProviders.map((p) => ({
        key: providerKey(pack.name, p.id),
        pack: pack.name,
        id: p.id,
        label: p.label,
        script: p.script,
        intervalSeconds: p.intervalSeconds,
        env: p.env,
        grant: providerGrant(pack.version, pack.source),
        ...(pack.error !== undefined && { unavailable: `its pack can't be used: ${pack.error}` }),
      })),
    );
  }

  /**
   * Connects the runner to the usage prefs and the pack store: after every pack load (at start, on a reload, and
   * when the person turns one on or off) the providers turned on are checked against the packs
   * (UsageManager.reconcileProviders), then exactly those still on run. It always reads the prefs as they are
   * then, never a list captured before the load, so a slow load can't turn back on one turned off meanwhile.
   */
  follow(): void {
    const { packs, usage } = this.#o;
    packs.onLoaded(() => this.#settle());
    usage.setProviderSource(
      () => this.declared(),
      () => {
        // Off takes effect at once, before any load; on waits for the packs.
        this.sync(usage.prefs.providers.filter((k) => this.#running.has(k)));
        void packs.load().then(() => this.#settle());
      },
    );
  }

  #settle(): void {
    const { packs, usage } = this.#o;
    const views = packs.views();
    usage.reconcileProviders((name) => {
      const view = views.find((p) => p.name === name);
      return view === undefined ? 'missing' : view.error !== undefined ? 'failed' : 'loaded';
    });
    this.sync(usage.prefs.providers);
    usage.publish();
  }

  /** Runs exactly the providers in `enabled`: new ones at once and then on their interval; others stop now. */
  sync(enabled: readonly string[]): void {
    for (const [key, running] of this.#running) {
      if (enabled.includes(key)) continue;
      clearInterval(running.timer);
      running.abort.abort();
      this.#running.delete(key);
      this.#o.usage.forgetProvider(key);
      this.#o.log(`usage: provider ${key} turned off`);
    }
    const declared = this.declared();
    for (const key of enabled) {
      if (this.#running.has(key)) continue;
      const decl = declared.find((d) => d.key === key);
      const seconds = Math.max(USAGE_PROVIDER_LIMITS.minIntervalSeconds, decl?.intervalSeconds ?? USAGE_PROVIDER_LIMITS.minIntervalSeconds);
      const ms = this.#o.intervalMs?.(seconds) ?? seconds * 1000;
      const running: Running = { timer: setInterval(() => void this.#tick(key), ms), abort: new AbortController(), busy: false };
      running.timer.unref?.();
      this.#running.set(key, running);
      this.#o.log(`usage: provider ${key} turned on, every ${seconds} s`);
      void this.#tick(key);
    }
  }

  /** Stops every provider (shutdown). */
  stop(): void {
    for (const running of this.#running.values()) {
      clearInterval(running.timer);
      running.abort.abort();
    }
    this.#running.clear();
  }

  /** Resolves when no run is in progress (tests). */
  async idle(): Promise<void> {
    while ([...this.#running.values()].some((r) => r.busy)) await new Promise((r) => setTimeout(r, 10));
  }

  async #tick(key: string): Promise<void> {
    const running = this.#running.get(key);
    if (running === undefined || running.busy) return;
    running.busy = true;
    try {
      const answer = await this.#runOnce(key, running.abort.signal);
      // Turned off meanwhile: its answer is dropped.
      if (this.#running.get(key) !== running || running.abort.signal.aborted) return;
      const label = this.declared().find((d) => d.key === key)?.label ?? key;
      this.#o.usage.providerAnswer(key, label, answer);
    } finally {
      running.busy = false;
    }
  }

  async #runOnce(key: string, signal: AbortSignal): Promise<ProviderAnswer> {
    const cut = key.lastIndexOf('/');
    const where = this.#o.packs.providerRun(key.slice(0, cut), key.slice(cut + 1));
    if (!where.ok) return { ok: false, error: where.error };
    const result = await (this.#o.run ?? runBoundedDetailed)(process.execPath, [where.script, ...where.args], {
      env: providerEnv(this.#o.env, where.env),
      cwd: where.dir,
      timeoutMs: USAGE_PROVIDER_LIMITS.timeoutMs,
      maxBytes: USAGE_PROVIDER_LIMITS.maxOutputBytes,
      input: `${USAGE_PROVIDER_PROTOCOL}\n`,
      signal,
      overflow: 'refuse',
    });
    if (result.kind !== 'ok') return { ok: false, error: runError(result) };
    return parseProviderAnswer(result.stdout, Date.now());
  }
}
