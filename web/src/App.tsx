/**
 * The v0.1 dashboard, minimal (step 5): sessions by project group with their attention, a launcher, the
 * terminal, the inbox and Ready for review. State comes from GET /api/state, refreshed on every event (2.5).
 * Status is always written out, never colour only; amber is used only for "needs you".
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { gitCheckText, type GitCheck } from '../../src/protocol/git.ts';
import { CAP_NOTE, SPEND_CAP_LIMITS, capEndedText, capResumeMinimum, capText, formatUsd, parseSpendCapUsd, spendText } from '../../src/protocol/spend.ts';
import { nextLaunchToken } from './launch-token.ts';
import type { AgentInfo } from '../../src/protocol/api.ts';
import { needsYou, needsYouText } from '../../src/protocol/inbox.ts';
import { Inbox } from './Inbox.tsx';
import { MODEL_RULE, isAgentKind, isModelName, statusUnknown, type AgentKind, type SessionView } from '../../src/protocol/session.ts';
import { ApiError, REQUEST_TIMEOUT_MS, api, followEvents, isAborted, signIn, type DashboardState } from './api.ts';
import { Terminal } from './Terminal.tsx';
import { Sidebar } from './Sidebar.tsx';
import { UsagePanel } from './UsagePanel.tsx';
import { restoreWarning } from './restore-warning.ts';
import { Palette, ShortcutsDialog, type PaletteEntry } from './Palette.tsx';
import { announce, type AnnounceState } from './announce.ts';
import { usePending } from './pending.ts';
import { PackPicker, packChoice } from './Packs.tsx';
import { forSessions, type PackView } from '../../src/protocol/packs.ts';
import { SHORTCUTS, globalAction, shortcutKeys, shortcutsAllowedAt, type GlobalAction } from './shortcuts.ts';

/** The rule the shortcuts follow, as the help dialog and try-it state it. */
const KEY_RULE =
  "While the terminal has focus, every key goes to the agent except F6 and Shift+F6, which leave it. Elsewhere the shortcuts work unless you're typing in a field. Your browser keeps Ctrl+N for a new window, so New session is Alt+N.";

/**
 * Announces what changed for a screen reader, politely and at most every ANNOUNCE_MS: the latest summary of the
 * sessions that need you and who just started to, never one message per event (announce.ts says what).
 */
const ANNOUNCE_MS = 4000;
function Announcer(props: { message: string | undefined }) {
  const [said, setSaid] = useState('');
  const last = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (props.message === undefined) return;
    const message = props.message;
    clearTimeout(pending.current);
    const wait = Math.max(0, last.current + ANNOUNCE_MS - Date.now());
    pending.current = setTimeout(() => {
      last.current = Date.now();
      setSaid(message);
    }, wait);
    return () => clearTimeout(pending.current);
  }, [props.message]);
  return (
    <div className="visually-hidden" role="status" aria-live="polite" data-testid="announcer">
      {said}
    </div>
  );
}
import { GROUP_LIMITS, GROUP_LIMIT_TEXT, groupNameError, groupNameLength, type GroupModel } from '../../src/protocol/groups.ts';

/** Shape and word for each state (section 6.1): never colour alone. */
const ATTENTION_LABEL: Record<SessionView['attention'], string> = {
  'needs-you': '◆ Needs you',
  review: '✓ Ready for review',
  error: '✕ Failed',
  running: '◌ Running',
  idle: '○ Idle',
  unknown: '? Status unknown',
};

const STATUS_LABEL: Record<SessionView['status'], string> = {
  starting: '◌ Starting',
  running: '◌ Running',
  exited: '■ Exited',
  crashed: '✕ Crashed',
  lost: '? Lost',
};

function statusText(session: SessionView): string {
  if (session.status !== 'running') return STATUS_LABEL[session.status];
  return statusUnknown(session) ? '? Status unknown' : ATTENTION_LABEL[session.attention];
}

/** The terminal strip's words for an end Hangar caused, in place of the signal it sent (SIGHUP). */
function endedReason(session: SessionView): string | undefined {
  if (!session.stoppedByHangar) return undefined;
  return session.spendCap?.reached === true ? capEndedText(session.spendCap) : 'Stopped from Hangar';
}

function exitText(session: SessionView): string {
  if (session.stoppedByHangar) return ' (stopped from Hangar)';
  if (session.exitSignal !== null) return ` (ended by ${session.exitSignal})`;
  return session.exitCode !== null ? ` (exit code ${session.exitCode})` : '';
}

/**
 * A tip for an ended run, from what Hangar knows for certain (the exit code or signal); never a guess at what the
 * agent was doing.
 */
export function crashTip(session: Pick<SessionView, 'exitCode' | 'exitSignal'>): string | undefined {
  const signal = session.exitSignal;
  if (signal === 'SIGKILL' || session.exitCode === 137) return 'Ended by SIGKILL: something outside the agent killed it, often the system when memory runs out.';
  if (signal === 'SIGINT' || session.exitCode === 130) return 'Interrupted (Ctrl+C or SIGINT).';
  if (signal === 'SIGTERM' || session.exitCode === 143) return 'Asked to stop (SIGTERM), by something other than Hangar.';
  if (signal === 'SIGSEGV' || session.exitCode === 139) return 'The agent crashed (SIGSEGV). Updating it may help.';
  if (session.exitCode === 127) return 'Exit code 127 usually means a command was not found: check the agent is installed and on PATH.';
  if (session.exitCode === 126) return 'Exit code 126 usually means a command could not be run: check its permissions.';
  return undefined;
}

/** What an ended session's run did, and what can be done now (the mocks' state cards). */
function StateCard({ session, noResumeReason, onRun }: { session: SessionView; noResumeReason: string | undefined; onRun: (action: 'resume' | 'restart', body?: { spendCapUsd: number }) => Promise<void> }) {
  // One start at a time: a double-click sends one request (the ref, before React re-renders), and the buttons say so.
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  // At its spend cap a session stays capped (maintainer decision 2027-01-01): Resume only with a cap above its use.
  const [raise, setRaise] = useState('');
  const cap = session.spendCap;
  const capped = cap !== null && cap.usedMicroUsd >= cap.microUsd;
  // The launcher's rule: plain dollars and cents, e.g. 5 or 2.50.
  const raised = capped && /^\$?\d+(\.\d{1,2})?$/.test(raise.trim()) ? parseSpendCapUsd(Number(raise.trim().replace('$', ''))) : undefined;
  const raiseOk = raised !== undefined && cap !== null && raised > cap.usedMicroUsd;
  const start = (action: 'resume' | 'restart') => {
    if (inFlight.current) return;
    if (action === 'resume' && capped && !raiseOk) return;
    inFlight.current = true;
    setBusy(true);
    void onRun(action, action === 'resume' && capped && raised !== undefined ? { spendCapUsd: raised / 1e6 } : undefined).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  const [log, setLog] = useState<{ text: string; bytes: number; fromStart: boolean; limitBytes: number } | null | 'loading'>();
  const crashed = session.status === 'crashed';
  const lost = session.status === 'lost';
  // A stop at the spend cap says so, not just "stopped from Hangar" (its signal is Hangar's own).
  const atCap = !crashed && !lost && session.stoppedByHangar && session.spendCap?.reached === true ? session.spendCap : undefined;
  const title = crashed ? `✕ The agent stopped unexpectedly${exitText(session)}` : lost ? 'Hangar lost this session' : atCap !== undefined ? `■ ${capEndedText(atCap)}` : `This session has ended${exitText(session)}`;
  const tip = crashed ? crashTip(session) : undefined;
  const openLog = async () => {
    setLog('loading');
    try {
      setLog((await api<{ log: { text: string; bytes: number; fromStart: boolean; limitBytes: number } | null }>('GET', `/api/sessions/${session.id}/log`)).log);
    } catch {
      setLog(null);
    }
  };
  return (
    <section className={`state-card${crashed ? ' crashed' : ''}`} aria-labelledby={`state-${session.id}`}>
      <h3 id={`state-${session.id}`}>{title}</h3>
      <p>
        {lost
          ? 'The session host that ran it went away (it stopped, or the computer restarted), so the agent ended with it.'
          : 'Its last output, as Hangar kept it, is below.'}{' '}
        {session.resumable
          ? 'Its folder and its conversation are as the agent left them: Resume continues the conversation; Restart fresh starts a new one in the same folder.'
          : (noResumeReason ?? "Nothing to resume: the agent hadn't reported a conversation.")}
      </p>
      <div className="actions">
        {session.resumable && (
          <button type="button" className="primary" disabled={busy || (capped && !raiseOk)} aria-describedby={capped ? `cap-raise-${session.id}` : undefined} onClick={() => start('resume')}>
            Resume
          </button>
        )}
        <button type="button" className={session.resumable ? undefined : 'primary'} disabled={busy} onClick={() => start('restart')}>
          {cap !== null ? 'Restart fresh (the cap counts from $0)' : 'Restart fresh'}
        </button>
        {!lost && <button type="button" onClick={() => void openLog()} aria-expanded={log !== undefined}>Open full log</button>}
      </div>
      {capped && session.resumable && cap !== null && (
        <div className="cap-raise">
          <label>
            Raise the spend cap to (US dollars){' '}
            <input inputMode="decimal" placeholder={(capResumeMinimum(cap.usedMicroUsd) / 1e6).toFixed(2)} value={raise} onChange={(e) => setRaise(e.target.value)} />
          </label>
          <p className="note" id={`cap-raise-${session.id}`}>
            {raiseOk
              ? `Resume carries on with a cap of ${formatUsd(raised)}; ${formatUsd(cap.usedMicroUsd)} of it is used.`
              : `It stays capped: Resume is off until the cap is above the ${formatUsd(cap.usedMicroUsd)} it has used. Restart fresh starts a new conversation that counts from $0.`}
          </p>
        </div>
      )}
      {tip !== undefined && <p className="note">Tip from Hangar: {tip}</p>}
      {log !== undefined && (
        <div
          className="full-log"
          role="dialog"
          aria-label="Full log"
          onKeyDown={(e) => {
            if (e.key === 'Escape') setLog(undefined);
          }}
        >
          <div className="full-log-head">
            <strong>Full log</strong>
            <span className="note">
              {log === 'loading' ? 'Loading…' : log === null ? 'No log was kept for this run.' : log.fromStart ? 'All of this run\'s output, as plain text.' : `The last ${Math.round(log.limitBytes / 1024)} KiB of this run's output, as plain text; earlier output is not kept.`}
            </span>
            <button type="button" autoFocus onClick={() => setLog(undefined)}>Close</button>
          </div>
          {log !== 'loading' && log !== null && (
            <pre tabIndex={0}>
              {/* Invisible format characters come written out (<U+202E>): shown muted, so they read as marks. */}
              {log.text.split(/(<U\+[0-9A-F]{4}>)/).map((part, i) => (i % 2 === 1 ? <span key={i} className="invisible-mark">{part}</span> : part))}
            </pre>
          )}
        </div>
      )}
    </section>
  );
}

const SELECTED_KEY = 'agent-hangar.selected';

type Phase = 'signing-in' | 'signed-out' | 'ready';

/** A command with a Copy button that says whether it worked (a denied clipboard permission says so too). */
function CopyCommand({ command }: { command: string }) {
  const [result, setResult] = useState<'idle' | 'copied' | 'failed'>('idle');
  // "Copied" goes back to "Copy" after a moment, so a second copy shows again.
  useEffect(() => {
    if (result !== 'copied') return;
    const timer = setTimeout(() => setResult('idle'), 2000);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      if (navigator.clipboard === undefined) throw new Error('no clipboard');
      await navigator.clipboard.writeText(command);
      setResult('copied');
    } catch {
      setResult('failed');
    }
  };
  return (
    <p>
      <code className="command">{command}</code>{' '}
      <button type="button" onClick={() => void copy()}>
        {result === 'copied' ? 'Copied' : 'Copy'}
      </button>
      {result === 'failed' && (
        <span className="note" role="status">
          {' '}
          Couldn&apos;t copy; select the command.
        </span>
      )}
    </p>
  );
}

/** The first-run card's line: which supported agents are on PATH (`agent-hangar doctor` has their versions). */
function FoundAgents({ agents }: { agents: readonly AgentInfo[] }) {
  const found = agents.filter((a) => a.installed).map((a) => a.label);
  const missing = agents.filter((a) => !a.installed).map((a) => a.label);
  if (found.length === 0) return <p className="note warn">None of {missing.join(', ')} was found on PATH. Install one, or start Hangar from a terminal where it is on PATH; `agent-hangar doctor` checks.</p>;
  return <p className="note">✓ Found: {found.join(', ')}.{missing.length > 0 ? ` Not found: ${missing.join(', ')}.` : ''}</p>;
}

export function App() {
  const [phase, setPhase] = useState<Phase>('signing-in');
  const [state, setState] = useState<DashboardState | undefined>();
  // The agents, for what the session controls say per agent (e.g. why there is no Resume); loaded once signed in.
  const [agents, setAgents] = useState<AgentInfo[] | undefined>();
  const signedIn = state !== undefined;
  useEffect(() => {
    if (!signedIn || agents !== undefined) return;
    void api<{ agents: AgentInfo[] }>('GET', '/api/agents')
      .then((r) => setAgents(r.agents))
      .catch(() => {});
  }, [signedIn, agents]);
  // The selection is kept per origin (localStorage), so a new tab opens where you were. It is only a session ID,
  // used as a lookup key and never rendered or trusted: an unknown one selects nothing.
  const [selected, setSelectedState] = useState<string | undefined>(() => localStorage.getItem(SELECTED_KEY) ?? undefined);
  const setSelected = useCallback((id: string | undefined) => {
    setSelectedState(id);
    if (id === undefined) localStorage.removeItem(SELECTED_KEY);
    else localStorage.setItem(SELECTED_KEY, id);
  }, []);
  // The session whose terminal is open: it stays on screen (last output) after the session ends.
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { pending, start } = usePending();
  /** The launch request on its way, if any: Cancel in the launcher aborts it. */
  const launchAbort = useRef<AbortController | undefined>(undefined);
  // Esc on the removal question puts focus back on Close & remove, as a dialog returns it to its opener.
  const closeButton = useRef<HTMLButtonElement>(null);
  const refocusClose = useRef(false);
  useEffect(() => {
    if (!confirmRemove && refocusClose.current) {
      refocusClose.current = false;
      closeButton.current?.focus();
    }
  }, [confirmRemove]);
  const [error, setError] = useState<string | undefined>();
  // A launch's refusal is shown inside the launcher's modal dialog, where the person is (the page behind it is inert).
  const [launchError, setLaunchError] = useState<string | undefined>();
  const [launching, setLaunching] = useState(false);
  // Packs chosen before the launcher opens (the palette's pack entries); cleared when it closes.
  const [launchPacks, setLaunchPacks] = useState<string[]>([]);
  const [palettePacks, setPalettePacks] = useState<PackView[]>([]);
  const [connection, setConnection] = useState<'ok' | 'lost' | 'impostor'>('ok');
  const inboxRef = useRef<HTMLElement | null>(null);
  const [palette, setPalette] = useState(false);
  // The palette lists the packs: asked each time it opens (a development folder may have changed).
  useEffect(() => {
    if (!palette) return;
    let current = true;
    void api<{ packs: PackView[] }>('GET', '/api/packs')
      .then((r) => current && setPalettePacks(r.packs))
      .catch(() => current && setPalettePacks([]));
    return () => {
      current = false;
    };
  }, [palette]);
  const [help, setHelp] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  /** Where focus was when a dialog opened: it goes back there when the dialog closes without acting. */
  const returnFocus = useRef<HTMLElement | null>(null);
  const openDialog = (open: () => void) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    open();
  };
  const restoreFocus = () => {
    const el = returnFocus.current;
    returnFocus.current = null;
    // After React has removed the dialog, and only if focus was lost (on the page itself, gone with the dialog, or
    // still in one): the browser often puts it back on its own, and by then the person may have moved on.
    setTimeout(() => {
      const at = document.activeElement;
      if (at !== null && at !== document.body && at.isConnected && at.closest('dialog') === null) return;
      (el !== null && el.isConnected ? el : document.querySelector<HTMLElement>('main'))?.focus();
    }, 0);
  };
  // The clock snoozes are read with: it ticks when the next timed snooze ends, so the item shows again.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const ends = (state?.inbox ?? []).flatMap((i) => (i.snooze !== undefined && 'until' in i.snooze ? [Date.parse(i.snooze.until)] : [])).filter((t) => t > now);
    if (ends.length === 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.min(...ends) - Date.now() + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [state, now]);

  /** Reloads the dashboard's state; false when that failed (the sidebar retries after a refused edit). */
  const refresh = useCallback(async (): Promise<boolean> => {
    try {
      setState(await api<DashboardState>('GET', '/api/state'));
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setPhase('signed-out');
      return false;
    }
  }, []);

  useEffect(() => {
    void signIn().then((ok) => setPhase(ok ? 'ready' : 'signed-out'));
    // Pasting the link from `agent-hangar open --print` into this tab changes only the hash: sign in with it.
    const onHash = () => {
      if (location.hash.length > 1) void signIn().then((ok) => ok && setPhase('ready'));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (phase !== 'ready') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = followEvents(
      (type) => {
        if (type === 'disconnected') return setConnection('lost');
        if (type === 'impostor') return setConnection('impostor');
        if (type === 'connected') setConnection('ok');
        clearTimeout(timer);
        timer = setTimeout(() => void refresh(), 50);
      },
      () => setPhase('signed-out'),
    );
    void refresh();
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [phase, refresh]);

  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      setError(undefined);
      try {
        await fn();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      await refresh();
    },
    [refresh],
  );

  const sessions = useMemo(() => new Map((state?.sessions ?? []).map((s) => [s.id, s])), [state]);
  // Each run of a session (a Resume starts a new one) gets a fresh terminal, attached to the new run.
  const runs = useRef(new Map<string, { live: boolean; run: number }>());
  // Sessions this tab launched or resumed: its terminal treats that run's output from the start as live, so the
  // agent's startup queries (cursor position, device attributes) get their one answer from here.
  // Each holds the run's one-time launch token (section 5.4), from the launch or resume response; a resumed run's
  // terminal may mount before that response, so it waits for it.
  const launchedHere = useRef(new Map<string, Promise<string | undefined>>());
  for (const s of sessions.values()) {
    const live = s.status === 'running' || s.status === 'starting';
    const seen = runs.current.get(s.id);
    if (seen === undefined) runs.current.set(s.id, { live, run: 0 });
    else if (live !== seen.live) runs.current.set(s.id, { live, run: live ? seen.run + 1 : seen.run });
  }
  const current = selected === undefined ? undefined : sessions.get(selected);

  const select = (id: string) => {
    setSelected(id);
    setConfirmRemove(false);
    // Looking at a running session accepts its finished turn (6.1). An ended one keeps it, to review later.
    const s = sessions.get(id);
    if (s?.attention === 'review' && s.status === 'running') void run(() => api('POST', `/api/sessions/${id}/attention/ack`, {}));
  };
  const running = current !== undefined && (current.status === 'running' || current.status === 'starting');
  const waiting = needsYou(state?.sessions ?? [], state?.inbox ?? [], now);

  // What the announcer says: only Hangar's own words (announce.ts), never an item's title or command.
  const announced = useRef<AnnounceState | undefined>(undefined);
  const [announcement, setAnnouncement] = useState<string | undefined>();
  useEffect(() => {
    if (state === undefined) return;
    const next = announce(announced.current, state.sessions, state.inbox, now);
    announced.current = next.state;
    if (next.message !== undefined) setAnnouncement(next.message);
  }, [state, now]);
  const setFocusNote = setAnnouncement;

  /** F6 outside the terminal: the next pane (sessions, terminal, inbox), skipping hidden ones. */
  const movePane = useCallback((step: 1 | -1) => {
    const panes = [
      { root: document.querySelector<HTMLElement>('.sidebar'), target: () => document.querySelector<HTMLElement>('.sidebar [data-session][aria-current="true"]') ?? document.querySelector<HTMLElement>('.sidebar button') },
      { root: document.querySelector<HTMLElement>('main'), target: () => document.querySelector<HTMLElement>('[data-testid="terminal"] textarea') ?? document.querySelector<HTMLElement>('main') },
      { root: inboxRef.current, target: () => inboxRef.current?.querySelector<HTMLElement>('.item-open') ?? inboxRef.current },
    ].filter((p) => p.root !== null && !p.root.hidden);
    if (panes.length === 0) return;
    const at = panes.findIndex((p) => p.root!.contains(document.activeElement));
    const next = panes[(at === -1 ? 0 : at + step + panes.length) % panes.length]!;
    next.target()?.focus();
  }, []);
  const toggleFocusMode = useCallback(() => {
    setFocusMode((on) => {
      setFocusNote(on ? 'Focus mode off: the sidebar and the inbox are back.' : 'Focus mode on: the sidebar and the inbox are hidden.');
      return !on;
    });
  }, []);
  const actOn = useCallback(
    (action: GlobalAction) => {
      if (action === 'palette') openDialog(() => setPalette(true));
      else if (action === 'help') openDialog(() => setHelp(true));
      else if (action === 'new-session') openDialog(() => setLaunching(true));
      else if (action === 'focus-mode') toggleFocusMode();
      else movePane(action === 'next-pane' ? 1 : -1);
    },
    [toggleFocusMode, movePane],
  );
  useEffect(() => {
    if (phase !== 'ready') return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      const action = globalAction(e);
      if (action === undefined || !shortcutsAllowedAt(document.activeElement, action)) return;
      if (palette || help || launching) return;
      e.preventDefault();
      actOn(action);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [phase, palette, help, launching, actOn]);

  const focusLater = (selector: string) => setTimeout(() => document.querySelector<HTMLElement>(selector)?.focus(), 50);
  const paletteCommands: PaletteEntry[] = [
    { id: 'new-session', label: 'New session', hint: shortcutKeys('new-session'), run: () => setLaunching(true) }, // focus then goes to the launcher, and back to where the palette was opened
    { id: 'focus-mode', label: focusMode ? 'Leave focus mode (show the sidebar and the inbox)' : 'Focus mode (hide the sidebar and the inbox)', hint: shortcutKeys('focus-mode'), run: toggleFocusMode },
    { id: 'help', label: 'Keyboard shortcuts', hint: shortcutKeys('help'), run: () => setHelp(true) },
    { id: 'to-inbox', label: 'Go to the inbox', run: () => {
      if (focusMode) toggleFocusMode();
      setTimeout(() => (inboxRef.current?.querySelector<HTMLElement>('.item-open') ?? inboxRef.current)?.focus(), 50);
    } },
    { id: 'to-terminal', label: 'Go to the terminal', hint: 'F6 leaves it', run: () => focusLater('[data-testid="terminal"] textarea') },
    { id: 'to-sidebar', label: 'Go to the sessions', run: () => {
      if (focusMode) toggleFocusMode();
      focusLater('.sidebar [data-session][aria-current="true"], .sidebar button');
    } },
    // Each pack: a new session with it chosen (a pack that can't be used says why, and opens the launcher too).
    ...palettePacks.filter(forSessions).map((p) => ({
      id: `pack:${p.name}`,
      label: `New session with pack ${p.name} ${p.version}`,
      hint: p.error !== undefined ? "can't be used" : p.source.kind === 'development' ? 'development, not verified' : p.verified ? 'verified' : '',
      run: () => {
        setLaunchPacks(p.error === undefined ? [p.name] : []);
        setLaunching(true);
      },
    })),
  ];
  const paletteActions = (id: string): PaletteEntry[] => {
    const s = sessions.get(id);
    if (s === undefined) return [];
    const live = s.status === 'running' || s.status === 'starting';
    const out: PaletteEntry[] = [{ id: 'open', label: `Open ${s.name}`, hint: 'Enter', run: () => {
      select(id);
      focusLater('[data-testid="terminal"] textarea');
    } }];
    // Never run from here: each takes you to the session's own control, which asks or acts as it always does.
    if (s.status === 'running') out.push({ id: 'stop', label: `Stop ${s.name}… (goes to its Stop button)`, run: () => {
      select(id);
      focusLater('.session-head [data-action="stop"]');
    } });
    if (!live) out.push({ id: 'remove', label: `Close & remove ${s.name}… (asks first)`, run: () => {
      select(id);
      setTimeout(() => setConfirmRemove(true), 0);
    } });
    out.push({ id: 'menu', label: `More for ${s.name}: rename, colour, hide… (its ⋯ menu)`, run: () => {
      if (focusMode) toggleFocusMode();
      focusLater(`[data-session-menu="${CSS.escape(id)}"]`);
    } });
    return out;
  };
  const groupOf = new Map((state?.sidebar ?? []).flatMap((g) => g.sessionIds.map((sid) => [sid, g.name] as const)));
  const paletteSessions = (state?.sidebar ?? []).flatMap((g) => g.sessionIds).flatMap((sid) => {
    const s = sessions.get(sid);
    return s === undefined ? [] : [{ id: s.id, name: s.name, detail: `${groupOf.get(s.id) ?? ''} ${s.cwd} ${s.kind}`, status: statusText(s) }];
  });

  if (phase === 'signing-in') return <main className="center">Signing in…</main>;
  if (phase === 'signed-out') {
    return (
      <main className="center">
        <h1>Agent Hangar</h1>
        <p>This tab is not signed in. To sign in, run this in a terminal:</p>
        <CopyCommand command="agent-hangar open" />
        <p className="note">
          For your safety, Hangar keeps your sign-in only in this tab, so a reload or a new tab asks again. Use{' '}
          <code>agent-hangar open --print</code> to get a link you can paste here.
        </p>
      </main>
    );
  }

  return (
    <div className={`app${focusMode ? ' focus-mode' : ''}`}>
      <Announcer message={announcement} />
      {palette && (
        <Palette
          sessions={paletteSessions}
          commands={paletteCommands}
          actionsFor={paletteActions}
          onClose={(ran) => {
            setPalette(false);
            if (!ran) restoreFocus();
            else returnFocus.current = null;
          }}
        />
      )}
      {help && (
        <ShortcutsDialog
          shortcuts={SHORTCUTS}
          rule={KEY_RULE}
          onClose={() => {
            setHelp(false);
            restoreFocus();
          }}
        />
      )}
      <aside className="sidebar" aria-label="Sessions" hidden={focusMode}>
        <div className="sidebar-head">
          <h1>Agent Hangar</h1>
          <button type="button" onClick={() => openDialog(() => setLaunching(true))} aria-keyshortcuts="Alt+N">
            New session
          </button>
        </div>
        <div className="sidebar-tools">
          <button type="button" onClick={() => openDialog(() => setPalette(true))} aria-keyshortcuts="Control+K Meta+K">
            Commands <kbd>Ctrl+K</kbd>
          </button>
          <button type="button" onClick={() => openDialog(() => setHelp(true))} aria-keyshortcuts="Shift+?">
            Shortcuts <kbd>?</kbd>
          </button>
          <button type="button" onClick={toggleFocusMode} aria-keyshortcuts="Alt+Z" aria-pressed={focusMode}>
            Focus mode
          </button>
        </div>
        {waiting.count > 0 && (
          // Sessions with a wait that isn't snoozed, hidden ones too (section 6.1); it takes you to the inbox.
          <button
            type="button"
            className="needs-you-pill"
            onClick={() => {
              const first = inboxRef.current?.querySelector<HTMLElement>('.item-open');
              inboxRef.current?.scrollIntoView({ block: 'nearest' });
              (first ?? inboxRef.current)?.focus();
            }}
          >
            ◆ {needsYouText(waiting)}
          </button>
        )}
        {state?.host.connected === false && <p className="note">The session host is not running yet; it starts with the first session.</p>}
        {(state?.warnings ?? []).map((w) => (
          <p className="note" key={w.file}>
            {restoreWarning(w)}
          </p>
        ))}
        {state !== undefined && (
          <Sidebar sidebar={state.sidebar} model={state.groups} sessions={sessions} selected={selected} statusText={statusText} onSelect={select} onChanged={refresh}>
            {state.sessions.length === 0 && <p className="note">No sessions yet.</p>}
          </Sidebar>
        )}
        {state?.usage !== undefined && <UsagePanel usage={state.usage} onChanged={() => void refresh()} />}
      </aside>

      <main className="main" tabIndex={-1}>
        {focusMode && (
          <p className="focus-bar">
            Focus mode: the sidebar and the inbox are hidden{waiting.count > 0 ? ` (◆ ${needsYouText(waiting)})` : ''}.{' '}
            <button type="button" onClick={toggleFocusMode} aria-keyshortcuts="Alt+Z">
              Show them <kbd>Alt+Z</kbd>
            </button>
          </p>
        )}
        {connection === 'lost' && (
          <div className="error" role="alert">
            Lost connection to Hangar; what you see may be out of date. This tab reconnects if Hangar comes back at this address ({location.host}). If it
            restarted on another one, run <code>agent-hangar open</code>.
          </div>
        )}
        {connection === 'impostor' && (
          <div className="error" role="alert">
            This tab&apos;s sign-in no longer works here (Hangar restarted, or something else is answering at {location.host}), so it has signed
            out and sent nothing. Run <code>agent-hangar open</code>.
          </div>
        )}
        {error !== undefined && (
          <div className="error" role="alert">
            {error} <button type="button" onClick={() => setError(undefined)}>Dismiss</button>
          </div>
        )}
        {launching && state !== undefined && <Launcher groups={state.groups} initialPacks={launchPacks} error={launchError} onCancel={() => {
          // Cancel stops waiting for a launch on its way: that frees Start for the next launcher, and its answer,
          // if it still comes, closes nothing (the session may still start, and then shows in the sidebar).
          launchAbort.current?.abort();
          launchAbort.current = undefined;
          setLaunchError(undefined);
          setLaunching(false);
          setLaunchPacks([]);
          restoreFocus();
        }} onLaunch={(body) => start('launch', async () => {
          const abort = new AbortController();
          launchAbort.current = abort;
          setLaunchError(undefined);
          try {
            // A new group goes with the launch: the coordinator makes it only once the session has started.
            const res = await api<{ session: SessionView; launchToken?: string }>('POST', '/api/sessions', body, undefined, { signal: abort.signal, timeoutMs: REQUEST_TIMEOUT_MS });
            launchedHere.current.set(res.session.id, Promise.resolve(res.launchToken));
            // Only the launcher that asked closes: a newer one (this one cancelled and another opened) stays.
            if (launchAbort.current !== abort) return;
            setLaunchError(undefined);
            setLaunching(false);
            setLaunchPacks([]);
            setSelected(res.session.id);
          } catch (e) {
            if (isAborted(e)) return;
            if (launchAbort.current === abort) setLaunchError(e instanceof ApiError && e.code === 'timeout' ? `${e.message} The session may still start: check the sidebar.` : e instanceof Error ? e.message : String(e));
          } finally {
            if (launchAbort.current === abort) launchAbort.current = undefined;
            await refresh();
          }
        })} />}
        {current === undefined ? (
          <div className="center">
            {state?.sessions.length ? (
              <p>Select a session.</p>
            ) : (
              <section className="state-card" aria-labelledby="first-run">
                <h2 id="first-run">No sessions yet</h2>
                <p>Pick a folder and an agent: Hangar starts it in a terminal here, with its hooks, and tells you when it needs you.</p>
                {agents !== undefined && <FoundAgents agents={agents} />}
                <div className="actions">
                  <button type="button" className="primary" onClick={() => openDialog(() => setLaunching(true))}>Start your first session</button>
                </div>
              </section>
            )}
          </div>
        ) : (
          <>
            <header className="session-head">
              <div>
                <h2>{current.name}</h2>
                <p className="cwd">{current.cwd}</p>
                {current.hidden && <p className="note">Hidden from the sidebar; it still counts in "need you" and the inbox.</p>}
                {current.packs.length > 0 && <p className="note">Packs: {current.packs.join(', ')}</p>}
                {(current.spend !== null || current.spendCap !== null) && (
                  <p className="spend">
                    {current.spend !== null && <span>Spend: {spendText(current.spend)}</span>}
                    {current.spend !== null && current.spendCap !== null && ' · '}
                    {current.spendCap !== null && <span className={current.spendCap.reached ? 'warn' : undefined}>{capText(current.spendCap)}</span>}
                  </p>
                )}
              </div>
              <span className="badge">{statusText(current)}</span>
              {current.status === 'running' && (
                <button type="button" data-action="stop" aria-disabled={pending(`stop:${current.id}`) || undefined} onClick={() => void start(`stop:${current.id}`, () => run(() => api('POST', `/api/sessions/${current.id}/stop`, {})))}>
                  Stop
                </button>
              )}
              {!running && !confirmRemove && (
                <button type="button" ref={closeButton} onClick={() => setConfirmRemove(true)}>
                  Close &amp; remove
                </button>
              )}
              {!running && confirmRemove && (
                <span
                  className="confirm"
                  role="group"
                  aria-label="Confirm removal"
                  onKeyDown={(e) => {
                    if (e.key !== 'Escape') return;
                    e.stopPropagation();
                    refocusClose.current = true;
                    setConfirmRemove(false);
                  }}
                >
                  Remove this session and its inbox items?
                  {/* Keep has focus: Enter or a held key never removes (section 6.14). */}
                  <button type="button" className="danger" aria-disabled={pending(`remove:${current.id}`) || undefined} onClick={() => void start(`remove:${current.id}`, () => run(async () => {
                    await api('DELETE', `/api/sessions/${current.id}`);
                    setConfirmRemove(false);
                    setSelected(undefined);
                  }))}>Remove</button>
                  <button type="button" autoFocus onClick={() => setConfirmRemove(false)}>Keep</button>
                </span>
              )}
            </header>
            {current.hooksSilent && running && (
              <p className="note warn" role="status">
                Status unknown: no Hangar hooks heard from this agent. Its hooks may not be installed or may be failing; the terminal still works.
                Hangar hears from the agents it starts, through the hooks it gives them: if this agent was started some other way in this
                terminal, start it from Hangar to get its status. Hangar never installs hooks into your own settings.
              </p>
            )}
            {!running && (
              <StateCard
                session={current}
                noResumeReason={agents?.find((a) => a.kind === current.kind)?.noResumeReason}
                onRun={(action, body) => run(async () => {
                  const started = api<{ launchToken?: string }>('POST', `/api/sessions/${current.id}/${action}`, body ?? {});
                  // A failed start (a second click, a 409) never replaces a token still on its way for this tab.
                  const before = launchedHere.current.get(current.id);
                  launchedHere.current.set(current.id, nextLaunchToken(before, started));
                  await started;
                })}
              />
            )}
            <Terminal key={`${current.id}:${runs.current.get(current.id)?.run ?? 0}`} sessionId={current.id} endedReason={endedReason(current)} claimLaunch={() => {
              const token = launchedHere.current.get(current.id);
              launchedHere.current.delete(current.id);
              return token;
            }} />
          </>
        )}
      </main>

      <Inbox
        hidden={focusMode}
        inbox={state?.inbox ?? []}
        loaded={state !== undefined}
        review={state?.review ?? []}
        sessions={sessions}
        now={now}
        onOpen={select}
        onShow={(id) => {
          setSelected(id);
          setConfirmRemove(false);
        }}
        onChanged={refresh}
        onError={setError}
        onLeave={() => (document.querySelector<HTMLElement>('[data-testid="terminal"] textarea') ?? document.querySelector<HTMLElement>('main'))?.focus()}
        listRef={inboxRef}
      />
    </div>
  );
}

type LaunchBody = { kind: AgentKind; cwd: string; name?: string; model?: string; spendCapUsd?: number; groupId?: string; newGroup?: string; packs?: string[] };

/** The launcher's Group field: automatic (by repository), a custom group, or a new one named here. */
const AUTO_GROUP = '';
const NEW_GROUP = 'new';

function Launcher(props: { groups: GroupModel; initialPacks: string[]; error: string | undefined; onCancel: () => void; onLaunch: (body: LaunchBody) => Promise<void> }) {
  // One launch at a time: while its request is on its way, Start does nothing (a held Enter, a double click).
  const { pending: launchPending, start: launchOnce } = usePending();
  const starting = launchPending('launch');
  const [cwd, setCwd] = useState('');
  const [group, setGroup] = useState(AUTO_GROUP);
  const [newGroup, setNewGroup] = useState('');
  const newGroupError = group === NEW_GROUP ? groupNameError(newGroup, props.groups) : undefined;
  const [name, setName] = useState('');
  const [model, setModel] = useState('');
  const [cap, setCap] = useState('');
  const [agents, setAgents] = useState<AgentInfo[] | undefined>();
  const [packs, setPacks] = useState<PackView[] | undefined>();
  const [chosenPacks, setChosenPacks] = useState<string[]>(props.initialPacks);
  const [kind, setKind] = useState<AgentKind>(() => {
    const last = localStorage.getItem('agent-hangar:last-kind');
    return isAgentKind(last) ? last : 'claude';
  });
  useEffect(() => {
    void api<{ agents: AgentInfo[] }>('GET', '/api/agents')
      .then((r) => setAgents(r.agents))
      .catch(() => setAgents([]));
    void api<{ packs: PackView[] }>('GET', '/api/packs')
      .then((r) => setPacks(r.packs))
      .catch(() => setPacks([]));
  }, []);
  // After a refused start, the packs' cards say why too (a pack whose names clash with the person's config).
  useEffect(() => {
    if (props.error === undefined) return;
    void api<{ packs: PackView[] }>('GET', '/api/packs')
      .then((r) => setPacks(r.packs))
      .catch(() => undefined);
  }, [props.error]);
  const agent = agents?.find((a) => a.kind === kind);
  // The "git clean" note for the folder, asked a moment after typing stops; only the latest answer is shown.
  const [git, setGit] = useState<{ cwd: string; text: string; warn: boolean } | undefined>();
  useEffect(() => {
    const folder = cwd.trim();
    if (folder === '') return setGit(undefined);
    let current = true;
    const timer = setTimeout(() => {
      void api<{ git: GitCheck }>('POST', '/api/git-check', { cwd: folder })
        // Any answer but no_folder means the folder is there (the coordinator resolved it first).
        .then((r) => current && setGit({ cwd: folder, text: `${r.git.state === 'no_folder' ? '' : '✓ Folder exists. '}${gitCheckText(r.git)}`, warn: r.git.state === 'changes' || r.git.state === 'no_folder' }))
        .catch((e: unknown) => current && setGit({ cwd: folder, text: e instanceof Error ? e.message : String(e), warn: true }));
    }, 400);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [cwd]);
  // Checked as the user types, with the same rule the coordinator applies, so the field says what's wrong.
  const modelInvalid = model.trim() !== '' && agent?.model.supported !== false && !isModelName(model.trim());
  // The cap only for an agent that reports its own spend; plain dollars, e.g. 5 or 2.50.
  const capAllowed = agent?.spend.cap === true;
  const capValue = cap.trim() === '' ? undefined : /^\$?\d+(\.\d{1,2})?$/.test(cap.trim()) ? Number(cap.trim().replace('$', '')) : Number.NaN;
  const capInvalid = capAllowed && capValue !== undefined && parseSpendCapUsd(capValue) === undefined;
  // Packs only for an agent that takes them for one session; the launcher says why not next to the choice.
  const packsUnsupported = agent !== undefined && !agent.packs.supported ? agent.packs.reason : undefined;
  const sendPacks = packsUnsupported === undefined && chosenPacks.length > 0;
  const packsInvalid = sendPacks && packs !== undefined && !packChoice(packs, chosenPacks).ok;
  // A modal <dialog> in the top layer: above every pane on any screen size, with focus kept inside it.
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (d !== null && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="launcher-dialog"
      aria-label="New session"
      onCancel={(e) => {
        e.preventDefault();
        props.onCancel();
      }}
    >
    <form
      className="launcher"
      aria-label="New session"
      onSubmit={(e) => {
        e.preventDefault();
        const m = model.trim();
        if (starting || modelInvalid || capInvalid || packsInvalid || newGroupError !== undefined) return;
        localStorage.setItem('agent-hangar:last-kind', kind);
        void launchOnce('launch', () => props.onLaunch({
          kind,
          cwd: cwd.trim(),
          ...(name.trim() !== '' && { name: name.trim() }),
          ...(m !== '' && agent?.model.supported !== false && { model: m }),
          ...(capAllowed && capValue !== undefined && { spendCapUsd: capValue }),
          ...(sendPacks && { packs: chosenPacks }),
          ...(group === NEW_GROUP ? { newGroup: newGroup.trim() } : group !== AUTO_GROUP && { groupId: group }),
        }));
      }}
    >
      <h2>New session</h2>
      <p className="note">Esc cancels.</p>
      <label>
        Agent
        <select value={kind} onChange={(e) => isAgentKind(e.target.value) && setKind(e.target.value)}>
          {(agents ?? [{ kind: 'claude', label: 'Claude Code', installed: true } as AgentInfo]).map((a) => (
            <option key={a.kind} value={a.kind}>
              {a.label}
              {a.installed ? '' : ' (not found on PATH)'}
            </option>
          ))}
        </select>
      </label>
      {agent !== undefined && !agent.installed && <p className="note warn">{agent.label} was not found on PATH. Install it, or start Hangar from a terminal where it is on PATH.</p>}
      {agent?.installed === true && <p className="note">✓ {agent.label} found on PATH. Hangar's hooks are added at launch, for this session only.</p>}
      {agent?.notes.map((note) => (
        <p key={note} className="note warn">
          {note}
        </p>
      ))}
      <label>
        Folder (absolute path, or starting with ~)
        <input value={cwd} onChange={(e) => setCwd(e.target.value)} required autoFocus spellCheck={false} placeholder="~/project" aria-describedby="git-note" />
      </label>
      <p id="git-note" className={`note${git?.warn === true ? ' warn' : ''}`} aria-live="polite">
        {git !== undefined && git.cwd === cwd.trim() ? git.text : ''}
      </p>
      <label>
        Name (optional)
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Group
        <select value={group} onChange={(e) => setGroup(e.target.value)} aria-describedby="group-note">
          <option value={AUTO_GROUP}>Automatic (by repository)</option>
          {props.groups.groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
          {props.groups.groups.length < GROUP_LIMITS.maxGroups && <option value={NEW_GROUP}>New group…</option>}
        </select>
      </label>
      {group === NEW_GROUP && (
        <label>
          New group name
          <input value={newGroup} onChange={(e) => setNewGroup(e.target.value)} required aria-invalid={newGroupError !== undefined && newGroup.trim() !== ''} aria-describedby="new-group-note" />
        </label>
      )}
      <p id={group === NEW_GROUP ? 'new-group-note' : 'group-note'} className={`note${newGroupError !== undefined && newGroup.trim() !== '' ? ' warn' : ''}`}>
        {group === NEW_GROUP
          ? `${newGroupError !== undefined && newGroup.trim() !== '' ? `${newGroupError} ` : ''}${groupNameLength(newGroup)}/${GROUP_LIMITS.maxNameChars}`
          : `Automatic puts it with the other sessions of its repository (or folder). You can move it later.${props.groups.groups.length >= GROUP_LIMITS.maxGroups ? ` ${GROUP_LIMIT_TEXT}` : ''}`}
      </p>
      <label>
        Model (optional)
        <input
          value={model}
          onChange={(e) => setModel(e.target.value)}
          spellCheck={false}
          disabled={agent?.model.supported === false}
          placeholder={agent?.model.placeholder ?? ''}
          aria-describedby={modelInvalid ? 'model-error model-note' : 'model-note'}
          aria-invalid={modelInvalid}
        />
      </label>
      {modelInvalid && (
        <p id="model-error" className="note warn" role="alert">
          Model: {MODEL_RULE}.
        </p>
      )}
      <p id="model-note" className="note">
        {agent?.model.note ?? 'Empty uses the agent\'s default.'}
      </p>
      <label>
        Spend cap in US dollars (optional)
        <input
          value={capAllowed ? cap : ''}
          onChange={(e) => setCap(e.target.value)}
          inputMode="decimal"
          disabled={!capAllowed}
          placeholder={capAllowed ? '5.00' : 'Not available'}
          aria-describedby={capInvalid ? 'cap-error cap-note' : 'cap-note'}
          aria-invalid={capInvalid}
        />
      </label>
      {capInvalid && (
        <p id="cap-error" className="note warn" role="alert">
          Spend cap: dollars and cents from ${SPEND_CAP_LIMITS.minUsd} to ${SPEND_CAP_LIMITS.maxUsd.toLocaleString('en-US')}, like 5 or 2.50.
        </p>
      )}
      <p id="cap-note" className="note">
        {agent === undefined ? '' : capAllowed ? `${CAP_NOTE} ${agent.label}: ${agent.spend.source}` : agent.spend.source}
      </p>
      <PackPicker packs={packs} chosen={chosenPacks} onChange={setChosenPacks} unsupported={packsUnsupported} agentLabel={agent?.label ?? 'agent'} />
      {props.error !== undefined && (
        <p id="launch-error" className="note warn" role="alert">
          Not started: {props.error}
        </p>
      )}
      <div className="row">
        <button type="submit" aria-disabled={starting || undefined} aria-describedby={props.error !== undefined ? 'launch-error' : undefined}>{starting ? 'Starting…' : 'Start session'}</button>
        <button type="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
    </dialog>
  );
}
