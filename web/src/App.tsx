/**
 * The v0.1 dashboard, minimal (step 5): sessions by project group with their attention, a launcher, the
 * terminal, the inbox and Ready for review. State comes from GET /api/state, refreshed on every event (2.5).
 * Status is always written out, never colour only; amber is used only for "needs you".
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { gitCheckText, type GitCheck } from '../../src/protocol/git.ts';
import { CAP_NOTE, SPEND_CAP_LIMITS, capEndedText, capResumeMinimum, capText, formatUsd, parseSpendCapUsd, spendText } from '../../src/protocol/spend.ts';
import { nextLaunchToken } from './launch-token.ts';
import type { InboxItem } from '../../src/protocol/inbox.ts';
import type { AgentInfo } from '../../src/protocol/api.ts';
import { riskReason } from '../../src/protocol/risk.ts';
import { MODEL_RULE, isAgentKind, isModelName, needsYou, needsYouText, statusUnknown, type AgentKind, type SessionView } from '../../src/protocol/session.ts';
import { ApiError, api, followEvents, signIn, type DashboardState } from './api.ts';
import { Terminal } from './Terminal.tsx';
import { Sidebar } from './Sidebar.tsx';
import { UsagePanel } from './UsagePanel.tsx';
import { restoreWarning } from './restore-warning.ts';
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
  const [error, setError] = useState<string | undefined>();
  const [launching, setLaunching] = useState(false);
  const [connection, setConnection] = useState<'ok' | 'lost' | 'impostor'>('ok');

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
  const waiting = needsYou(state?.sessions ?? [], state?.inbox ?? []);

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
    <div className="app">
      <aside className="sidebar" aria-label="Sessions">
        <div className="sidebar-head">
          <h1>Agent Hangar</h1>
          <button type="button" onClick={() => setLaunching(true)}>
            New session
          </button>
        </div>
        {waiting.count > 0 && (
          // Takes you to the session of the oldest item that needs you; a hidden one counts too.
          <button type="button" className="needs-you-pill" onClick={() => waiting.first !== undefined && select(waiting.first)}>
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

      <main className="main">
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
        {launching && state !== undefined && <Launcher groups={state.groups} onCancel={() => setLaunching(false)} onLaunch={(body) => run(async () => {
          // A new group goes with the launch: the coordinator makes it only once the session has started.
          const res = await api<{ session: SessionView; launchToken?: string }>('POST', '/api/sessions', body);
          launchedHere.current.set(res.session.id, Promise.resolve(res.launchToken));
          setLaunching(false);
          setSelected(res.session.id);
        })} />}
        {current === undefined ? (
          <div className="center">
            {state?.sessions.length ? (
              <p>Select a session.</p>
            ) : (
              <section className="state-card" aria-labelledby="first-run">
                <h2 id="first-run">No sessions yet</h2>
                <p>Pick a folder and an agent: Hangar starts it in a terminal here, with its hooks, and tells you when it needs you.</p>
                <div className="actions">
                  <button type="button" className="primary" onClick={() => setLaunching(true)}>Start your first session</button>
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
                {(current.spend !== null || current.spendCap !== null) && (
                  <p className="spend">
                    {current.spend !== null && <span>Spend: {spendText(current.spend)}</span>}
                    {current.spend !== null && current.spendCap !== null && ' · '}
                    {current.spendCap !== null && <span className={current.spendCap.reached ? 'warn' : undefined}>{capText(current.spendCap)}</span>}
                  </p>
                )}
              </div>
              <span className="badge">{statusText(current)}</span>
              {current.status === 'running' && <button type="button" onClick={() => void run(() => api('POST', `/api/sessions/${current.id}/stop`, {}))}>Stop</button>}
              {!running && !confirmRemove && (
                <button type="button" onClick={() => setConfirmRemove(true)}>
                  Close &amp; remove
                </button>
              )}
              {!running && confirmRemove && (
                <span
                  className="confirm"
                  role="group"
                  aria-label="Confirm removal"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setConfirmRemove(false);
                  }}
                >
                  Remove this session and its inbox items?
                  <button type="button" className="danger" autoFocus onClick={() => void run(async () => {
                    await api('DELETE', `/api/sessions/${current.id}`);
                    setConfirmRemove(false);
                    setSelected(undefined);
                  })}>Remove</button>
                  <button type="button" onClick={() => setConfirmRemove(false)}>Keep</button>
                </span>
              )}
            </header>
            {current.hooksSilent && running && (
              <p className="note warn" role="status">
                Status unknown: no Hangar hooks heard from this agent. Its hooks may not be installed or may be failing; the terminal still works.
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

      <aside className="inbox" aria-label="Inbox">
        <h2>Inbox</h2>
        <ItemList items={state?.inbox ?? []} sessions={sessions} empty="Nothing needs you." onOpen={select} onResolve={(item) => run(() => api('POST', `/api/inbox/${item.id}/resolve`, { outcome: 'dismissed' }))} action="Dismiss" />
        <h2>Ready for review</h2>
        <ItemList items={state?.review ?? []} sessions={sessions} empty="No finished turns." onOpen={select} onResolve={(item) => {
          setSelected(item.sessionId);
          void run(() => api('POST', `/api/inbox/${item.id}/resolve`, { outcome: 'acknowledged' }));
        }} action="Review" />
      </aside>
    </div>
  );
}

function ItemList(props: { items: InboxItem[]; sessions: Map<string, SessionView>; empty: string; action: string; onOpen: (id: string) => void; onResolve: (item: InboxItem) => void }) {
  if (props.items.length === 0) return <p className="note">{props.empty}</p>;
  return (
    <ul className="items">
      {props.items.map((item) => (
        <li key={item.id} className={`item item-${item.kind}`}>
          <button type="button" className="item-open" onClick={() => props.onOpen(item.sessionId)}>
            <span className="item-title">
              {item.earlierRun === true && <span className="item-earlier">Previous run: </span>}
              {item.title}
            </span>
            {item.detail?.text !== undefined && item.detail.text !== item.title && (
              // The agent's own words (e.g. Codex's last message), shown as text, never as markup.
              <span className="item-detail">
                <span className="item-detail-label">{item.fromHangar === true ? 'Hangar: ' : item.kind === 'review' ? 'Agent\'s last message: ' : 'From the agent: '}</span>
                {item.detail.text}
                {item.detail.truncated === true && '…'}
              </span>
            )}
            {item.kind === 'permission' && <ToolPreview item={item} />}
            <span className="item-session">{props.sessions.get(item.sessionId)?.name ?? 'removed session'}</span>
          </button>
          <button type="button" onClick={() => props.onResolve(item)}>
            {props.action}
          </button>
        </li>
      ))}
    </ul>
  );
}

const RISK_LABEL: Record<InboxItem['risk'], string> = {
  'read-only': 'Read-only',
  'writes-local': 'Writes locally',
  'touches-remote': 'Touches a remote',
  destructive: 'Destructive',
  unknown: 'Unknown risk',
};

/**
 * A permission item's preview (from the tool call before it, section 6.3): the command or file, where, and why
 * it is ranked as it is, from the classifier only. Read-only: the person answers in the terminal.
 */
function ToolPreview(props: { item: InboxItem }) {
  const { detail, risk } = props.item;
  const structured = detail?.tool !== undefined;
  return (
    <>
      {detail?.command !== undefined && (
        <code className="item-command">
          {detail.command}
          {detail.truncated === true && '…'}
        </code>
      )}
      {detail?.truncated === true && detail.command !== undefined && <span className="item-detail warn">Cut short: see the whole command in the terminal before you answer.</span>}
      {structured && (
        <span className="item-context">
          {detail.tool}
          {detail.path !== undefined && <> · {detail.path}</>}
          {detail.cwd !== undefined && <> · in {detail.cwd}</>}
        </span>
      )}
      <span className={`item-why risk-${risk}`}>
        <span className="item-detail-label">Why: </span>
        {RISK_LABEL[risk]}: {riskReason(risk, structured)}
      </span>
    </>
  );
}

type LaunchBody = { kind: AgentKind; cwd: string; name?: string; model?: string; spendCapUsd?: number; groupId?: string; newGroup?: string };

/** The launcher's Group field: automatic (by repository), a custom group, or a new one named here. */
const AUTO_GROUP = '';
const NEW_GROUP = 'new';

function Launcher(props: { groups: GroupModel; onCancel: () => void; onLaunch: (body: LaunchBody) => void }) {
  const [cwd, setCwd] = useState('');
  const [group, setGroup] = useState(AUTO_GROUP);
  const [newGroup, setNewGroup] = useState('');
  const newGroupError = group === NEW_GROUP ? groupNameError(newGroup, props.groups) : undefined;
  const [name, setName] = useState('');
  const [model, setModel] = useState('');
  const [cap, setCap] = useState('');
  const [agents, setAgents] = useState<AgentInfo[] | undefined>();
  const [kind, setKind] = useState<AgentKind>(() => {
    const last = localStorage.getItem('agent-hangar:last-kind');
    return isAgentKind(last) ? last : 'claude';
  });
  useEffect(() => {
    void api<{ agents: AgentInfo[] }>('GET', '/api/agents')
      .then((r) => setAgents(r.agents))
      .catch(() => setAgents([]));
  }, []);
  const agent = agents?.find((a) => a.kind === kind);
  // The "git clean" note for the folder, asked a moment after typing stops; only the latest answer is shown.
  const [git, setGit] = useState<{ cwd: string; text: string; warn: boolean } | undefined>();
  useEffect(() => {
    const folder = cwd.trim();
    if (folder === '') return setGit(undefined);
    let current = true;
    const timer = setTimeout(() => {
      void api<{ git: GitCheck }>('POST', '/api/git-check', { cwd: folder })
        .then((r) => current && setGit({ cwd: folder, text: gitCheckText(r.git), warn: r.git.state === 'changes' || r.git.state === 'no_folder' }))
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
        if (modelInvalid || capInvalid || newGroupError !== undefined) return;
        localStorage.setItem('agent-hangar:last-kind', kind);
        props.onLaunch({
          kind,
          cwd: cwd.trim(),
          ...(name.trim() !== '' && { name: name.trim() }),
          ...(m !== '' && agent?.model.supported !== false && { model: m }),
          ...(capAllowed && capValue !== undefined && { spendCapUsd: capValue }),
          ...(group === NEW_GROUP ? { newGroup: newGroup.trim() } : group !== AUTO_GROUP && { groupId: group }),
        });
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
      <div className="row">
        <button type="submit">Start session</button>
        <button type="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
    </dialog>
  );
}
