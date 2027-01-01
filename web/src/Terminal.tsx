/**
 * One session's terminal: xterm.js over the terminal WebSocket (docs/architecture.md, section 5.4).
 * - Authenticates with the first frame, then renders replay and live output, tracking the stream offset so a
 *   reconnect resumes exactly where it left off (`?offset=`).
 * - Input is split into frames of at most 8 KiB (never inside a bracketed-paste marker).
 * - Links open only for http(s), after showing the target, with noopener (L6).
 * - Every key goes to the agent (Tab and Esc included), except F6, which leaves the terminal (Shift+F6 goes back
 *   to the sidebar): the keyboard is never trapped.
 * - It never asks for less than TERMINAL_LIMITS.usable*: a narrow window scrolls the terminal instead.
 */
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { PREAMBLE_PATTERN, TERMINAL_CLOSE, TERMINAL_LIMITS, chunkInput, decodeOutputFrame, type TerminalServerMessage } from '../../src/protocol/terminal.ts';
import { TERMINAL_SUBPROTOCOL } from '../../src/protocol/version.ts';
import { RETRY_NOW, currentCredential, ensureServer, reconnectDelay, resetServerCheck, retryConnectionsNow } from './api.ts';

type Status = 'connecting' | 'live' | 'exited' | 'closed' | 'reconnecting' | 'signed-out';

/** xterm.js injects <style> elements; the page's CSP allows them only with this nonce. */
function withStyleNonce<T>(fn: () => T): T {
  const nonce = document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content ?? '';
  const original = document.createElement.bind(document);
  document.createElement = ((tag: string, options?: ElementCreationOptions) => {
    const element = original(tag, options);
    if (tag.toLowerCase() === 'style') element.nonce = nonce;
    return element;
  }) as typeof document.createElement;
  try {
    return fn();
  } finally {
    document.createElement = original as typeof document.createElement;
  }
}

function openLink(_event: MouseEvent, uri: string): void {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (window.confirm(`Open this link in a new tab?\n\n${url.href}`)) window.open(url.href, '_blank', 'noopener,noreferrer');
}

/**
 * `claimLaunch` gives (once) the one-time launch token when this tab launched or resumed the session's current run:
 * then its output from the start is live here, so the agent's startup queries are answered by this tab.
 */
export function Terminal({ sessionId, claimLaunch, endedReason }: { sessionId: string; claimLaunch?: () => Promise<string | undefined> | undefined; endedReason?: string | undefined }) {
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>('connecting');
  /** The PTY's size and whether this tab has it (section 5.4): the header's readout and the footer say so. */
  const [size, setSize] = useState<{ cols: number; rows: number; mine: boolean; readOnly: boolean }>();
  const [exit, setExit] = useState<string | undefined>();
  /** Keystrokes typed while not connected were dropped (never queued: section 7); shown until connected again. */
  const [dropped, setDropped] = useState(false);
  /** Output before the replay was trimmed from Hangar's buffer: said in a strip that stays until dismissed. */
  const [trimmed, setTrimmed] = useState(false);
  /** When the next reconnect attempt starts (for the countdown), and how to start it now. */
  const [retryAt, setRetryAt] = useState<number | undefined>();
  const retryNow = useRef<() => void>(() => {});
  const [, setTick] = useState(0);
  useEffect(() => {
    if (retryAt === undefined) return;
    const timer = setInterval(() => setTick((t) => t + 1), 500);
    return () => clearInterval(timer);
  }, [retryAt]);

  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const term = new XTerm({ allowProposedApi: true, cursorBlink: !window.matchMedia('(prefers-reduced-motion: reduce)').matches, scrollback: 5000, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 13, screenReaderMode: false });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.loadAddon(new WebLinksAddon(openLink));
    withStyleNonce(() => term.open(element));
    term.attachCustomKeyEventHandler((event) => {
      if (event.key !== 'F6') return true;
      if (event.type === 'keydown') {
        event.preventDefault();
        // Shift+F6: back to this session's row in the sidebar (where Alt+↑/↓ moves it), else the sidebar's first button.
        const target = event.shiftKey
          ? (document.querySelector<HTMLElement>('.sidebar [data-session][aria-current="true"]') ?? document.querySelector<HTMLElement>('.sidebar button'))
          : document.querySelector<HTMLElement>('.session-head button');
        target?.focus();
      }
      return false;
    });

    let ws: WebSocket | undefined;
    let offset: number | null = null;
    /**
     * Terminal queries (where is the cursor, what terminal is this, ...) are answered only by the tab that owns the
     * terminal, and only for live output: a replay re-runs the agent's old queries, and every tab would answer
     * them into the agent's input. Output the host already had when this tab attached is replay (except in the
     * tab that launched the run, where all of it is live, so startup queries get their one answer); in replay,
     * and in a tab that doesn't own the size, xterm's automatic replies are swallowed. While no tab owns the
     * terminal, the session host answers DA1 (section 5.4), and `hello.liveFrom` says where this tab's live output
     * starts. What the person types is never affected.
     */
    let replaying = true;
    let owner = false;
    const swallow = () => replaying || !owner;
    /** Output at or after this offset is live; before it, the replay of what the host had when we attached. */
    let liveFrom = Number.POSITIVE_INFINITY;
    /** The run's one-time launch token, when this tab launched or resumed it: presented on the first connection. */
    let launchToken = claimLaunch?.();
    let launched = false;
    /** Whether the last write queued to xterm is live (xterm parses writes in order, after we queue them). */
    let queuedLive = false;
    const writeAs = (isLive: boolean, data: Uint8Array) => {
      if (isLive !== queuedLive) {
        queuedLive = isLive;
        term.write('', () => {
          replaying = !isLive;
        });
      }
      term.write(data);
    };
    const writeOutput = (at: number, data: Uint8Array) => {
      const split = Math.max(0, Math.min(data.length, liveFrom - at));
      if (split > 0) writeAs(false, data.subarray(0, split));
      if (split < data.length) writeAs(true, data.subarray(split));
    };
    const hooks = [
      term.parser.registerCsiHandler({ final: 'n' }, swallow), // DSR: cursor position, status
      term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, swallow),
      term.parser.registerCsiHandler({ final: 'c' }, swallow), // DA1 (the host answers it while no tab owns, 5.4)
      term.parser.registerCsiHandler({ prefix: '>', final: 'c' }, swallow), // DA2
      term.parser.registerCsiHandler({ prefix: '=', final: 'c' }, swallow), // DA3
      term.parser.registerCsiHandler({ intermediates: '$', final: 'p' }, swallow), // DECRQM
      term.parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, swallow),
      term.parser.registerCsiHandler({ prefix: '>', final: 'q' }, swallow), // XTVERSION
      term.parser.registerCsiHandler({ final: 't' }, swallow), // window reports
      term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, swallow), // DECRQSS
      // Colour queries (`?`); setting a colour still works.
      ...[4, 10, 11, 12, 104].map((id) => term.parser.registerOscHandler(id, (data) => data.includes('?') && swallow())),
    ];
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    /** Reconnect attempts since the last hello. */
    let attempts = 0;
    /** True between hello and the socket closing: only then do keystrokes go anywhere. */
    let live = false;
    const again = () => {
      clearTimeout(retry);
      const delay = reconnectDelay(attempts++);
      setRetryAt(Date.now() + delay);
      retry = setTimeout(() => {
        setRetryAt(undefined);
        void connect();
      }, delay);
    };

    const send = (message: unknown) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };
    const sendSize = () => {
      const proposed = fit.proposeDimensions();
      if (proposed === undefined || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return;
      const cols = Math.max(proposed.cols, TERMINAL_LIMITS.usableCols);
      const rows = Math.max(proposed.rows, TERMINAL_LIMITS.usableRows);
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
      send({ type: 'resize', cols, rows });
    };

    let inFlight = false;
    const connect = async () => {
      // One attempt at a time (a backoff timer and an "online" event can both fire).
      if (inFlight || disposed || ws?.readyState === WebSocket.CONNECTING || ws?.readyState === WebSocket.OPEN) return;
      inFlight = true;
      // The credential goes in the first frame: only to a server that has just proven it is Hangar.
      try {
        await ensureServer();
      } catch {
        inFlight = false;
        // Signed out (the credential was refused, or an impostor answered): nothing to reconnect with.
        if (!disposed && currentCredential() === undefined) return setStatus((s) => (s === 'exited' ? s : 'signed-out'));
        if (!disposed) {
          setStatus((s) => (s === 'exited' ? s : 'reconnecting'));
          again();
        }
        return;
      }
      // A resumed run's token may still be on its way (the terminal mounts on the new run's event).
      const launch = launchToken === undefined ? undefined : await launchToken.catch(() => undefined);
      launchToken = undefined;
      launched = launch !== undefined;
      inFlight = false;
      if (disposed) return;
      const url = new URL(`/api/sessions/${encodeURIComponent(sessionId)}/terminal`, location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      if (offset !== null) url.searchParams.set('offset', String(offset));
      const socket = new WebSocket(url, TERMINAL_SUBPROTOCOL);
      socket.binaryType = 'arraybuffer';
      ws = socket;
      socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', credential: currentCredential() ?? '', ...(launch !== undefined && { launch }) }));
      socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
        if (typeof event.data !== 'string') {
          const frame = decodeOutputFrame(new Uint8Array(event.data));
          if (frame === undefined) return;
          writeOutput(frame.offset, frame.data);
          offset = frame.offset + frame.data.length;
          return;
        }
        const message = JSON.parse(event.data) as TerminalServerMessage;
        switch (message.type) {
          case 'hello':
            // What the host had before this attach is replay; what streams after it is live. A tab that launched
            // the run treats it all as live (its first connection only) and answers as owner until told otherwise.
            // The coordinator says where live starts (5.4); one from before that rule doesn't, and the tab decides.
            liveFrom = message.readOnly === true ? Number.POSITIVE_INFINITY : (message.liveFrom ?? (launched ? 0 : message.offset));
            // Who answers comes from the coordinator alone: two tabs that each thought they launched the run would
            // both answer. (Only a coordinator from before 5.4's `liveFrom` leaves it to the launching tab.)
            owner = message.readOnly !== true && (message.sizeOwner === true || (launched && message.liveFrom === undefined));
            launched = false;
            setSize({ cols: message.cols, rows: message.rows, mine: owner, readOnly: message.readOnly === true });
            setStatus('live');
            live = true;
            attempts = 0;
            setDropped(false);
            if (offset === null) offset = 0;
            sendSize();
            // Once more after layout settles (the pane may have just been mounted).
            requestAnimationFrame(() => requestAnimationFrame(() => !disposed && sendSize()));
            break;
          case 'replay-start':
            // The server replays from before what this screen holds (it couldn't use our offset): start clean.
            if (offset !== null && message.from < offset) term.reset();
            offset = message.from;
            break;
          case 'gap':
            // What this screen showed (or would have) is gone: start clean, say so, and take the modes in force
            // where the replay starts (section 7). The program repaints once the replay ends.
            // (A strip over the terminal says so: text written here would scroll away under the replay.)
            term.reset();
            setTrimmed(true);
            if (typeof message.preamble === 'string' && PREAMBLE_PATTERN.test(message.preamble)) term.write(message.preamble);
            offset = message.to;
            break;
          case 'size':
            owner = message.sizeOwner === true;
            setSize({ cols: message.cols, rows: message.rows, mine: owner, readOnly: false });
            // Another viewer owns the size: render at its size.
            if (!message.sizeOwner && (term.cols !== message.cols || term.rows !== message.rows)) term.resize(message.cols, message.rows);
            break;
          case 'exit':
            setStatus('exited');
            setExit(message.signal !== null ? `signal ${message.signal}` : `code ${message.code ?? '?'}`);
            break;
          default:
            break;
        }
      };
      socket.onclose = (event) => {
        if (disposed || ws !== socket) return;
        live = false;
        liveFrom = Number.POSITIVE_INFINITY;
        const retryable = event.code === TERMINAL_CLOSE.restart || event.code === TERMINAL_CLOSE.tryAgain || event.code === 1006;
        setStatus((s) => (s === 'exited' ? s : retryable ? 'reconnecting' : 'closed'));
        if (retryable) {
          resetServerCheck();
          again();
        }
      };
    };

    const input = term.onData((data) => {
      // Never replay keystrokes (section 7): typed while disconnected, they are dropped, and the pane says so.
      if (!live || ws?.readyState !== WebSocket.OPEN) return setDropped(true);
      for (const chunk of chunkInput(data)) send({ type: 'input', data: chunk });
    });
    // Back online, or the tab is shown again: try now rather than wait out the backoff.
    const soon = () => {
      if (!live && retry !== undefined && !disposed) {
        attempts = 0;
        clearTimeout(retry);
        setRetryAt(undefined);
        retry = setTimeout(() => void connect(), 0);
      }
    };
    retryNow.current = () => retryConnectionsNow();
    window.addEventListener(RETRY_NOW, soon);
    window.addEventListener('online', soon);
    document.addEventListener('visibilitychange', soon);
    const observer = new ResizeObserver(() => sendSize());
    observer.observe(element);
    // Measure again when the font has loaded (a fallback font's cells are a different width) and when the window
    // changes size: the element's own size may not change, but what fits in it does.
    void document.fonts?.ready.then(() => !disposed && sendSize());
    const onWindowResize = () => sendSize();
    window.addEventListener('resize', onWindowResize);
    void connect();
    term.focus();

    return () => {
      disposed = true;
      clearTimeout(retry);
      observer.disconnect();
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener(RETRY_NOW, soon);
      window.removeEventListener('online', soon);
      document.removeEventListener('visibilitychange', soon);
      input.dispose();
      for (const hook of hooks) hook.dispose();
      ws?.close();
      term.dispose();
    };
  }, [sessionId]);

  return (
    <div className="terminal-pane">
      <div className="terminal-status" role="status">
        <span className="terminal-hint">F6 leaves the terminal</span>
        {status === 'live' && 'Connected'}
        {status === 'connecting' && 'Connecting…'}
        {status === 'reconnecting' && 'Reconnecting…'}
        {status === 'closed' && 'Disconnected'}
        {status === 'signed-out' && 'Signed out'}
        {/* Why it ended, when Hangar knows better than the signal (a stop at the spend cap ends with SIGHUP). */}
        {status === 'exited' && (endedReason !== undefined ? `Exited: ${endedReason}` : `Exited (${exit ?? ''})`)}
      </div>
      {trimmed && (
        <div className="terminal-trimmed" role="note">
          <span>Earlier output is no longer available: this shows the most recent output Hangar keeps.</span>
          <button type="button" onClick={() => setTrimmed(false)}>
            Dismiss
          </button>
        </div>
      )}
      <div className="terminal-frame">
        <div className="terminal" ref={host} data-testid="terminal" />
        {status === 'reconnecting' && (
          <div className="terminal-overlay" role="alert">
            <span>
              {retryAt !== undefined && retryAt - Date.now() >= 1000 ? `Reconnecting in ${Math.ceil((retryAt - Date.now()) / 1000)}s…` : 'Reconnecting…'} Agents keep running. What you type now is not sent.
            </span>
            <button type="button" onClick={() => retryNow.current()}>
              Retry now
            </button>
            {dropped && <span className="note warn"> Some keystrokes were not sent; type them again once connected.</span>}
          </div>
        )}
      </div>
      {size !== undefined && size.cols > 0 && (
        <div className="terminal-footer" data-testid="terminal-footer">
          {!size.readOnly && status === 'live' && (size.mine ? (
            <span>
              <strong>Typing on</strong> here · the agent's terminal follows this window's size
            </span>
          ) : (
            <span>
              <strong>Typing on</strong> in another window · shown at its size; type here to take over
            </span>
          ))}
          <span className="terminal-size" aria-label={`${size.cols} columns by ${size.rows} rows`}>{size.cols}×{size.rows}</span>
        </div>
      )}
    </div>
  );
}
