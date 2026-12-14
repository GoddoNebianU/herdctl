/**
 * Replay the full event log in memory and compare it with the stored
 * projection. The first point where the two disagree is reported with the
 * event that introduced it: offset, task sequence, type and idempotency key.
 */
import {
  applyTaskEvent,
  canonicalJson,
  decodeEvent,
  isIntegrationEvent,
  type AnyEvent,
  type TaskProjection,
} from "../../core/src/index";
import { projectionToRow, snapshotOf } from "./projection";
import type { EventStore } from "./store";

export type ReplayDivergenceCode =
  | "invalid_event"
  | "projection_mismatch"
  | "projection_missing"
  | "log_missing";

export interface ReplayDivergence {
  code: ReplayDivergenceCode;
  taskId: string;
  /** Event log offset, or null when the stored projection has no event. */
  offset: number | null;
  /** Per-task event sequence the divergence is attributed to. */
  seq: number | null;
  type: string | null;
  idempotencyKey: string | null;
  detail: string;
}

export interface ReplayVerification {
  ok: boolean;
  events: number;
  tasks: number;
  head: { offset: number; hash: string };
  firstDivergence: ReplayDivergence | null;
  divergences: ReplayDivergence[];
}

interface StoredProjection {
  projection: TaskProjection;
  updatedAt: string;
}

interface TaskState {
  projection: TaskProjection | null;
  recorded: boolean;
}

function compareAt(
  projection: TaskProjection,
  updatedAt: string,
  stored: StoredProjection,
): string | null {
  const expected = canonicalJson(snapshotOf(projectionToRow(projection, updatedAt)));
  const actual = canonicalJson(
    snapshotOf(projectionToRow(stored.projection, stored.updatedAt)),
  );
  if (expected === actual) return null;
  return (
    `stored ${stored.projection.state}@v${stored.projection.version} ` +
    `seq=${stored.projection.seq} differs from replay ` +
    `${projection.state}@v${projection.version} seq=${projection.seq}`
  );
}

function recordTaskId(event: AnyEvent | null, record: string | null): string {
  if (event !== null) return event.taskId;
  if (record === null) return "<unreadable>";
  try {
    const parsed: unknown = JSON.parse(record);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "taskId" in parsed &&
      typeof parsed.taskId === "string"
    ) {
      return parsed.taskId;
    }
  } catch {
    // fall through to the placeholder
  }
  return "<unreadable>";
}

function byOffset(a: ReplayDivergence, b: ReplayDivergence): number {
  const left = a.offset ?? Number.MAX_SAFE_INTEGER;
  const right = b.offset ?? Number.MAX_SAFE_INTEGER;
  if (left !== right) return left - right;
  return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
}

export function replayVerify(store: EventStore): ReplayVerification {
  const storedByTask = new Map<string, StoredProjection>();
  for (const entry of store.listProjectionEntries()) {
    storedByTask.set(entry.projection.taskId, {
      projection: entry.projection,
      updatedAt: entry.updatedAt,
    });
  }

  const states = new Map<string, TaskState>();
  const divergences = new Map<string, ReplayDivergence>();
  const rows = store.rawEventRows();

  const addDivergence = (key: string, divergence: ReplayDivergence): void => {
    if (!divergences.has(key)) divergences.set(key, divergence);
  };

  for (const row of rows) {
    let event: AnyEvent | null = null;
    try {
      if (row.record === null) throw new Error("canonical record is missing");
      event = decodeEvent(row.record);
    } catch (error) {
      const taskId = row.taskId.length > 0 ? row.taskId : recordTaskId(null, row.record);
      addDivergence(`offset:${row.offset}`, {
        code: "invalid_event",
        taskId,
        offset: row.offset,
        seq: null,
        type: null,
        idempotencyKey: null,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    // Integration events are audited by the log and doctor, but they do not
    // project onto tasks; an invalid one already failed decode above.
    if (isIntegrationEvent(event)) continue;

    const state = states.get(event.taskId) ?? { projection: null, recorded: false };
    let next: TaskProjection;
    try {
      next = applyTaskEvent(state.projection, event);
    } catch (error) {
      addDivergence(`task:${event.taskId}`, {
        code: "invalid_event",
        taskId: event.taskId,
        offset: row.offset,
        seq: event.seq,
        type: event.type,
        idempotencyKey: event.idempotencyKey,
        detail: error instanceof Error ? error.message : String(error),
      });
      states.set(event.taskId, { ...state, recorded: true });
      continue;
    }
    states.set(event.taskId, { projection: next, recorded: state.recorded });

    const stored = storedByTask.get(event.taskId);
    if (stored === undefined) {
      addDivergence(`task:${event.taskId}`, {
        code: "projection_missing",
        taskId: event.taskId,
        offset: row.offset,
        seq: event.seq,
        type: event.type,
        idempotencyKey: event.idempotencyKey,
        detail: "task has events but no stored projection",
      });
      continue;
    }

    if (event.seq === stored.projection.seq) {
      const mismatch = compareAt(next, event.ts, stored);
      if (mismatch !== null) {
        addDivergence(`task:${event.taskId}`, {
          code: "projection_mismatch",
          taskId: event.taskId,
          offset: row.offset,
          seq: event.seq,
          type: event.type,
          idempotencyKey: event.idempotencyKey,
          detail: mismatch,
        });
      }
      continue;
    }

    if (event.seq > stored.projection.seq) {
      addDivergence(`task:${event.taskId}`, {
        code: "projection_mismatch",
        taskId: event.taskId,
        offset: row.offset,
        seq: event.seq,
        type: event.type,
        idempotencyKey: event.idempotencyKey,
        detail:
          `stored projection stops at seq ${stored.projection.seq}; ` +
          `the log continues at seq ${event.seq}`,
      });
    }
  }

  for (const [taskId, stored] of storedByTask) {
    const state = states.get(taskId);
    if (state === undefined) {
      addDivergence(`task:${taskId}`, {
        code: "log_missing",
        taskId,
        offset: null,
        seq: stored.projection.seq,
        type: null,
        idempotencyKey: null,
        detail: "task has a stored projection but no events",
      });
      continue;
    }
    const final = state.projection;
    if (final !== null && stored.projection.seq > final.seq) {
      const last = rows.length === 0 ? null : (rows[rows.length - 1] as { offset: number });
      addDivergence(`task:${taskId}`, {
        code: "log_missing",
        taskId,
        offset: last?.offset ?? null,
        seq: stored.projection.seq,
        type: null,
        idempotencyKey: null,
        detail:
          `stored projection is at seq ${stored.projection.seq} ` +
          `but the log ends at seq ${final.seq}`,
      });
    }
  }

  const sorted = [...divergences.values()].sort(byOffset);
  return {
    ok: sorted.length === 0,
    events: rows.length,
    tasks: storedByTask.size,
    head: store.head(),
    firstDivergence: sorted[0] ?? null,
    divergences: sorted,
  };
}
