/**
 * Spend as the agent reports it, and the spend cap (docs/architecture.md, section 6.12). Pure, shared with the
 * dashboard. Hangar never estimates: every figure is the agent's own, labelled with the agent's name.
 */

/**
 * What an agent's figure is: `reported` (the agent's own cost per answer, OpenCode and pi), `estimate` (the agent's
 * own estimate at API list prices, not the bill: Claude Code's, shown only, never capped), `none` (Codex: never
 * shown in dollars).
 */
export type SpendFigure = 'reported' | 'estimate' | 'none';

export const SPEND_CAP_LIMITS = { minUsd: 0.01, maxUsd: 10_000 } as const;

/** The spend on a session, for the browser; absent for an agent whose figure is `none` and until one arrives. */
export interface SpendView {
  microUsd: number;
  figure: Exclude<SpendFigure, 'none'>;
  /** The agent's name, for "as reported by <agent>". */
  agent: string;
  /** An estimate by an agent that goes to a cloud provider or router: at list price, not that bill. */
  listPrice?: true;
}

/** The cap on a session, for the browser. `usedMicroUsd` counts from the cap's basis (see capUsed). */
export interface SpendCapView {
  microUsd: number;
  usedMicroUsd: number;
  /** The session was stopped at it; it stays capped: Resume only with a cap above its use, or Restart fresh. */
  reached: boolean;
  /** The session's whole spend, when the cap counts from a resume after a stop at it (else null). */
  totalMicroUsd: number | null;
}

/**
 * A cap as stored on the session. `basisMicroUsd` is the session's spend when this cap's budget began: 0 at
 * launch, and the spend at the time of a Resume (or Restart fresh) after a stop at the cap. Any other stop and
 * resume keeps the basis, so stopping and resuming doesn't refill the budget.
 */
export interface SpendCap {
  microUsd: number;
  basisMicroUsd: number;
  reached?: true;
}

/** What counts against the cap: the spend since its basis. */
export function capUsed(cap: SpendCap, spentMicroUsd: number): number {
  return Math.max(0, spentMicroUsd - cap.basisMicroUsd);
}

export function capReached(cap: SpendCap, spentMicroUsd: number): boolean {
  return capUsed(cap, spentMicroUsd) >= cap.microUsd;
}

/** A cap from the launcher, in dollars: a finite number within the limits, kept to the cent. */
export function parseSpendCapUsd(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < SPEND_CAP_LIMITS.minUsd || value > SPEND_CAP_LIMITS.maxUsd) return undefined;
  return Math.round(value * 100) * 10_000;
}

/**
 * `$1.23`; below a dollar to a tenth of a cent where it matters (`$0.025`, but `$0.02`), so small turns don't round
 * into a misleading "$0.03 of $0.02". Under a tenth of a cent shows as `<$0.001`, never `$0.00` for spend that
 * happened.
 */
export function formatUsd(microUsd: number): string {
  if (microUsd > 0 && microUsd < 1_000) return '<$0.001';
  if (microUsd < 1_000_000) {
    const mills = Math.round(microUsd / 1_000);
    if (mills < 1_000) return `$${(mills / 1_000).toFixed(mills % 10 === 0 ? 2 : 3)}`;
  }
  return `$${(Math.round(microUsd / 10_000) / 100).toFixed(2)}`;
}

export function spendText(spend: SpendView): string {
  const amount = formatUsd(spend.microUsd);
  if (spend.figure !== 'estimate') return `${amount} as reported by ${spend.agent}`;
  // Claude Code's own figure (maintainer decision): display only, and it starts again at /clear.
  return spend.listPrice === true
    ? `${amount}: estimate by ${spend.agent} at list price; may differ from your cloud bill`
    : `${amount}: estimate by ${spend.agent}, since the last /clear`;
}

export function capText(cap: SpendCapView): string {
  if (cap.reached) return `Stopped at its spend cap of ${formatUsd(cap.microUsd)}. Raise the cap to resume, or Restart fresh to count from $0.`;
  if (cap.totalMicroUsd !== null) return `Spend cap ${formatUsd(cap.microUsd)}: ${formatUsd(cap.usedMicroUsd)} used since Restart fresh (${formatUsd(cap.totalMicroUsd)} in total)`;
  return `Spend cap ${formatUsd(cap.microUsd)}: ${formatUsd(cap.usedMicroUsd)} used`;
}

/** The inbox item when a session is stopped at its cap. */
export function capStopTitle(cap: SpendCap, spentMicroUsd: number, agent: string): string {
  return `Stopped at its spend cap: ${formatUsd(capUsed(cap, spentMicroUsd))} of ${formatUsd(cap.microUsd)}, as reported by ${agent}`;
}

/** The error item when the stop at the cap failed: the session still runs, and the cap is checked again. */
export function capStopFailedTitle(cap: SpendCap, spentMicroUsd: number, agent: string, reason: string): string {
  return `Couldn't stop it at its spend cap (${formatUsd(capUsed(cap, spentMicroUsd))} of ${formatUsd(cap.microUsd)}, as reported by ${agent}): ${reason}`;
}

export const CAP_STOP_FAILED_TEXT = 'It is still running. Stop it from its terminal or with Stop; Hangar tries again when the agent next reports its spend.';

/** The state card's and the terminal strip's words for a session stopped at its cap: "Stopped at its spend cap ($2.75 of $2.50)". */
export function capEndedText(cap: SpendCapView): string {
  return `Stopped at its spend cap (${formatUsd(cap.usedMicroUsd)} of ${formatUsd(cap.microUsd)})`;
}

export const CAP_STOP_TEXT =
  'Spend is reported when a turn ends, so it may have gone over by up to one turn. It stays capped: to resume, raise the cap above what it has used. Restart fresh starts a new conversation that counts from $0.';

/**
 * Why Resume is refused at the cap (maintainer decision 2027-01-01: a session stopped at its cap stays capped).
 * Also the reason the dashboard shows next to a disabled Resume.
 */
export function capResumeRefusal(cap: SpendCap, spentMicroUsd: number): string {
  const used = capUsed(cap, spentMicroUsd);
  return `${capEndedText({ microUsd: cap.microUsd, usedMicroUsd: used, reached: true, totalMicroUsd: null })}: raise the cap above ${formatUsd(used)} to resume`;
}

/** The smallest raised cap, in micro-dollars, that lets a capped session resume: the next cent above its use. */
export function capResumeMinimum(usedMicroUsd: number): number {
  return (Math.floor(usedMicroUsd / 10_000) + 1) * 10_000;
}

/** For the launcher: what the cap is and isn't. */
export const CAP_NOTE =
  'Stops the session once the agent reports this much (you can resume it). Spend is reported when a turn ends, so the cap may overshoot by one turn. A convenience, not a security control: the figure is the agent\'s own.';
