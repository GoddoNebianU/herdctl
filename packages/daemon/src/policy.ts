/**
 * Policy, approval, guard and audit service (RFC §4.13, §8, WP-7).
 *
 * The daemon is the trusted writer: this service owns token generation and the
 * event appends. Approvals, capability decisions, guard blocks and sandbox
 * assessments are ordinary events in the hash-chained log. Same-UID socket
 * access remains the boundary; a claimed human identity in `params` is only as
 * trustworthy as the client, as stated in RFC §5.3.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  ApprovalError,
  approvalActionForCapability,
  approvalExpiresAt,
  approvalRequestHash,
  analyzeCommand,
  canonicalJson,
  capabilityDecision,
  checkApprovalUse,
  isValidApprovalAction,
  isAuditEventType,
  normalizeApprovalScope,
  sandboxSummary,
  type ApprovalAction,
  type ApprovalGrantRecord,
  type CapabilityManifest,
  type CapabilityRequest,
  type EventActor,
  type SandboxAssessment,
  type TaskEventType,
} from "../../core/src/index";
import { sha256, type EventStore, type StoredEvent } from "../../store/src/index";

const APPROVAL_EVENT_TYPES: readonly TaskEventType[] = [
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.used",
  "approval.expired",
];

export type ApprovalStatus = "requested" | "granted" | "rejected" | "used" | "expired";

export interface ApprovalView {
  schema: "herd.v2.approval";
  approvalId: string;
  taskId: string;
  attempt: number;
  action: ApprovalAction;
  scope: string[];
  identity: string;
  requestedBy: string;
  reason: string | null;
  status: ApprovalStatus;
  requestedAt: string;
  expiresAt: string;
  grantedBy: string | null;
  usedAt: string | null;
  decisionReason: string | null;
}

export interface ApprovalDecideResult extends ApprovalView {
  /** Returned exactly once; only its SHA-256 is written to the log. */
  token: string | null;
}

export interface ApprovalUseResult {
  schema: "herd.v2.approval.use";
  approvalId: string;
  action: ApprovalAction;
  scope: string[];
  identity: string;
  usedAt: string;
}

export interface AuthorizationResult {
  schema: "herd.v2.authorization";
  capability: string;
  decision: "allow" | "approval" | "deny";
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
  approval: ApprovalUseResult | null;
}

export interface GuardCheckResult {
  schema: "herd.v2.guard";
  decision: "allow" | "approval_required" | "block";
  effective: "allow" | "block";
  requiresApproval: boolean;
  bypassable: boolean;
  rule: string | null;
  rules: string[];
  reason: string;
  commandHash: string;
  targets: string[];
  cwd: string;
  approval: ApprovalUseResult | null;
}

export interface PolicySubject {
  taskId: string;
  project: string;
  attempt: number;
  leaseEpoch: number;
}

/**
 * Where a policy subject lives. Task projections are the default; integration
 * items register their own audit-only subject so WP-7 tokens can authorize a
 * merge or push without pretending the item is a scheduler task.
 */
export type PolicySubjectResolver = (taskId: string) => PolicySubject | null;

export interface PolicyServiceOptions {
  store: EventStore;
  now?: () => string;
  sandbox: SandboxAssessment;
  /** Overrides projection lookup; returning null falls back to the store. */
  subjects?: PolicySubjectResolver;
}

export interface ApprovalRequestInput {
  actor: EventActor;
  taskId: string;
  attempt: number;
  action: string;
  scope?: readonly string[];
  identity: string;
  reason?: string;
  ttlMs?: number;
}

export interface ApprovalDecisionInput {
  actor: EventActor;
  approvalId: string;
  taskId?: string;
  decision: "approved" | "rejected";
  reason?: string;
}

export interface ApprovalUseInput {
  actor: EventActor;
  token: string;
  taskId: string;
  attempt: number;
  action: string;
  scope?: readonly string[];
  identity: string;
}

export interface AuthorizeInput {
  actor: EventActor;
  manifest: CapabilityManifest;
  request: CapabilityRequest;
  approvalToken?: string;
  scope?: readonly string[];
  identity?: string;
  record?: boolean;
}

export interface GuardCheckInput {
  actor: EventActor;
  command: string;
  cwd: string;
  writableRoots?: readonly string[];
  homeDir?: string;
  taskId?: string;
  attempt?: number;
  identity?: string;
  approvalToken?: string;
}

export class PolicyService {
  private readonly now: () => string;

  constructor(private readonly options: PolicyServiceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  get store(): EventStore {
    return this.options.store;
  }

  get sandbox(): SandboxAssessment {
    return this.options.sandbox;
  }

  recordCapability(input: {
    actor: EventActor;
    manifest: CapabilityManifest;
    capability: string;
    decision: "granted" | "denied";
    detail: string;
    scope?: readonly string[];
    reason?: string;
  }): void {
    const event =
      input.decision === "granted" ? "capability.granted" : "capability.denied";
    this.store.appendEvent({
      type: event,
      project:
        this.subjectOf(input.manifest.taskId)?.project ?? this.projectOf(input.manifest.taskId),
      taskId: input.manifest.taskId,
      attempt: input.manifest.attempt,
      actor: input.actor,
      reason: input.reason ?? input.detail,
      idempotencyKey: this.idempotency("capability", input.manifest.taskId),
      payload: {
        capability: input.capability,
        decision: input.decision,
        scope: normalizeApprovalScope(input.scope ?? input.manifest.grants),
        detail: input.detail,
        manifestHash: sha256(canonicalJson(input.manifest)),
      },
    });
  }

  recordScopeViolation(input: {
    actor: EventActor;
    taskId: string;
    attempt: number;
    path: string;
    roots: readonly string[];
    capability: string;
    detail: string;
  }): void {
    this.store.appendEvent({
      type: "scope.violation",
      project: this.subjectOf(input.taskId)?.project ?? this.projectOf(input.taskId),
      taskId: input.taskId,
      attempt: input.attempt,
      actor: input.actor,
      reason: input.detail,
      idempotencyKey: this.idempotency("scope", input.taskId),
      payload: {
        path: input.path,
        roots: [...input.roots],
        capability: input.capability,
        detail: input.detail,
      },
    });
  }

  recordSecretAccess(input: {
    actor: EventActor;
    taskId: string;
    attempt: number;
    name: string;
    detail: string;
    approvalId?: string;
  }): void {
    this.store.appendEvent({
      type: "secret.accessed",
      project: this.subjectOf(input.taskId)?.project ?? this.projectOf(input.taskId),
      taskId: input.taskId,
      attempt: input.attempt,
      actor: input.actor,
      reason: input.detail,
      idempotencyKey: this.idempotency("secret", input.taskId),
      payload: {
        name: input.name,
        detail: input.detail,
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      },
    });
  }

  assessSandbox(input: {
    actor: EventActor;
    taskId: string;
    attempt: number;
  }): { assessment: SandboxAssessment; seq: number } {
    const projection = this.store.getProjection(input.taskId);
    if (projection === null) {
      throw new ApprovalError("approval_unknown_task", `unknown task "${input.taskId}"`);
    }
    if (projection.attempt !== input.attempt) {
      throw new ApprovalError(
        "approval_attempt_mismatch",
        `task is on attempt ${projection.attempt}, not ${input.attempt}`,
      );
    }
    const assessment = this.options.sandbox;
    this.store.appendEvent({
      type: "sandbox.assessed",
      project: projection.project,
      taskId: input.taskId,
      attempt: input.attempt,
      leaseEpoch: projection.leaseEpoch,
      actor: input.actor,
      reason: sandboxSummary(assessment),
      idempotencyKey: `${input.taskId}:${input.attempt}:sandbox:${assessment.checkedAt}`,
      payload: {
        mode: assessment.mode,
        available: assessment.available,
        detail: sandboxSummary(assessment),
        ...(assessment.bwrapPath === null ? {} : { bwrapPath: assessment.bwrapPath }),
      },
    });
    return { assessment, seq: this.store.headOffset() };
  }

  requestApproval(input: ApprovalRequestInput): ApprovalView {
    if (!isValidApprovalAction(input.action)) {
      throw new ApprovalError("approval_invalid_action", `unknown approval action "${input.action}"`);
    }
    const subject = this.subjectOf(input.taskId);
    if (subject === null) {
      throw new ApprovalError("approval_unknown_task", `unknown task "${input.taskId}"`);
    }
    if (subject.attempt !== input.attempt) {
      throw new ApprovalError(
        "approval_attempt_mismatch",
        `task is on attempt ${subject.attempt}, not ${input.attempt}`,
      );
    }
    if (input.identity.trim().length === 0) {
      throw new ApprovalError("approval_identity_required", "approval needs a subject identity");
    }
    const now = this.now();
    const expiresAt = approvalExpiresAt(now, input.ttlMs);
    const approvalId = randomUUID();
    const scope = normalizeApprovalScope(input.scope);
    const requestHash = sha256(
      approvalRequestHash({
        taskId: input.taskId,
        attempt: input.attempt,
        action: input.action,
        scope,
        identity: input.identity,
      }),
    );
    this.store.appendEvent({
      type: "approval.requested",
      project: subject.project,
      taskId: input.taskId,
      attempt: input.attempt,
      leaseEpoch: subject.leaseEpoch,
      actor: input.actor,
      reason: input.reason ?? "approval requested",
      idempotencyKey: `approval:${approvalId}:requested`,
      payload: {
        approvalId,
        action: input.action,
        scope,
        identity: input.identity,
        requestedBy: input.actor.id,
        expiresAt,
        requestHash,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
    });
    const view = this.findApproval(approvalId, input.taskId);
    if (view === null) {
      throw new ApprovalError("approval_unknown", `approval "${approvalId}" was not recorded`);
    }
    return view;
  }

  decideApproval(input: ApprovalDecisionInput): ApprovalDecideResult {
    const view = this.findApproval(input.approvalId, input.taskId);
    if (view === null) {
      throw new ApprovalError("approval_unknown", `unknown approval "${input.approvalId}"`);
    }
    if (view.status !== "requested") {
      throw new ApprovalError(
        "approval_not_pending",
        `approval "${view.approvalId}" is ${view.status}`,
      );
    }
    const subject = this.subjectOf(view.taskId);
    if (subject === null) {
      throw new ApprovalError("approval_unknown_task", `unknown task "${view.taskId}"`);
    }
    if (subject.attempt !== view.attempt) {
      throw new ApprovalError(
        "approval_attempt_mismatch",
        `task is on attempt ${subject.attempt}, not ${view.attempt}`,
      );
    }
    const human = input.actor.kind === "human";
    if (!human && !(input.actor.kind === "agent" && view.action === "complete")) {
      throw new ApprovalError(
        "approval_identity_forbidden",
        "approvals require a human identity (only completion accepts a distinct verifier)",
      );
    }

    const now = this.now();
    if (Date.parse(now) > Date.parse(view.expiresAt)) {
      this.appendExpiry(view, input.actor);
      throw new ApprovalError("approval_expired", `approval expired at ${view.expiresAt}`);
    }

    if (input.decision === "rejected") {
      const appended = this.store.appendEvent({
        type: "approval.rejected",
        project: subject.project,
        taskId: view.taskId,
        attempt: view.attempt,
        leaseEpoch: subject.leaseEpoch,
        actor: input.actor,
        reason: input.reason ?? "approval rejected",
        idempotencyKey: `approval:${view.approvalId}:rejected`,
        payload: {
          action: view.action,
          approvalId: view.approvalId,
          scope: view.scope,
          identity: view.identity,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
      });
      if (appended.duplicate) {
        throw new ApprovalError(
          "approval_not_pending",
          `approval "${view.approvalId}" was decided concurrently`,
        );
      }
      return {
        ...view,
        status: "rejected",
        decisionReason: input.reason ?? null,
        token: null,
      };
    }

    const token = randomBytes(32).toString("base64url");
    const tokenHash = sha256(token);
    const appended = this.store.appendEvent({
      type: "approval.granted",
      project: subject.project,
      taskId: view.taskId,
      attempt: view.attempt,
      leaseEpoch: subject.leaseEpoch,
      actor: input.actor,
      reason: input.reason ?? "approval granted",
      idempotencyKey: `approval:${view.approvalId}:granted`,
      payload: {
        action: view.action,
        approvalId: view.approvalId,
        tokenHash,
        scope: view.scope,
        identity: view.identity,
        expiresAt: view.expiresAt,
        grantedBy: input.actor.id,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
    });
    if (appended.duplicate) {
      throw new ApprovalError(
        "approval_not_pending",
        `approval "${view.approvalId}" was decided concurrently`,
      );
    }
    if (view.action === "complete") {
      // The approval is the completion decision; without this event the task
      // would sit in awaiting_approval forever. The reducer requires the
      // approval row above, so ordering and the idempotency key matter.
      this.store.appendEvent({
        type: "task.succeeded",
        project: subject.project,
        taskId: view.taskId,
        attempt: view.attempt,
        leaseEpoch: subject.leaseEpoch,
        actor: { kind: "daemon", id: "approval" },
        reason: input.reason ?? "completion approval granted",
        idempotencyKey: `approval:${view.approvalId}:succeeded`,
        payload: { summary: `approved by ${input.actor.kind}:${input.actor.id}` },
      });
    }
    return {
      ...view,
      status: "granted",
      grantedBy: input.actor.id,
      token,
    };
  }

  useApproval(input: ApprovalUseInput): ApprovalUseResult {
    if (!isValidApprovalAction(input.action)) {
      throw new ApprovalError("approval_invalid_action", `unknown approval action "${input.action}"`);
    }
    const tokenHash = sha256(input.token);
    const events = this.approvalEvents(input.taskId);
    const found = events.find(
      (stored) => stored.event.type === "approval.granted" && stored.event.payload.tokenHash === tokenHash,
    );
    if (found === undefined || found.event.type !== "approval.granted") {
      throw new ApprovalError("approval_unknown", "no approval grant matches this token for the task");
    }
    const grantedEvent = found.event;
    const payload = grantedEvent.payload;
    if (
      payload.approvalId === undefined ||
      payload.scope === undefined ||
      payload.identity === undefined ||
      payload.expiresAt === undefined ||
      payload.grantedBy === undefined
    ) {
      throw new ApprovalError("approval_not_granted", "approval grant is missing binding fields");
    }

    const subject = this.subjectOf(input.taskId);
    if (subject === null) {
      throw new ApprovalError("approval_unknown_task", `unknown task "${input.taskId}"`);
    }
    if (subject.attempt !== input.attempt) {
      throw new ApprovalError(
        "approval_attempt_mismatch",
        `task is on attempt ${subject.attempt}, not ${input.attempt}`,
      );
    }

    const used = events.some(
      (stored) =>
        stored.event.type === "approval.used" &&
        stored.event.payload.approvalId === payload.approvalId,
    );
    const expired = events.some(
      (stored) =>
        stored.event.type === "approval.expired" &&
        stored.event.payload.approvalId === payload.approvalId,
    );
    if (expired) {
      throw new ApprovalError("approval_expired", `approval expired at ${payload.expiresAt}`);
    }

    const grant: ApprovalGrantRecord = {
      approvalId: payload.approvalId,
      taskId: grantedEvent.taskId,
      attempt: grantedEvent.attempt,
      action: payload.action,
      scope: payload.scope,
      identity: payload.identity,
      tokenHash,
      grantedBy: payload.grantedBy,
      grantedAt: grantedEvent.ts,
      expiresAt: payload.expiresAt,
    };
    const now = this.now();
    const check = checkApprovalUse(grant, {
      tokenHash,
      taskId: input.taskId,
      attempt: input.attempt,
      action: input.action,
      scope: normalizeApprovalScope(input.scope),
      identity: input.identity,
      now,
      used,
    });
    if (!check.ok) {
      if (check.code === "approval_expired") {
        this.appendExpiry(grant, input.actor);
      }
      throw new ApprovalError(check.code, check.message);
    }

    const appended = this.store.appendEvent({
      type: "approval.used",
      project: subject.project,
      taskId: input.taskId,
      attempt: input.attempt,
      leaseEpoch: subject.leaseEpoch,
      actor: input.actor,
      reason: `approval ${payload.approvalId} used for ${payload.action}`,
      idempotencyKey: `approval:${payload.approvalId}:used`,
      payload: {
        approvalId: payload.approvalId,
        tokenHash,
        action: payload.action,
        scope: grant.scope,
        identity: grant.identity,
        usedAt: now,
      },
    });
    if (appended.duplicate) {
      throw new ApprovalError("approval_replayed", "approval token was already used");
    }

    return {
      schema: "herd.v2.approval.use",
      approvalId: payload.approvalId,
      action: payload.action,
      scope: grant.scope,
      identity: grant.identity,
      usedAt: now,
    };
  }

  listApprovals(taskId?: string): ApprovalView[] {
    const events = this.approvalEvents(taskId);
    const views = new Map<string, ApprovalView>();
    for (const stored of events) {
      const event = stored.event;
      if (event.type === "approval.requested") {
        const payload = event.payload;
        views.set(payload.approvalId, {
          schema: "herd.v2.approval",
          approvalId: payload.approvalId,
          taskId: event.taskId,
          attempt: event.attempt,
          action: payload.action,
          scope: payload.scope,
          identity: payload.identity,
          requestedBy: payload.requestedBy,
          reason: payload.reason ?? null,
          status: "requested",
          requestedAt: event.ts,
          expiresAt: payload.expiresAt,
          grantedBy: null,
          usedAt: null,
          decisionReason: null,
        });
        continue;
      }
      const approvalId =
        event.type === "approval.granted" ||
        event.type === "approval.rejected" ||
        event.type === "approval.used" ||
        event.type === "approval.expired"
          ? event.payload.approvalId
          : undefined;
      if (approvalId === undefined) continue;
      const view = views.get(approvalId);
      if (view === undefined) continue;
      if (event.type === "approval.granted") {
        view.status = "granted";
        view.grantedBy = event.payload.grantedBy ?? event.actor.id;
        if (event.payload.expiresAt !== undefined) view.expiresAt = event.payload.expiresAt;
      } else if (event.type === "approval.rejected") {
        view.status = "rejected";
        view.decisionReason = event.payload.reason ?? null;
      } else if (event.type === "approval.used") {
        view.status = "used";
        view.usedAt = event.payload.usedAt;
      } else if (event.type === "approval.expired") {
        view.status = "expired";
      }
    }
    const now = this.now();
    const result = [...views.values()].map((view) =>
      (view.status === "requested" || view.status === "granted") &&
      Date.parse(now) > Date.parse(view.expiresAt)
        ? { ...view, status: "expired" as const }
        : view,
    );
    return result.sort((left, right) =>
      left.requestedAt === right.requestedAt
        ? left.approvalId.localeCompare(right.approvalId)
        : left.requestedAt.localeCompare(right.requestedAt),
    );
  }

  expireApprovals(taskId?: string): ApprovalView[] {
    const now = this.now();
    for (const view of this.listApprovals(taskId)) {
      if (view.status !== "requested" && view.status !== "granted") continue;
      if (Date.parse(now) <= Date.parse(view.expiresAt)) continue;
      this.appendExpiry(view, { kind: "daemon", id: "policy" });
    }
    return this.listApprovals(taskId);
  }

  authorize(input: AuthorizeInput): AuthorizationResult {
    const decision = capabilityDecision(input.manifest, input.request);
    const denied = (reason: string): AuthorizationResult => {
      this.recordCapability({
        actor: input.actor,
        manifest: input.manifest,
        capability: input.request.capability,
        decision: "denied",
        detail: reason,
        scope: input.request.path === undefined ? undefined : [input.request.path],
        reason,
      });
      if (
        (input.request.capability === "repo.read" ||
          input.request.capability === "worktree.write") &&
        input.request.path !== undefined
      ) {
        this.recordScopeViolation({
          actor: input.actor,
          taskId: input.manifest.taskId,
          attempt: input.manifest.attempt,
          path: input.request.path,
          roots:
            input.request.capability === "repo.read"
              ? input.manifest.filesystem.read
              : input.manifest.filesystem.write,
          capability: input.request.capability,
          detail: reason,
        });
      }
      return {
        schema: "herd.v2.authorization",
        capability: input.request.capability,
        decision: decision.decision,
        allowed: false,
        requiresApproval: decision.requiresApproval,
        reason,
        approval: null,
      };
    };

    if (decision.allowed) {
      if (input.record === true) {
        this.recordCapability({
          actor: input.actor,
          manifest: input.manifest,
          capability: input.request.capability,
          decision: "granted",
          detail: decision.reason,
        });
      }
      return {
        schema: "herd.v2.authorization",
        capability: input.request.capability,
        decision: "allow",
        allowed: true,
        requiresApproval: false,
        reason: decision.reason,
        approval: null,
      };
    }

    const scopeEscalation =
      input.request.capability === "worktree.write" &&
      input.request.path !== undefined &&
      input.manifest.filesystem.write.length > 0;
    if (!decision.requiresApproval && !scopeEscalation) return denied(decision.reason);

    if (input.approvalToken === undefined) {
      const result = denied(`${decision.reason}; no approval token supplied`);
      if (scopeEscalation) {
        result.decision = "approval";
        result.requiresApproval = true;
      }
      return result;
    }
    const action = approvalActionForCapability(input.request.capability);
    if (action === null) return denied(`${input.request.capability} has no approval action`);
    if (input.identity === undefined) {
      throw new ApprovalError("approval_identity_required", "approval use needs an identity");
    }
    const used = this.useApproval({
      actor: input.actor,
      token: input.approvalToken,
      taskId: input.manifest.taskId,
      attempt: input.request.attempt ?? input.manifest.attempt,
      action,
      scope: input.scope ?? (input.request.path === undefined ? [] : [input.request.path]),
      identity: input.identity,
    });
    this.recordCapability({
      actor: input.actor,
      manifest: input.manifest,
      capability: input.request.capability,
      decision: "granted",
      detail: `approval ${used.approvalId} used for ${action}`,
      scope: used.scope,
    });
    return {
      schema: "herd.v2.authorization",
      capability: input.request.capability,
      decision: "approval",
      allowed: true,
      requiresApproval: true,
      reason: `approval ${used.approvalId} used`,
      approval: used,
    };
  }

  guardCheck(input: GuardCheckInput): GuardCheckResult {
    const verdict = analyzeCommand(input.command, {
      cwd: input.cwd,
      ...(input.writableRoots === undefined ? {} : { writableRoots: input.writableRoots }),
      ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
    });
    const commandHash = sha256(input.command);

    if (input.taskId !== undefined && verdict.decision !== "allow") {
      const projection = this.store.getProjection(input.taskId);
      if (projection === null) {
        throw new ApprovalError("approval_unknown_task", `unknown task "${input.taskId}"`);
      }
      const attempt = input.attempt ?? projection.attempt;
      this.store.appendEvent({
        type: "guard.blocked",
        project: projection.project,
        taskId: input.taskId,
        attempt,
        leaseEpoch: projection.leaseEpoch,
        actor: input.actor,
        reason: verdict.reason,
        idempotencyKey: this.idempotency("guard", input.taskId),
        payload: {
          decision: verdict.decision === "block" ? "block" : "approval_required",
          rule: verdict.rule ?? "unknown",
          rules: verdict.rules,
          commandPreview: input.command.slice(0, 200),
          commandHash,
          cwd: verdict.cwd,
          detail: verdict.reason,
        },
      });
      const scopeFinding = verdict.findings.find((finding) =>
        finding.rule === "write_outside_workspace" ||
        finding.rule === "destructive_outside_workspace" ||
        finding.rule === "write_system_path" ||
        finding.rule === "permission_system_path",
      );
      if (scopeFinding !== undefined && scopeFinding.target !== null) {
        this.recordScopeViolation({
          actor: input.actor,
          taskId: input.taskId,
          attempt,
          path: scopeFinding.target,
          roots: input.writableRoots ?? [input.cwd],
          capability: "worktree.write",
          detail: scopeFinding.detail,
        });
      }
    }

    if (verdict.decision === "block" || verdict.decision === "allow") {
      return {
        schema: "herd.v2.guard",
        decision: verdict.decision,
        effective: verdict.decision === "allow" ? "allow" : "block",
        requiresApproval: false,
        bypassable: false,
        rule: verdict.rule,
        rules: verdict.rules,
        reason: verdict.reason,
        commandHash,
        targets: verdict.targets,
        cwd: verdict.cwd,
        approval: null,
      };
    }

    if (input.approvalToken !== undefined && input.taskId !== undefined) {
      if (input.identity === undefined) {
        throw new ApprovalError("approval_identity_required", "guard bypass needs an identity");
      }
      if (input.attempt === undefined) {
        throw new ApprovalError("approval_attempt_mismatch", "guard bypass needs an attempt");
      }
      const used = this.useApproval({
        actor: input.actor,
        token: input.approvalToken,
        taskId: input.taskId,
        attempt: input.attempt,
        action: "guard.bypass",
        scope: [commandHash],
        identity: input.identity,
      });
      return {
        schema: "herd.v2.guard",
        decision: verdict.decision,
        effective: "allow",
        requiresApproval: true,
        bypassable: true,
        rule: verdict.rule,
        rules: verdict.rules,
        reason: `approval ${used.approvalId} waived the guard`,
        commandHash,
        targets: verdict.targets,
        cwd: verdict.cwd,
        approval: used,
      };
    }

    return {
      schema: "herd.v2.guard",
      decision: verdict.decision,
      effective: "block",
      requiresApproval: true,
      bypassable: true,
      rule: verdict.rule,
      rules: verdict.rules,
      reason: verdict.reason,
      commandHash,
      targets: verdict.targets,
      cwd: verdict.cwd,
      approval: null,
    };
  }

  audit(query: {
    taskId?: string;
    project?: string;
    types?: readonly string[];
    afterOffset?: number;
    throughOffset?: number;
    limit?: number;
  }): StoredEvent[] {
    const types =
      query.types === undefined || query.types.length === 0
        ? undefined
        : query.types.map((type) => {
            if (!isAuditEventType(type)) {
              throw new ApprovalError("audit_unknown_type", `unknown audit event type "${type}"`);
            }
            return type;
          });
    return this.store.auditEvents({
      ...(query.taskId === undefined ? {} : { taskId: query.taskId }),
      ...(query.project === undefined ? {} : { project: query.project }),
      ...(types === undefined ? {} : { types }),
      ...(query.afterOffset === undefined ? {} : { afterOffset: query.afterOffset }),
      ...(query.throughOffset === undefined ? {} : { throughOffset: query.throughOffset }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
  }

  private appendExpiry(
    view: {
      approvalId: string;
      taskId: string;
      attempt: number;
      action: ApprovalAction;
      expiresAt: string;
    },
    actor: EventActor,
  ): void {
    const subject = this.subjectOf(view.taskId);
    if (subject === null) return;
    const existing = this.approvalEvents(view.taskId).some(
      (stored) =>
        stored.event.type === "approval.expired" &&
        stored.event.payload.approvalId === view.approvalId,
    );
    if (existing) return;
    this.store.appendEvent({
      type: "approval.expired",
      project: subject.project,
      taskId: view.taskId,
      attempt: view.attempt,
      leaseEpoch: subject.leaseEpoch,
      actor,
      reason: `approval ${view.approvalId} expired at ${view.expiresAt}`,
      idempotencyKey: `approval:${view.approvalId}:expired`,
      payload: {
        approvalId: view.approvalId,
        action: view.action,
        expiresAt: view.expiresAt,
      },
    });
  }

  private approvalEvents(taskId?: string): StoredEvent[] {
    return this.store.readStoredEvents({
      ...(taskId === undefined ? {} : { taskId }),
      types: APPROVAL_EVENT_TYPES,
    });
  }

  private findApproval(approvalId: string, taskId?: string): ApprovalView | null {
    return this.listApprovals(taskId).find((view) => view.approvalId === approvalId) ?? null;
  }

  private subjectOf(taskId: string): PolicySubject | null {
    const resolved = this.options.subjects?.(taskId) ?? null;
    if (resolved !== null) return resolved;
    const projection = this.store.getProjection(taskId);
    if (projection === null) return null;
    return {
      taskId,
      project: projection.project,
      attempt: projection.attempt,
      leaseEpoch: projection.leaseEpoch,
    };
  }

  private projectOf(taskId: string): string {
    const slash = taskId.indexOf("/");
    return slash === -1 ? taskId : taskId.slice(0, slash);
  }

  private idempotency(kind: string, taskId: string): string {
    return `policy:${kind}:${taskId}:${randomUUID()}`;
  }
}
