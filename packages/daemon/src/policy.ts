/**
 * Approval service.
 *
 * The daemon is the trusted writer: this service owns token generation and the
 * event appends. Approvals are ordinary events in the hash-chained log, bound
 * to one task, attempt, action, scope and subject identity, expiring and
 * single-use. Same-UID socket access remains the boundary; a claimed human
 * identity in `params` is only as trustworthy as the client.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  ApprovalError,
  approvalExpiresAt,
  approvalRequestHash,
  checkApprovalUse,
  isValidApprovalAction,
  normalizeApprovalScope,
  sha256,
  type ApprovalAction,
  type ApprovalGrantRecord,
  type EventActor,
  type TaskEventType,
} from "../../core/src/index";
import type { EventStore, StoredEvent } from "../../store/src/index";

const APPROVAL_EVENT_TYPES: readonly TaskEventType[] = [
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.used",
  "approval.expired",
];

export type ApprovalStatus = "requested" | "granted" | "rejected" | "used" | "expired";

export interface ApprovalView {
  schema: "herd.approval";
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
  schema: "herd.approval.use";
  approvalId: string;
  action: ApprovalAction;
  scope: string[];
  identity: string;
  usedAt: string;
}

export interface PolicySubject {
  taskId: string;
  project: string;
  attempt: number;
  leaseEpoch: number;
}

/**
 * Where an approval subject lives. Task projections are the default;
 * integration items register their own audit-only subject so approval tokens
 * can authorize a merge or push without pretending the item is a scheduler
 * task.
 */
export type PolicySubjectResolver = (taskId: string) => PolicySubject | null;

export interface PolicyServiceOptions {
  store: EventStore;
  now?: () => string;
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

export class PolicyService {
  private readonly now: () => string;

  constructor(private readonly options: PolicyServiceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  get store(): EventStore {
    return this.options.store;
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
      schema: "herd.approval.use",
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
          schema: "herd.approval",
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
}

