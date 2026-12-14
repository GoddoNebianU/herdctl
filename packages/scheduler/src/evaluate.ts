/**
 * Scheduler view of the plan DAG. Same dependency semantics as `evaluatePlan`
 * (failed blocks, skipped propagates, done releases), but driven by persisted
 * task projections instead of mutating `node.status`.
 */
import {
  planLevels,
  type Plan,
  type PlanNode,
  type TaskProjection,
  type TaskState,
} from "../../core/src/index";

export type SchedulerNodeState =
  | "ready"
  | "waiting"
  | "blocked"
  | "skipped"
  | "done"
  | "failed"
  | "running"
  | "pending";

export interface SchedulerNodeEvaluation {
  node: PlanNode;
  taskId: string;
  state: SchedulerNodeState;
  reason: string | null;
}

export interface SchedulerPlanEvaluation {
  nodes: Map<string, SchedulerNodeEvaluation>;
  ready: SchedulerNodeEvaluation[];
}

function projectionState(state: TaskState): SchedulerNodeState {
  switch (state) {
    case "succeeded":
      return "done";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    case "skipped":
    case "canceled":
      return "skipped";
    case "leased":
    case "running":
    case "awaiting_input":
    case "verifying":
    case "awaiting_approval":
      return "running";
    case "proposed":
    case "queued":
      return "pending";
  }
}

function fixedState(node: PlanNode): SchedulerNodeState | null {
  switch (node.status) {
    case "pending":
      return null;
    case "running":
      return "running";
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    case "skipped":
      return "skipped";
  }
}

/**
 * Evaluate a plan. `specHashes` is the current hash of each node; a task whose
 * recorded spec hash differs is held with `spec_changed` instead of being run
 * against a contract it did not admit (RFC §7.1 plan-edited-mid-run).
 */
export function evaluatePlanTasks(
  plan: Plan,
  projections: ReadonlyMap<string, TaskProjection>,
  specHashes: ReadonlyMap<string, string>,
): SchedulerPlanEvaluation {
  const nodes = new Map<string, SchedulerNodeEvaluation>();
  const evaluations: SchedulerNodeEvaluation[] = [];

  for (const level of planLevels(plan)) {
    for (const node of level) {
      const taskId = `${plan.project}/${node.id}`;
      const projection = projections.get(taskId);
      const fixed = fixedState(node);
      if (fixed !== null) {
        evaluations.push({ node, taskId, state: fixed, reason: `plan marks the node ${node.status}` });
        continue;
      }
      if (projection !== undefined) {
        const state = projectionState(projection.state);
        if (state !== "pending") {
          evaluations.push({ node, taskId, state, reason: null });
          continue;
        }
      }

      const blockedBy = node.needs.filter((need) => {
        const entry = nodes.get(need);
        return entry?.state === "failed" || entry?.state === "blocked";
      });
      const skippedBy = node.needs.filter((need) => nodes.get(need)?.state === "skipped");
      const pendingDeps = node.needs.filter((need) => nodes.get(need)?.state !== "done");

      if (blockedBy.length > 0) {
        evaluations.push({
          node,
          taskId,
          state: "blocked",
          reason: `dependency "${blockedBy[0]}" is failed or blocked`,
        });
      } else if (skippedBy.length > 0) {
        evaluations.push({
          node,
          taskId,
          state: "skipped",
          reason: `dependency "${skippedBy[0]}" is skipped`,
        });
      } else if (pendingDeps.length > 0) {
        evaluations.push({
          node,
          taskId,
          state: "waiting",
          reason: `waiting on ${pendingDeps.map((need) => `"${need}"`).join(", ")}`,
        });
      } else {
        const expected = specHashes.get(node.id);
        if (projection !== undefined && expected !== undefined && projection.specHash !== expected) {
          evaluations.push({
            node,
            taskId,
            state: "waiting",
            reason: `spec_changed: task was admitted with ${projection.specHash.slice(0, 12)}, plan now has ${expected.slice(0, 12)}`,
          });
        } else {
          evaluations.push({ node, taskId, state: "ready", reason: null });
        }
      }
    }
    for (const entry of evaluations) nodes.set(entry.node.id, entry);
  }

  return { nodes, ready: evaluations.filter((entry) => entry.state === "ready") };
}

/** Longest path from each node to a sink; ties on depth fall back to FIFO. */
export function criticalPathDepth(plan: Plan): Map<string, number> {
  const byId = new Map(plan.nodes.map((node) => [node.id, node]));
  const memo = new Map<string, number>();
  const depth = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    let value = 0;
    if (node !== undefined) {
      for (const other of plan.nodes) {
        if (other.needs.includes(id)) value = Math.max(value, depth(other.id) + 1);
      }
    }
    memo.set(id, value);
    return value;
  };
  for (const node of plan.nodes) depth(node.id);
  return memo;
}

export interface AdmissionCandidate {
  taskId: string;
  project: string;
  node: PlanNode;
  priority: number;
  depth: number;
  createdOrder: number;
}

const NO_ORDER = Number.MAX_SAFE_INTEGER;

/**
 * Deterministic admission order: priority (desc), critical-path depth (desc),
 * FIFO creation offset (asc), task id (asc). Same inputs, same order — a test
 * and a reviewer can reproduce it.
 */
export function sortAdmissionCandidates(
  candidates: readonly AdmissionCandidate[],
): AdmissionCandidate[] {
  return [...candidates].sort((left, right) => {
    if (left.priority !== right.priority) return right.priority - left.priority;
    if (left.depth !== right.depth) return right.depth - left.depth;
    const leftOrder = left.createdOrder === -1 ? NO_ORDER : left.createdOrder;
    const rightOrder = right.createdOrder === -1 ? NO_ORDER : right.createdOrder;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0;
  });
}
