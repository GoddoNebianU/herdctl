/**
 * v1 JSON state import/export.
 *
 * Mapping rules (deterministic; the same state and `now` always produce the
 * same events):
 *
 *   pending  -> task.created, task.admitted                       (queued)
 *   running  -> + task.leased(epoch 1), task.started               (running)
 *   done     -> + report(settled), verification.completed(human_approve),
 *               approval.granted(human:legacy-import), task.succeeded
 *   failed   -> + task.leased, task.started, task.failed           (failed)
 *   blocked  -> + task.blocked                                     (blocked)
 *   skipped  -> + task.skipped                                     (skipped)
 *
 * `attempt` on every event is the v1 `attempts` counter. v1 checks carry no
 * evidence hashes, so a `done` node is never auto-approved: it lands in
 * `awaiting_approval` and an explicit `human:legacy-import` approval stands in
 * for the old "task mark" step. Malformed nodes become `blocked` with
 * `reason=legacy_corrupt:*` and a diagnostics row; they are never dropped.
 *
 * Re-importing the same state is a no-op (idempotency keys are
 * `import:<taskId>:<seq>`). Importing a changed state into a store that
 * already holds that task fails closed: the reducer rejects a second creation.
 */
import {
  PLAN_STATUSES,
  canonicalJson,
  isTerminalState,
  nodeToJson,
  taskIdFor,
  type AnyEvent,
  type Plan,
  type PlanNode,
  type PlanStatus,
  type TaskEvent,
  type TaskEventPayloads,
  type TaskEventType,
  type TaskProjection,
  type VerificationCheck,
} from "../../core/src/index";
import { sha256 } from "./hash";
import { LegacyStateError } from "./errors";
import type { AppendEventInput, EventStore } from "./store";

export interface LegacyCheckSummary {
  name: string | null;
  run: string;
  exitCode: number;
  startedAt: string;
  durationMs: number;
  log: string | null;
}

export interface LegacyNodeStateView {
  status: PlanStatus;
  attempts: number;
  startedAt: string | null;
  endedAt: string | null;
  checks: LegacyCheckSummary[];
  evidenceDir: string | null;
  lastError: string | null;
  worktree: string | null;
  branch: string | null;
  commit: string | null;
  session: string | null;
}

export interface LegacyRunStateView {
  version: 1;
  project: string;
  planFile: string;
  planHash: string;
  createdAt: string;
  updatedAt: string;
  nodes: Record<string, LegacyNodeStateView>;
}

export interface LegacyImportOptions {
  /** Parsed `state/<project>.json` content. */
  state: unknown;
  /** Recorded in `imports.source_path` for forensics. */
  statePath?: string | null;
  /** Optional validated plan, used for per-node spec hashes. */
  plan?: Plan | null;
  /** Fixed timestamp for deterministic imports and tests. */
  now?: string;
}

export interface LegacyImportResult {
  project: string;
  importId: number;
  sourceHash: string;
  planHash: string | null;
  imported: string[];
  blocked: string[];
  diagnostics: number;
}

export interface LegacyExportResult {
  state: LegacyRunStateView;
  json: string;
}

interface LegacyNode {
  status: PlanStatus;
  attempts: number;
  startedAt: string | null;
  endedAt: string | null;
  evidenceDir: string | null;
  lastError: string | null;
  worktree: string | null;
  branch: string | null;
  commit: string | null;
  session: string | null;
  checks: LegacyCheckSummary[];
}

interface LegacyState {
  project: string;
  planFile: string;
  planHash: string;
  createdAt: string;
  updatedAt: string;
  nodes: Record<string, unknown>;
}

interface ParsedLegacyNode {
  node: LegacyNode | null;
  problems: string[];
  warnings: { code: string; message: string }[];
}

const CREATED_ACTOR = { kind: "daemon", id: "legacy-import" } as const;
const APPROVER_ACTOR = { kind: "human", id: "legacy-import" } as const;

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readLegacyState(value: unknown): LegacyState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LegacyStateError("legacy_state_invalid", "v1 state must be a JSON object");
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) {
    throw new LegacyStateError(
      "legacy_state_version",
      `v1 state version must be 1, got ${String(raw.version)}`,
    );
  }
  if (typeof raw.project !== "string" || raw.project.trim().length === 0) {
    throw new LegacyStateError("legacy_state_invalid", "v1 state.project must be a non-empty string");
  }
  if (typeof raw.nodes !== "object" || raw.nodes === null || Array.isArray(raw.nodes)) {
    throw new LegacyStateError("legacy_state_invalid", "v1 state.nodes must be an object");
  }
  return {
    project: raw.project,
    planFile: typeof raw.planFile === "string" ? raw.planFile : "",
    planHash: typeof raw.planHash === "string" ? raw.planHash : "",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    nodes: raw.nodes as Record<string, unknown>,
  };
}

function isPlanStatus(value: unknown): value is PlanStatus {
  return typeof value === "string" && (PLAN_STATUSES as readonly string[]).includes(value);
}

function readCheck(entry: unknown): LegacyCheckSummary | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const raw = entry as Record<string, unknown>;
  if (typeof raw.run !== "string" || raw.run.trim().length === 0) return null;
  if (typeof raw.exitCode !== "number" || !Number.isInteger(raw.exitCode)) return null;
  if (raw.name !== undefined && raw.name !== null && typeof raw.name !== "string") return null;
  const startedAt = raw.startedAt;
  const durationMs = raw.durationMs;
  const log = raw.log;
  return {
    name: typeof raw.name === "string" ? raw.name : null,
    run: raw.run,
    exitCode: raw.exitCode,
    startedAt: typeof startedAt === "string" ? startedAt : "",
    durationMs: typeof durationMs === "number" && Number.isFinite(durationMs) ? durationMs : 0,
    log: typeof log === "string" ? log : null,
  };
}

function parseLegacyNode(raw: unknown): ParsedLegacyNode {
  const problems: string[] = [];
  const warnings: { code: string; message: string }[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      node: null,
      problems: ["node entry must be an object"],
      warnings,
    };
  }
  const entry = raw as Record<string, unknown>;
  if (!isPlanStatus(entry.status)) {
    problems.push(`status ${String(entry.status)} is not one of ${PLAN_STATUSES.join(", ")}`);
  }
  if (
    typeof entry.attempts !== "number" ||
    !Number.isInteger(entry.attempts) ||
    entry.attempts < 0
  ) {
    problems.push(`attempts must be a non-negative integer, got ${String(entry.attempts)}`);
  }
  if (entry.checks !== undefined && !Array.isArray(entry.checks)) {
    problems.push("checks must be an array");
  }
  const status = isPlanStatus(entry.status) ? entry.status : null;
  const attempts =
    typeof entry.attempts === "number" && Number.isInteger(entry.attempts) && entry.attempts >= 0
      ? entry.attempts
      : null;
  if (attempts !== null && status !== null && (status === "running" || status === "done" || status === "failed") && attempts === 0) {
    problems.push(`status ${status} requires attempts >= 1`);
  }
  const checks: LegacyCheckSummary[] = [];
  if (Array.isArray(entry.checks)) {
    entry.checks.forEach((value, index) => {
      const check = readCheck(value);
      if (check === null) {
        warnings.push({
          code: "legacy_check_malformed",
          message: `checks[${index}] is malformed and was dropped from the evidence mapping`,
        });
      } else {
        checks.push(check);
      }
    });
  }
  if (problems.length > 0) return { node: null, problems, warnings };
  return {
    node: {
      status: status as PlanStatus,
      attempts: attempts as number,
      startedAt: isoOrNull(entry.startedAt),
      endedAt: isoOrNull(entry.endedAt),
      evidenceDir: stringOrNull(entry.evidenceDir),
      lastError: stringOrNull(entry.lastError),
      worktree: stringOrNull(entry.worktree),
      branch: stringOrNull(entry.branch),
      commit: stringOrNull(entry.commit),
      session: stringOrNull(entry.session),
      checks,
    },
    problems: [],
    warnings,
  };
}

function verificationChecks(checks: readonly LegacyCheckSummary[]): VerificationCheck[] {
  return checks.map((check) => ({
    name: check.name,
    command: check.run,
    exitCode: check.exitCode,
    evidenceHash: null,
  }));
}

function buildImportedEvents(args: {
  project: string;
  taskId: string;
  nodeId: string;
  specHash: string;
  node: LegacyNode | null;
  stateCreatedAt: string;
  stateUpdatedAt: string;
  corruptReason: string | null;
}): AppendEventInput<TaskEventType>[] {
  const { project, taskId, nodeId, specHash, node, stateCreatedAt, stateUpdatedAt } = args;
  const events: AppendEventInput<TaskEventType>[] = [];
  const attempt = node?.attempts ?? 0;
  const baseTs = node?.startedAt ?? stateCreatedAt;
  const finalTs = node?.endedAt ?? stateUpdatedAt;
  let seq = 0;

  const push = (
    type: TaskEventType,
    ts: string,
    payload: TaskEventPayloads[TaskEventType],
    leaseEpoch = 0,
  ): void => {
    seq += 1;
    events.push({
      type,
      project,
      taskId,
      attempt,
      leaseEpoch,
      actor: CREATED_ACTOR,
      reason: "legacy_import",
      idempotencyKey: `import:${taskId}:${seq}`,
      causedBy: seq === 1 ? null : seq - 1,
      ts,
      payload,
    });
  };

  push("task.created", baseTs, { nodeId, specHash, priority: 0 });
  push("task.admitted", baseTs, {});

  if (args.corruptReason !== null) {
    push("task.blocked", finalTs, { reason: args.corruptReason });
    return events;
  }
  if (node === null) {
    push("task.blocked", finalTs, { reason: "legacy_corrupt: node is not an object" });
    return events;
  }

  switch (node.status) {
    case "pending":
      return events;
    case "running":
      push("task.leased", baseTs, { owner: "legacy-import", epoch: 1 }, 1);
      push("task.started", baseTs, {}, 1);
      return events;
    case "done": {
      push("task.leased", baseTs, { owner: "legacy-import", epoch: 1 }, 1);
      push("task.started", baseTs, {}, 1);
      push(
        "task.reported",
        finalTs,
        {
          report: {
            v: 1,
            kind: "settled",
            taskId,
            attempt,
            leaseEpoch: 1,
            idempotencyKey: `import:${taskId}:report`,
            payload: {
              summary: "legacy v1 state imported as done",
              changedPaths: [],
              claims: [],
            },
          },
        },
        1,
      );
      push(
        "verification.completed",
        finalTs,
        {
          gate: "human_approve",
          checks: verificationChecks(node.checks),
          artifacts: [],
          scopeClean: true,
          changedPaths: [],
        },
        1,
      );
      seq += 1;
      events.push({
        type: "approval.granted",
        project,
        taskId,
        attempt,
        leaseEpoch: 1,
        actor: APPROVER_ACTOR,
        reason: "legacy_import",
        idempotencyKey: `import:${taskId}:${seq}`,
        causedBy: seq - 1,
        ts: finalTs,
        payload: {
          action: "complete",
          reason: "v1 state recorded done; v1 checks carry no evidence hashes",
        },
      });
      push("task.succeeded", finalTs, { summary: "imported from v1 state" }, 1);
      return events;
    }
    case "failed":
      push("task.leased", baseTs, { owner: "legacy-import", epoch: 1 }, 1);
      push("task.started", baseTs, {}, 1);
      push(
        "task.failed",
        finalTs,
        {
          code: "legacy_failed",
          message: node.lastError ?? "imported failure",
          retryable: false,
        },
        1,
      );
      return events;
    case "blocked":
      push("task.blocked", finalTs, { reason: node.lastError ?? "legacy_blocked" });
      return events;
    case "skipped":
      push("task.skipped", finalTs, { reason: node.lastError ?? "legacy_skipped" });
      return events;
  }
  return events;
}

export function importLegacyState(
  store: EventStore,
  options: LegacyImportOptions,
): LegacyImportResult {
  const state = readLegacyState(options.state);
  const now = options.now ?? new Date().toISOString();
  const project = state.project;
  const stateCreatedAt = isoOrNull(state.createdAt) ?? now;
  const sourceHash = sha256(canonicalJson(options.state));
  const planNodes = new Map<string, PlanNode>(
    (options.plan?.nodes ?? []).map((node) => [node.id, node]),
  );
  const imported: string[] = [];
  const blocked: string[] = [];
  let diagnosticCount = 0;

  const nodeIds = Object.keys(state.nodes).sort();
  for (const nodeId of nodeIds) {
    if (nodeId.trim().length === 0) {
      const diagnosed = store.recordDiagnostic({
        project,
        nodeId,
        code: "legacy_corrupt",
        message: "node id is empty; no task could be created",
        ts: now,
      });
      if (diagnosed > 0) diagnosticCount += 1;
      continue;
    }
    const raw = state.nodes[nodeId];
    const parsed = parseLegacyNode(raw);
    const planNode = planNodes.get(nodeId);
    const specHash =
      planNode === undefined
        ? sha256(canonicalJson(raw))
        : sha256(canonicalJson(nodeToJson(planNode)));
    const taskId = taskIdFor(project, nodeId);

    const problems = [...parsed.problems];
    const corruptReason =
      problems.length === 0
        ? null
        : `legacy_corrupt: ${problems.join("; ")}`;
    const events = buildImportedEvents({
      project,
      taskId,
      nodeId,
      specHash,
      node: parsed.node,
      stateCreatedAt,
      stateUpdatedAt: isoOrNull(state.updatedAt) ?? stateCreatedAt,
      corruptReason,
    });
    for (const event of events) store.appendEvent(event);

    for (const problem of problems) {
      const diagnosed = store.recordDiagnostic({
        project,
        nodeId,
        taskId,
        code: "legacy_corrupt",
        message: problem,
        detail: canonicalJson(raw),
        ts: now,
      });
      if (diagnosed > 0) diagnosticCount += 1;
    }
    for (const warning of parsed.warnings) {
      const diagnosed = store.recordDiagnostic({
        project,
        nodeId,
        taskId,
        code: warning.code,
        message: warning.message,
        ts: now,
      });
      if (diagnosed > 0) diagnosticCount += 1;
    }

    store.saveLegacyNode({
      taskId,
      project,
      status: parsed.node?.status ?? legacyStatusOf(raw),
      attempts: parsed.node?.attempts ?? legacyAttemptsOf(raw),
      startedAt: parsed.node?.startedAt ?? null,
      endedAt: parsed.node?.endedAt ?? null,
      evidenceDir: parsed.node?.evidenceDir ?? null,
      lastError: parsed.node?.lastError ?? null,
      worktree: parsed.node?.worktree ?? null,
      branch: parsed.node?.branch ?? null,
      commit: parsed.node?.commit ?? null,
      session: parsed.node?.session ?? null,
      checks: checksOf(raw),
      nodeJson: canonicalJson(raw),
      importedAt: now,
    });

    imported.push(taskId);
    if (corruptReason !== null) blocked.push(taskId);
  }

  const importId = store.recordImport({
    project,
    sourcePath: options.statePath ?? null,
    sourceHash,
    planFile: state.planFile,
    planHash: state.planHash,
    createdAt: isoOrNull(state.createdAt),
    importedAt: now,
    nodeCount: imported.length,
    diagnosticCount,
  });

  return {
    project,
    importId,
    sourceHash,
    planHash: state.planHash.length > 0 ? state.planHash : null,
    imported,
    blocked,
    diagnostics: diagnosticCount,
  };
}

function legacyStatusOf(raw: unknown): string {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const status = (raw as Record<string, unknown>).status;
    if (typeof status === "string") return status;
  }
  return "corrupt";
}

function legacyAttemptsOf(raw: unknown): number {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const attempts = (raw as Record<string, unknown>).attempts;
    if (typeof attempts === "number" && Number.isInteger(attempts) && attempts >= 0) return attempts;
  }
  return 0;
}

function checksOf(raw: unknown): unknown[] {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const checks = (raw as Record<string, unknown>).checks;
    if (Array.isArray(checks)) return checks;
  }
  return [];
}

function toPlanStatus(projection: TaskProjection): PlanStatus {
  switch (projection.state) {
    case "proposed":
    case "queued":
      return "pending";
    case "leased":
    case "running":
    case "awaiting_input":
      return "running";
    case "verifying":
    case "awaiting_approval":
    case "blocked":
      return "blocked";
    case "succeeded":
      return "done";
    case "failed":
      return "failed";
    case "skipped":
    case "canceled":
      return "skipped";
  }
}

function lastEventMessage(event: AnyEvent | null): string | null {
  if (event === null) return null;
  switch (event.type) {
    case "task.blocked":
      return event.payload.reason;
    case "task.failed":
      return event.payload.message;
    default:
      return null;
  }
}

function parseLegacyChecks(text: string): LegacyCheckSummary[] {
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) ? (value as LegacyCheckSummary[]) : [];
  } catch {
    return [];
  }
}

function derivedChecks(projection: TaskProjection, updatedAt: string): LegacyCheckSummary[] {
  const evidence = projection.evidence;
  if (evidence === null) return [];
  return evidence.checks.map((check) => ({
    name: check.name,
    run: check.command,
    exitCode: check.exitCode,
    startedAt: updatedAt,
    durationMs: 0,
    log: null,
  }));
}

export function exportLegacyView(store: EventStore, project: string): LegacyExportResult {
  const meta = store.latestImport(project);
  const legacy = new Map(store.listLegacyNodes(project).map((row) => [row.task_id, row]));
  const entries = store
    .listProjectionEntries()
    .filter((entry) => entry.projection.project === project)
    .sort((a, b) =>
      a.projection.nodeId < b.projection.nodeId
        ? -1
        : a.projection.nodeId > b.projection.nodeId
          ? 1
          : 0,
    );

  const nodes: Record<string, LegacyNodeStateView> = {};
  let updatedAt = "";
  for (const entry of entries) {
    const projection = entry.projection;
    const legacyRow = legacy.get(projection.taskId) ?? null;
    const checks =
      legacyRow === null ? derivedChecks(projection, entry.updatedAt) : parseLegacyChecks(legacyRow.checks);
    const message = lastEventMessage(store.lastEventOf(projection.taskId));
    const endedAt =
      legacyRow?.ended_at ??
      (isTerminalState(projection.state) ? entry.updatedAt : null);
    nodes[projection.nodeId] = {
      status: toPlanStatus(projection),
      attempts: Math.max(projection.attempt, legacyRow?.attempts ?? 0),
      startedAt: legacyRow?.started_at ?? null,
      endedAt,
      checks,
      evidenceDir: legacyRow?.evidence_dir ?? null,
      lastError: projection.failure?.message ?? message ?? legacyRow?.last_error ?? null,
      worktree: legacyRow?.worktree ?? null,
      branch: legacyRow?.branch ?? null,
      commit: legacyRow?.commit_sha ?? null,
      session: legacyRow?.session ?? null,
    };
    if (entry.updatedAt > updatedAt) updatedAt = entry.updatedAt;
  }

  const state: LegacyRunStateView = {
    version: 1,
    project,
    planFile: meta?.plan_file ?? "",
    planHash: meta?.plan_hash ?? "",
    createdAt: meta?.created_at ?? "",
    updatedAt: updatedAt || (meta?.imported_at ?? ""),
    nodes,
  };
  return { state, json: `${JSON.stringify(state, null, 2)}\n` };
}
