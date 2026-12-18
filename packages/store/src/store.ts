import { Database, constants as sqliteConstants } from "bun:sqlite";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  AUDIT_EVENT_TYPES,
  EVENT_SCHEMA_VERSION,
  INTEGRATION_EVENT_TYPES,
  applyTaskEvent,
  canonicalJson,
  decodeEvent,
  encodeEvent,
  eventHash,
  integrationTaskId,
  isIntegrationEvent,
  isIntegrationEventType,
  isTaskEvent,
  isTaskEventType,
  isTerminalState,
  parseEvent,
  type AnyEvent,
  type AnyEventType,
  type EventActor,
  type IntegrationEvent,
  type IntegrationEventPayloads,
  type IntegrationEventType,
  type TaskEvent,
  type TaskEventPayloads,
  type TaskEventType,
  type TaskProjection,
} from "../../core/src/index";
import {
  StoreClosedError,
  StoreIntegrityError,
  StoreLayoutError,
  StoreVersionError,
  type StoreDiagnosis,
} from "./errors";
import {
  readProjectionRows,
  expectedProjectionRows,
  compareProjections,
  projectionFromRow,
  projectionToRow,
  serializeRows,
  type ProjectionEntry,
  type ProjectionRow,
} from "./projection";
import {
  SCHEMA_VERSION,
  applyMigrations,
  hasTable,
  listUserTables,
  readSchemaVersion,
  type BaselineEventRow,
} from "./schema";

/** An event row: the baseline columns plus the canonical record. */
interface EventRow extends BaselineEventRow {
  record: string | null;
  caused_by: number | null;
}

export interface ChainVerification {
  ok: boolean;
  eventCount: number;
  head: { offset: number; hash: string };
  diagnosis: StoreDiagnosis[];
}

export interface AppendEventInput<T extends TaskEventType = TaskEventType> {
  type: T;
  project: string;
  /** `<project>/<node>`. */
  taskId: string;
  attempt?: number;
  leaseEpoch?: number;
  actor: EventActor;
  reason?: string;
  /** Derived by the command that caused the event; unique across the log. */
  idempotencyKey: string;
  causedBy?: number | null;
  ts?: string;
  payload: TaskEventPayloads[T];
}

export interface AppendResult {
  event: TaskEvent;
  /** True when the idempotency key was already present: no event was written. */
  duplicate: boolean;
}

/** Append input for a merge-queue event. `itemId` derives the reserved taskId. */
export interface AppendIntegrationEventInput<T extends IntegrationEventType = IntegrationEventType> {
  type: T;
  project: string;
  itemId: string;
  attempt?: number;
  leaseEpoch?: number;
  actor: EventActor;
  reason?: string;
  idempotencyKey: string;
  causedBy?: number | null;
  ts?: string;
  payload: IntegrationEventPayloads[T];
}

export interface AppendIntegrationResult {
  event: IntegrationEvent;
  duplicate: boolean;
  /** Global log offset of the event row. */
  offset: number;
}

interface RowAppendInput {
  type: AnyEventType;
  project: string;
  taskId: string;
  attempt?: number;
  leaseEpoch?: number;
  actor: EventActor;
  reason?: string;
  idempotencyKey: string;
  causedBy?: number | null;
  ts?: string;
  payload: unknown;
}

interface RowAppendResult {
  event: AnyEvent;
  duplicate: boolean;
  offset: number;
}

export interface StoreFaults {
  /**
   * Test-only seam: runs synchronously inside the append transaction, after
   * the event row is written and before commit. Throwing (or SIGKILLing the
   * process) must leave no event behind.
   */
  beforeCommit?: (event: AnyEvent) => void;
}

export interface OpenStoreOptions {
  verifyChain?: boolean;
  verifyProjection?: boolean;
  now?: () => string;
  faults?: StoreFaults;
}

export interface StoreStats {
  schemaVersion: number;
  events: number;
  tasks: number;
  bytes: number;
  headOffset: number;
  headHash: string;
}

export interface DiagnosticInput {
  project: string;
  nodeId?: string | null;
  taskId?: string | null;
  code: string;
  message: string;
  detail?: string | null;
  ts?: string;
}

export interface DiagnosticRow {
  id: number;
  project: string | null;
  node_id: string | null;
  task_id: string | null;
  code: string;
  message: string;
  detail: string | null;
  created_at: string;
}

export interface EventFilter {
  taskId?: string;
  project?: string;
  afterOffset?: number;
  limit?: number;
}

/** An event together with its global, append-only log offset. */
export interface StoredEvent {
  offset: number;
  event: AnyEvent;
}

export interface StoredIntegrationEvent {
  offset: number;
  event: IntegrationEvent;
}

export interface IntegrationEventFilter {
  project?: string;
  itemId?: string;
  /** Exclusive lower bound. */
  afterOffset?: number;
  limit?: number;
}

export interface StoredEventFilter {
  /** Exclusive lower bound: only offsets strictly greater than this are read. */
  afterOffset?: number;
  /** Inclusive upper bound: offsets at or below this are read. */
  throughOffset?: number;
  limit?: number;
  project?: string;
  taskId?: string;
  /** Empty or omitted means no type restriction. */
  types?: readonly AnyEventType[];
}

export interface RawEventRow {
  offset: number;
  /** Canonical JSON record, or null before the canonical-record migration. */
  record: string | null;
  /** The envelope column, usable even when `record` is unreadable. */
  taskId: string;
}

export interface EventTypeCountRow {
  type: string;
  count: number;
}

export interface TaskEventCountRow {
  taskId: string;
  project: string;
  events: number;
  firstOffset: number;
  lastOffset: number;
  firstTs: string;
  lastTs: string;
}

export interface ProjectEventCountRow {
  project: string;
  events: number;
  tasks: number;
}

export interface EventSpan {
  events: number;
  firstOffset: number | null;
  lastOffset: number | null;
  firstTs: string | null;
  lastTs: string | null;
}

export interface SchemaInfo {
  schemaVersion: number;
  supportedVersion: number;
  userVersion: number;
  migrations: { version: number; appliedAt: string; description: string }[];
}

export interface IdempotencyDuplicate {
  key: string;
  count: number;
  firstOffset: number;
  lastOffset: number;
}

export interface ReferenceIssue {
  code:
    | "diagnostic_orphan_task"
    | "attempt_orphan_task"
    | "lease_orphan_task"
    | "projection_orphan_task";
  id: number;
  taskId: string;
  detail: string;
}

export interface Head {
  offset: number;
  hash: string;
}

/** A registered plan document. The daemon reloads the DAG from here after a crash. */
export interface StoredPlanRecord {
  planId: string;
  project: string;
  hash: string;
  path: string | null;
  registeredAt: string;
  /** Validated plan document (JSON), defaults already expanded. */
  document: string;
}

/** A live lease row joined with its task projection identity. */
export interface LeaseRecord {
  taskId: string;
  project: string;
  nodeId: string;
  epoch: number;
  owner: string;
  attempt: number;
  pid: number | null;
  pgid: number | null;
  pidStart: string | null;
  host: string;
  bootId: string | null;
  startedAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface AcquireLeaseInput {
  taskId: string;
  owner: string;
  now: string;
  ttlMs: number;
  host: string;
  bootId: string | null;
  idempotencyKey: string;
}

export type LeaseRefusalReason =
  | "task_not_found"
  | "not_queued"
  | "lease_held"
  | "attempt_reused";

export interface AcquireLeaseResult {
  acquired: boolean;
  reason: LeaseRefusalReason | null;
  projection: TaskProjection | null;
  lease: LeaseRecord | null;
  duplicate: boolean;
}

export interface AttemptRecord {
  taskId: string;
  attempt: number;
  state: string;
  worktree: string | null;
  branch: string | null;
  repo: string | null;
  baseSha: string | null;
  headSha: string | null;
  startedAt: string | null;
  endedAt: string | null;
  failure: string | null;
  quarantined: string | null;
}

export interface AttemptPatch {
  state?: string;
  worktree?: string | null;
  branch?: string | null;
  repo?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  failure?: string | null;
  quarantined?: string | null;
}

export interface FailAttemptInput {
  taskId: string;
  /** Lease epoch the caller believes it owns; null for a task with no lease row. */
  epoch: number | null;
  actor: EventActor;
  code: string;
  message: string;
  retryable: boolean;
  reason: string;
  now: string;
  idempotencyKey: string;
  /** When set, reopen the next attempt in the same transaction. */
  retry: { idempotencyKey: string; reason: string } | null;
}

export interface FailAttemptResult {
  failed: boolean;
  reason: "task_not_found" | "stale_lease" | "already_terminal" | "not_running" | null;
  projection: TaskProjection | null;
}

const PROJECTION_COLUMNS =
  "task_id, project, node_id, state, attempt, lease_epoch, seq, version, spec_hash, priority, " +
  "worker_id, evidence, approval, failure, updated_at";

export class EventStore {
  private closed = false;

  constructor(
    private readonly db: Database,
    readonly path: string,
    private readonly options: OpenStoreOptions,
  ) {}

  get schemaVersion(): number {
    return SCHEMA_VERSION;
  }

  private assertOpen(): void {
    if (this.closed) throw new StoreClosedError();
  }

  appendEvent<T extends TaskEventType>(input: AppendEventInput<T>): AppendResult {
    this.assertOpen();
    if (!isTaskEventType(input.type)) {
      throw new StoreLayoutError(`"${String(input.type)}" is not a task event type`);
    }
    const result = this.db
      .transaction((): RowAppendResult => this.appendRowTx(input))
      .immediate();
    if (!isTaskEvent(result.event)) {
      throw new StoreLayoutError(`idempotency key "${input.idempotencyKey}" belongs to a non-task event`);
    }
    return { event: result.event, duplicate: result.duplicate };
  }

  /**
   * Append a merge-queue event to the same hash-chained log. Integration
   * events never touch the task projection.
   */
  appendIntegrationEvent<T extends IntegrationEventType>(
    input: AppendIntegrationEventInput<T>,
  ): AppendIntegrationResult {
    this.assertOpen();
    if (!isIntegrationEventType(input.type)) {
      throw new StoreLayoutError(`"${String(input.type)}" is not an integration event type`);
    }
    const result = this.db
      .transaction((): RowAppendResult =>
        this.appendRowTx({
          ...input,
          taskId: integrationTaskId(input.project, input.itemId),
        }),
      )
      .immediate();
    if (!isIntegrationEvent(result.event)) {
      throw new StoreLayoutError(
        `idempotency key "${input.idempotencyKey}" belongs to a non-integration event`,
      );
    }
    return { event: result.event, duplicate: result.duplicate, offset: result.offset };
  }

  /**
   * The body of `appendEvent` without its own transaction, so a scheduling
   * decision (lease, attempt, retry) commits atomically with its event.
   */
  private appendEventTx<T extends TaskEventType>(input: AppendEventInput<T>): AppendResult {
    const result = this.appendRowTx(input);
    if (!isTaskEvent(result.event)) {
      throw new StoreLayoutError(`idempotency key "${input.idempotencyKey}" belongs to a non-task event`);
    }
    return { event: result.event, duplicate: result.duplicate };
  }

  private appendRowTx(input: RowAppendInput): RowAppendResult {
    const existing = this.db
      .query("SELECT offset, record FROM events WHERE idempotency_key = ?")
      .get(input.idempotencyKey) as { offset: number; record: string | null } | null;
    if (existing !== null) {
      if (existing.record === null) {
        throw new StoreLayoutError(
          `event at offset ${existing.offset} has no canonical record; reopen with a current build to migrate`,
        );
      }
      return { event: decodeEvent(existing.record), duplicate: true, offset: existing.offset };
    }

    const seqRow = this.db
      .query("SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE task_id = ?")
      .get(input.taskId) as { seq: number } | null;
    const seq = (seqRow?.seq ?? 0) + 1;
    const event = parseEvent({
      v: EVENT_SCHEMA_VERSION,
      seq,
      ts: input.ts ?? this.now(),
      type: input.type,
      project: input.project,
      taskId: input.taskId,
      attempt: input.attempt ?? 0,
      leaseEpoch: input.leaseEpoch ?? 0,
      actor: input.actor,
      reason: input.reason ?? "",
      idempotencyKey: input.idempotencyKey,
      causedBy: input.causedBy ?? null,
      payload: input.payload,
    });

    const record = encodeEvent(event);
    const meta = this.meta();
    const prevHash = meta.headHash.length > 0 ? meta.headHash : null;
    const hash = eventHash(prevHash, record);

    let next: TaskProjection | null = null;
    if (isTaskEvent(event)) {
      const storedRow = this.db
        .query(`SELECT ${PROJECTION_COLUMNS} FROM tasks WHERE task_id = ?`)
        .get(event.taskId) as ProjectionRow | null;
      const current = storedRow === null ? null : projectionFromRow(storedRow);
      next = applyTaskEvent(current, event);
    }

    const inserted = this.db
      .query(
        "INSERT INTO events (task_id, seq, ts, type, project, attempt, lease_epoch, actor_kind, " +
          "actor_id, reason, idempotency_key, payload, prev_hash, hash, record, caused_by) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.taskId,
        event.seq,
        event.ts,
        event.type,
        event.project,
        event.attempt,
        event.leaseEpoch,
        event.actor.kind,
        event.actor.id,
        event.reason,
        event.idempotencyKey,
        canonicalJson(event.payload),
        prevHash,
        hash,
        record,
        event.causedBy,
      );
    const offset = Number(inserted.lastInsertRowid);
    if (next !== null) this.saveProjection(projectionToRow(next, event.ts));
    this.setMeta({
      headOffset: offset,
      headHash: hash,
      eventCount: meta.eventCount + 1,
    });
    this.options.faults?.beforeCommit?.(event);
    return { event, duplicate: false, offset };
  }

  getProjection(taskId: string): TaskProjection | null {
    this.assertOpen();
    const row = this.readRow(taskId);
    return row === null ? null : projectionFromRow(row);
  }

  getProjectionEntry(taskId: string): ProjectionEntry | null {
    this.assertOpen();
    const row = this.readRow(taskId);
    return row === null ? null : { projection: projectionFromRow(row), updatedAt: row.updated_at };
  }

  listProjectionEntries(project?: string): ProjectionEntry[] {
    this.assertOpen();
    return readProjectionRows(this.db, project).map((row) => ({
      projection: projectionFromRow(row),
      updatedAt: row.updated_at,
    }));
  }

  readEvents(filter: EventFilter = {}): AnyEvent[] {
    this.assertOpen();
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.taskId !== undefined) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.project !== undefined) {
      where.push("project = ?");
      params.push(filter.project);
    }
    if (filter.afterOffset !== undefined) {
      where.push("offset > ?");
      params.push(filter.afterOffset);
    }
    const limit = filter.limit === undefined ? "" : " LIMIT ?";
    if (filter.limit !== undefined) params.push(filter.limit);
    const sql =
      "SELECT offset, record, task_id AS taskId FROM events" +
      (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY offset" +
      limit;
    const rows = this.db.query(sql).all(...params) as { offset: number; record: string | null }[];
    return rows.map((row) => this.decodeRow(row));
  }

  lastEventOf(taskId: string): AnyEvent | null {
    this.assertOpen();
    const row = this.db
      .query("SELECT offset, record FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 1")
      .get(taskId) as { offset: number; record: string | null } | null;
    return row === null ? null : this.decodeRow(row);
  }

  eventCount(): number {
    this.assertOpen();
    const row = this.db.query("SELECT COUNT(*) AS count FROM events").get() as { count: number };
    return row.count;
  }

  savePlan(record: StoredPlanRecord): void {
    this.assertOpen();
    this.db.transaction((): void => {
      this.db.query("DELETE FROM plans WHERE project = ?").run(record.project);
      this.db.query("DELETE FROM plans WHERE plan_id = ?").run(record.planId);
      this.db
        .query(
          "INSERT INTO plans (plan_id, project, hash, path, registered_at, document) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          record.planId,
          record.project,
          record.hash,
          record.path,
          record.registeredAt,
          record.document,
        );
    }).immediate();
  }

  getPlan(planId: string): StoredPlanRecord | null {
    this.assertOpen();
    const row = this.db.query("SELECT * FROM plans WHERE plan_id = ?").get(planId) as PlanRow | null;
    return row === null ? null : planFromRow(row);
  }

  getPlanByProject(project: string): StoredPlanRecord | null {
    this.assertOpen();
    const row = this.db.query("SELECT * FROM plans WHERE project = ?").get(project) as PlanRow | null;
    return row === null ? null : planFromRow(row);
  }

  listPlans(): StoredPlanRecord[] {
    this.assertOpen();
    const rows = this.db.query("SELECT * FROM plans ORDER BY project").all() as PlanRow[];
    return rows.map(planFromRow);
  }

  /**
   * Acquire the single live lease for a task. The epoch is derived from the
   * projection and the previous lease, so it strictly increases across retries,
   * recovery and owner changes. The event, attempt row and lease row commit
   * together or not at all.
   */
  acquireLease(input: AcquireLeaseInput): AcquireLeaseResult {
    this.assertOpen();
    return this.db.transaction((): AcquireLeaseResult => {
      const projection = this.getProjection(input.taskId);
      if (projection === null) {
        return { acquired: false, reason: "task_not_found", projection: null, lease: null, duplicate: false };
      }
      if (projection.state !== "queued") {
        return {
          acquired: false,
          reason: "not_queued",
          projection,
          lease: this.getLease(input.taskId),
          duplicate: false,
        };
      }
      const held = this.getLease(input.taskId);
      if (held !== null) {
        return { acquired: false, reason: "lease_held", projection, lease: held, duplicate: false };
      }
      const attempt = this.getAttempt(input.taskId, projection.attempt);
      if (attempt !== null && !["pending", "leased"].includes(attempt.state)) {
        return { acquired: false, reason: "attempt_reused", projection, lease: null, duplicate: false };
      }
      const epoch = projection.leaseEpoch + 1;
      const result = this.appendEventTx({
        type: "task.leased",
        project: projection.project,
        taskId: projection.taskId,
        attempt: projection.attempt,
        leaseEpoch: epoch,
        actor: { kind: "daemon", id: input.owner },
        idempotencyKey: input.idempotencyKey,
        ts: input.now,
        payload: {
          owner: input.owner,
          epoch,
          expiresAt: new Date(Date.parse(input.now) + input.ttlMs).toISOString(),
        },
      });
      if (this.getLease(projection.taskId) === null) {
        const expiresAt = new Date(Date.parse(input.now) + input.ttlMs).toISOString();
        this.db
          .query(
            "INSERT INTO leases (task_id, epoch, owner, attempt, pid, pgid, pid_start, host, boot_id, " +
              "started_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)",
          )
          .run(
            projection.taskId,
            epoch,
            input.owner,
            projection.attempt,
            input.host,
            input.bootId,
            input.now,
            input.now,
            expiresAt,
          );
      }
      this.db
        .query(
          "INSERT INTO attempts (task_id, attempt, state, started_at) VALUES (?, ?, 'leased', ?) " +
            "ON CONFLICT(task_id, attempt) DO UPDATE SET state = 'leased', " +
            "started_at = COALESCE(attempts.started_at, excluded.started_at), ended_at = NULL, failure = NULL",
        )
        .run(projection.taskId, projection.attempt, input.now);
      return {
        acquired: true,
        reason: null,
        projection: this.getProjection(input.taskId),
        lease: this.getLease(input.taskId),
        duplicate: result.duplicate,
      };
    }).immediate();
  }

  getLease(taskId: string): LeaseRecord | null {
    this.assertOpen();
    const row = this.db.query(`${LEASE_SELECT} WHERE l.task_id = ?`).get(taskId) as LeaseRow | null;
    return row === null ? null : leaseFromRow(row);
  }

  listLeases(project?: string): LeaseRecord[] {
    this.assertOpen();
    const where = project === undefined ? "" : " WHERE t.project = ?";
    const rows = this.db.query(`${LEASE_SELECT}${where} ORDER BY l.started_at, l.task_id`)
      .all(...(project === undefined ? [] : [project])) as LeaseRow[];
    return rows.map(leaseFromRow);
  }

  /** Refresh the heartbeat and expiry of the lease the caller still owns. */
  heartbeatLease(taskId: string, epoch: number, now: string, ttlMs: number): boolean {
    this.assertOpen();
    const expiresAt = new Date(Date.parse(now) + ttlMs).toISOString();
    const result = this.db
      .query("UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE task_id = ? AND epoch = ?")
      .run(now, expiresAt, taskId, epoch);
    return result.changes > 0;
  }

  setLeaseProcess(
    taskId: string,
    epoch: number,
    process: { pid: number | null; pgid: number | null; pidStart: string | null },
  ): boolean {
    this.assertOpen();
    const result = this.db
      .query("UPDATE leases SET pid = ?, pgid = ?, pid_start = ? WHERE task_id = ? AND epoch = ?")
      .run(process.pid, process.pgid, process.pidStart, taskId, epoch);
    return result.changes > 0;
  }

  /** Adopt a lease whose process survived the previous supervisor. */
  claimLease(taskId: string, epoch: number, owner: string): boolean {
    this.assertOpen();
    const result = this.db
      .query("UPDATE leases SET owner = ? WHERE task_id = ? AND epoch = ?")
      .run(owner, taskId, epoch);
    return result.changes > 0;
  }

  releaseLease(taskId: string, epoch: number): boolean {
    this.assertOpen();
    const result = this.db
      .query("DELETE FROM leases WHERE task_id = ? AND epoch = ?")
      .run(taskId, epoch);
    return result.changes > 0;
  }

  /**
   * End the attempt that a lease covers: append task.failed, drop the lease and
   * close the attempt row in one transaction. Optionally reopen the next
   * attempt, so a crash between "failed" and "retried" is impossible.
   */
  failAttempt(input: FailAttemptInput): FailAttemptResult {
    this.assertOpen();
    return this.db.transaction((): FailAttemptResult => {
      const projection = this.getProjection(input.taskId);
      if (projection === null) {
        return { failed: false, reason: "task_not_found", projection: null };
      }
      const held = this.getLease(input.taskId);
      if (isTerminalState(projection.state)) {
        if (held !== null && (input.epoch === null || held.epoch === input.epoch)) {
          this.db.query("DELETE FROM leases WHERE task_id = ?").run(projection.taskId);
        }
        return { failed: false, reason: "already_terminal", projection };
      }
      if (!["leased", "running", "verifying"].includes(projection.state)) {
        return { failed: false, reason: "not_running", projection };
      }
      if (held !== null && input.epoch !== null && held.epoch !== input.epoch) {
        return { failed: false, reason: "stale_lease", projection };
      }
      this.appendEventTx({
        type: "task.failed",
        project: projection.project,
        taskId: projection.taskId,
        attempt: projection.attempt,
        leaseEpoch: projection.leaseEpoch,
        actor: input.actor,
        reason: input.reason,
        idempotencyKey: input.idempotencyKey,
        ts: input.now,
        payload: {
          code: input.code,
          message: input.message,
          retryable: input.retryable,
        },
      });
      this.db.query("DELETE FROM leases WHERE task_id = ?").run(projection.taskId);
      this.db
        .query(
          "UPDATE attempts SET state = 'failed', ended_at = ?, failure = ? " +
            "WHERE task_id = ? AND attempt = ?",
        )
        .run(
          input.now,
          JSON.stringify({ code: input.code, message: input.message }),
          projection.taskId,
          projection.attempt,
        );
      let next = this.getProjection(input.taskId);
      if (input.retry !== null && next !== null) {
        const attempt = next.attempt + 1;
        this.appendEventTx({
          type: "task.reopened",
          project: next.project,
          taskId: next.taskId,
          attempt,
          leaseEpoch: next.leaseEpoch,
          actor: input.actor,
          reason: input.retry.reason,
          idempotencyKey: input.retry.idempotencyKey,
          ts: input.now,
          payload: { reason: input.retry.reason },
        });
        this.db
          .query(
            "INSERT INTO attempts (task_id, attempt, state) VALUES (?, ?, 'pending') " +
              "ON CONFLICT(task_id, attempt) DO UPDATE SET state = 'pending'",
          )
          .run(projection.taskId, attempt);
        next = this.getProjection(input.taskId);
      }
      return { failed: true, reason: null, projection: next };
    }).immediate();
  }

  getAttempt(taskId: string, attempt: number): AttemptRecord | null {
    this.assertOpen();
    const row = this.db
      .query("SELECT * FROM attempts WHERE task_id = ? AND attempt = ?")
      .get(taskId, attempt) as AttemptRow | null;
    return row === null ? null : attemptFromRow(row);
  }

  listAttempts(taskId?: string): AttemptRecord[] {
    this.assertOpen();
    const rows =
      taskId === undefined
        ? (this.db.query("SELECT * FROM attempts ORDER BY task_id, attempt").all() as AttemptRow[])
        : (this.db
            .query("SELECT * FROM attempts WHERE task_id = ? ORDER BY attempt")
            .all(taskId) as AttemptRow[]);
    return rows.map(attemptFromRow);
  }

  updateAttempt(taskId: string, attempt: number, patch: AttemptPatch): void {
    this.assertOpen();
    const existing = this.getAttempt(taskId, attempt);
    if (existing === null) {
      this.db
        .query(
          "INSERT INTO attempts (task_id, attempt, state) VALUES (?, ?, ?)",
        )
        .run(taskId, attempt, patch.state ?? "pending");
    }
    const columns: string[] = [];
    const values: (string | number | null)[] = [];
    const mapping: Array<[keyof AttemptPatch, string]> = [
      ["state", "state"],
      ["worktree", "worktree"],
      ["branch", "branch"],
      ["repo", "repo"],
      ["baseSha", "base_sha"],
      ["headSha", "head_sha"],
      ["startedAt", "started_at"],
      ["endedAt", "ended_at"],
      ["failure", "failure"],
      ["quarantined", "quarantined"],
    ];
    for (const [key, column] of mapping) {
      const value = patch[key];
      if (value === undefined) continue;
      columns.push(`${column} = ?`);
      values.push(value);
    }
    if (columns.length === 0) return;
    values.push(taskId, attempt);
    this.db
      .query(`UPDATE attempts SET ${columns.join(", ")} WHERE task_id = ? AND attempt = ?`)
      .run(...values);
  }

  /** Projections in any of the given states; used for queue depth checks. */
  countTasksInStates(states: readonly string[]): number {
    this.assertOpen();
    if (states.length === 0) return 0;
    const placeholders = states.map(() => "?").join(", ");
    const row = this.db
      .query(`SELECT COUNT(*) AS count FROM tasks WHERE state IN (${placeholders})`)
      .get(...states) as { count: number };
    return row.count;
  }

  /** Global append order of each task's creation, for deterministic FIFO aging. */
  taskCreatedOrder(): Map<string, number> {
    this.assertOpen();
    const rows = this.db
      .query(
        "SELECT task_id AS taskId, MIN(offset) AS offset FROM events " +
          "WHERE type = 'task.created' GROUP BY task_id",
      )
      .all() as { taskId: string; offset: number }[];
    return new Map(rows.map((row) => [row.taskId, row.offset]));
  }

  /** Events with their offsets; offsets are read in ascending append order. */
  readStoredEvents(filter: StoredEventFilter = {}): StoredEvent[] {
    this.assertOpen();
    return this.eventRows(filter).map((row) => ({
      offset: row.offset,
      event: this.decodeRow(row),
    }));
  }

  /**
   * Security events in append order. With no `types`, only the audit taxonomy
   * is returned; this never mutates the log.
   */
  auditEvents(filter: StoredEventFilter = {}): StoredEvent[] {
    const types =
      filter.types !== undefined && filter.types.length > 0 ? filter.types : AUDIT_EVENT_TYPES;
    return this.readStoredEvents({ ...filter, types });
  }

  /** Merge-queue events in append order, optionally scoped to a project/item. */
  readIntegrationEvents(filter: IntegrationEventFilter = {}): StoredIntegrationEvent[] {
    this.assertOpen();
    const rows = this.eventRows({
      types: INTEGRATION_EVENT_TYPES,
      ...(filter.project === undefined ? {} : { project: filter.project }),
      ...(filter.afterOffset === undefined ? {} : { afterOffset: filter.afterOffset }),
      ...(filter.limit === undefined ? {} : { limit: filter.limit }),
      ...(filter.project === undefined || filter.itemId === undefined
        ? {}
        : { taskId: integrationTaskId(filter.project, filter.itemId) }),
    });
    const events: StoredIntegrationEvent[] = [];
    for (const row of rows) {
      const event = this.decodeRow(row);
      if (!isIntegrationEvent(event)) continue;
      if (filter.itemId !== undefined && event.payload.itemId !== filter.itemId) continue;
      events.push({ offset: row.offset, event });
    }
    return events;
  }

  /** Raw rows, including a null record before the canonical-record migration. */
  rawEventRows(): RawEventRow[] {
    this.assertOpen();
    return this.db
      .query("SELECT offset, record, task_id AS taskId FROM events ORDER BY offset")
      .all() as RawEventRow[];
  }

  headOffset(): number {
    this.assertOpen();
    return this.meta().headOffset;
  }

  head(): Head {
    this.assertOpen();
    const meta = this.meta();
    return { offset: meta.headOffset, hash: meta.headHash };
  }

  eventTypeCounts(): EventTypeCountRow[] {
    this.assertOpen();
    return this.db
      .query("SELECT type, COUNT(*) AS count FROM events GROUP BY type ORDER BY type")
      .all() as EventTypeCountRow[];
  }

  taskEventCounts(): TaskEventCountRow[] {
    this.assertOpen();
    // Integration items and their audit-only approval projections are not
    // scheduler tasks; their events stay in the by-type/by-project totals.
    return this.db
      .query(
        "SELECT task_id AS taskId, project, COUNT(*) AS events, MIN(offset) AS firstOffset, " +
          "MAX(offset) AS lastOffset, MIN(ts) AS firstTs, MAX(ts) AS lastTs " +
          "FROM events WHERE task_id NOT LIKE 'integration:%' AND task_id NOT IN " +
          "(SELECT task_id FROM tasks WHERE node_id LIKE 'integration:%') " +
          "GROUP BY task_id, project ORDER BY task_id",
      )
      .all() as TaskEventCountRow[];
  }

  projectEventCounts(): ProjectEventCountRow[] {
    this.assertOpen();
    return this.db
      .query(
        "SELECT project, COUNT(*) AS events, COUNT(DISTINCT CASE WHEN task_id NOT LIKE " +
          "'integration:%' AND task_id NOT IN (SELECT task_id FROM tasks WHERE node_id " +
          "LIKE 'integration:%') THEN task_id END) AS tasks " +
          "FROM events GROUP BY project ORDER BY project",
      )
      .all() as ProjectEventCountRow[];
  }

  eventSpan(): EventSpan {
    this.assertOpen();
    const count = this.eventCount();
    const first = this.db
      .query("SELECT offset, ts FROM events ORDER BY offset LIMIT 1")
      .get() as { offset: number; ts: string } | null;
    const last = this.db
      .query("SELECT offset, ts FROM events ORDER BY offset DESC LIMIT 1")
      .get() as { offset: number; ts: string } | null;
    return {
      events: count,
      firstOffset: first?.offset ?? null,
      lastOffset: last?.offset ?? null,
      firstTs: first?.ts ?? null,
      lastTs: last?.ts ?? null,
    };
  }

  schemaInfo(): SchemaInfo {
    this.assertOpen();
    const userVersionRow = this.db.query("PRAGMA user_version").get() as {
      user_version: number;
    } | null;
    const migrations = this.db
      .query(
        "SELECT version, applied_at AS appliedAt, description FROM schema_migrations ORDER BY version",
      )
      .all() as { version: number; appliedAt: string; description: string }[];
    return {
      schemaVersion: SCHEMA_VERSION,
      supportedVersion: SCHEMA_VERSION,
      userVersion: userVersionRow?.user_version ?? 0,
      migrations,
    };
  }

  /** SQLite's own page-level integrity check; empty when healthy. */
  integrityCheck(): string[] {
    this.assertOpen();
    const rows = this.db.query("PRAGMA integrity_check").all() as Record<string, unknown>[];
    const values = rows.flatMap((row) => Object.values(row).map((value) => String(value)));
    if (values.length === 1 && values[0] === "ok") return [];
    return values.length === 0 ? ["integrity_check returned no rows"] : values;
  }

  /** Whether the log still enforces one event per idempotency key. */
  hasIdempotencyUniqueIndex(): boolean {
    this.assertOpen();
    const indexes = this.db.query("PRAGMA index_list(events)").all() as {
      name: string;
      unique: number;
    }[];
    for (const index of indexes) {
      if (index.unique !== 1) continue;
      const quoted = index.name.replace(/'/g, "''");
      const columns = this.db.query(`PRAGMA index_info('${quoted}')`).all() as {
        name: string | null;
      }[];
      if (columns.some((column) => column.name === "idempotency_key")) return true;
    }
    return false;
  }

  duplicateIdempotencyKeys(): IdempotencyDuplicate[] {
    this.assertOpen();
    return this.db
      .query(
        "SELECT idempotency_key AS key, COUNT(*) AS count, MIN(offset) AS firstOffset, " +
          "MAX(offset) AS lastOffset FROM events GROUP BY idempotency_key " +
          "HAVING COUNT(*) > 1 ORDER BY key",
      )
      .all() as IdempotencyDuplicate[];
  }

  emptyIdempotencyKeys(): number {
    this.assertOpen();
    const row = this.db
      .query("SELECT COUNT(*) AS count FROM events WHERE idempotency_key = ''")
      .get() as { count: number };
    return row.count;
  }

  /** Diagnostics, attempts, leases or projections that point at an unknown task. */
  referenceIssues(): ReferenceIssue[] {
    this.assertOpen();
    const issues: ReferenceIssue[] = [];
    const orphanDiagnostics = this.db
      .query(
        "SELECT d.id, d.task_id AS taskId FROM diagnostics d WHERE d.task_id IS NOT NULL " +
          "AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = d.task_id) " +
          "AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.task_id = d.task_id) " +
          "ORDER BY d.id",
      )
      .all() as { id: number; taskId: string }[];
    for (const row of orphanDiagnostics) {
      issues.push({
        code: "diagnostic_orphan_task",
        id: row.id,
        taskId: row.taskId,
        detail: `diagnostic ${row.id} references task "${row.taskId}" with no event or projection`,
      });
    }
    const orphanAttempts = this.db
      .query(
        "SELECT a.task_id AS taskId FROM attempts a " +
          "WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.task_id = a.task_id) " +
          "ORDER BY a.task_id",
      )
      .all() as { taskId: string }[];
    for (const row of orphanAttempts) {
      issues.push({
        code: "attempt_orphan_task",
        id: 0,
        taskId: row.taskId,
        detail: `attempt row for "${row.taskId}" has no task projection`,
      });
    }
    const orphanLeases = this.db
      .query(
        "SELECT l.task_id AS taskId FROM leases l " +
          "WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.task_id = l.task_id) " +
          "ORDER BY l.task_id",
      )
      .all() as { taskId: string }[];
    for (const row of orphanLeases) {
      issues.push({
        code: "lease_orphan_task",
        id: 0,
        taskId: row.taskId,
        detail: `lease for "${row.taskId}" has no task projection`,
      });
    }
    const orphanProjections = this.db
      .query(
        "SELECT t.task_id AS taskId FROM tasks t " +
          "WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.task_id) " +
          "ORDER BY t.task_id",
      )
      .all() as { taskId: string }[];
    for (const row of orphanProjections) {
      issues.push({
        code: "projection_orphan_task",
        id: 0,
        taskId: row.taskId,
        detail: `projection for "${row.taskId}" has no event in the log`,
      });
    }
    return issues;
  }

  /** Serialised projection. Two snapshots are equal iff their bytes are equal. */
  projectionDump(): string {
    this.assertOpen();
    return serializeRows(readProjectionRows(this.db));
  }

  /**
   * Rebuild the projection from zero inside one transaction. The old
   * projection survives any failure: replay either commits completely or not
   * at all.
   */
  rebuildProjection(): number {
    this.assertOpen();
    const run = this.db.transaction((): number => {
      const expected = expectedProjectionRows(this.db);
      this.db.run("DELETE FROM tasks");
      for (const row of expected.values()) this.saveProjection(row);
      return expected.size;
    });
    return run.immediate();
  }

  verifyChain(): ChainVerification {
    this.assertOpen();
    const rows = this.db.query("SELECT * FROM events ORDER BY offset").all() as EventRow[];
    const diagnosis: StoreDiagnosis[] = [];
    const lastSeq = new Map<string, number>();
    let prevHash: string | null = null;

    for (const row of rows) {
      const expectedSeq = (lastSeq.get(row.task_id) ?? 0) + 1;
      if (row.seq !== expectedSeq) {
        diagnosis.push({
          code: row.seq > expectedSeq ? "seq_gap" : "seq_out_of_order",
          offset: row.offset,
          taskId: row.task_id,
          seq: row.seq,
          detail: `expected seq ${expectedSeq}`,
        });
      }
      lastSeq.set(row.task_id, row.seq);

      if ((row.prev_hash ?? null) !== prevHash) {
        diagnosis.push({
          code: "prev_hash_mismatch",
          offset: row.offset,
          taskId: row.task_id,
          seq: row.seq,
          detail: "does not link to the previous stored hash",
        });
      }

      if (row.record === null) {
        diagnosis.push({
          code: "unreadable_record",
          offset: row.offset,
          taskId: row.task_id,
          seq: row.seq,
          detail: "canonical record is missing",
        });
      } else {
        let event: AnyEvent | null = null;
        try {
          event = decodeEvent(row.record);
        } catch (error) {
          diagnosis.push({
            code: "unreadable_record",
            offset: row.offset,
            taskId: row.task_id,
            seq: row.seq,
            detail: error instanceof Error ? error.message : String(error),
          });
        }
        if (event !== null) {
          const mismatch = columnMismatch(row, event);
          if (mismatch !== null) {
            diagnosis.push({
              code: "column_mismatch",
              offset: row.offset,
              taskId: row.task_id,
              seq: row.seq,
              detail: `column "${mismatch}" disagrees with the canonical record`,
            });
          }
        }
        if (row.hash !== eventHash(prevHash, row.record)) {
          diagnosis.push({
            code: "hash_mismatch",
            offset: row.offset,
            taskId: row.task_id,
            seq: row.seq,
            detail: "stored hash does not commit to the previous hash and record",
          });
        }
      }
      prevHash = row.hash;
    }

    const meta = this.meta();
    const last = rows.length === 0 ? null : rows[rows.length - 1];
    const actualOffset = last?.offset ?? 0;
    const actualHash = last?.hash ?? "";
    if (rows.length !== meta.eventCount) {
      diagnosis.push({
        code: "event_count_mismatch",
        detail: `${rows.length} rows stored, meta records ${meta.eventCount}`,
      });
    }
    if (actualOffset !== meta.headOffset || actualHash !== meta.headHash) {
      diagnosis.push({
        code: "head_mismatch",
        detail:
          `log ends at offset ${actualOffset} (${actualHash || "no hash"}), ` +
          `meta head is offset ${meta.headOffset} (${meta.headHash || "no hash"}); ` +
          "events may have been truncated from the tail",
      });
    }

    return {
      ok: diagnosis.length === 0,
      eventCount: rows.length,
      head: { offset: actualOffset, hash: actualHash },
      diagnosis,
    };
  }

  /** Replay in memory and compare with the stored projection. Read-only. */
  verifyProjection(): StoreDiagnosis[] {
    this.assertOpen();
    return compareProjections(readProjectionRows(this.db), expectedProjectionRows(this.db));
  }

  /** Idempotent per (project, task, code, message); returns 0 when already present. */
  recordDiagnostic(input: DiagnosticInput): number {
    this.assertOpen();
    const row = this.db
      .query(
        "INSERT INTO diagnostics (project, node_id, task_id, code, message, detail, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
      )
      .get(
        input.project,
        input.nodeId ?? null,
        input.taskId ?? null,
        input.code,
        input.message,
        input.detail ?? null,
        input.ts ?? this.now(),
      ) as { id: number } | null;
    return row?.id ?? 0;
  }

  listDiagnostics(project: string): DiagnosticRow[] {
    this.assertOpen();
    return this.db
      .query("SELECT * FROM diagnostics WHERE project = ? ORDER BY id")
      .all(project) as DiagnosticRow[];
  }

  stats(): StoreStats {
    this.assertOpen();
    const events = this.eventCount();
    const tasks = this.db
      .query("SELECT COUNT(*) AS count FROM tasks WHERE node_id NOT LIKE 'integration:%'")
      .get() as { count: number };
    const pageCount = this.db.query("PRAGMA page_count").get() as { page_count: number };
    const pageSize = this.db.query("PRAGMA page_size").get() as { page_size: number };
    const meta = this.meta();
    return {
      schemaVersion: SCHEMA_VERSION,
      events,
      tasks: tasks.count,
      bytes: pageCount.page_count * pageSize.page_size,
      headOffset: meta.headOffset,
      headHash: meta.headHash,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private now(): string {
    return (this.options.now ?? (() => new Date().toISOString()))();
  }

  private decodeRow(row: { offset: number; record: string | null }): AnyEvent {
    if (row.record === null) {
      throw new StoreLayoutError(
        `event at offset ${row.offset} has no canonical record; reopen with a current build to migrate`,
      );
    }
    return decodeEvent(row.record);
  }

  private eventRows(filter: StoredEventFilter): RawEventRow[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.afterOffset !== undefined) {
      where.push("offset > ?");
      params.push(filter.afterOffset);
    }
    if (filter.throughOffset !== undefined) {
      where.push("offset <= ?");
      params.push(filter.throughOffset);
    }
    if (filter.taskId !== undefined) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.project !== undefined) {
      where.push("project = ?");
      params.push(filter.project);
    }
    if (filter.types !== undefined && filter.types.length > 0) {
      where.push(`type IN (${filter.types.map(() => "?").join(", ")})`);
      params.push(...filter.types);
    }
    const limit = filter.limit === undefined ? "" : " LIMIT ?";
    if (filter.limit !== undefined) params.push(filter.limit);
    const sql =
      "SELECT offset, record, task_id AS taskId FROM events" +
      (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY offset" +
      limit;
    return this.db.query(sql).all(...params) as RawEventRow[];
  }

  private readRow(taskId: string): ProjectionRow | null {
    return this.db
      .query(`SELECT ${PROJECTION_COLUMNS} FROM tasks WHERE task_id = ?`)
      .get(taskId) as ProjectionRow | null;
  }

  private saveProjection(row: ProjectionRow): void {
    this.db
      .query(
        "INSERT INTO tasks (" +
          PROJECTION_COLUMNS +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(task_id) DO UPDATE SET project = excluded.project, " +
          "node_id = excluded.node_id, state = excluded.state, attempt = excluded.attempt, " +
          "lease_epoch = excluded.lease_epoch, seq = excluded.seq, version = excluded.version, " +
          "spec_hash = excluded.spec_hash, priority = excluded.priority, " +
          "worker_id = excluded.worker_id, evidence = excluded.evidence, " +
          "approval = excluded.approval, failure = excluded.failure, " +
          "updated_at = excluded.updated_at",
      )
      .run(
        row.task_id,
        row.project,
        row.node_id,
        row.state,
        row.attempt,
        row.lease_epoch,
        row.seq,
        row.version,
        row.spec_hash,
        row.priority,
        row.worker_id,
        row.evidence,
        row.approval,
        row.failure,
        row.updated_at,
      );
  }

  private meta(): { headOffset: number; headHash: string; eventCount: number } {
    const rows = this.db.query("SELECT key, value FROM store_meta").all() as {
      key: string;
      value: string;
    }[];
    const map = new Map(rows.map((row) => [row.key, row.value]));
    return {
      headOffset: Number(map.get("chain_head_offset") ?? "0"),
      headHash: map.get("chain_head_hash") ?? "",
      eventCount: Number(map.get("event_count") ?? "0"),
    };
  }

  private setMeta(value: { headOffset: number; headHash: string; eventCount: number }): void {
    const update = this.db.query(
      "INSERT INTO store_meta (key, value) VALUES (?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    update.run("chain_head_offset", String(value.headOffset));
    update.run("chain_head_hash", value.headHash);
    update.run("event_count", String(value.eventCount));
  }
}

interface PlanRow {
  plan_id: string;
  project: string;
  hash: string;
  path: string | null;
  registered_at: string;
  document: string;
}

function planFromRow(row: PlanRow): StoredPlanRecord {
  return {
    planId: row.plan_id,
    project: row.project,
    hash: row.hash,
    path: row.path,
    registeredAt: row.registered_at,
    document: row.document,
  };
}

interface LeaseRow {
  task_id: string;
  project: string;
  node_id: string;
  epoch: number;
  owner: string;
  attempt: number;
  pid: number | null;
  pgid: number | null;
  pid_start: string | null;
  host: string;
  boot_id: string | null;
  started_at: string;
  heartbeat_at: string;
  expires_at: string;
}

const LEASE_SELECT =
  "SELECT l.task_id, t.project, t.node_id, l.epoch, l.owner, l.attempt, l.pid, l.pgid, " +
  "l.pid_start, l.host, l.boot_id, l.started_at, l.heartbeat_at, l.expires_at " +
  "FROM leases l JOIN tasks t ON t.task_id = l.task_id";

function leaseFromRow(row: LeaseRow): LeaseRecord {
  return {
    taskId: row.task_id,
    project: row.project,
    nodeId: row.node_id,
    epoch: row.epoch,
    owner: row.owner,
    attempt: row.attempt,
    pid: row.pid,
    pgid: row.pgid,
    pidStart: row.pid_start,
    host: row.host,
    bootId: row.boot_id,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

interface AttemptRow {
  task_id: string;
  attempt: number;
  state: string;
  worktree: string | null;
  branch: string | null;
  repo: string | null;
  base_sha: string | null;
  head_sha: string | null;
  started_at: string | null;
  ended_at: string | null;
  failure: string | null;
  quarantined: string | null;
}

function attemptFromRow(row: AttemptRow): AttemptRecord {
  return {
    taskId: row.task_id,
    attempt: row.attempt,
    state: row.state,
    worktree: row.worktree,
    branch: row.branch,
    repo: row.repo,
    baseSha: row.base_sha,
    headSha: row.head_sha,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    failure: row.failure,
    quarantined: row.quarantined,
  };
}

function columnMismatch(row: EventRow, event: AnyEvent): string | null {
  if (row.seq !== event.seq) return "seq";
  if (row.ts !== event.ts) return "ts";
  if (row.type !== event.type) return "type";
  if (row.project !== event.project) return "project";
  if (row.task_id !== event.taskId) return "task_id";
  if (row.attempt !== event.attempt) return "attempt";
  if (row.lease_epoch !== event.leaseEpoch) return "lease_epoch";
  if (row.actor_kind !== event.actor.kind) return "actor_kind";
  if (row.actor_id !== event.actor.id) return "actor_id";
  if (row.reason !== event.reason) return "reason";
  if (row.idempotency_key !== event.idempotencyKey) return "idempotency_key";
  if ((row.caused_by ?? null) !== event.causedBy) return "caused_by";
  if (row.payload !== canonicalJson(event.payload)) return "payload";
  return null;
}

function checkIntegrity(db: Database): void {
  const row = db.query("PRAGMA integrity_check").get() as Record<string, unknown> | null;
  const values = row === null ? [] : Object.values(row).map((value) => String(value));
  if (values.length === 1 && values[0] === "ok") return;
  throw new StoreIntegrityError(
    [{ code: "sqlite_integrity", detail: values.join("; ") || "integrity_check returned nothing" }],
    "chain",
    "SQLite integrity_check failed",
  );
}

const READ_ONLY_OPEN_TIMEOUT_MS = 5000;
const READ_ONLY_OPEN_POLL_MS = 20;

/** The writer is mid-initialization or mid-migration; another attempt may succeed. */
class StoreNotReadyError extends Error {
  constructor(readonly original: unknown) {
    super("store is still initializing");
    this.name = "StoreNotReadyError";
  }
}

const RETRYABLE_SQLITE_CODES: Readonly<Record<string, true>> = {
  SQLITE_BUSY: true,
  SQLITE_LOCKED: true,
  SQLITE_CANTOPEN: true,
  SQLITE_NOTADB: true,
};

function isRetryableSqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && RETRYABLE_SQLITE_CODES[code] === true;
}

function openStoreReadOnlyOnce(path: string, busyTimeoutMs: number): EventStore {
  let db: Database | null = null;
  try {
    db = existsSync(`${path}-wal`)
      ? new Database(path, { create: false, readonly: true })
      : new Database(
          `${pathToFileURL(path).href}?immutable=1`,
          sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
        );
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const tables = listUserTables(db);
    if (tables.length === 0) {
      throw new StoreNotReadyError(new StoreLayoutError("database has no schema tables"));
    }
    if (!hasTable(db, "schema_migrations")) {
      throw new StoreLayoutError(
        `found tables ${tables.join(", ")} but no schema_migrations; refusing to read it`,
      );
    }
    const storedVersion = readSchemaVersion(db);
    const userVersionRow = db.query("PRAGMA user_version").get() as { user_version: number } | null;
    const userVersion = userVersionRow?.user_version ?? 0;
    if (storedVersion > SCHEMA_VERSION || userVersion > SCHEMA_VERSION) {
      throw new StoreVersionError(Math.max(storedVersion, userVersion), SCHEMA_VERSION);
    }
    if (storedVersion === 0) {
      throw new StoreLayoutError("schema_migrations exists but records no version");
    }
    if (storedVersion !== SCHEMA_VERSION || userVersion !== SCHEMA_VERSION) {
      const error = new StoreLayoutError(
        `store schema version ${Math.max(storedVersion, userVersion)} needs migration; ` +
          `start the daemon once to upgrade it to ${SCHEMA_VERSION}`,
      );
      if (Math.max(storedVersion, userVersion) < SCHEMA_VERSION) {
        throw new StoreNotReadyError(error);
      }
      throw error;
    }
    return new EventStore(db, path, { verifyChain: false, verifyProjection: false });
  } catch (error) {
    try {
      db?.close();
    } catch {
      // the connection may already be unusable
    }
    if (error instanceof StoreNotReadyError) throw error;
    if (isRetryableSqliteError(error)) throw new StoreNotReadyError(error);
    throw error;
  }
}

/**
 * Open an existing store for read-only queries. Never creates, migrates or
 * writes the database: when no WAL is present the file is opened immutable so
 * SQLite does not create `-shm`/`-wal` sidecars; while a writer is active its
 * WAL is read through a read-only connection with a busy timeout. A writer
 * creating or migrating the store exposes intermediate states briefly, so
 * transparently retry those transient errors instead of failing a read.
 */
export function openStoreReadOnly(path: string): EventStore {
  const deadline = Date.now() + READ_ONLY_OPEN_TIMEOUT_MS;
  for (;;) {
    try {
      return openStoreReadOnlyOnce(path, Math.max(1, deadline - Date.now()));
    } catch (error) {
      if (!(error instanceof StoreNotReadyError)) throw error;
      if (Date.now() >= deadline) throw error.original;
      Bun.sleepSync(Math.min(READ_ONLY_OPEN_POLL_MS, Math.max(1, deadline - Date.now())));
    }
  }
}

/**
 * Open (or create) a store. The file is only initialised or migrated after the
 * stored schema version is proven compatible; an unknown future version is
 * refused before any pragma can rewrite the file.
 */
export function openStore(path: string, options: OpenStoreOptions = {}): EventStore {
  const db = new Database(path, { create: true, readwrite: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const tables = listUserTables(db);
    const isFresh = tables.length === 0;
    if (!isFresh && !hasTable(db, "schema_migrations")) {
      throw new StoreLayoutError(
        `found tables ${tables.join(", ")} but no schema_migrations; refusing to touch it`,
      );
    }
    const storedVersion = readSchemaVersion(db);
    const userVersionRow = db.query("PRAGMA user_version").get() as { user_version: number } | null;
    const userVersion = userVersionRow?.user_version ?? 0;
    if (storedVersion > SCHEMA_VERSION || userVersion > SCHEMA_VERSION) {
      throw new StoreVersionError(Math.max(storedVersion, userVersion), SCHEMA_VERSION);
    }
    if (!isFresh && storedVersion === 0) {
      throw new StoreLayoutError("schema_migrations exists but records no version");
    }

    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = FULL");
    db.run("PRAGMA foreign_keys = ON");
    checkIntegrity(db);

    const migrated = storedVersion < SCHEMA_VERSION;
    if (migrated) {
      const now = (options.now ?? (() => new Date().toISOString()))();
      applyMigrations(db, storedVersion, now);
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }

    const store = new EventStore(db, path, options);
    if (options.verifyChain !== false) {
      const chain = store.verifyChain();
      if (!chain.ok) {
        throw new StoreIntegrityError(
          chain.diagnosis,
          "chain",
          "event hash chain verification failed; the store is read-only until a human repairs it",
        );
      }
    }
    // The projection is derived; a schema migration proves the log first and
    // then rebuilds from zero rather than trusting rows written by old code.
    if (migrated) store.rebuildProjection();
    if (options.verifyProjection !== false) {
      const drift = store.verifyProjection();
      if (drift.length > 0) {
        throw new StoreIntegrityError(
          drift,
          "projection",
          "the stored projection does not match a replay of the event log; run rebuildProjection explicitly",
        );
      }
    }
    return store;
  } catch (error) {
    try {
      db.close();
    } catch {
      // the connection may already be unusable
    }
    throw error;
  }
}
