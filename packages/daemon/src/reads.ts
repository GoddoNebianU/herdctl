/**
 * Read-only projections shared by the daemon handlers and the CLI. Both paths
 * render the same TaskView and audit shapes from the event store.
 */
import {
  AUDIT_EVENT_TYPES,
  type AuditEventType,
  type TaskEvent,
  type TaskProjection,
  type TaskState,
} from "../../core/src/index";
import { isIntegrationSubjectNodeId } from "../../integration/src/index";
import type { EventStore } from "../../store/src/index";

export interface TaskView {
  schema: "herd.task";
  taskId: string;
  project: string;
  nodeId: string;
  state: TaskState;
  attempt: number;
  leaseEpoch: number;
  seq: number;
  version: number;
  specHash: string;
  priority: number;
  workerId: string | null;
  evidence: TaskProjection["evidence"];
  approval: TaskProjection["approval"];
  failure: TaskProjection["failure"];
  updatedAt: string;
}

function taskView(projection: TaskProjection, updatedAt: string): TaskView {
  return {
    schema: "herd.task",
    taskId: projection.taskId,
    project: projection.project,
    nodeId: projection.nodeId,
    state: projection.state,
    attempt: projection.attempt,
    leaseEpoch: projection.leaseEpoch,
    seq: projection.seq,
    version: projection.version,
    specHash: projection.specHash,
    priority: projection.priority,
    workerId: projection.workerId,
    evidence: projection.evidence,
    approval: projection.approval,
    failure: projection.failure,
    updatedAt,
  };
}

export function listTaskViews(store: EventStore, project?: string): TaskView[] {
  return store
    .listProjectionEntries()
    .filter((entry) => !isIntegrationSubjectNodeId(entry.projection.nodeId))
    .filter((entry) => project === undefined || entry.projection.project === project)
    .map((entry) => taskView(entry.projection, entry.updatedAt));
}

export function getTaskView(store: EventStore, taskId: string): TaskView | null {
  const entry = store.getProjectionEntry(taskId);
  return entry === null ? null : taskView(entry.projection, entry.updatedAt);
}

export interface AuditQuery {
  taskId?: string;
  project?: string;
  types?: readonly AuditEventType[];
  afterOffset?: number;
  throughOffset?: number;
  limit?: number;
}

export interface AuditQueryView {
  schema: "herd.audit";
  count: number;
  types: typeof AUDIT_EVENT_TYPES;
  events: { offset: number; event: TaskEvent }[];
}

export function auditQueryView(store: EventStore, query: AuditQuery): AuditQueryView {
  const events = store.auditEvents({
    ...(query.taskId === undefined ? {} : { taskId: query.taskId }),
    ...(query.project === undefined ? {} : { project: query.project }),
    ...(query.types === undefined || query.types.length === 0 ? {} : { types: query.types }),
    ...(query.afterOffset === undefined ? {} : { afterOffset: query.afterOffset }),
    ...(query.throughOffset === undefined ? {} : { throughOffset: query.throughOffset }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
  });
  return {
    schema: "herd.audit",
    count: events.length,
    types: AUDIT_EVENT_TYPES,
    events: events.map((stored) => ({
      offset: stored.offset,
      event: stored.event as TaskEvent,
    })),
  };
}
