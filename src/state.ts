import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { nodeToJson, type Plan, type PlanNode, type PlanStatus } from "./plan";

export const STATE_VERSION = 1;

export interface CheckSummary {
  name: string | null;
  run: string;
  exitCode: number;
  startedAt: string;
  durationMs: number;
  log: string | null;
}

export interface NodeState {
  status: PlanStatus;
  attempts: number;
  startedAt: string | null;
  endedAt: string | null;
  checks: CheckSummary[];
  evidenceDir: string | null;
  lastError: string | null;
  worktree: string | null;
  branch: string | null;
  commit: string | null;
  session: string | null;
}

export interface RunState {
  version: typeof STATE_VERSION;
  project: string;
  planFile: string;
  planHash: string;
  createdAt: string;
  updatedAt: string;
  nodes: Record<string, NodeState>;
}

export interface StateRead {
  state: RunState | null;
  path: string;
  missing: boolean;
  error: string | null;
}

function slug(value: string): string {
  const lowered = value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return lowered.slice(0, 80) || "plan";
}

export function projectKey(project: string): string {
  return slug(project);
}

export function planHash(plan: Plan): string {
  const canonical = JSON.stringify({
    version: plan.version,
    project: plan.project,
    nodes: plan.nodes.map((node) => nodeToJson(node)),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function statePathFor(root: string, plan: Plan): string {
  return join(root, "state", `${projectKey(plan.project)}.json`);
}

export function runsRoot(root: string, plan: Plan): string {
  return join(root, "runs", projectKey(plan.project));
}

export function evidenceDirFor(
  root: string,
  plan: Plan,
  nodeId: string,
  attempt: number,
): string {
  return join(runsRoot(root, plan), nodeId, String(attempt));
}

export function emptyNodeState(node: PlanNode): NodeState {
  return {
    status: node.status,
    attempts: 0,
    startedAt: null,
    endedAt: null,
    checks: [],
    evidenceDir: null,
    lastError: null,
    worktree: null,
    branch: null,
    commit: null,
    session: null,
  };
}

export function newState(plan: Plan, planFile: string, now = new Date().toISOString()): RunState {
  const nodes: Record<string, NodeState> = {};
  for (const node of plan.nodes) nodes[node.id] = emptyNodeState(node);
  return {
    version: STATE_VERSION,
    project: plan.project,
    planFile,
    planHash: planHash(plan),
    createdAt: now,
    updatedAt: now,
    nodes,
  };
}

/** Atomic write: temp file in the same directory, then rename. */
export function writeState(path: string, state: RunState): void {
  mkdirSync(dirname(path), { recursive: true });
  state.updatedAt = new Date().toISOString();
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temp, path);
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // best effort
    }
    throw error;
  }
}

function isNodeState(value: unknown): value is NodeState {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.status === "string" && typeof entry.attempts === "number";
}

/**
 * Read a state file without throwing. A missing or corrupt file is reported
 * through the result so callers can decide whether to recover or refuse.
 */
export function readState(path: string): StateRead {
  if (!existsSync(path)) return { state: null, path, missing: true, error: null };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return {
      state: null,
      path,
      missing: false,
      error: `cannot read state ${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      state: null,
      path,
      missing: false,
      error: `corrupt state ${path}: ${error instanceof Error ? error.message : String(error)}; pass --reset-state to discard it`,
    };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return {
      state: null,
      path,
      missing: false,
      error: `corrupt state ${path}: expected an object; pass --reset-state to discard it`,
    };
  }
  const raw = parsed as Record<string, unknown>;
  if (raw.version !== STATE_VERSION || typeof raw.planHash !== "string" || typeof raw.nodes !== "object") {
    return {
      state: null,
      path,
      missing: false,
      error: `incompatible state ${path}: expected version ${STATE_VERSION}; pass --reset-state to discard it`,
    };
  }
  const nodes: Record<string, NodeState> = {};
  for (const [id, value] of Object.entries(raw.nodes as Record<string, unknown>)) {
    if (isNodeState(value)) nodes[id] = value;
  }
  return {
    state: {
      version: STATE_VERSION,
      project: typeof raw.project === "string" ? raw.project : "unknown",
      planFile: typeof raw.planFile === "string" ? raw.planFile : "",
      planHash: raw.planHash,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      nodes,
    },
    path,
    missing: false,
    error: null,
  };
}

/** Overlay stored statuses onto the plan without mutating the plan file. */
export function applyState(plan: Plan, state: RunState | null): Plan {
  if (!state) return plan;
  return {
    ...plan,
    nodes: plan.nodes.map((node) => {
      const stored = state.nodes[node.id];
      if (!stored) return node;
      return { ...node, status: stored.status };
    }),
  };
}

export function nodeStateOf(state: RunState | null, node: PlanNode): NodeState {
  return state?.nodes[node.id] ?? emptyNodeState(node);
}
