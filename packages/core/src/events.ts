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
import type { SandboxMode } from "./sandbox";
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

export const APPROVAL_ACTIONS = [
  "complete",
  "push",
  "merge",
  "delete",
  "deploy",
  "secret",
  "scope",
  "guard.bypass",
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const TASK_EVENT_TYPES = [
  "task.created",
  "task.admitted",
  "task.leased",
  "task.started",
  "task.reported",
  "task.input_answered",
  "verification.completed",
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.used",
  "approval.expired",
  "capability.granted",
  "capability.denied",
  "guard.blocked",
  "scope.violation",
  "sandbox.assessed",
  "secret.accessed",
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

/**
 * Integration/merge-queue audit events (RFC §4.11). They share the event log
 * and hash chain with task events but never participate in the task
 * projection: a merge candidate is not a task. Their envelope `taskId` is
 * `integrationTaskId(project, itemId)` so per-item sequences stay isolated.
 */
export const INTEGRATION_EVENT_TYPES = [
  "integration.queued",
  "integration.prepared",
  "integration.conflict",
  "integration.checks",
  "integration.integrated",
  "integration.blocked",
  "integration.reverted",
  "integration.pushed",
] as const;

export type IntegrationEventType = (typeof INTEGRATION_EVENT_TYPES)[number];

export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

export type AnyEventType = TaskEventType | IntegrationEventType;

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
  /** Present on grants created by the approval service. */
  approvalId?: string;
  /** Digest of the single-use token, never the token itself. */
  tokenHash?: string;
  scope?: string[];
  identity?: string;
  expiresAt?: string;
  grantedBy?: string;
}

export interface ApprovalRequestedPayload {
  approvalId: string;
  action: ApprovalAction;
  scope: string[];
  identity: string;
  requestedBy: string;
  expiresAt: string;
  requestHash: string;
  reason?: string;
}

export interface ApprovalUsedPayload {
  approvalId: string;
  tokenHash: string;
  action: ApprovalAction;
  scope: string[];
  identity: string;
  usedAt: string;
}

export interface ApprovalExpiredPayload {
  approvalId: string;
  action: ApprovalAction;
  expiresAt: string;
}

export interface CapabilityEventPayload {
  capability: string;
  decision: "granted" | "denied";
  scope: string[];
  detail: string;
  manifestHash?: string;
}

export interface GuardBlockedPayload {
  decision: "block" | "approval_required";
  rule: string;
  rules: string[];
  commandPreview: string;
  commandHash: string;
  cwd: string;
  detail: string;
}

export interface ScopeViolationPayload {
  path: string;
  roots: string[];
  capability: string;
  detail: string;
}

export interface SandboxAssessedPayload {
  mode: SandboxMode;
  available: boolean;
  detail: string;
  bwrapPath?: string;
}

export interface SecretAccessedPayload {
  name: string;
  detail: string;
  approvalId?: string;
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

/** A task branch/attempt worktree offered to the merge queue. */
export interface IntegrationCandidate {
  /** Branch name, or the commit when no branch was supplied. */
  ref: string;
  sha: string;
  /** Attempt number of the source task. */
  attempt: number;
  /** Tasks whose work this candidate carries; used in the conflict manifest. */
  tasks: string[];
}

export interface IntegrationCheckSpec {
  name: string | null;
  command: string;
}

export interface IntegrationConflictHunk {
  /** 1-based line of the `<<<<<<<` marker. */
  startLine: number;
  /** 1-based line of the `>>>>>>>` marker. */
  endLine: number;
  oursLabel: string;
  theirsLabel: string;
}

export interface IntegrationConflictFile {
  path: string;
  /** Unmerged index stages present for the path: base, ours, theirs. */
  stages: ("base" | "ours" | "theirs")[];
  hunks: IntegrationConflictHunk[];
}

export interface IntegrationQueuedPayload {
  itemId: string;
  target: string;
  baseRef: string;
  baseSha: string;
  candidate: IntegrationCandidate;
  checks: IntegrationCheckSpec[];
  reason?: string;
}

export interface IntegrationPreparedPayload {
  itemId: string;
  target: string;
  baseSha: string;
  candidateCommit: string;
  integrationBranch: string;
  worktree: string;
  candidate: IntegrationCandidate;
  /** `merge` for a git --no-ff merge; `worktree` for a resolved worktree commit. */
  resolution: "merge" | "worktree";
}

export interface IntegrationConflictPayload {
  itemId: string;
  target: string;
  baseSha: string;
  candidateSha: string;
  files: IntegrationConflictFile[];
  tasks: string[];
  reason: string;
}

export interface IntegrationChecksPayload {
  itemId: string;
  target: string;
  candidateCommit: string;
  passed: boolean;
  checks: VerificationCheck[];
  evidenceDir: string;
}

export interface IntegrationIntegratedPayload {
  itemId: string;
  target: string;
  baseSha: string;
  previousTargetSha: string;
  candidateCommit: string;
  integratedSha: string;
  candidate: IntegrationCandidate;
  authorizedBy: string;
}

export interface IntegrationBlockedPayload {
  itemId: string;
  target: string;
  phase: "prepare" | "checks" | "authorize" | "integrate";
  reason: string;
  candidateCommit?: string;
}

export interface IntegrationRevertedPayload {
  itemId: string;
  target: string;
  revertedSha: string;
  previousTargetSha: string;
  newTargetSha: string;
  reason: string;
  authorizedBy: string;
}

export interface IntegrationPushedPayload {
  itemId: string;
  target: string;
  remote: string;
  sha: string;
  reason?: string;
  authorizedBy: string;
}

export interface TaskEventPayloads {
  "task.created": TaskCreatedPayload;
  "task.admitted": TaskAdmittedPayload;
  "task.leased": TaskLeasedPayload;
  "task.started": TaskStartedPayload;
  "task.reported": TaskReportedPayload;
  "task.input_answered": TaskInputAnsweredPayload;
  "verification.completed": VerificationManifestInput;
  "approval.requested": ApprovalRequestedPayload;
  "approval.granted": ApprovalPayload;
  "approval.rejected": ApprovalPayload;
  "approval.used": ApprovalUsedPayload;
  "approval.expired": ApprovalExpiredPayload;
  "capability.granted": CapabilityEventPayload;
  "capability.denied": CapabilityEventPayload;
  "guard.blocked": GuardBlockedPayload;
  "scope.violation": ScopeViolationPayload;
  "sandbox.assessed": SandboxAssessedPayload;
  "secret.accessed": SecretAccessedPayload;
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

export interface EventBase {
  v: typeof EVENT_SCHEMA_VERSION;
  /** Monotonic, gapless position in the task's or item's log. */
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

export interface IntegrationEventPayloads {
  "integration.queued": IntegrationQueuedPayload;
  "integration.prepared": IntegrationPreparedPayload;
  "integration.conflict": IntegrationConflictPayload;
  "integration.checks": IntegrationChecksPayload;
  "integration.integrated": IntegrationIntegratedPayload;
  "integration.blocked": IntegrationBlockedPayload;
  "integration.reverted": IntegrationRevertedPayload;
  "integration.pushed": IntegrationPushedPayload;
}

export type TaskEvent = {
  [T in TaskEventType]: EventBase & { type: T; payload: TaskEventPayloads[T] };
}[TaskEventType];

export type IntegrationEvent = {
  [T in IntegrationEventType]: EventBase & { type: T; payload: IntegrationEventPayloads[T] };
}[IntegrationEventType];

/** Every record the store accepts. Task events project; integration events do not. */
export type AnyEvent = TaskEvent | IntegrationEvent;

/** Backwards-compatible alias: the envelope of a task event. */
export type TaskEventBase = EventBase;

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

export function isIntegrationEventType(value: unknown): value is IntegrationEventType {
  return typeof value === "string" && (INTEGRATION_EVENT_TYPES as readonly string[]).includes(value);
}

export function isTaskEvent(event: AnyEvent): event is TaskEvent {
  return isTaskEventType(event.type);
}

export function isIntegrationEvent(event: AnyEvent): event is IntegrationEvent {
  return isIntegrationEventType(event.type);
}

export function taskIdFor(project: string, nodeId: string): string {
  return `${project}/${nodeId}`;
}

/** Reserved envelope id for a merge-queue item; never a task id. */
export function integrationTaskId(project: string, itemId: string): string {
  return `integration:${project}:${itemId}`;
}

/** Synthetic task ids of integration items carry audit approvals, not tasks. */
export function isIntegrationTaskId(taskId: string): boolean {
  return taskId.startsWith("integration:");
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

function readApprovalAction(value: unknown, label: string): ApprovalAction {
  const action = readString(value, label);
  if (!(APPROVAL_ACTIONS as readonly string[]).includes(action)) {
    fail("invalid_event", `${label} must be one of ${APPROVAL_ACTIONS.join(", ")}`);
  }
  return action as ApprovalAction;
}

function readApproval(value: unknown, label: string): ApprovalPayload {
  const raw = readObject(value, label);
  const action = readApprovalAction(raw.action, `${label}.action`);
  const reason = readOptionalString(raw.reason, `${label}.reason`);
  const scope =
    raw.scope === undefined ? undefined : readStringArray(raw.scope, `${label}.scope`);
  const payload: ApprovalPayload = {
    action,
    ...(reason === undefined ? {} : { reason }),
    ...(raw.approvalId === undefined
      ? {}
      : { approvalId: readString(raw.approvalId, `${label}.approvalId`) }),
    ...(raw.tokenHash === undefined
      ? {}
      : { tokenHash: readString(raw.tokenHash, `${label}.tokenHash`) }),
    ...(scope === undefined ? {} : { scope }),
    ...(raw.identity === undefined
      ? {}
      : { identity: readString(raw.identity, `${label}.identity`) }),
    ...(raw.expiresAt === undefined
      ? {}
      : { expiresAt: readIsoTimestamp(raw.expiresAt, `${label}.expiresAt`) }),
    ...(raw.grantedBy === undefined
      ? {}
      : { grantedBy: readString(raw.grantedBy, `${label}.grantedBy`) }),
  };
  if (payload.tokenHash !== undefined) {
    if (
      payload.approvalId === undefined ||
      payload.scope === undefined ||
      payload.identity === undefined ||
      payload.expiresAt === undefined ||
      payload.grantedBy === undefined
    ) {
      fail(
        "invalid_event",
        `${label} carries a token hash but is missing approvalId, scope, identity, expiresAt or grantedBy`,
      );
    }
  }
  return payload;
}

function readApprovalRequested(value: unknown, label: string): ApprovalRequestedPayload {
  const raw = readObject(value, label);
  const reason = readOptionalString(raw.reason, `${label}.reason`);
  return {
    approvalId: readString(raw.approvalId, `${label}.approvalId`),
    action: readApprovalAction(raw.action, `${label}.action`),
    scope: readStringArray(raw.scope, `${label}.scope`),
    identity: readString(raw.identity, `${label}.identity`),
    requestedBy: readString(raw.requestedBy, `${label}.requestedBy`),
    expiresAt: readIsoTimestamp(raw.expiresAt, `${label}.expiresAt`),
    requestHash: readString(raw.requestHash, `${label}.requestHash`),
    ...(reason === undefined ? {} : { reason }),
  };
}

function readApprovalUsed(value: unknown, label: string): ApprovalUsedPayload {
  const raw = readObject(value, label);
  return {
    approvalId: readString(raw.approvalId, `${label}.approvalId`),
    tokenHash: readString(raw.tokenHash, `${label}.tokenHash`),
    action: readApprovalAction(raw.action, `${label}.action`),
    scope: readStringArray(raw.scope, `${label}.scope`),
    identity: readString(raw.identity, `${label}.identity`),
    usedAt: readIsoTimestamp(raw.usedAt, `${label}.usedAt`),
  };
}

function readApprovalExpired(value: unknown, label: string): ApprovalExpiredPayload {
  const raw = readObject(value, label);
  return {
    approvalId: readString(raw.approvalId, `${label}.approvalId`),
    action: readApprovalAction(raw.action, `${label}.action`),
    expiresAt: readIsoTimestamp(raw.expiresAt, `${label}.expiresAt`),
  };
}

function readCapabilityEvent(value: unknown, label: string): CapabilityEventPayload {
  const raw = readObject(value, label);
  const decision = readString(raw.decision, `${label}.decision`);
  if (decision !== "granted" && decision !== "denied") {
    fail("invalid_event", `${label}.decision must be granted or denied`);
  }
  const manifestHash = readOptionalString(raw.manifestHash, `${label}.manifestHash`);
  return {
    capability: readString(raw.capability, `${label}.capability`),
    decision,
    scope: readStringArray(raw.scope, `${label}.scope`),
    detail: readString(raw.detail, `${label}.detail`),
    ...(manifestHash === undefined ? {} : { manifestHash }),
  };
}

function readGuardBlocked(value: unknown, label: string): GuardBlockedPayload {
  const raw = readObject(value, label);
  const decision = readString(raw.decision, `${label}.decision`);
  if (decision !== "block" && decision !== "approval_required") {
    fail("invalid_event", `${label}.decision must be block or approval_required`);
  }
  return {
    decision,
    rule: readString(raw.rule, `${label}.rule`),
    rules: readStringArray(raw.rules, `${label}.rules`),
    commandPreview: readString(raw.commandPreview, `${label}.commandPreview`),
    commandHash: readString(raw.commandHash, `${label}.commandHash`),
    cwd: readString(raw.cwd, `${label}.cwd`),
    detail: readString(raw.detail, `${label}.detail`),
  };
}

function readScopeViolation(value: unknown, label: string): ScopeViolationPayload {
  const raw = readObject(value, label);
  return {
    path: readString(raw.path, `${label}.path`),
    roots: readStringArray(raw.roots, `${label}.roots`),
    capability: readString(raw.capability, `${label}.capability`),
    detail: readString(raw.detail, `${label}.detail`),
  };
}

function readSandboxAssessed(value: unknown, label: string): SandboxAssessedPayload {
  const raw = readObject(value, label);
  const mode = readString(raw.mode, `${label}.mode`);
  if (mode !== "bwrap" && mode !== "none") {
    fail("invalid_event", `${label}.mode must be bwrap or none`);
  }
  const bwrapPath = readOptionalString(raw.bwrapPath, `${label}.bwrapPath`);
  return {
    mode: mode as SandboxMode,
    available: readBool(raw.available, `${label}.available`),
    detail: readString(raw.detail, `${label}.detail`),
    ...(bwrapPath === undefined ? {} : { bwrapPath }),
  };
}

function readSecretAccessed(value: unknown, label: string): SecretAccessedPayload {
  const raw = readObject(value, label);
  const approvalId = readOptionalString(raw.approvalId, `${label}.approvalId`);
  return {
    name: readString(raw.name, `${label}.name`),
    detail: readString(raw.detail, `${label}.detail`),
    ...(approvalId === undefined ? {} : { approvalId }),
  };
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

function readCandidate(value: unknown, label: string): IntegrationCandidate {
  const raw = readObject(value, label);
  return {
    ref: readString(raw.ref, `${label}.ref`),
    sha: readString(raw.sha, `${label}.sha`),
    attempt: readInt(raw.attempt, `${label}.attempt`, 1),
    tasks: readStringArray(raw.tasks ?? [], `${label}.tasks`),
  };
}

function readCheckSpec(value: unknown, label: string): IntegrationCheckSpec {
  const raw = readObject(value, label);
  return {
    name:
      raw.name === undefined || raw.name === null
        ? null
        : readString(raw.name, `${label}.name`),
    command: readString(raw.command, `${label}.command`),
  };
}

function readConflictFile(value: unknown, label: string): IntegrationConflictFile {
  const raw = readObject(value, label);
  const stagesRaw = raw.stages;
  if (!Array.isArray(stagesRaw)) fail("invalid_event", `${label}.stages must be an array`);
  const stages: ("base" | "ours" | "theirs")[] = [];
  for (const [index, stage] of stagesRaw.entries()) {
    const name = readString(stage, `${label}.stages[${index}]`);
    if (name !== "base" && name !== "ours" && name !== "theirs") {
      fail("invalid_event", `${label}.stages[${index}] must be base, ours or theirs`);
    }
    stages.push(name);
  }
  const hunksRaw = raw.hunks;
  if (!Array.isArray(hunksRaw)) fail("invalid_event", `${label}.hunks must be an array`);
  const hunks: IntegrationConflictHunk[] = hunksRaw.map((hunk, index) => {
    const entry = readObject(hunk, `${label}.hunks[${index}]`);
    return {
      startLine: readInt(entry.startLine, `${label}.hunks[${index}].startLine`, 1),
      endLine: readInt(entry.endLine, `${label}.hunks[${index}].endLine`, 1),
      oursLabel: readString(entry.oursLabel, `${label}.hunks[${index}].oursLabel`),
      theirsLabel: readString(entry.theirsLabel, `${label}.hunks[${index}].theirsLabel`),
    };
  });
  return { path: readString(raw.path, `${label}.path`), stages, hunks };
}

function readIntegrationPayload(
  type: IntegrationEventType,
  value: unknown,
): IntegrationEventPayloads[IntegrationEventType] {
  const raw = readObject(value, `${type} payload`);
  const itemId = readString(raw.itemId, `${type}.itemId`);
  switch (type) {
    case "integration.queued": {
      const checksRaw = raw.checks;
      if (!Array.isArray(checksRaw)) fail("invalid_event", `${type}.checks must be an array`);
      const candidate = readCandidate(raw.candidate, `${type}.candidate`);
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        baseRef: readString(raw.baseRef, `${type}.baseRef`),
        baseSha: readString(raw.baseSha, `${type}.baseSha`),
        candidate,
        checks: checksRaw.map((check, index) => readCheckSpec(check, `${type}.checks[${index}]`)),
        ...(raw.reason === undefined
          ? {}
          : { reason: readString(raw.reason, `${type}.reason`) }),
      };
    }
    case "integration.prepared": {
      const resolution = readString(raw.resolution, `${type}.resolution`);
      if (resolution !== "merge" && resolution !== "worktree") {
        fail("invalid_event", `${type}.resolution must be "merge" or "worktree"`);
      }
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        baseSha: readString(raw.baseSha, `${type}.baseSha`),
        candidateCommit: readString(raw.candidateCommit, `${type}.candidateCommit`),
        integrationBranch: readString(raw.integrationBranch, `${type}.integrationBranch`),
        worktree: readString(raw.worktree, `${type}.worktree`),
        candidate: readCandidate(raw.candidate, `${type}.candidate`),
        resolution,
      };
    }
    case "integration.conflict": {
      const filesRaw = raw.files;
      if (!Array.isArray(filesRaw)) fail("invalid_event", `${type}.files must be an array`);
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        baseSha: readString(raw.baseSha, `${type}.baseSha`),
        candidateSha: readString(raw.candidateSha, `${type}.candidateSha`),
        files: filesRaw.map((file, index) => readConflictFile(file, `${type}.files[${index}]`)),
        tasks: readStringArray(raw.tasks ?? [], `${type}.tasks`),
        reason: readString(raw.reason, `${type}.reason`),
      };
    }
    case "integration.checks": {
      const checksRaw = raw.checks;
      if (!Array.isArray(checksRaw)) fail("invalid_event", `${type}.checks must be an array`);
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        candidateCommit: readString(raw.candidateCommit, `${type}.candidateCommit`),
        passed: readBool(raw.passed, `${type}.passed`),
        checks: checksRaw.map((check, index) => readCheck(check, `${type}.checks[${index}]`)),
        evidenceDir: readString(raw.evidenceDir, `${type}.evidenceDir`),
      };
    }
    case "integration.integrated": {
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        baseSha: readString(raw.baseSha, `${type}.baseSha`),
        previousTargetSha: readString(raw.previousTargetSha, `${type}.previousTargetSha`),
        candidateCommit: readString(raw.candidateCommit, `${type}.candidateCommit`),
        integratedSha: readString(raw.integratedSha, `${type}.integratedSha`),
        candidate: readCandidate(raw.candidate, `${type}.candidate`),
        authorizedBy: readString(raw.authorizedBy, `${type}.authorizedBy`),
      };
    }
    case "integration.blocked": {
      const phase = readString(raw.phase, `${type}.phase`);
      if (phase !== "prepare" && phase !== "checks" && phase !== "authorize" && phase !== "integrate") {
        fail("invalid_event", `${type}.phase must be prepare, checks, authorize or integrate`);
      }
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        phase,
        reason: readString(raw.reason, `${type}.reason`),
        ...(raw.candidateCommit === undefined
          ? {}
          : { candidateCommit: readString(raw.candidateCommit, `${type}.candidateCommit`) }),
      };
    }
    case "integration.reverted": {
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        revertedSha: readString(raw.revertedSha, `${type}.revertedSha`),
        previousTargetSha: readString(raw.previousTargetSha, `${type}.previousTargetSha`),
        newTargetSha: readString(raw.newTargetSha, `${type}.newTargetSha`),
        reason: readString(raw.reason, `${type}.reason`),
        authorizedBy: readString(raw.authorizedBy, `${type}.authorizedBy`),
      };
    }
    case "integration.pushed": {
      return {
        itemId,
        target: readString(raw.target, `${type}.target`),
        remote: readString(raw.remote, `${type}.remote`),
        sha: readString(raw.sha, `${type}.sha`),
        ...(raw.reason === undefined
          ? {}
          : { reason: readString(raw.reason, `${type}.reason`) }),
        authorizedBy: readString(raw.authorizedBy, `${type}.authorizedBy`),
      };
    }
    default:
      throw new ProtocolError(
        "unsupported_event_type",
        `unsupported event type "${String(type)}"`,
      );
  }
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
    case "approval.requested":
      return readApprovalRequested(raw, type);
    case "approval.granted":
    case "approval.rejected":
      return readApproval(raw, type);
    case "approval.used":
      return readApprovalUsed(raw, type);
    case "approval.expired":
      return readApprovalExpired(raw, type);
    case "capability.granted":
    case "capability.denied":
      return readCapabilityEvent(raw, type);
    case "guard.blocked":
      return readGuardBlocked(raw, type);
    case "scope.violation":
      return readScopeViolation(raw, type);
    case "sandbox.assessed":
      return readSandboxAssessed(raw, type);
    case "secret.accessed":
      return readSecretAccessed(raw, type);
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

interface EventEnvelope {
  type: string;
  seq: number;
  ts: string;
  project: string;
  taskId: string;
  attempt: number;
  leaseEpoch: number;
  actor: EventActor;
  reason: string;
  idempotencyKey: string;
  causedBy: number | null;
  raw: Record<string, unknown>;
}

function readEnvelope(value: unknown): EventEnvelope {
  const raw = readObject(value, "event");
  if (raw.v !== EVENT_SCHEMA_VERSION) {
    throw new UnsupportedVersionError(raw.v, EVENT_SCHEMA_VERSION, "event");
  }
  for (const key of Object.keys(raw)) {
    if (EVENT_KEYS[key] !== true) fail("invalid_event", `event has unknown field "${key}"`);
  }
  const type = raw.type;
  if (typeof type !== "string") fail("invalid_event", "event.type must be a string");
  const seq = readInt(raw.seq, "event.seq", 1);
  const causedBy =
    raw.causedBy === null ? null : readInt(raw.causedBy, "event.causedBy", 1);
  if (causedBy !== null && causedBy >= seq) {
    fail("invalid_event", `event.causedBy ${causedBy} must be lower than seq ${seq}`);
  }
  return {
    type,
    seq,
    ts: readIsoTimestamp(raw.ts, "event.ts"),
    project: readString(raw.project, "event.project"),
    taskId: readString(raw.taskId, "event.taskId"),
    attempt: readInt(raw.attempt, "event.attempt", 0),
    leaseEpoch: readInt(raw.leaseEpoch, "event.leaseEpoch", 0),
    actor: readActor(raw.actor),
    reason: raw.reason === undefined ? "" : readStringOrEmpty(raw.reason, "event.reason"),
    idempotencyKey: readString(raw.idempotencyKey, "event.idempotencyKey"),
    causedBy,
    raw,
  };
}

function envelopeBase(envelope: EventEnvelope): EventBase {
  return {
    v: EVENT_SCHEMA_VERSION,
    seq: envelope.seq,
    ts: envelope.ts,
    project: envelope.project,
    taskId: envelope.taskId,
    attempt: envelope.attempt,
    leaseEpoch: envelope.leaseEpoch,
    actor: envelope.actor,
    reason: envelope.reason,
    idempotencyKey: envelope.idempotencyKey,
    causedBy: envelope.causedBy,
  };
}

/**
 * Validate an untrusted event. Unknown schema versions, event types and
 * malformed payloads throw typed errors (RFC §4.5, §5.4 invariant 7).
 */
export function parseTaskEvent(value: unknown): TaskEvent {
  const envelope = readEnvelope(value);
  if (!isTaskEventType(envelope.type)) {
    throw new ProtocolError(
      "unsupported_event_type",
      `unsupported event type "${String(envelope.type)}"`,
    );
  }
  return {
    ...envelopeBase(envelope),
    type: envelope.type,
    payload: readPayload(
      envelope.type,
      envelope.project,
      envelope.taskId,
      envelope.raw.payload,
    ),
  } as TaskEvent;
}

/** Validate a merge-queue event. `taskId` must be the item's reserved id. */
export function parseIntegrationEvent(value: unknown): IntegrationEvent {
  const envelope = readEnvelope(value);
  if (!isIntegrationEventType(envelope.type)) {
    throw new ProtocolError(
      "unsupported_event_type",
      `unsupported event type "${String(envelope.type)}"`,
    );
  }
  const payload = readIntegrationPayload(envelope.type, envelope.raw.payload);
  const expectedTaskId = integrationTaskId(envelope.project, payload.itemId);
  if (envelope.taskId !== expectedTaskId) {
    fail(
      "invalid_event",
      `event.taskId "${envelope.taskId}" must equal "${expectedTaskId}" for item "${payload.itemId}"`,
    );
  }
  return { ...envelopeBase(envelope), type: envelope.type, payload } as IntegrationEvent;
}

/** Validate any record the store accepts, dispatching on its type. */
export function parseEvent(value: unknown): AnyEvent {
  if (!isObject(value)) fail("invalid_event", "event must be an object");
  const type = value.type;
  if (isIntegrationEventType(type)) return parseIntegrationEvent(value);
  return parseTaskEvent(value);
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

export function encodeEvent(event: AnyEvent): string {
  return canonicalJson(parseEvent(event));
}

export function decodeEvent(text: string): AnyEvent {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ProtocolError("invalid_event_json", `event is not valid JSON: ${message}`);
  }
  return parseEvent(value);
}

export function reportLeaseOf(event: TaskEventBase): LeaseRef {
  return { taskId: event.taskId, attempt: event.attempt, leaseEpoch: event.leaseEpoch };
}
