import {
  ProtocolError,
  UnsupportedVersionError,
} from "./errors";
import { PLAN_GATES, type PlanGate } from "./plan";
import {
  parseAgentReport,
  type AgentReport,
  type LeaseRef,
} from "./report";
import {
  fail,
  isObject,
  readBool,
  readInt,
  readIsoTimestamp,
  readNumber,
  readObject,
  readOptionalString,
  readString,
  readStringArray,
} from "./validate";

/** Lifecycle event schema version. Unknown versions are rejected, never guessed. */
export const EVENT_SCHEMA_VERSION = 1;

export const ACTOR_KINDS = ["human", "agent", "daemon", "plugin"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const APPROVAL_ACTIONS = ["complete", "push", "merge", "delete"] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const TASK_EVENT_TYPES = [
  "task.created",
  "task.admitted",
  "task.leased",
  "task.started",
  "task.reported",
  "task.input_answered",
  "verification.completed",
  "approval.granted",
  "approval.rejected",
  "task.succeeded",
  "task.failed",
  "task.blocked",
  "task.unblocked",
  "task.retried",
  "task.reopened",
  "task.canceled",
  "task.skipped",
  "agent.transport",
] as const;

/**
 * Bounded supervisor-level transport observations (RFC §4.3). Raw protocol
 * frames and token deltas are not events: they belong to attempt logs. These
 * records are the audit trail a scheduler can reason about.
 */
export const TRANSPORT_EVENT_KINDS = [
  "spawned",
  "ready",
  "prompt",
  "turn",
  "steer",
  "abort",
  "settle",
  "exit",
  "heartbeat",
  "state",
  "budget",
  "protocol_error",
] as const;

export type TransportEventKind = (typeof TRANSPORT_EVENT_KINDS)[number];

export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

export interface EventActor {
  kind: ActorKind;
  id: string;
}

export interface VerificationCheck {
  name: string | null;
  command: string;
  exitCode: number;
  evidenceHash: string | null;
  /** A check that hit its hard timeout is never green, even if it exits 0. */
  timedOut?: boolean;
  durationMs?: number;
  signal?: string | null;
  /** Evidence-relative paths; the manifest directory is the base. */
  stdoutPath?: string | null;
  stderrPath?: string | null;
}

export interface VerificationArtifact {
  path: string;
  sha256: string;
  verified: boolean;
  bytes?: number;
  /** Why an artifact failed verification (missing, hash_mismatch, ...). */
  reason?: string | null;
}

export interface VerificationManifestInput {
  gate: PlanGate;
  checks: VerificationCheck[];
  artifacts: VerificationArtifact[];
  scopeClean: boolean;
  changedPaths: string[];
  /** Exact revision and environment the checks ran against. */
  headSha?: string;
  dirtyHash?: string;
  envHash?: string;
  /** sha256 of the sealed evidence manifest; the event is the anchor. */
  manifestHash?: string;
  startedAt?: string;
  endedAt?: string;
  verifier?: EventActor;
  verdict?: "approved" | "rejected";
}

export interface TaskCreatedPayload {
  nodeId: string;
  specHash: string;
  priority: number;
}

export interface TaskAdmittedPayload {}

export interface TaskLeasedPayload {
  owner: string;
  epoch: number;
  pid?: number;
  expiresAt?: string;
}

export interface TaskStartedPayload {
  pid?: number;
  pgid?: number;
  /** `/proc/<pid>/stat` start time, to defeat pid reuse on recovery. */
  pidStart?: number;
}

export interface AgentTransportPayload {
  kind: TransportEventKind;
  summary: string;
  pid?: number;
  exitCode?: number;
  signal?: string;
  costUsd?: number;
  tokens?: number;
  turns?: number;
}

export interface TaskReportedPayload {
  report: AgentReport;
}

export interface TaskInputAnsweredPayload {
  answer: string;
}

export interface ApprovalPayload {
  action: ApprovalAction;
  reason?: string;
}

export interface TaskSucceededPayload {
  summary?: string;
}

export interface TaskFailedPayload {
  code: string;
  message: string;
  retryable: boolean;
}

export interface TaskBlockedPayload {
  reason: string;
}

export interface TaskUnblockedPayload {
  reason?: string;
}

export interface TaskReasonPayload {
  reason: string;
}

export interface TaskSkippedPayload {
  reason: string;
}

export interface TaskEventPayloads {
  "task.created": TaskCreatedPayload;
  "task.admitted": TaskAdmittedPayload;
  "task.leased": TaskLeasedPayload;
  "task.started": TaskStartedPayload;
  "task.reported": TaskReportedPayload;
  "task.input_answered": TaskInputAnsweredPayload;
  "verification.completed": VerificationManifestInput;
  "approval.granted": ApprovalPayload;
  "approval.rejected": ApprovalPayload;
  "task.succeeded": TaskSucceededPayload;
  "task.failed": TaskFailedPayload;
  "task.blocked": TaskBlockedPayload;
  "task.unblocked": TaskUnblockedPayload;
  "task.retried": TaskReasonPayload;
  "task.reopened": TaskReasonPayload;
  "task.canceled": TaskReasonPayload;
  "task.skipped": TaskSkippedPayload;
  "agent.transport": AgentTransportPayload;
}

export interface TaskEventBase {
  v: typeof EVENT_SCHEMA_VERSION;
  /** Monotonic, gapless position in the task's log. */
  seq: number;
  ts: string;
  project: string;
  /** `<project>/<node>`. */
  taskId: string;
  attempt: number;
  leaseEpoch: number;
  actor: EventActor;
  /** Who/what triggered the event; empty only when the event is self-evident. */
  reason: string;
  idempotencyKey: string;
  /** Sequence of the triggering event, or null for an external command. */
  causedBy: number | null;
}

export type TaskEvent = {
  [T in TaskEventType]: TaskEventBase & { type: T; payload: TaskEventPayloads[T] };
}[TaskEventType];

const EVENT_KEYS: Readonly<Record<string, true>> = {
  v: true,
  seq: true,
  ts: true,
  type: true,
  project: true,
  taskId: true,
  attempt: true,
  leaseEpoch: true,
  actor: true,
  reason: true,
  idempotencyKey: true,
  causedBy: true,
  payload: true,
};

const ACTOR_KEYS: Readonly<Record<string, true>> = { kind: true, id: true };

export function isTaskEventType(value: unknown): value is TaskEventType {
  return typeof value === "string" && (TASK_EVENT_TYPES as readonly string[]).includes(value);
}

export function taskIdFor(project: string, nodeId: string): string {
  return `${project}/${nodeId}`;
}

function readActor(value: unknown): EventActor {
  const raw = readObject(value, "event.actor");
  for (const key of Object.keys(raw)) {
    if (ACTOR_KEYS[key] !== true) fail("invalid_event", `event.actor has unknown field "${key}"`);
  }
  const kind = readString(raw.kind, "event.actor.kind");
  if (!(ACTOR_KINDS as readonly string[]).includes(kind)) {
    fail("invalid_event", `event.actor.kind must be one of ${ACTOR_KINDS.join(", ")}`);
  }
  return { kind: kind as ActorKind, id: readString(raw.id, "event.actor.id") };
}

function readApproval(value: unknown, label: string): ApprovalPayload {
  const raw = readObject(value, label);
  const action = readString(raw.action, `${label}.action`);
  if (!(APPROVAL_ACTIONS as readonly string[]).includes(action)) {
    fail("invalid_event", `${label}.action must be one of ${APPROVAL_ACTIONS.join(", ")}`);
  }
  const reason = readOptionalString(raw.reason, `${label}.reason`);
  return { action: action as ApprovalAction, ...(reason === undefined ? {} : { reason }) };
}

function readCheck(value: unknown, label: string): VerificationCheck {
  const raw = readObject(value, label);
  const name =
    raw.name === undefined || raw.name === null ? null : readString(raw.name, `${label}.name`);
  const evidenceHash =
    raw.evidenceHash === undefined || raw.evidenceHash === null
      ? null
      : readString(raw.evidenceHash, `${label}.evidenceHash`);
  return {
    name,
    command: readString(raw.command, `${label}.command`),
    exitCode: readInt(raw.exitCode, `${label}.exitCode`, -255),
    evidenceHash,
    ...(raw.timedOut === undefined
      ? {}
      : { timedOut: readBool(raw.timedOut, `${label}.timedOut`) }),
    ...(raw.durationMs === undefined
      ? {}
      : { durationMs: readInt(raw.durationMs, `${label}.durationMs`, 0) }),
    ...(raw.signal === undefined
      ? {}
      : { signal: raw.signal === null ? null : readString(raw.signal, `${label}.signal`) }),
    ...(raw.stdoutPath === undefined
      ? {}
      : {
          stdoutPath:
            raw.stdoutPath === null ? null : readString(raw.stdoutPath, `${label}.stdoutPath`),
        }),
    ...(raw.stderrPath === undefined
      ? {}
      : {
          stderrPath:
            raw.stderrPath === null ? null : readString(raw.stderrPath, `${label}.stderrPath`),
        }),
  };
}

function readArtifact(value: unknown, label: string): VerificationArtifact {
  const raw = readObject(value, label);
  return {
    path: readString(raw.path, `${label}.path`),
    sha256: raw.sha256 === "" ? "" : readString(raw.sha256, `${label}.sha256`),
    verified: readBool(raw.verified, `${label}.verified`),
    ...(raw.bytes === undefined ? {} : { bytes: readInt(raw.bytes, `${label}.bytes`, 0) }),
    ...(raw.reason === undefined
      ? {}
      : { reason: raw.reason === null ? null : readString(raw.reason, `${label}.reason`) }),
  };
}

function readManifest(value: unknown): VerificationManifestInput {
  const raw = readObject(value, "verification payload");
  const gate = readString(raw.gate, "verification.gate");
  if (!(PLAN_GATES as readonly string[]).includes(gate)) {
    fail("invalid_event", `verification.gate must be one of ${PLAN_GATES.join(", ")}`);
  }
  const checksRaw = raw.checks;
  if (!Array.isArray(checksRaw)) fail("invalid_event", "verification.checks must be an array");
  const artifactsRaw = raw.artifacts;
  if (!Array.isArray(artifactsRaw)) fail("invalid_event", "verification.artifacts must be an array");
  const verifier = raw.verifier === undefined ? undefined : readActor(raw.verifier);
  let verdict: "approved" | "rejected" | undefined;
  if (raw.verdict !== undefined) {
    if (raw.verdict !== "approved" && raw.verdict !== "rejected") {
      fail("invalid_event", 'verification.verdict must be "approved" or "rejected"');
    }
    verdict = raw.verdict;
  }
  return {
    gate: gate as PlanGate,
    checks: checksRaw.map((entry, index) => readCheck(entry, `verification.checks[${index}]`)),
    artifacts: artifactsRaw.map((entry, index) =>
      readArtifact(entry, `verification.artifacts[${index}]`),
    ),
    scopeClean: readBool(raw.scopeClean, "verification.scopeClean"),
    changedPaths:
      raw.changedPaths === undefined
        ? []
        : readStringArray(raw.changedPaths, "verification.changedPaths"),
    ...(raw.headSha === undefined
      ? {}
      : { headSha: readString(raw.headSha, "verification.headSha") }),
    ...(raw.dirtyHash === undefined
      ? {}
      : { dirtyHash: readString(raw.dirtyHash, "verification.dirtyHash") }),
    ...(raw.envHash === undefined
      ? {}
      : { envHash: readString(raw.envHash, "verification.envHash") }),
    ...(raw.manifestHash === undefined
      ? {}
      : { manifestHash: readString(raw.manifestHash, "verification.manifestHash") }),
    ...(raw.startedAt === undefined
      ? {}
      : { startedAt: readIsoTimestamp(raw.startedAt, "verification.startedAt") }),
    ...(raw.endedAt === undefined
      ? {}
      : { endedAt: readIsoTimestamp(raw.endedAt, "verification.endedAt") }),
    ...(verifier === undefined ? {} : { verifier }),
    ...(verdict === undefined ? {} : { verdict }),
  };
}

function readPayload(type: TaskEventType, project: string, taskId: string, value: unknown): TaskEventPayloads[TaskEventType] {
  const raw = readObject(value, `${type} payload`);
  switch (type) {
    case "task.created": {
      const nodeId = readString(raw.nodeId, "task.created.nodeId");
      if (taskId !== taskIdFor(project, nodeId)) {
        fail("invalid_event", `task.taskId "${taskId}" must equal "${taskIdFor(project, nodeId)}"`);
      }
      return {
        nodeId,
        specHash: readString(raw.specHash, "task.created.specHash"),
        priority: readInt(raw.priority, "task.created.priority", 0),
      };
    }
    case "task.admitted":
      return {};
    case "task.leased":
      return {
        owner: readString(raw.owner, "task.leased.owner"),
        epoch: readInt(raw.epoch, "task.leased.epoch", 1),
        ...(raw.pid === undefined ? {} : { pid: readInt(raw.pid, "task.leased.pid", 1) }),
        ...(raw.expiresAt === undefined
          ? {}
          : { expiresAt: readIsoTimestamp(raw.expiresAt, "task.leased.expiresAt") }),
      };
    case "task.started":
      return {
        ...(raw.pid === undefined ? {} : { pid: readInt(raw.pid, "task.started.pid", 1) }),
        ...(raw.pgid === undefined ? {} : { pgid: readInt(raw.pgid, "task.started.pgid", 1) }),
        ...(raw.pidStart === undefined
          ? {}
          : { pidStart: readInt(raw.pidStart, "task.started.pidStart", 1) }),
      };
    case "agent.transport": {
      const kind = readString(raw.kind, "agent.transport.kind");
      if (!(TRANSPORT_EVENT_KINDS as readonly string[]).includes(kind)) {
        fail(
          "invalid_event",
          `agent.transport.kind must be one of ${TRANSPORT_EVENT_KINDS.join(", ")}`,
        );
      }
      return {
        kind: kind as TransportEventKind,
        summary: readString(raw.summary, "agent.transport.summary"),
        ...(raw.pid === undefined ? {} : { pid: readInt(raw.pid, "agent.transport.pid", 1) }),
        ...(raw.exitCode === undefined
          ? {}
          : { exitCode: readInt(raw.exitCode, "agent.transport.exitCode", -255) }),
        ...(raw.signal === undefined
          ? {}
          : { signal: readString(raw.signal, "agent.transport.signal") }),
        ...(raw.costUsd === undefined
          ? {}
          : { costUsd: readNumber(raw.costUsd, "agent.transport.costUsd", 0) }),
        ...(raw.tokens === undefined
          ? {}
          : { tokens: readInt(raw.tokens, "agent.transport.tokens", 0) }),
        ...(raw.turns === undefined
          ? {}
          : { turns: readInt(raw.turns, "agent.transport.turns", 0) }),
      };
    }
    case "task.reported":
      return { report: parseAgentReport(raw.report) };
    case "task.input_answered":
      return { answer: readString(raw.answer, "task.input_answered.answer") };
    case "verification.completed":
      return readManifest(raw);
    case "approval.granted":
    case "approval.rejected":
      return readApproval(raw, type);
    case "task.succeeded":
      return {
        ...(raw.summary === undefined
          ? {}
          : { summary: readString(raw.summary, "task.succeeded.summary") }),
      };
    case "task.failed":
      return {
        code: readString(raw.code, "task.failed.code"),
        message: readString(raw.message, "task.failed.message"),
        retryable: readBool(raw.retryable, "task.failed.retryable"),
      };
    case "task.blocked":
      return { reason: readString(raw.reason, "task.blocked.reason") };
    case "task.unblocked":
      return {
        ...(raw.reason === undefined
          ? {}
          : { reason: readString(raw.reason, "task.unblocked.reason") }),
      };
    case "task.retried":
    case "task.reopened":
    case "task.canceled":
    case "task.skipped":
      return { reason: readString(raw.reason, `${type}.reason`) };
    default:
      // Exhaustive over TaskEventType; the compiler flags a missing case.
      throw new ProtocolError(
        "unsupported_event_type",
        `unsupported event type "${String(type)}"`,
      );
  }
}

/**
 * Validate an untrusted event. Unknown schema versions, event types and
 * malformed payloads throw typed errors (RFC §4.5, §5.4 invariant 7).
 */
export function parseTaskEvent(value: unknown): TaskEvent {
  const raw = readObject(value, "event");
  if (raw.v !== EVENT_SCHEMA_VERSION) {
    throw new UnsupportedVersionError(raw.v, EVENT_SCHEMA_VERSION, "event");
  }
  for (const key of Object.keys(raw)) {
    if (EVENT_KEYS[key] !== true) fail("invalid_event", `event has unknown field "${key}"`);
  }
  const type = raw.type;
  if (!isTaskEventType(type)) {
    throw new ProtocolError("unsupported_event_type", `unsupported event type "${String(type)}"`);
  }
  const seq = readInt(raw.seq, "event.seq", 1);
  const causedBy =
    raw.causedBy === null
      ? null
      : readInt(raw.causedBy, "event.causedBy", 1);
  if (causedBy !== null && causedBy >= seq) {
    fail("invalid_event", `event.causedBy ${causedBy} must be lower than seq ${seq}`);
  }
  const project = readString(raw.project, "event.project");
  const taskId = readString(raw.taskId, "event.taskId");
  const event: TaskEvent = {
    v: EVENT_SCHEMA_VERSION,
    seq,
    ts: readIsoTimestamp(raw.ts, "event.ts"),
    type,
    project,
    taskId,
    attempt: readInt(raw.attempt, "event.attempt", 0),
    leaseEpoch: readInt(raw.leaseEpoch, "event.leaseEpoch", 0),
    actor: readActor(raw.actor),
    reason: raw.reason === undefined ? "" : readStringOrEmpty(raw.reason, "event.reason"),
    idempotencyKey: readString(raw.idempotencyKey, "event.idempotencyKey"),
    causedBy,
    payload: readPayload(type, project, taskId, raw.payload),
  } as TaskEvent;
  return event;
}

function readStringOrEmpty(value: unknown, label: string): string {
  if (typeof value !== "string") fail("invalid_event", `${label} must be a string`);
  return value;
}

/** Recursively sort object keys so equal values encode to equal bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) sorted[key] = sortValue(entry);
    }
    return sorted;
  }
  return value;
}

export function encodeTaskEvent(event: TaskEvent): string {
  return canonicalJson(parseTaskEvent(event));
}

export function decodeTaskEvent(text: string): TaskEvent {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ProtocolError("invalid_event_json", `event is not valid JSON: ${message}`);
  }
  return parseTaskEvent(value);
}

export function reportLeaseOf(event: TaskEventBase): LeaseRef {
  return { taskId: event.taskId, attempt: event.attempt, leaseEpoch: event.leaseEpoch };
}
