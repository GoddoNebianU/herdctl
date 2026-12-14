/**
 * Deterministic event stream reads.
 *
 * Cursor contract:
 * - `after` is EXCLUSIVE. The next read starts at the first offset > after.
 * - `through` is INCLUSIVE. It defaults to the current head and is clamped to
 *   it, so asking past the head returns what exists instead of failing.
 * - A page's `cursor` is the offset of its last delivered event, or `after`
 *   when the page is empty. Feeding that cursor back as `after` resumes with
 *   no gap and no duplicate; the log is append-only, so this is stable.
 */
import type { TaskEvent, TaskEventType } from "../../core/src/index";
import { canonicalJson } from "../../core/src/index";
import { sha256 } from "./hash";
import type { EventStore, StoredEvent } from "./store";

export interface StreamFilter {
  project?: string;
  taskId?: string;
  types?: readonly TaskEventType[];
}

export interface ReplayRangeOptions extends StreamFilter {
  /** Exclusive lower bound. Default 0 (include the first event). */
  after?: number;
  /** Inclusive upper bound. Default and maximum: the current head. */
  through?: number;
  limit?: number;
}

export interface ReplayPage {
  events: StoredEvent[];
  /** Offset of the last delivered event, or `after` for an empty page. */
  cursor: number;
  /** Log head observed for this read. */
  head: number;
  /** True when `limit` cut the result; resume from `cursor`. */
  hasMore: boolean;
}

export function replayRange(store: EventStore, options: ReplayRangeOptions = {}): ReplayPage {
  const after = options.after ?? 0;
  const head = store.headOffset();
  const through = Math.min(options.through ?? head, head);
  if (through < after) {
    return { events: [], cursor: after, head, hasMore: false };
  }

  const probe = options.limit === undefined ? undefined : options.limit + 1;
  const rows = store.readStoredEvents({
    afterOffset: after,
    throughOffset: through,
    ...(probe === undefined ? {} : { limit: probe }),
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    ...(options.types === undefined ? {} : { types: options.types }),
  });

  let events = rows;
  let hasMore = false;
  if (options.limit !== undefined && rows.length > options.limit) {
    events = rows.slice(0, options.limit);
    hasMore = true;
  }
  const last = events[events.length - 1];
  const cursor = last === undefined ? after : last.offset;
  return { events, cursor, head, hasMore };
}

export interface EventStreamExport {
  /** One canonical JSON object per line: `{offset,event}`. */
  text: string;
  count: number;
  headOffset: number;
  headHash: string;
  sha256: string;
}

/** Byte-identical for the same events, independent of storage details. */
export function exportEventStream(
  store: EventStore,
  options: StreamFilter = {},
): EventStreamExport {
  const events = store.readStoredEvents(options);
  const lines = events.map((stored) =>
    canonicalJson({ offset: stored.offset, event: stored.event }),
  );
  const text = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  const head = store.head();
  return {
    text,
    count: events.length,
    headOffset: head.offset,
    headHash: head.hash,
    sha256: sha256(text),
  };
}

export interface EventSubscriptionOptions extends StreamFilter {
  /** Exclusive cursor. Default 0. */
  after?: number;
  /** Poll interval in milliseconds. 0 or omitted disables the timer. */
  pollMs?: number;
  /** Page size per poll; default 500. */
  pageSize?: number;
  onEvent(event: TaskEvent, offset: number): void;
}

/**
 * Polling subscription over an append-only store. SQLite has no change
 * notification in-process, so the cursor is the contract: every event after
 * the cursor is delivered exactly once, in offset order, before the cursor
 * advances. A callback failure stops the subscription and is retained in
 * `error`; the cursor stays before the failed event, so a new subscription
 * can retry it.
 */
export class EventSubscription {
  private cursorValue: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private failure: Error | null = null;
  private stopped = false;

  constructor(
    private readonly store: EventStore,
    private readonly options: EventSubscriptionOptions,
  ) {
    this.cursorValue = options.after ?? 0;
    const pollMs = options.pollMs ?? 0;
    if (pollMs > 0) {
      const timer = setInterval(() => {
        try {
          this.poll();
        } catch {
          // poll records the failure and closes; the timer only exists to
          // keep the process alive until the caller decides what to do.
        }
      }, pollMs);
      timer.unref?.();
      this.timer = timer;
    }
  }

  get cursor(): number {
    return this.cursorValue;
  }

  get error(): Error | null {
    return this.failure;
  }

  get closed(): boolean {
    return this.stopped;
  }

  /** Deliver every event currently after the cursor. Returns the count. */
  poll(): number {
    if (this.stopped) return 0;
    const pageSize = Math.max(1, this.options.pageSize ?? 500);
    let delivered = 0;
    for (;;) {
      const page = replayRange(this.store, {
        after: this.cursorValue,
        limit: pageSize,
        ...(this.options.project === undefined ? {} : { project: this.options.project }),
        ...(this.options.taskId === undefined ? {} : { taskId: this.options.taskId }),
        ...(this.options.types === undefined ? {} : { types: this.options.types }),
      });
      if (page.events.length === 0) return delivered;
      for (const stored of page.events) {
        try {
          this.options.onEvent(stored.event, stored.offset);
        } catch (error) {
          this.failure = error instanceof Error ? error : new Error(String(error));
          this.close();
          throw error;
        }
        this.cursorValue = stored.offset;
        delivered += 1;
      }
      if (!page.hasMore) return delivered;
    }
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

export function subscribeEvents(
  store: EventStore,
  options: EventSubscriptionOptions,
): EventSubscription {
  return new EventSubscription(store, options);
}
