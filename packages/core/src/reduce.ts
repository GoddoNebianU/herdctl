import {
  EventValidationError,
  ProtocolError,
  StaleAttemptError,
  StaleEpochError,
  TerminalStateError,
} from "./errors";
import {
  APPROVAL_ACTIONS,
  type ApprovalPayload,
  type EventActor,
  type EventBase,
  type TaskEvent,
  type VerificationManifestInput,
} from "./events";
import {
  assertReopen,
  assertTransition,
  isTerminalState,
  type TaskState,
} from "./task";

/** Projection schema version, independent from the event schema version. */
export const PROJECTION_VERSION = 1;

export interface VerificationEvidence extends VerificationManifestInput {
  /** Green checks, clean scope, verified artifacts, `gate: auto`. */
  autoReady: boolean;
}

export interface RecordedApproval {
  action: ApprovalPayload["action"];
  actor: EventActor;
  reason: string;
  seq: number;
}

export interface RecordedFailure {
  code: string;
  message: string;
  retryable: boolean;
  seq: number;
}

export interface TaskProjection {
  v: typeof PROJECTION_VERSION;
  taskId: string;
  project: string;
  nodeId: string;
  state: TaskState;
  attempt: number;
  leaseEpoch: number;
  /** Last applied event sequence. */
  seq: number;
  /** Number of applied events; optimistic concurrency uses this like the SQL `version`. */
  version: number;
  specHash: string;
  priority: number;
  /** Identity observed starting the current attempt; approvals must differ from it. */
  workerId: string | null;
  evidence: VerificationEvidence | null;
  approval: RecordedApproval | null;
  failure: RecordedFailure | null;
}

function copy(projection: TaskProjection): TaskProjection {
  return { ...projection };
}

function applied(projection: TaskProjection, event: EventBase): TaskProjection {
  const next = copy(projection);
  next.seq = event.seq;
  next.version += 1;
  return next;
}

function assertLiveLease(projection: TaskProjection, event: TaskEvent): void {
  if (event.attempt !== projection.attempt || event.leaseEpoch !== projection.leaseEpoch) {
    throw new EventValidationError(
      "stale_lease",
      `event lease ${event.attempt}:${event.leaseEpoch} does not match live lease ` +
        `${projection.attempt}:${projection.leaseEpoch}`,
    );
  }
}

function isGreen(evidence: VerificationManifestInput): boolean {
  const greenChecks =
    evidence.checks.length > 0 &&
    evidence.checks.every(
      (check) =>
        check.exitCode === 0 &&
        check.timedOut !== true &&
        typeof check.evidenceHash === "string" &&
        check.evidenceHash.length > 0,
    );
  const artifactsOk =
    evidence.artifacts.every((artifact) => artifact.verified && artifact.sha256.length > 0);
  return greenChecks && artifactsOk && evidence.scopeClean;
}

function requireState(projection: TaskProjection, allowed: readonly TaskState[], event: TaskEvent): void {
  if (!allowed.includes(projection.state)) {
    throw new EventValidationError(
      "illegal_event_for_state",
      `${event.type} is not allowed while the task is ${projection.state}`,
    );
  }
}

/** Audit events advance the log without changing task state. */
const AUDIT_STATES: readonly TaskState[] = [
  "proposed",
  "queued",
  "leased",
  "running",
  "verifying",
  "awaiting_approval",
  "blocked",
];

type CreatedEvent = Extract<TaskEvent, { type: "task.created" }>;

function createProjection(event: CreatedEvent): TaskProjection {
  const created = event.payload;
  return {
    v: PROJECTION_VERSION,
    taskId: event.taskId,
    project: event.project,
    nodeId: created.nodeId,
    state: "proposed",
    attempt: event.attempt,
    leaseEpoch: event.leaseEpoch,
    seq: event.seq,
    version: 1,
    specHash: created.specHash,
    priority: created.priority,
    workerId: null,
    evidence: null,
    approval: null,
    failure: null,
  };
}

/**
 * Apply one event to a projection. Duplicate deliveries (`seq` at or below the
 * last applied sequence) are idempotent no-ops; everything else either advances
 * state or throws a typed error. Pure: the input projection is never mutated.
 */
export function applyTaskEvent(
  current: TaskProjection | null,
  event: TaskEvent,
): TaskProjection {
  if (current === null) {
    if (event.type !== "task.created") {
      throw new EventValidationError(
        "out_of_order",
        `the first event must be task.created, got ${event.type}`,
      );
    }
    return createProjection(event);
  }

  if (event.seq <= current.seq) return current;

  if (event.project !== current.project || event.taskId !== current.taskId) {
    throw new EventValidationError(
      "task_mismatch",
      `event for ${event.project}/${event.taskId} cannot be applied to ${current.project}/${current.taskId}`,
    );
  }
  if (event.attempt < current.attempt) throw new StaleAttemptError(event.attempt, current.attempt);
  if (event.leaseEpoch < current.leaseEpoch) {
    throw new StaleEpochError(event.leaseEpoch, current.leaseEpoch);
  }
  if (event.type === "task.created") {
    throw new EventValidationError("duplicate_creation", "task.created appeared more than once");
  }

  if (event.type === "task.reopened") {
    assertReopen(current.state, current.attempt, event.attempt, event.type);
    const next = applied(current, event);
    next.state = "queued";
    next.attempt = event.attempt;
    next.leaseEpoch = event.leaseEpoch;
    next.workerId = null;
    next.evidence = null;
    next.approval = null;
    next.failure = null;
    return next;
  }

  if (isTerminalState(current.state)) {
    throw new TerminalStateError(current.state, event.type);
  }

  switch (event.type) {
    case "task.admitted": {
      assertTransition(current.state, "queued", event.type);
      const next = applied(current, event);
      next.state = "queued";
      return next;
    }
    case "task.leased": {
      assertTransition(current.state, "leased", event.type);
      if (event.leaseEpoch <= current.leaseEpoch) {
        throw new EventValidationError(
          "epoch_not_advanced",
          `task.leased must advance the lease epoch past ${current.leaseEpoch}`,
        );
      }
      const next = applied(current, event);
      next.state = "leased";
      next.leaseEpoch = event.leaseEpoch;
      return next;
    }
    case "task.started": {
      assertTransition(current.state, "running", event.type);
      const next = applied(current, event);
      next.state = "running";
      if (event.actor.kind === "agent") next.workerId = event.actor.id;
      return next;
    }
    case "task.settled": {
      requireState(current, ["running"], event);
      assertLiveLease(current, event);
      assertTransition(current.state, "verifying", event.type);
      const next = applied(current, event);
      next.state = "verifying";
      return next;
    }
    case "verification.completed": {
      requireState(current, ["verifying"], event);
      const manifest = event.payload;
      const autoReady = manifest.gate === "auto" && isGreen(manifest);
      const next = applied(current, event);
      next.evidence = { ...manifest, autoReady };
      if (!autoReady) {
        assertTransition(current.state, "awaiting_approval", event.type);
        next.state = "awaiting_approval";
      }
      return next;
    }
    case "approval.granted": {
      if (event.payload.action !== "complete") {
        // Push/merge authorizations are audit records, not task transitions.
        // Completion still uses the original approval gate.
        requireState(current, AUDIT_STATES, event);
        return applied(current, event);
      }
      requireState(current, ["awaiting_approval"], event);
      if (event.actor.kind !== "human" && event.actor.kind !== "agent") {
        throw new ProtocolError(
          "invalid_approver",
          `approval.granted requires a human or reviewer identity, got ${event.actor.kind}`,
        );
      }
      if (current.workerId !== null && event.actor.id === current.workerId) {
        throw new ProtocolError(
          "self_approval",
          `agent ${event.actor.id} cannot approve its own task`,
        );
      }
      const payload = event.payload;
      const next = applied(current, event);
      next.approval = {
        action: payload.action,
        actor: event.actor,
        reason: payload.reason ?? "",
        seq: event.seq,
      };
      return next;
    }
    case "approval.rejected": {
      if (event.payload.action !== "complete") {
        requireState(current, AUDIT_STATES, event);
        return applied(current, event);
      }
      assertTransition(current.state, "failed", event.type);
      const payload = event.payload;
      const next = applied(current, event);
      next.state = "failed";
      next.failure = {
        code: "approval_rejected",
        message: payload.reason ?? "approval rejected",
        retryable: true,
        seq: event.seq,
      };
      return next;
    }
    case "task.succeeded": {
      if (current.state === "verifying") {
        if (!current.evidence?.autoReady || current.evidence.gate !== "auto") {
          throw new ProtocolError(
            "missing_evidence",
            "task.succeeded from verifying needs green auto-gate verification evidence",
          );
        }
      } else if (current.state === "awaiting_approval") {
        if (current.approval === null || current.approval.action !== "complete") {
          throw new ProtocolError(
            "approval_required",
            "task.succeeded from awaiting_approval needs a recorded complete approval",
          );
        }
      }
      assertTransition(current.state, "succeeded", event.type);
      const next = applied(current, event);
      next.state = "succeeded";
      return next;
    }
    case "task.failed": {
      assertTransition(current.state, "failed", event.type);
      const payload = event.payload;
      const next = applied(current, event);
      next.state = "failed";
      next.failure = { ...payload, seq: event.seq };
      return next;
    }
    case "task.blocked": {
      assertTransition(current.state, "blocked", event.type);
      const next = applied(current, event);
      next.state = "blocked";
      return next;
    }
    case "task.unblocked": {
      assertTransition(current.state, "queued", event.type);
      const next = applied(current, event);
      next.state = "queued";
      return next;
    }
    case "task.retried": {
      assertTransition(current.state, "queued", event.type);
      if (event.attempt !== current.attempt + 1) {
        throw new EventValidationError(
          "attempt_mismatch",
          `task.retried must start attempt ${current.attempt + 1}, got ${event.attempt}`,
        );
      }
      const next = applied(current, event);
      next.state = "queued";
      next.attempt = event.attempt;
      next.leaseEpoch = event.leaseEpoch;
      next.workerId = null;
      next.evidence = null;
      next.approval = null;
      next.failure = null;
      return next;
    }
    case "task.canceled": {
      assertTransition(current.state, "canceled", event.type);
      const next = applied(current, event);
      next.state = "canceled";
      return next;
    }
    case "task.skipped": {
      assertTransition(current.state, "skipped", event.type);
      const next = applied(current, event);
      next.state = "skipped";
      return next;
    }
    case "approval.requested":
    case "approval.used":
    case "approval.expired": {
      // Security audit records advance the log and nothing else.
      requireState(current, AUDIT_STATES, event);
      return applied(current, event);
    }
    case "agent.transport": {
      // Transport observations advance the log and nothing else. They are
      // audit evidence, never a state transition.
      requireState(current, ["leased", "running", "verifying"], event);
      return applied(current, event);
    }
    default:
      throw new EventValidationError("unsupported_event_type", "unsupported event type");
  }
}

/** Fold a log into its projection. Replay is deterministic: same input, same output. */
export function foldTaskEvents(events: readonly TaskEvent[]): TaskProjection | null {
  let projection: TaskProjection | null = null;
  for (const event of events) projection = applyTaskEvent(projection, event);
  return projection;
}

export function isApprovalAction(value: unknown): value is ApprovalPayload["action"] {
  return typeof value === "string" && (APPROVAL_ACTIONS as readonly string[]).includes(value);
}
