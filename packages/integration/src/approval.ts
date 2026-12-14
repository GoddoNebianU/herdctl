/**
 * WP-7 policy adapter for the merge queue (WP-8).
 *
 * The queue asks one question per action: may this exact merge/push happen?
 * WP-7 answers it with a capability decision plus a single-use approval bound
 * to project, target, item, candidate commit and action. The queue never
 * duplicates policy: an absent token is a deny, and policy errors keep their
 * stable codes so a replay, expiry, scope or identity mismatch is visible.
 */
import {
  compileCapabilityManifest,
  type CapabilityManifest,
  type CapabilityRequest,
  type EventActor,
} from "../../core/src/index";
import { IntegrationError } from "./errors";
import type { ApprovalHook, IntegrationScope } from "./types";

export interface PolicyAuthorization {
  allowed: boolean;
  decision: string;
  reason: string;
}

export interface PolicyAuthorizeInput {
  actor: EventActor;
  manifest: CapabilityManifest;
  request: CapabilityRequest;
  approvalToken?: string;
  scope?: readonly string[];
  identity?: string;
  record?: boolean;
}

/** Narrow port over `PolicyService.authorize` so this package stays leaf. */
export interface PolicyAuthorizePort {
  authorize(input: PolicyAuthorizeInput): PolicyAuthorization;
}

export interface PolicyApprovalHookOptions {
  policy: PolicyAuthorizePort;
  /** Synthetic subject id: `integrationTaskId(project, itemId)`. */
  taskId: string;
  attempt: number;
  /** Repository root the capability manifest resolves against. */
  baseDir: string;
  token: string;
  identity?: string;
  actor?: EventActor;
}

const DEFAULT_IDENTITY = "agent";

/**
 * Audit task id an integration approval binds to. It is a real task-shaped id
 * (`<project>/<nodeId>`) so WP-7 approval events can project; the node id
 * marks it as audit-only and the scheduler never runs it.
 */
export function integrationApprovalTaskId(project: string, itemId: string): string {
  return `${project}/integration:${itemId}`;
}

export function isIntegrationSubjectNodeId(nodeId: string): boolean {
  return nodeId.startsWith("integration:");
}

function approvalErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string") return code;
  }
  return "approval_hook_error";
}

/**
 * The approval scope for one queue action. Every value the queue re-checks
 * (stale target SHA) stays out of scope because it would make an approval
 * unusable the moment the target moves; the compare-and-swap still refuses.
 */
export function integrationApprovalScope(scope: IntegrationScope): string[] {
  return [
    `action:${scope.action}`,
    `project:${scope.project}`,
    `target:${scope.target}`,
    `item:${scope.itemId}`,
    `candidate:${scope.candidateCommit}`,
  ];
}

/**
 * An integration attempt manifest. Merging is an approval action for the
 * queue even though the `integrate` role normally merges without one: a
 * target ref only moves with a human token.
 */
export function integrationCapabilityManifest(input: {
  taskId: string;
  attempt: number;
  baseDir: string;
}): CapabilityManifest {
  const manifest = compileCapabilityManifest({
    subject: "integrate",
    taskId: input.taskId,
    attempt: input.attempt,
    baseDir: input.baseDir,
    readScope: ["."],
    writeScope: [],
  });
  manifest.actions.merge = "approval";
  if (!manifest.grants.includes("merge")) manifest.grants.push("merge");
  return manifest;
}

export class PolicyApprovalHook implements ApprovalHook {
  readonly id = "policy";
  private readonly identity: string;
  private readonly actor: EventActor;

  constructor(private readonly options: PolicyApprovalHookOptions) {
    this.identity = options.identity ?? DEFAULT_IDENTITY;
    this.actor = options.actor ?? { kind: "agent", id: "integration" };
  }

  authorize(action: "merge" | "push", scope: IntegrationScope): boolean {
    const request = {
      capability: action === "merge" ? "merge" : "git.push",
      taskId: this.options.taskId,
      attempt: this.options.attempt,
    } as const;
    let result: PolicyAuthorization;
    try {
      result = this.options.policy.authorize({
        actor: this.actor,
        manifest: integrationCapabilityManifest({
          taskId: this.options.taskId,
          attempt: this.options.attempt,
          baseDir: this.options.baseDir,
        }),
        request,
        approvalToken: this.options.token,
        scope: integrationApprovalScope(scope),
        identity: this.identity,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new IntegrationError(approvalErrorCode(error), message);
    }
    if (!result.allowed) {
      throw new IntegrationError("approval_denied", result.reason);
    }
    return true;
  }
}
