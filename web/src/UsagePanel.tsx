/**
 * The sidebar's "Account usage" section (docs/architecture.md, section 6.13): one card per agent sign-in, with its
 * plan windows as the agent reported them, or why there are none. Past the warning threshold a window says
 * "near limit" in words (never colour alone). In the stacked layout it starts collapsed to one line.
 */
import { useEffect, useState } from 'react';
import {
  CODEX_PLAN_LIMITS_LABEL,
  CODEX_PLAN_LIMITS_NOTE,
  USAGE_LIMITS,
  resetText,
  updatedText,
  type UsageCardView,
  type UsagePrefs,
  type UsageWindowView,
} from '../../src/protocol/usage.ts';
import { formatUsd } from '../../src/protocol/spend.ts';
import type { ProviderCardView, ProviderView } from '../../src/protocol/usage-provider.ts';
import { api } from './api.ts';

export interface UsageState {
  cards: UsageCardView[];
  prefs: UsagePrefs;
  /** Usage-provider extensions (usage-provider/1): absent from an older coordinator. */
  providers?: ProviderView[];
  providerCards?: ProviderCardView[];
}

const OPEN_KEY = 'agent-hangar.usage-open';
const NARROW = '(max-width: 760px)';

/** Re-renders every 30 s, so "updated N min ago" and "in N min" stay true. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function clock(ms: number, withDay: boolean): string {
  return new Date(ms).toLocaleString(undefined, withDay ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
}

function percentText(w: { usedPercent: number }): string {
  return `${Number.isInteger(w.usedPercent) ? w.usedPercent : w.usedPercent.toFixed(1)}%`;
}

/** The one-line summary: the fullest window of each card, or its state in a word. */
export function usageSummary(cards: readonly UsageCardView[]): string {
  if (cards.length === 0) return 'no agent sign-ins yet';
  return cards
    .map((c) => {
      const top = [...c.windows].sort((a, b) => b.usedPercent - a.usedPercent)[0];
      if (top === undefined) return `${c.title}: ${c.state === 'no_data' ? 'no data yet' : 'not reported'}`;
      return `${c.title}: ${top.label.replace(/ limit.*$/, '')} ${percentText(top)}${top.near ? ' near limit' : ''}`;
    })
    .join(' · ');
}

function WindowRow({ w, now }: { w: Omit<UsageWindowView, 'key'> & { key: string }; now: number }) {
  const shown = Math.min(100, w.usedPercent);
  const dollars = w.usedMicroUsd !== undefined && w.limitMicroUsd !== undefined ? ` (${formatUsd(w.usedMicroUsd)} of ${formatUsd(w.limitMicroUsd)}${w.period !== undefined ? `, ${w.period}` : ''})` : '';
  return (
    <li className={`usage-window${w.near ? ' near' : ''}`}>
      <div className="usage-window-head">
        <span>{w.label}</span>
        <span>
          <strong>{percentText(w)}</strong>
          {w.near && <span className="usage-near"> near limit</span>}
        </span>
      </div>
      <div className="usage-bar" role="meter" aria-label={w.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={shown} aria-valuetext={`${percentText(w)} used${w.near ? ', near limit' : ''}`}>
        <span style={{ width: `${shown}%` }} />
      </div>
      <div className="note">
        {resetText(w.resetsAtMs, now, clock)}
        {dollars}
      </div>
    </li>
  );
}

function Card({ card, now }: { card: UsageCardView; now: number }) {
  const fromLog = card.agent === 'codex';
  return (
    <section className="usage-card" aria-label={`${card.title} usage`}>
      <h3>
        {card.title}
        {card.plan !== null && <span className="note"> · {card.plan} plan</span>}
      </h3>
      {card.where !== null && <div className="note usage-where">{card.where}</div>}
      {card.windows.length > 0 ? (
        <ul className="usage-windows">
          {card.windows.map((w) => (
            <WindowRow key={w.key} w={w} now={now} />
          ))}
        </ul>
      ) : null}
      <p className="note">
        {card.note}
        {card.asOfMs !== null && card.windows.length > 0 && <> {fromLog ? `As of ${clock(card.asOfMs, now - card.asOfMs > 86_400_000)}.` : `${updatedText(card.asOfMs, now).replace(/^u/, 'U')}.`}</>}
      </p>
    </section>
  );
}

function ProviderCard({ card, now }: { card: ProviderCardView; now: number }) {
  return (
    <section className="usage-card" aria-label={`${card.title} usage`}>
      <h3>{card.title}</h3>
      <div className="note usage-where">{card.source}</div>
      {card.windows.length > 0 && (
        <ul className="usage-windows">
          {card.windows.map((w) => (
            <WindowRow key={w.key} w={w} now={now} />
          ))}
        </ul>
      )}
      {card.spend !== undefined && card.spend.budgetMicroUsd === undefined && <p className="note">Spend {formatUsd(card.spend.usedMicroUsd)}, no budget set.</p>}
      {card.limits !== undefined && (
        <p className="note">
          Rate limits: {[card.limits.rpm !== undefined ? `${card.limits.rpm.toLocaleString()} requests/min` : '', card.limits.tpm !== undefined ? `${card.limits.tpm.toLocaleString()} tokens/min` : ''].filter((t) => t !== '').join(', ')}.
        </p>
      )}
      <p className="note">
        {card.note !== undefined && <>From the extension: {card.note} </>}
        {`${updatedText(card.asOfMs, now).replace(/^u/, 'U')}.`}
      </p>
    </section>
  );
}

/** Each usage provider a loaded pack declares: off until the person turns it on, with what it runs and its last outcome. */
function Providers({ providers, enabled, onChanged }: { providers: ProviderView[]; enabled: string[]; onChanged: () => void }) {
  const [error, setError] = useState<string | undefined>();
  // Shown at once; the coordinator's answer (the next state) confirms it, or puts it back.
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const enabledKey = enabled.join(',');
  useEffect(() => setShown({}), [enabledKey]);
  const set = async (key: string, on: boolean) => {
    setError(undefined);
    setShown((s) => ({ ...s, [key]: on }));
    try {
      await api('PATCH', '/api/usage/prefs', { providers: on ? [...enabled, key] : enabled.filter((k) => k !== key) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    onChanged();
  };
  if (providers.length === 0) return null;
  return (
    <div className="usage-prefs" aria-label="Usage extensions">
      <h3>Usage extensions</h3>
      {providers.map((p) => {
        const id = `usage-provider-${p.key.replace(/[^a-z0-9]+/gi, '-')}`;
        return (
          <div key={p.key}>
            <label className="usage-switch" htmlFor={id}>
              <input id={id} type="checkbox" aria-describedby={`${id}-note`} checked={shown[p.key] ?? p.enabled} disabled={!p.enabled && p.unavailable !== undefined} onChange={(e) => void set(p.key, e.target.checked)} />
              <span>
                {p.label} (from {p.pack}, third-party)
              </span>
            </label>
            <p className={`note${p.lastError !== undefined || p.unavailable !== undefined || p.updated === true ? ' warn' : ''}`} id={`${id}-note`}>
              {p.updated === true && 'Its pack was updated (a new version or source), so it was turned off: turn it on again to run the new code. '}
              {p.unavailable !== undefined
                ? `Can't run: ${p.unavailable}.`
                : `Third-party code: Hangar runs its script ${p.script} every ${p.intervalSeconds >= 120 ? `${Math.round(p.intervalSeconds / 60)} min` : `${p.intervalSeconds} s`} once you turn it on. It gets your PATH, home, locale and proxy settings${p.env.length > 0 ? ` and ${p.env.join(', ')}` : ''}, none of your other environment; it keeps its own credentials, and Hangar shows only its answer.`}
              {p.enabled && p.lastError !== undefined && ` Last run: ${p.lastError}.`}
              {p.enabled && p.lastError === undefined && p.note !== undefined && ` ${p.note}`}
            </p>
          </div>
        );
      })}
      {error !== undefined && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Prefs({ prefs, onChanged }: { prefs: UsagePrefs; onChanged: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const [percent, setPercent] = useState(String(prefs.warnPercent));
  useEffect(() => setPercent(String(prefs.warnPercent)), [prefs.warnPercent]);
  // Shown at once; the coordinator's answer (the next state) confirms it, or puts it back.
  const [codex, setCodex] = useState(prefs.codexPlanLimits);
  useEffect(() => setCodex(prefs.codexPlanLimits), [prefs.codexPlanLimits]);
  const save = async (patch: Partial<UsagePrefs>) => {
    setError(undefined);
    try {
      await api('PATCH', '/api/usage/prefs', patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    onChanged();
  };
  const { min, max } = USAGE_LIMITS.warnPercent;
  // Checked as the person types, with the coordinator's rule: a value out of range says so, it isn't put back.
  const n = Number(percent);
  const percentInvalid = percent.trim() === '' || !Number.isInteger(n) || n < min || n > max;
  return (
    <div className="usage-prefs">
      <label className="usage-switch" htmlFor="usage-codex-plan-limits">
        <input
          id="usage-codex-plan-limits"
          type="checkbox"
          aria-describedby="usage-codex-plan-limits-note"
          checked={codex}
          onChange={(e) => {
            setCodex(e.target.checked);
            void save({ codexPlanLimits: e.target.checked });
          }}
        />
        <span>{CODEX_PLAN_LIMITS_LABEL}</span>
      </label>
      <p className="note" id="usage-codex-plan-limits-note">{CODEX_PLAN_LIMITS_NOTE}</p>
      <label className="usage-threshold">
        Warn at{' '}
        <input
          type="number"
          min={min}
          max={max}
          step={1}
          value={percent}
          aria-invalid={percentInvalid}
          aria-describedby="usage-threshold-help"
          onChange={(e) => setPercent(e.target.value)}
          onBlur={() => {
            if (!percentInvalid && n !== prefs.warnPercent) void save({ warnPercent: n });
          }}
        />
        % of a plan window (an inbox item once per window; nothing is paused)
      </label>
      <p className={percentInvalid ? 'error' : 'note'} id="usage-threshold-help">
        {percentInvalid ? `Warn at: a whole number from ${min} to ${max}. Still warning at ${prefs.warnPercent}%.` : `A whole number from ${min} to ${max}.`}
      </p>
      {error !== undefined && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function UsagePanel({ usage, onChanged }: { usage: UsageState; onChanged: () => void }) {
  const now = useNow();
  const [open, setOpen] = useState<boolean>(() => {
    const kept = localStorage.getItem(OPEN_KEY);
    if (kept === '1' || kept === '0') return kept === '1';
    return !window.matchMedia(NARROW).matches;
  });
  const toggle = () => {
    localStorage.setItem(OPEN_KEY, open ? '0' : '1');
    setOpen(!open);
  };
  return (
    <section className="usage-panel" aria-labelledby="usage-head">
      <button type="button" id="usage-head" className="usage-toggle" aria-expanded={open} onClick={toggle}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> Account usage
      </button>
      {!open && <div className="usage-summary note">{usageSummary(usage.cards)}</div>}
      {open && (
        <>
          {usage.cards.length === 0 && <p className="note">A card appears for each agent sign-in once a session of it starts.</p>}
          {usage.cards.map((c) => (
            <Card key={c.key} card={c} now={now} />
          ))}
          {(usage.providerCards ?? []).map((c) => (
            <ProviderCard key={c.key} card={c} now={now} />
          ))}
          <Prefs prefs={usage.prefs} onChanged={onChanged} />
          <Providers providers={usage.providers ?? []} enabled={usage.prefs.providers ?? []} onChanged={onChanged} />
        </>
      )}
    </section>
  );
}
