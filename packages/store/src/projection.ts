import type { Database } from "bun:sqlite";
import {
  applyTaskEvent,
  canonicalJson,
  decodeEvent,
  isIntegrationEvent,
  type TaskProjection,
} from "../../core/src/index";
import type { StoreDiagnosis } from "./errors";

export interface ProjectionRow {
  task_id: string;
  project: string;
  node_id: string;
  state: string;
  attempt: number;
  lease_epoch: number;
  seq: number;
  version: number;
  spec_hash: string;
  priority: number;
  worker_id: string | null;
  evidence: string | null;
  approval: string | null;
  failure: string | null;
  last_report: string | null;
  updated_at: string;
}

export interface ProjectionEntry {
  projection: TaskProjection;
  updatedAt: string;
}

export interface ProjectionSnapshot {
  taskId: string;
  project: string;
  nodeId: string;
  state: string;
  attempt: number;
  leaseEpoch: number;
  seq: number;
  version: number;
  specHash: string;
  priority: number;
  workerId: string | null;
  evidence: unknown;
  approval: unknown;
  failure: unknown;
  lastReport: unknown;
  updatedAt: string;
}

function parseJson(text: string | null): unknown {
  return text === null ? null : (JSON.parse(text) as unknown);
}

export function projectionFromRow(row: ProjectionRow): TaskProjection {
  return {
    v: 1,
    taskId: row.task_id,
    project: row.project,
    nodeId: row.node_id,
    state: row.state as TaskProjection["state"],
    attempt: row.attempt,
    leaseEpoch: row.lease_epoch,
    seq: row.seq,
    version: row.version,
    specHash: row.spec_hash,
    priority: row.priority,
    workerId: row.worker_id,
    evidence: parseJson(row.evidence) as TaskProjection["evidence"],
    approval: parseJson(row.approval) as TaskProjection["approval"],
    failure: parseJson(row.failure) as TaskProjection["failure"],
    lastReport: parseJson(row.last_report) as TaskProjection["lastReport"],
  };
}

export function projectionToRow(projection: TaskProjection, updatedAt: string): ProjectionRow {
  return {
    task_id: projection.taskId,
    project: projection.project,
    node_id: projection.nodeId,
    state: projection.state,
    attempt: projection.attempt,
    lease_epoch: projection.leaseEpoch,
    seq: projection.seq,
    version: projection.version,
    spec_hash: projection.specHash,
    priority: projection.priority,
    worker_id: projection.workerId,
    evidence: projection.evidence === null ? null : canonicalJson(projection.evidence),
    approval: projection.approval === null ? null : canonicalJson(projection.approval),
    failure: projection.failure === null ? null : canonicalJson(projection.failure),
    last_report: projection.lastReport === null ? null : canonicalJson(projection.lastReport),
    updated_at: updatedAt,
  };
}

export function snapshotOf(row: ProjectionRow): ProjectionSnapshot {
  return {
    taskId: row.task_id,
    project: row.project,
    nodeId: row.node_id,
    state: row.state,
    attempt: row.attempt,
    leaseEpoch: row.lease_epoch,
    seq: row.seq,
    version: row.version,
    specHash: row.spec_hash,
    priority: row.priority,
    workerId: row.worker_id,
    evidence: parseJson(row.evidence),
    approval: parseJson(row.approval),
    failure: parseJson(row.failure),
    lastReport: parseJson(row.last_report),
    updatedAt: row.updated_at,
  };
}

export function serializeRows(rows: readonly ProjectionRow[]): string {
  return canonicalJson(
    [...rows].sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0)).map(snapshotOf),
  );
}

export function readProjectionRows(db: Database): ProjectionRow[] {
  return db.query("SELECT * FROM tasks ORDER BY task_id").all() as ProjectionRow[];
}

/**
 * Fold the log in memory and serialise the expected projection exactly like
 * the stored one. Replay is deterministic, so equal bytes mean the projection
 * is consistent with the log.
 */
export function expectedProjectionRows(db: Database): Map<string, ProjectionRow> {
  const events = db.query("SELECT offset, record FROM events ORDER BY offset").all() as {
    offset: number;
    record: string;
  }[];
  const entries = new Map<string, ProjectionEntry>();
  for (const row of events) {
    const event = decodeEvent(row.record);
    // Merge-queue events share the log but are not tasks.
    if (isIntegrationEvent(event)) continue;
    const previous = entries.get(event.taskId)?.projection ?? null;
    const projection = applyTaskEvent(previous, event);
    entries.set(event.taskId, { projection, updatedAt: event.ts });
  }
  const result = new Map<string, ProjectionRow>();
  for (const [taskId, entry] of entries) {
    result.set(taskId, projectionToRow(entry.projection, entry.updatedAt));
  }
  return result;
}

export function compareProjections(
  actual: readonly ProjectionRow[],
  expected: ReadonlyMap<string, ProjectionRow>,
): StoreDiagnosis[] {
  const diagnosis: StoreDiagnosis[] = [];
  const actualByTask = new Map(actual.map((row) => [row.task_id, row]));
  const taskIds = [...new Set([...actualByTask.keys(), ...expected.keys()])].sort();
  for (const taskId of taskIds) {
    const stored = actualByTask.get(taskId);
    const wanted = expected.get(taskId);
    if (stored === undefined || wanted === undefined) {
      diagnosis.push({
        code: "projection_missing",
        taskId,
        detail: stored === undefined ? "task is missing from the projection" : "task is not in the log",
      });
      continue;
    }
    const storedText = canonicalJson(snapshotOf(stored));
    const wantedText = canonicalJson(snapshotOf(wanted));
    if (storedText !== wantedText) {
      diagnosis.push({
        code: "projection_mismatch",
        taskId,
        detail: `stored ${stored.state}@v${stored.version} differs from replay ${wanted.state}@v${wanted.version}`,
      });
    }
  }
  return diagnosis;
}
