/**
 * The coordinator's event log for SSE `/api/events` (docs/architecture.md, section 5.3): small lifecycle events,
 * numbered per coordinator instance, the last 1,000 kept in memory. A client that reconnects with a
 * `Last-Event-ID` from this instance, still in the buffer, gets what it missed; anything else gets one `reset`
 * and refetches `/api/state`.
 */
import { SSE_EVENT_VERSION, type SseEvent, type SseEventType } from '../protocol/events.ts';

export const EVENT_LOG_SIZE = 1000;

export type EventListener = (event: SseEvent) => void;

export class EventLog {
  readonly instanceId: string;
  readonly #size: number;
  readonly #events: SseEvent[] = [];
  readonly #listeners = new Set<EventListener>();
  #seq = 0;

  constructor(instanceId: string, size: number = EVENT_LOG_SIZE) {
    this.instanceId = instanceId;
    this.#size = size;
  }

  /** The id of the last event (0 before any). */
  get seq(): number {
    return this.#seq;
  }

  publish<T>(type: Exclude<SseEventType, 'reset'>, data: T): SseEvent<T> {
    const event: SseEvent<T> = { v: SSE_EVENT_VERSION, id: ++this.#seq, instanceId: this.instanceId, type, data };
    this.#events.push(event);
    if (this.#events.length > this.#size) this.#events.shift();
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // One broken subscriber doesn't stop the others.
      }
    }
    return event;
  }

  /**
   * The events after `last`, or `reset` when they can't be given: another instance, an id from the future, or one
   * older than the buffer. `undefined` (no Last-Event-ID) means a fresh client: nothing to replay.
   */
  since(last: { instanceId: string; id: number } | undefined): SseEvent[] | 'reset' {
    if (last === undefined) return [];
    if (last.instanceId !== this.instanceId || last.id > this.#seq) return 'reset';
    if (last.id === this.#seq) return [];
    const first = this.#events[0];
    if (first === undefined || last.id < first.id - 1) return 'reset';
    return this.#events.filter((e) => e.id > last.id);
  }

  /** The `reset` event: not numbered, so it doesn't move anyone's position. */
  resetEvent(): SseEvent<{ reason: string }> {
    return { v: SSE_EVENT_VERSION, id: this.#seq, instanceId: this.instanceId, type: 'reset', data: { reason: 'refetch /api/state' } };
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get subscribers(): number {
    return this.#listeners.size;
  }
}
