/**
 * Terminal viewers (docs/architecture.md, section 5.4). The host lets one connection hold one subscription
 * per session, so the coordinator holds that subscription and fans the output out to its viewers.
 *
 * Every viewer remembers the offset it has been sent up to. A new viewer may need older output than the
 * subscription is at, so the hub detaches and attaches again from the earliest offset anyone needs; viewers
 * that already have those bytes skip them by offset. The ring buffer in the host makes this lossless.
 *
 * A viewer that falls far behind (its socket buffer passes VIEWER_BUFFER_LIMIT) is closed with 1013 and comes
 * back with its offset, rather than making the coordinator buffer without bound.
 *
 * Every running session is also watched with no viewer at all: its output goes through the fallback detector
 * (section 6.7), each byte once, at its offset, so a bell or an OSC 9 notification reaches the inbox whether or
 * not anyone has the terminal open.
 */
import type { WebSocket } from 'ws';
import { FallbackDetector, type FallbackSignal } from './fallback.ts';
import type { HostClient } from '../host/client.ts';
import { HOST_LIMITS, type OutputChunk } from '../protocol/host.ts';
import {
  TERMINAL_CLOSE,
  TERMINAL_LIMITS,
  encodeOutputFrame,
  parseTerminalClientFrame,
  type TerminalServerMessage,
} from '../protocol/terminal.ts';
import type { ConnectedHost } from './hosts.ts';
import type { RunningHow, SessionManager } from './sessions.ts';

export const VIEWER_BUFFER_LIMIT = 8 * 1024 * 1024;

interface Viewer {
  ws: WebSocket;
  /** Output up to here has been sent (or skipped as a gap). */
  sent: number;
  /** Until this offset is reached the viewer is in replay; undefined once replay-end has been sent. */
  replayEnd: number | undefined;
  /** While its attach is in flight, chunks wait here. */
  pending: OutputChunk[] | undefined;
  /** The size it last asked for (raised to the usable minimum). */
  size?: { cols: number; rows: number };
  /** It was sent a gap: once its replay ends, the program is asked to repaint (section 7). */
  repaint?: true;
  /** It launched the run (`launched=1`), on its first connection. */
  launched: boolean;
  /** Output from here is live for it (its hello said so): it answers terminal queries there while it owns. */
  liveFrom: number;
}

interface Stream {
  sessionId: string;
  hostId: string;
  client: HostClient;
  viewers: Set<Viewer>;
  cols: number;
  rows: number;
  sizeOwner: Viewer | undefined;
  /** Attaches and detaches run one at a time. */
  chain: Promise<void>;
  attached: boolean;
  /** Where the last attach started, and the modes in force there when it followed a gap. */
  start: { offset: number; preamble: string | undefined };
  /** A repaint nudge is under way (resized by a column, not yet back). */
  repainting: boolean;
  /** Watched for fallback signals: stays attached with no viewers, until the session exits. */
  watched: boolean;
  /** Output up to here has been through the detector; undefined: from wherever the host is when attached. */
  scanned: number | undefined;
  detector: FallbackDetector;
  /** When the last signal was passed on, to bound a program that rings in a loop. */
  lastSignalAt: number;
  /** A signal held back by the interval (the latest one), and the timer that passes it on. */
  heldSignal: FallbackSignal | undefined;
  heldTimer: ReturnType<typeof setTimeout> | undefined;
  /** DA1 (section 5.4): whether the host answers it (what it was last told), and what it may have answered. */
  da1: Da1State;
}

interface Da1State {
  /** Whether the host answers DA1 now (what it was last told); a new session's host starts not answering. */
  host: boolean;
  /** Just after a launch: the launching tab may still attach and answer from offset 0. */
  grace: boolean;
  /**
   * Every DA1 query that ends at or below this offset has been dealt with: answered by the host, or seen live by
   * the tab that owned the terminal then. MAX while the host answers.
   */
  handled: number;
  /** The launching tab, between its hello and taking the size: it answers as owner already (section 5.4). */
  claimant: Viewer | undefined;
  chain: Promise<void>;
}

const ALL = Number.MAX_SAFE_INTEGER;

/** How long a just-launched session waits for its launching tab before the host answers its DA1 queries. */
export const LAUNCH_GRACE_MS = 1500;

/** At most one signal per session this often: a flood of bells or forged notifications costs one item change a second. */
export const SIGNAL_MIN_INTERVAL_MS = 1000;

/** How long the PTY stays one column off before it goes back, during a repaint nudge. */
export const REPAINT_NUDGE_MS = 120;

export interface TerminalHubOptions {
  sessions: SessionManager;
  log: (line: string) => void;
  /** A fallback signal in a running session's output; by default the session manager's inbox gets it. */
  onSignal?: (sessionId: string, signal: FallbackSignal) => void;
  now?: () => number;
}

export class TerminalHub {
  readonly #o: TerminalHubOptions;
  readonly #streams = new Map<string, Stream>();
  readonly #clients = new WeakSet<HostClient>();

  readonly #onSignal: (sessionId: string, signal: FallbackSignal) => void;
  readonly #da1Unsupported = new WeakSet<HostClient>();
  readonly #now: () => number;

  constructor(options: TerminalHubOptions) {
    this.#o = options;
    this.#onSignal = options.onSignal ?? ((id, signal) => options.sessions.fallback(id, signal));
    this.#now = options.now ?? Date.now;
    options.sessions.onRunning((id, how) => void this.watch(id, how));
  }

  /**
   * Keeps session `id` attached while it runs, viewers or not, and runs its output through the fallback detector:
   * from its first byte (a session just spawned) or from where it is now (one adopted after a restart).
   */
  async watch(id: string, how: RunningHow): Promise<void> {
    const target = this.#o.sessions.terminalTarget(id);
    if (target === undefined || !target.running) return;
    this.#listen(target.host);
    const stream = this.#stream(id, target.hostId, target.host.client);
    if (stream.watched) return;
    stream.watched = true;
    stream.scanned = how === 'spawned' ? 0 : undefined;
    if (how === 'spawned') {
      // The tab that launched it answers its startup queries, DA1 included, in order (5.4); if none comes, the host.
      stream.da1.grace = true;
      setTimeout(() => {
        stream.da1.grace = false;
        if (stream.sizeOwner === undefined) this.#da1Host(stream);
      }, LAUNCH_GRACE_MS).unref();
    } else if (stream.sizeOwner === undefined) {
      // Adopted: from now on, as what it sent before was a past coordinator's to answer; but if that coordinator
      // stopped during the launch grace with no tab, nobody answered the startup queries, so the host does now.
      stream.da1.handled = how === 'adopted-startup-pending' ? 0 : ALL;
      this.#da1Host(stream);
    }
    await this.#reattach(stream, undefined);
  }

  /*
   * DA1 (section 5.4) is answered by the tab that owns the terminal, in order with its other replies, and by the
   * host while no tab does. `da1.handled` says which queries have been dealt with, so each is answered once, by
   * whoever saw it first. The switches go to the host one at a time; a host that predates them refuses the
   * first, and is left alone (its tabs answer DA1 as owner, as before).
   */

  /**
   * No tab owns the terminal: the host answers from now on, and first the queries nobody dealt with. The state
   * changes at once, not when the host replies, so a tab whose hello is sent meanwhile counts them as dealt with.
   */
  #da1Host(stream: Stream): void {
    const da1 = stream.da1;
    if (da1.host || da1.grace || stream.sizeOwner !== undefined || da1.claimant !== undefined || this.#da1Unsupported.has(stream.client)) return;
    const from = da1.handled;
    da1.host = true;
    da1.handled = ALL;
    this.#o.sessions.startupQueriesHandled(stream.sessionId);
    this.#da1Request(stream, async () => (await stream.client.da1(stream.hostId, true, from, ALL)) !== undefined);
  }

  /** `viewer` owns the terminal now: it answers from its `liveFrom`; the host answers what lies between. */
  #da1Tab(stream: Stream, viewer: Viewer): void {
    const da1 = stream.da1;
    const from = viewer.liveFrom;
    if (this.#da1Unsupported.has(stream.client) || from === ALL) return;
    // From here every query is dealt with: the tab's live ones by it, any before its live output by the host.
    this.#o.sessions.startupQueriesHandled(stream.sessionId);
    if (da1.host) {
      // The tab answers what it sees live; until the host has the switch, it answers too (the handover window).
      da1.host = false;
      da1.handled = from;
      this.#da1Request(stream, async () => (await stream.client.da1(stream.hostId, false, ALL, ALL)) !== undefined);
    } else if (from > da1.handled) {
      // Output nobody saw live (no tab owned it, and the host waited for the launching tab): the host answers it.
      const lo = da1.handled;
      da1.handled = from;
      this.#da1Request(stream, async () => (await stream.client.da1(stream.hostId, false, lo, from)) !== undefined);
    }
  }

  /** The state changed already; this tells the host, one request at a time. False: a host from before this. */
  #da1Request(stream: Stream, send: () => Promise<boolean>): void {
    stream.da1.chain = stream.da1.chain.then(async () => {
      if (this.#da1Unsupported.has(stream.client) || this.#streams.get(stream.hostId) !== stream) return;
      try {
        if (!(await send())) this.#da1Unsupported.add(stream.client);
      } catch {
        // The session ended, or the host went away: a new stream starts afresh.
      }
    });
  }

  get viewerCount(): number {
    let n = 0;
    for (const s of this.#streams.values()) n += s.viewers.size;
    return n;
  }

  /** An authenticated socket for session `id`, wanting output from `offset` (null: from the start). */
  async open(id: string, ws: WebSocket, offset: number | null, launched = false): Promise<void> {
    const target = this.#o.sessions.terminalTarget(id);
    if (target === undefined) return ws.close(TERMINAL_CLOSE.unknownSession, 'unknown session');
    if (!target.running) return this.#ended(id, ws, offset, target.exit);
    this.#listen(target.host);
    const stream = this.#stream(id, target.hostId, target.host.client);
    const viewer: Viewer = { ws, sent: offset ?? 0, replayEnd: undefined, pending: [], launched, liveFrom: ALL };
    stream.viewers.add(viewer);
    ws.on('message', (data, isBinary) => this.#onMessage(stream, viewer, data, isBinary));
    ws.on('close', () => this.#leave(stream, viewer));
    ws.on('error', () => ws.terminate());
    await this.#reattach(stream, viewer);
  }

  /**
   * An ended session: its kept last output (section 7), read-only, then the exit. A viewer that already has some
   * of it (a reconnect) gets only the rest; one that has less gets a gap and the output from its start.
   */
  #ended(id: string, ws: WebSocket, offset: number | null, exit: { code: number | null; signal: string | null }): void {
    const last = this.#o.sessions.lastOutput(id);
    const end = last?.endOffset ?? offset ?? 0;
    send(ws, { type: 'hello', offset: end, cols: 0, rows: 0, readOnly: true, sizeOwner: false });
    if (last !== undefined) {
      let from = offset ?? 0;
      if (from > last.endOffset) from = last.startOffset; // from another run: start over
      if (from < last.startOffset) {
        send(ws, { type: 'gap', from, to: last.startOffset, ...(last.preamble !== undefined && { preamble: last.preamble }) });
        from = last.startOffset;
      }
      send(ws, { type: 'replay-start', from });
      for (let at = from - last.startOffset; at < last.data.length; at += HOST_LIMITS.maxOutputChunkBytes) {
        const piece = last.data.subarray(at, at + HOST_LIMITS.maxOutputChunkBytes);
        ws.send(encodeOutputFrame(last.startOffset + at, piece), { binary: true });
      }
      send(ws, { type: 'replay-end', offset: last.endOffset });
    }
    send(ws, { type: 'exit', code: exit.code, signal: exit.signal });
    ws.close(1000, 'the session is not running');
  }

  #stream(sessionId: string, hostId: string, client: HostClient): Stream {
    let stream = this.#streams.get(hostId);
    if (stream === undefined || stream.client !== client) {
      stream = {
        sessionId, hostId, client, viewers: new Set(), cols: 0, rows: 0, sizeOwner: undefined, chain: Promise.resolve(), attached: false,
        start: { offset: 0, preamble: undefined }, repainting: false, watched: false, scanned: undefined, detector: new FallbackDetector(),
        lastSignalAt: Number.NEGATIVE_INFINITY, heldSignal: undefined, heldTimer: undefined,
        da1: { host: false, grace: false, handled: 0, claimant: undefined, chain: Promise.resolve() },
      };
      this.#streams.set(hostId, stream);
    }
    return stream;
  }

  #listen(host: ConnectedHost): void {
    const client = host.client;
    if (this.#clients.has(client)) return;
    this.#clients.add(client);
    client.on('data', (chunk: OutputChunk) => {
      const stream = this.#streams.get(chunk.hostId);
      if (stream?.client !== client) return;
      for (const viewer of stream.viewers) this.#deliver(stream, viewer, chunk);
      if (stream.watched) this.#scan(stream, chunk);
    });
    client.on('exit', ({ hostId, exitCode, signal }: { hostId: string; exitCode: number; signal?: number }) => {
      const stream = this.#streams.get(hostId);
      if (stream?.client !== client) return;
      this.#streams.delete(hostId);
      const record = this.#o.sessions.record(stream.sessionId);
      for (const viewer of stream.viewers) {
        send(viewer.ws, { type: 'exit', code: exitCode, signal: record?.exit?.signal ?? (signal !== undefined && signal !== 0 ? String(signal) : null) });
        viewer.ws.close(1000, 'the session exited');
      }
    });
    client.on('dropped', ({ hostId }: { hostId: string }) => {
      // The host dropped our subscription because we fell behind: attach again from what viewers still need.
      const stream = this.#streams.get(hostId);
      if (stream?.client !== client) return;
      stream.attached = false;
      void this.#reattach(stream, undefined);
    });
    client.once('close', () => {
      for (const [hostId, stream] of this.#streams) {
        if (stream.client !== client) continue;
        this.#streams.delete(hostId);
        for (const viewer of stream.viewers) viewer.ws.close(TERMINAL_CLOSE.restart, 'the session host connection closed');
      }
    });
  }

  /** (Re)attaches the stream from the earliest offset its viewers need; `fresh` is a viewer being added. */
  #reattach(stream: Stream, fresh: Viewer | undefined): Promise<void> {
    stream.chain = stream.chain.then(async () => {
      if ((!stream.viewers.size && !stream.watched) || this.#streams.get(stream.hostId) !== stream) return;
      try {
        if (stream.attached) await stream.client.detach(stream.hostId).catch(() => {});
        stream.attached = false;
        const info = (await stream.client.list()).find((s) => s.hostId === stream.hostId);
        if (info !== undefined && stream.cols === 0) [stream.cols, stream.rows] = [info.cols, info.rows];
        // A viewer ahead of the stream (an offset it can't have got from this run) is replayed from the start.
        if (info !== undefined) for (const v of stream.viewers) if (v.pending !== undefined && v.sent > info.endOffset) v.sent = 0;
        // Watched from where the host is now: the end of what it has (an adopted session's old output was seen).
        if (stream.watched && stream.scanned === undefined) stream.scanned = info?.endOffset ?? 0;
        const from = Math.min(...[...stream.viewers].map((v) => v.sent), stream.watched ? (stream.scanned ?? 0) : Number.POSITIVE_INFINITY);
        const result = await stream.client.attach(stream.hostId, from);
        stream.attached = true;
        stream.start = { offset: result.startOffset, preamble: result.gap ? result.preamble : undefined };
        if (fresh !== undefined && stream.viewers.has(fresh)) this.#started(stream, fresh, result.startOffset, result.endOffset);
      } catch (error) {
        this.#o.log(`terminal: could not attach to session ${stream.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        // Not watched until the session is announced again (a reconnect adopts it): nothing is attached now.
        stream.watched = false;
        for (const viewer of stream.viewers) viewer.ws.close(TERMINAL_CLOSE.restart, 'could not attach to the session');
      }
    });
    return stream.chain;
  }

  /** The new viewer's attach answered: hello, then the gap if any, replay-start, and what arrived meanwhile. */
  #started(stream: Stream, viewer: Viewer, startOffset: number, endOffset: number): void {
    const pending = viewer.pending ?? [];
    viewer.pending = undefined;
    // Live from here: what the host had is replay, except for the launching tab, live from what nobody has dealt with.
    // (A host from before 5.4's DA1 rule never answers: there the launching tab answers all, as it did then.)
    // The launching tab claims the run only while no tab has the size: one that typed first owns it, answers what
    // came after, and the late launching tab is a viewer like any other (one owner, so one answer per query).
    const unanswered = this.#da1Unsupported.has(stream.client) ? 0 : stream.da1.handled;
    const claims = viewer.launched && stream.sizeOwner === undefined;
    viewer.liveFrom = claims ? Math.min(unanswered, endOffset) : endOffset;
    if (claims) {
      stream.da1.claimant = viewer;
      if (viewer.liveFrom === 0) this.#o.sessions.startupQueriesHandled(stream.sessionId);
    }
    viewer.launched = false;
    // `sizeOwner` says who answers: the owner, or the claimant until a tab takes the size. The tab trusts only this.
    const owns = stream.sizeOwner === viewer || stream.da1.claimant === viewer;
    send(viewer.ws, { type: 'hello', offset: endOffset, cols: stream.cols, rows: stream.rows, readOnly: false, sizeOwner: owns, liveFrom: viewer.liveFrom });
    // Still ahead (output can't shrink, so only if the list above failed): start again from what the ring holds.
    if (viewer.sent > endOffset) viewer.sent = startOffset;
    if (startOffset > viewer.sent) this.#gap(stream, viewer, startOffset);
    send(viewer.ws, { type: 'replay-start', from: viewer.sent });
    viewer.replayEnd = endOffset;
    this.#endReplayIfDone(stream, viewer);
    for (const chunk of pending) this.#deliver(stream, viewer, chunk);
  }

  /** Output before `to` is gone for this viewer: it resets, takes the modes at `to`, and gets a repaint after. */
  /** Runs the part of `chunk` the detector hasn't seen through it, and passes on what it finds. */
  #scan(stream: Stream, chunk: OutputChunk): void {
    const scanned = stream.scanned ?? chunk.offset;
    const end = chunk.offset + chunk.data.length;
    if (end <= scanned) return; // replayed for a viewer: already seen
    let from = scanned;
    if (chunk.offset > scanned) {
      // Output the host no longer had (it was evicted while we were behind): whatever sequence was open is lost.
      stream.detector.reset();
      from = chunk.offset;
    }
    stream.scanned = end;
    const signal = stream.detector.feed(chunk.data.subarray(from - chunk.offset));
    if (signal !== undefined) this.#signal(stream, signal);
  }

  /**
   * Passes a signal on, at most one per SIGNAL_MIN_INTERVAL_MS per session: one that comes sooner is held, the
   * latest replacing an earlier one (a notification's text over a bell), and passed on when the interval ends.
   */
  #signal(stream: Stream, signal: FallbackSignal): void {
    const now = this.#now();
    const wait = stream.lastSignalAt + SIGNAL_MIN_INTERVAL_MS - now;
    if (wait > 0) {
      if (signal.kind === 'notify' || stream.heldSignal === undefined) stream.heldSignal = signal;
      stream.heldTimer ??= setTimeout(() => {
        stream.heldTimer = undefined;
        const held = stream.heldSignal;
        stream.heldSignal = undefined;
        if (held !== undefined && this.#streams.get(stream.hostId) === stream) this.#signal(stream, held);
      }, wait).unref();
      return;
    }
    stream.lastSignalAt = now;
    try {
      this.#onSignal(stream.sessionId, signal);
    } catch (error) {
      this.#o.log(`terminal: a fallback signal for session ${stream.sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #gap(stream: Stream, viewer: Viewer, to: number): void {
    const preamble = stream.start.offset === to ? stream.start.preamble : undefined;
    send(viewer.ws, { type: 'gap', from: viewer.sent, to, ...(preamble !== undefined && { preamble }) });
    viewer.sent = to;
    viewer.repaint = true;
  }

  #endReplayIfDone(stream: Stream, viewer: Viewer): void {
    if (viewer.replayEnd !== undefined && viewer.sent >= viewer.replayEnd) {
      send(viewer.ws, { type: 'replay-end', offset: viewer.replayEnd });
      viewer.replayEnd = undefined;
    }
    if (viewer.replayEnd === undefined && viewer.repaint === true) {
      delete viewer.repaint;
      this.#repaint(stream);
    }
  }

  /**
   * Asks the program to redraw (section 7, docs/spikes/replay.md): resize the PTY by one column and back, which
   * full-screen and inline programs answer with a full redraw. Every viewer sees the redraw; the size returns to
   * the owner's after REPAINT_NUDGE_MS.
   */
  #repaint(stream: Stream): void {
    if (stream.repainting || stream.cols === 0 || stream.rows === 0) return;
    stream.repainting = true;
    const nudged = stream.cols > TERMINAL_LIMITS.usableCols ? stream.cols - 1 : stream.cols + 1;
    stream.client.resize(stream.hostId, nudged, stream.rows).catch(() => {});
    setTimeout(() => {
      stream.repainting = false;
      if (this.#streams.get(stream.hostId) !== stream) return;
      stream.client.resize(stream.hostId, stream.cols, stream.rows).catch(() => {});
    }, REPAINT_NUDGE_MS).unref();
  }

  #deliver(stream: Stream, viewer: Viewer, chunk: OutputChunk): void {
    if (viewer.pending !== undefined) {
      viewer.pending.push(chunk);
      return;
    }
    const end = chunk.offset + chunk.data.length;
    if (end <= viewer.sent) return; // already sent (a re-attach for another viewer replays it)
    if (chunk.offset > viewer.sent) this.#gap(stream, viewer, chunk.offset);
    let data = chunk.data.subarray(viewer.sent - chunk.offset);
    if (viewer.replayEnd !== undefined && viewer.sent < viewer.replayEnd && end > viewer.replayEnd) {
      const cut = viewer.replayEnd - viewer.sent;
      this.#sendOutput(stream, viewer, data.subarray(0, cut));
      data = data.subarray(cut);
    }
    this.#endReplayIfDone(stream, viewer);
    this.#sendOutput(stream, viewer, data);
    this.#endReplayIfDone(stream, viewer);
  }

  #sendOutput(stream: Stream, viewer: Viewer, data: Uint8Array): void {
    if (data.length === 0) return;
    if (viewer.ws.bufferedAmount > VIEWER_BUFFER_LIMIT) {
      this.#leave(stream, viewer);
      viewer.ws.close(TERMINAL_CLOSE.tryAgain, 'this viewer fell behind; reconnect with your offset');
      return;
    }
    viewer.ws.send(encodeOutputFrame(viewer.sent, data), { binary: true });
    viewer.sent += data.length;
  }

  #onMessage(stream: Stream, viewer: Viewer, data: unknown, isBinary: boolean): void {
    if (isBinary) return viewer.ws.close(TERMINAL_CLOSE.policy, 'binary frames are not accepted');
    const parsed = parseTerminalClientFrame(String(data));
    if (!parsed.ok) return viewer.ws.close(TERMINAL_CLOSE.policy, `invalid frame (${parsed.reason})`);
    const frame = parsed.frame;
    if (frame.type === 'input') {
      this.#takeSize(stream, viewer);
      stream.client.write(stream.hostId, frame.data).catch(() => {});
      return;
    }
    // Only the size owner resizes the PTY. Opening or watching a session never takes the size from another tab
    // (the agent's terminal isn't resized just because someone looked); typing does. A resize takes it only
    // when no tab has it. A viewer smaller than usable asks for the usable minimum (it scrolls), so a phone can't
    // squeeze the agent to 2 columns.
    viewer.size = { cols: Math.max(frame.cols, TERMINAL_LIMITS.usableCols), rows: Math.max(frame.rows, TERMINAL_LIMITS.usableRows) };
    if (stream.sizeOwner === undefined) this.#takeSize(stream, viewer);
    else if (stream.sizeOwner === viewer) this.#applySize(stream, viewer);
  }

  /** Resizes the PTY to the owner's size, if it has one and it differs. */
  #applySize(stream: Stream, owner: Viewer): void {
    if (owner.size === undefined || (owner.size.cols === stream.cols && owner.size.rows === stream.rows)) return this.#broadcastSize(stream);
    stream.cols = owner.size.cols;
    stream.rows = owner.size.rows;
    stream.client.resize(stream.hostId, stream.cols, stream.rows).catch(() => {});
    this.#broadcastSize(stream);
  }

  #takeSize(stream: Stream, viewer: Viewer): void {
    if (stream.sizeOwner === viewer) return;
    const before = stream.sizeOwner ?? stream.da1.claimant;
    stream.da1.claimant = undefined;
    if (before !== undefined && before !== viewer) this.#ownerLeft(stream, before);
    stream.sizeOwner = viewer;
    this.#da1Tab(stream, viewer);
    this.#applySize(stream, viewer);
  }

  #broadcastSize(stream: Stream): void {
    for (const v of stream.viewers) if (v.pending === undefined) send(v.ws, { type: 'size', cols: stream.cols, rows: stream.rows, sizeOwner: stream.sizeOwner === v });
  }

  /** The owner's tab dealt with the queries it was sent live: the next one to answer starts after them. */
  #ownerLeft(stream: Stream, viewer: Viewer): void {
    const da1 = stream.da1;
    if (viewer.liveFrom === ALL || da1.host) return; // never live (it answered nothing), or the host answers
    da1.handled = Math.max(da1.handled, viewer.sent);
  }

  #leave(stream: Stream, viewer: Viewer): void {
    if (!stream.viewers.delete(viewer)) return;
    if (stream.da1.claimant === viewer) {
      stream.da1.claimant = undefined;
      this.#ownerLeft(stream, viewer);
      this.#da1Host(stream);
    }
    if (stream.sizeOwner === viewer) {
      // The size goes to the viewer that joined last (the one most likely in front of someone), and the PTY follows.
      this.#ownerLeft(stream, viewer);
      stream.sizeOwner = undefined;
      const next = [...stream.viewers].reverse().find((v) => v.size !== undefined && v.pending === undefined);
      if (next !== undefined) this.#takeSize(stream, next);
      else this.#da1Host(stream);
    }
    if (stream.viewers.size > 0 || stream.watched) return;
    // The stream stays (until the session exits) so the next viewer's attach queues behind this detach.
    stream.chain = stream.chain.then(async () => {
      if (stream.viewers.size > 0 || stream.watched || !stream.attached) return;
      await stream.client.detach(stream.hostId).catch(() => {});
      stream.attached = false;
    });
  }

  /** Closes every viewer (coordinator shutdown). */
  closeAll(): void {
    for (const stream of this.#streams.values()) for (const viewer of stream.viewers) viewer.ws.close(TERMINAL_CLOSE.restart, 'the coordinator is stopping');
    this.#streams.clear();
  }
}

function send(ws: WebSocket, message: TerminalServerMessage): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}
