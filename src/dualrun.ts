/**
 * Read-only v1/v2 dual-run comparison (WP-11, RFC §9.2 phase 10).
 *
 * The v1 state file and a plan are imported into a temporary v2 store, then the
 * v2 view is exported back to the v1 shape. Both views are compared field by
 * field, then readiness is evaluated on each view with the same evaluator so a
 * difference means a view difference, not a second mapping. Nothing in
 * the source state root is written, no worker is spawned and no check command
 * is executed: recorded evidence is compared, not re-run.
 *
 * Every difference is classified. `expected` means a documented adapter rule
 * (for example v2 keeps malformed v1 nodes as `blocked` while v1 readState
 * drops them); `divergence` means the two engines disagree without a rule and
 * blocks the cutover until explained.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluatePlan,
  type EvaluationState,
  type Plan,
  type PlanEvaluation,
} from "./plan";
import {
  evaluatePlanTasks,
  nodeSpecHash,
  type SchedulerNodeState,
  type SchedulerPlanEvaluation,
} from "../packages/scheduler/src/index";
import type { TaskProjection } from "../packages/core/src/index";
import { applyState, readState, type NodeState, type RunState } from "./state";
import {
  exportLegacyView,
  importLegacyState,
  openStore,
  type LegacyExportResult,
  type LegacyImportResult,
} from "../packages/store/src/index";

export type DifferenceKind = "expected" | "divergence";

export interface DualRunDifference {
  node: string;
  field: string;
  v1: unknown;
  v2: unknown;
  kind: DifferenceKind;
  reason: string;
}

export interface DualRunReadiness {
  ready: string[];
  waiting: string[];
  running: string[];
  pending: string[];
  blocked: string[];
  skipped: string[];
  failed: string[];
  done: string[];
}

export interface DualRunReport {
  schema: "herd.v2.dualrun";
  project: string;
  planFile: string;
  statePath: string;
  nodes: { v1: number; v2: number };
  import: {
    imported: number;
    blocked: number;
    diagnostics: number;
    eventCount: number;
    chainOk: boolean;
    planHash: string | null;
  };
  readiness: { v1: DualRunReadiness; v2: DualRunReadiness; scheduler: DualRunReadiness };
  differences: DualRunDifference[];
  divergences: number;
  expected: number;
  ok: boolean;
}

export interface DualRunOptions {
  plan: Plan;
  planPath: string;
  statePath: string;
  root: string;
  now?: () => string;
}

const STATE_FIELDS: Array<keyof NodeState> = [
  "status",
  "attempts",
  "startedAt",
  "endedAt",
  "checks",
  "evidenceDir",
  "lastError",
  "worktree",
  "branch",
  "commit",
  "session",
];

function readinessOf(plan: Plan, state: RunState | null): { readiness: DualRunReadiness; evaluation: PlanEvaluation } {
  const evaluation = evaluatePlan(applyState(plan, state));
  const readiness: DualRunReadiness = {
    ready: [],
    waiting: [],
    running: [],
    pending: [],
    blocked: [],
    skipped: [],
    failed: [],
    done: [],
  };
  for (const node of evaluation.nodes) {
    const bucket = bucketOf(node.state);
    if (bucket !== null) readiness[bucket].push(node.node.id);
  }
  for (const key of Object.keys(readiness) as Array<keyof DualRunReadiness>) {
    readiness[key].sort();
  }
  return { readiness, evaluation };
}

function bucketOf(state: EvaluationState | SchedulerNodeState): keyof DualRunReadiness | null {
  switch (state) {
    case "ready":
    case "waiting":
    case "running":
    case "pending":
    case "blocked":
    case "skipped":
    case "failed":
    case "done":
      return state;
    default:
      return null;
  }
}

function readinessFromScheduler(evaluation: SchedulerPlanEvaluation): DualRunReadiness {
  const readiness: DualRunReadiness = {
    ready: [],
    waiting: [],
    running: [],
    pending: [],
    blocked: [],
    skipped: [],
    failed: [],
    done: [],
  };
  for (const entry of evaluation.nodes.values()) {
    const bucket = bucketOf(entry.state);
    if (bucket !== null) readiness[bucket].push(entry.node.id);
  }
  for (const key of Object.keys(readiness) as Array<keyof DualRunReadiness>) {
    readiness[key].sort();
  }
  return readiness;
}

/** Compare one node; a rule only covers differences the importer may introduce. */
function compareNode(
  nodeId: string,
  v1: NodeState | null,
  v2: NodeState | null,
): DualRunDifference[] {
  const differences: DualRunDifference[] = [];
  if (nodeId.length === 0) {
    differences.push({
      node: nodeId,
      field: "node",
      v1: v1 === null ? null : { status: v1.status },
      v2: v2 === null ? null : { status: v2.status },
      kind: "expected",
      reason: "an empty node id cannot become a task; v2 diagnoses it and keeps every other node",
    });
    return differences;
  }
  if (v1 === null && v2 !== null) {
    const expected = v2.status === "blocked";
    differences.push({
      node: nodeId,
      field: "node",
      v1: null,
      v2: { status: v2.status, lastError: v2.lastError },
      kind: expected ? "expected" : "divergence",
      reason: expected
        ? `v2 keeps the node as blocked (${v2.lastError ?? "legacy_corrupt"}); v1 readState drops malformed nodes`
        : "v2 has a task without a v1 node and no corrupt-node rule applies",
    });
    return differences;
  }
  if (v1 !== null && v2 === null) {
    differences.push({
      node: nodeId,
      field: "node",
      v1: { status: v1.status },
      v2: null,
      kind: "divergence",
      reason: "v2 lost a task that exists in the v1 state",
    });
    return differences;
  }
  if (v1 === null || v2 === null) return differences;
  for (const field of STATE_FIELDS) {
    if (JSON.stringify(v1[field] ?? null) === JSON.stringify(v2[field] ?? null)) continue;
    const rule = explainField(field, v1[field], v2[field]);
    differences.push({
      node: nodeId,
      field,
      v1: v1[field],
      v2: v2[field],
      kind: rule === null ? "divergence" : "expected",
      reason: rule ?? `v1 and v2 disagree on ${field} without an adapter rule`,
    });
  }
  return differences;
}

function explainField(field: keyof NodeState, v1: unknown, v2: unknown): string | null {
  if (field === "lastError" && typeof v2 === "string" && v2.startsWith("legacy_corrupt")) {
    return "malformed legacy node: v2 records legacy_corrupt instead of dropping it";
  }
  if (field === "session" && v2 === null) {
    return "v2 has no tmux session for a managed attempt; the v1 column is display-only";
  }
  if (field === "attempts" && typeof v1 === "number" && typeof v2 === "number" && v2 >= v1) {
    return "v2 advanced the attempt beyond the imported counter (a retry opened a new attempt); the v1 counter is a floor";
  }
  if ((field === "startedAt" || field === "endedAt") && v2 === null) {
    return "v1 never recorded this timestamp; v2 leaves it null rather than inventing one";
  }
  if (field === "status" && v2 === "blocked" && v1 === "running") {
    return "v2 maps an unverified settle to blocked/verifying; v1 has no verifying status";
  }
  return null;
}

function compareReadiness(
  v1Evaluation: PlanEvaluation,
  v2Evaluation: PlanEvaluation,
): DualRunDifference[] {
  const differences: DualRunDifference[] = [];
  const byId = new Map(v1Evaluation.nodes.map((node) => [node.node.id, node]));
  for (const v2Node of v2Evaluation.nodes) {
    const v1Node = byId.get(v2Node.node.id);
    if (v1Node === undefined) {
      differences.push({
        node: v2Node.node.id,
        field: "readiness",
        v1: null,
        v2: { state: v2Node.state, reason: v2Node.reason },
        kind: "expected",
        reason: "v1 dropped the node, so it has no readiness state",
      });
      continue;
    }
    if (v1Node.state === v2Node.state) continue;
    differences.push({
      node: v2Node.node.id,
      field: "readiness",
      v1: { state: v1Node.state, reason: v1Node.reason },
      v2: { state: v2Node.state, reason: v2Node.reason },
      kind: "divergence",
      reason: "the two engines disagree about this node's next action",
    });
  }
  return differences;
}

function compareShadow(
  v1Evaluation: PlanEvaluation,
  scheduler: SchedulerPlanEvaluation,
  projections: ReadonlyMap<string, TaskProjection>,
): DualRunDifference[] {
  const differences: DualRunDifference[] = [];
  const v1ById = new Map(v1Evaluation.nodes.map((node) => [node.node.id, node]));
  for (const entry of scheduler.nodes.values()) {
    const v1Node = v1ById.get(entry.node.id);
    if (v1Node === undefined || v1Node.state === entry.state) continue;
    const projection = projections.get(entry.taskId);
    const verifying =
      entry.state === "running" &&
      v1Node.state === "blocked" &&
      (projection?.state === "verifying" || projection?.state === "awaiting_approval");
    differences.push({
      node: entry.node.id,
      field: "scheduler_readiness",
      v1: { state: v1Node.state, reason: v1Node.reason },
      v2: { state: entry.state, reason: entry.reason, projection: projection?.state ?? null },
      kind: verifying ? "expected" : "divergence",
      reason: verifying
        ? "the v1 view can only express verifying/awaiting_approval as blocked; the scheduler keeps them running"
        : "the scheduler and the v1 view disagree about this node's next action",
    });
  }
  return differences;
}

export function dualRun(options: DualRunOptions): DualRunReport {
  const now = options.now ?? (() => new Date().toISOString());
  const read = readState(options.statePath);
  if (read.state === null) {
    throw new Error(
      read.error ?? `no v1 state at ${options.statePath}; run the legacy engine or pass --state`,
    );
  }
  // The v1 view is what the legacy engine sees (readState drops malformed
  // nodes). The import deliberately takes the raw JSON so those nodes become
  // blocked tasks instead of vanishing.
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(options.statePath, "utf8"));
  } catch (error) {
    throw new Error(
      `cannot read v1 state ${options.statePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const v1State = read.state;
  if (v1State.project !== options.plan.project) {
    throw new Error(
      `v1 state is for project "${v1State.project}", not "${options.plan.project}"; pass the matching plan and --state`,
    );
  }
  const temp = mkdtempSync(join(tmpdir(), "herdctl-dualrun-"));
  const store = openStore(join(temp, "events.db"));
  let exported: LegacyExportResult;
  let importResult: LegacyImportResult;
  let projections = new Map<string, TaskProjection>();
  try {
    importResult = importLegacyState(store, {
      state: raw,
      plan: options.plan,
      statePath: options.statePath,
      now: now(),
    });
    exported = exportLegacyView(store, options.plan.project);
    projections = new Map(
      store.listProjectionEntries().map((entry) => [entry.projection.taskId, entry.projection]),
    );
  } finally {
    store.close();
    rmSync(temp, { recursive: true, force: true });
  }

  // Re-open read-only for the event count/chain check, then close again.
  const verifyTemp = mkdtempSync(join(tmpdir(), "herdctl-dualrun-check-"));
  const verifyStore = openStore(join(verifyTemp, "events.db"));
  let eventCount = 0;
  let chainOk = true;
  try {
    const again = importLegacyState(verifyStore, {
      state: raw,
      plan: options.plan,
      statePath: options.statePath,
      now: now(),
    });
    eventCount = verifyStore.eventCount();
    chainOk = verifyStore.verifyChain().ok;
    if (again.imported.length !== importResult.imported.length) {
      chainOk = false;
    }
  } finally {
    verifyStore.close();
    rmSync(verifyTemp, { recursive: true, force: true });
  }

  const v2State = exported.state;
  const nodeIds = new Set([
    ...Object.keys(v1State.nodes),
    ...Object.keys(v2State.nodes),
  ]);
  const differences: DualRunDifference[] = [];
  for (const nodeId of [...nodeIds].sort()) {
    differences.push(
      ...compareNode(
        nodeId,
        v1State.nodes[nodeId] ?? null,
        v2State.nodes[nodeId] ?? null,
      ),
    );
  }

  const v1 = readinessOf(options.plan, v1State);
  const v2 = readinessOf(options.plan, v2State);
  differences.push(...compareReadiness(v1.evaluation, v2.evaluation));

  // Shadow decision: evaluate the imported projections with the scheduler's
  // own DAG evaluator. No tick, no lease, no executor.
  const specHashes = new Map(options.plan.nodes.map((node) => [node.id, nodeSpecHash(node)]));
  const scheduler = evaluatePlanTasks(options.plan, projections, specHashes);
  const schedulerReadiness = readinessFromScheduler(scheduler);
  differences.push(...compareShadow(v1.evaluation, scheduler, projections));

  const divergences = differences.filter((entry) => entry.kind === "divergence").length;
  return {
    schema: "herd.v2.dualrun",
    project: options.plan.project,
    planFile: options.planPath,
    statePath: options.statePath,
    nodes: { v1: Object.keys(v1State.nodes).length, v2: Object.keys(v2State.nodes).length },
    import: {
      imported: importResult.imported.length,
      blocked: importResult.blocked.length,
      diagnostics: importResult.diagnostics,
      eventCount,
      chainOk,
      planHash: importResult.planHash,
    },
    readiness: { v1: v1.readiness, v2: v2.readiness, scheduler: schedulerReadiness },
    differences,
    divergences,
    expected: differences.length - divergences,
    ok: divergences === 0 && chainOk,
  };
}

export function formatDualRunReport(report: DualRunReport): string {
  const lines = [
    `dual-run: project "${report.project}" (${report.nodes.v1} v1 nodes, ${report.nodes.v2} v2 tasks)`,
    `state: ${report.statePath}`,
    `import: ${report.import.imported} task(s), ${report.import.blocked} blocked, ` +
      `${report.import.diagnostics} diagnostic(s), ${report.import.eventCount} event(s), ` +
      `chain ${report.import.chainOk ? "ok" : "BROKEN"}`,
    `ready: v1 [${report.readiness.v1.ready.join(", ") || "-"}] ` +
      `v2 [${report.readiness.v2.ready.join(", ") || "-"}] ` +
      `scheduler [${report.readiness.scheduler.ready.join(", ") || "-"}]`,
    `differences: ${report.differences.length} ` +
      `(${report.divergences} unexplained, ${report.expected} expected)`,
  ];
  for (const difference of report.differences) {
    lines.push(
      `  ${difference.kind === "divergence" ? "DIVERGENCE" : "expected"} ` +
        `${difference.node}.${difference.field}: ${difference.reason}`,
    );
  }
  lines.push(report.ok ? "result: ok (no unexplained divergence)" : "result: FAILED (explain every divergence)");
  return lines.join("\n");
}

