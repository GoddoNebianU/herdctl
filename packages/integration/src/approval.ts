/**
 * Approval adapter for the merge queue.
 *
 * The queue asks one question per action: may this exact merge/push happen?
 * The approval service answers it by consuming a single-use approval token
 * bound to project, target, item, candidate commit and action. The queue never
 * duplicates policy: an absent token is a deny, and approval errors keep their
 * stable codes so a replay, expiry, scope or identity mismatch is visible.
 */
import type { ApprovalAction, EventActor } from "../../core/src/index";
import { IntegrationError } from "./errors";
import type { ApprovalHook, IntegrationScope } from "./types";

export interface ApprovalUseInput {
  actor: EventActor;
  token: string;
  taskId: string;
  attempt: number;
  action: ApprovalAction;
  scope: readonly string[];
  identity: string;
}

/** Narrow port over the daemon's approval service. */
export interface ApprovalUsePort {
  useApproval(input: ApprovalUseInput): unknown;
}

export interface PolicyApprovalHookOptions {
  policy: ApprovalUsePort;
  /** Synthetic subject id: `integrationTaskId(project, itemId)`. */
  taskId: string;
  attempt: number;
  token: string;
  identity?: string;
  actor?: EventActor;
}

const DEFAULT_IDENTITY = "agent";

/**
 * Audit task id an integration approval binds to. It is a real task-shaped id
 * (`<project>/<nodeId>`) so approval events can project; the node id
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

export class PolicyApprovalHook implements ApprovalHook {
  readonly id = "policy";
  private readonly identity: string;
  private readonly actor: EventActor;

  constructor(private readonly options: PolicyApprovalHookOptions) {
    this.identity = options.identity ?? DEFAULT_IDENTITY;
    this.actor = options.actor ?? { kind: "agent", id: "integration" };
  }

  authorize(action: "merge" | "push", scope: IntegrationScope): boolean {
    try {
      this.options.policy.useApproval({
        actor: this.actor,
        token: this.options.token,
        taskId: this.options.taskId,
        attempt: this.options.attempt,
        action,
        scope: integrationApprovalScope(scope),
        identity: this.identity,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new IntegrationError(approvalErrorCode(error), message);
    }
    return true;
  }
}
