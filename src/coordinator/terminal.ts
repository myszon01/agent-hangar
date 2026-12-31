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
 */
import type { WebSocket } from 'ws';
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
import type { SessionManager } from './sessions.ts';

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
}

/** How long the PTY stays one column off before it goes back, during a repaint nudge. */
export const REPAINT_NUDGE_MS = 120;

export interface TerminalHubOptions {
  sessions: SessionManager;
  log: (line: string) => void;
}

export class TerminalHub {
  readonly #o: TerminalHubOptions;
  readonly #streams = new Map<string, Stream>();
  readonly #clients = new WeakSet<HostClient>();

  constructor(options: TerminalHubOptions) {
    this.#o = options;
  }

  get viewerCount(): number {
    let n = 0;
    for (const s of this.#streams.values()) n += s.viewers.size;
    return n;
  }

  /** An authenticated socket for session `id`, wanting output from `offset` (null: from the start). */
  async open(id: string, ws: WebSocket, offset: number | null): Promise<void> {
    const target = this.#o.sessions.terminalTarget(id);
    if (target === undefined) return ws.close(TERMINAL_CLOSE.unknownSession, 'unknown session');
    if (!target.running) return this.#ended(id, ws, offset, target.exit);
    this.#listen(target.host);
    const stream = this.#stream(id, target.hostId, target.host.client);
    const viewer: Viewer = { ws, sent: offset ?? 0, replayEnd: undefined, pending: [] };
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
      stream = { sessionId, hostId, client, viewers: new Set(), cols: 0, rows: 0, sizeOwner: undefined, chain: Promise.resolve(), attached: false, start: { offset: 0, preamble: undefined }, repainting: false };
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
      if (stream?.client === client) for (const viewer of stream.viewers) this.#deliver(stream, viewer, chunk);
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
      if (!stream.viewers.size || this.#streams.get(stream.hostId) !== stream) return;
      try {
        if (stream.attached) await stream.client.detach(stream.hostId).catch(() => {});
        stream.attached = false;
        const info = (await stream.client.list()).find((s) => s.hostId === stream.hostId);
        if (info !== undefined && stream.cols === 0) [stream.cols, stream.rows] = [info.cols, info.rows];
        // A viewer ahead of the stream (an offset it can't have got from this run) is replayed from the start.
        if (info !== undefined) for (const v of stream.viewers) if (v.pending !== undefined && v.sent > info.endOffset) v.sent = 0;
        const from = Math.min(...[...stream.viewers].map((v) => v.sent));
        const result = await stream.client.attach(stream.hostId, from);
        stream.attached = true;
        stream.start = { offset: result.startOffset, preamble: result.gap ? result.preamble : undefined };
        if (fresh !== undefined && stream.viewers.has(fresh)) this.#started(stream, fresh, result.startOffset, result.endOffset);
      } catch (error) {
        this.#o.log(`terminal: could not attach to session ${stream.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        for (const viewer of stream.viewers) viewer.ws.close(TERMINAL_CLOSE.restart, 'could not attach to the session');
      }
    });
    return stream.chain;
  }

  /** The new viewer's attach answered: hello, then the gap if any, replay-start, and what arrived meanwhile. */
  #started(stream: Stream, viewer: Viewer, startOffset: number, endOffset: number): void {
    const pending = viewer.pending ?? [];
    viewer.pending = undefined;
    send(viewer.ws, { type: 'hello', offset: endOffset, cols: stream.cols, rows: stream.rows, readOnly: false, sizeOwner: stream.sizeOwner === viewer });
    // Still ahead (output can't shrink, so only if the list above failed): start again from what the ring holds.
    if (viewer.sent > endOffset) viewer.sent = startOffset;
    if (startOffset > viewer.sent) this.#gap(stream, viewer, startOffset);
    send(viewer.ws, { type: 'replay-start', from: viewer.sent });
    viewer.replayEnd = endOffset;
    this.#endReplayIfDone(stream, viewer);
    for (const chunk of pending) this.#deliver(stream, viewer, chunk);
  }

  /** Output before `to` is gone for this viewer: it resets, takes the modes at `to`, and gets a repaint after. */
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
    // Only the size owner resizes the PTY. A viewer's first resize takes the size (the viewer just opened is the
    // one in front of someone), as does typing; later resizes count only from the owner. A viewer smaller than
    // usable asks for the usable minimum (it scrolls), so a phone can't squeeze the agent to 2 columns.
    const first = viewer.size === undefined;
    viewer.size = { cols: Math.max(frame.cols, TERMINAL_LIMITS.usableCols), rows: Math.max(frame.rows, TERMINAL_LIMITS.usableRows) };
    if (first || stream.sizeOwner === undefined) this.#takeSize(stream, viewer);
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
    stream.sizeOwner = viewer;
    this.#applySize(stream, viewer);
  }

  #broadcastSize(stream: Stream): void {
    for (const v of stream.viewers) if (v.pending === undefined) send(v.ws, { type: 'size', cols: stream.cols, rows: stream.rows, sizeOwner: stream.sizeOwner === v });
  }

  #leave(stream: Stream, viewer: Viewer): void {
    if (!stream.viewers.delete(viewer)) return;
    if (stream.sizeOwner === viewer) {
      // The size goes to the viewer that joined last (the one most likely in front of someone), and the PTY follows.
      stream.sizeOwner = undefined;
      const next = [...stream.viewers].reverse().find((v) => v.size !== undefined && v.pending === undefined);
      if (next !== undefined) this.#takeSize(stream, next);
    }
    if (stream.viewers.size > 0) return;
    // The stream stays (until the session exits) so the next viewer's attach queues behind this detach.
    stream.chain = stream.chain.then(async () => {
      if (stream.viewers.size > 0 || !stream.attached) return;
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
