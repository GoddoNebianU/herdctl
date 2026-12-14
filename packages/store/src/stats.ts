/**
 * Deterministic store statistics. No wall clock is read: the append rate is
 * derived from the event timestamps, so the same store always reports the same
 * numbers.
 */
import type {
  EventSpan,
  EventStore,
  EventTypeCountRow,
  ProjectEventCountRow,
  TaskEventCountRow,
} from "./store";
import { replayVerify, type ReplayDivergence } from "./verify";

export interface AppendRate {
  events: number;
  firstTs: string | null;
  lastTs: string | null;
  spanMs: number;
  /** `(events - 1) / spanSeconds`; null for 0 or 1 events, or a bad span. */
  eventsPerSecond: number | null;
  eventsPerMinute: number | null;
}

export interface ProjectionStatus {
  ok: boolean;
  firstDivergence: ReplayDivergence | null;
}

export interface StoreStatsReport {
  schemaVersion: number;
  events: number;
  tasks: number;
  bytes: number;
  headOffset: number;
  headHash: string;
  span: EventSpan;
  appendRate: AppendRate;
  projection: ProjectionStatus;
  byType: EventTypeCountRow[];
  byProject: ProjectEventCountRow[];
  byTask: TaskEventCountRow[];
}

function appendRate(span: EventSpan): AppendRate {
  const base = {
    events: span.events,
    firstTs: span.firstTs,
    lastTs: span.lastTs,
    spanMs: 0,
    eventsPerSecond: null,
    eventsPerMinute: null,
  };
  if (span.events < 2 || span.firstTs === null || span.lastTs === null) return base;
  const first = Date.parse(span.firstTs);
  const last = Date.parse(span.lastTs);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return base;
  const spanMs = last - first;
  const perSecond = (span.events - 1) / (spanMs / 1000);
  return {
    ...base,
    spanMs,
    eventsPerSecond: perSecond,
    eventsPerMinute: perSecond * 60,
  };
}

export function collectStoreStats(store: EventStore): StoreStatsReport {
  const base = store.stats();
  const span = store.eventSpan();
  const replay = replayVerify(store);
  return {
    schemaVersion: base.schemaVersion,
    events: base.events,
    tasks: base.tasks,
    bytes: base.bytes,
    headOffset: base.headOffset,
    headHash: base.headHash,
    span,
    appendRate: appendRate(span),
    projection: {
      ok: replay.ok,
      firstDivergence: replay.firstDivergence,
    },
    byType: store.eventTypeCounts(),
    byProject: store.projectEventCounts(),
    byTask: store.taskEventCounts(),
  };
}
