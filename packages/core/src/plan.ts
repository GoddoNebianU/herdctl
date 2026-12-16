import { normalizeScope, scopesOverlap } from "./scope";

export const PLAN_VERSION = 1;
export const PLAN_ROLES = ["research", "design", "implement", "verify", "review", "integrate"] as const;
export type PlanRole = (typeof PLAN_ROLES)[number];

export const PLAN_GATES = ["auto", "human_approve", "reviewer"] as const;
export type PlanGate = (typeof PLAN_GATES)[number];

export const PLAN_STATUSES = ["pending", "running", "done", "failed", "blocked", "skipped"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PLAN_ON_FAIL = ["retry", "block", "skip"] as const;
export type PlanOnFail = (typeof PLAN_ON_FAIL)[number];

export interface PlanCheck {
  name: string | null;
  run: string;
}

export interface PlanBudget {
  maxTurns?: number;
  maxMinutes?: number;
  maxTokens?: number;
  stopAfter?: number;
}

export interface PlanBudgetDefaults {
  readonly maxTurns: number;
  readonly maxMinutes: number;
}

/** Default attempt budget applied when a plan or node does not narrow it. */
export const DEFAULT_PLAN_BUDGET: PlanBudgetDefaults = Object.freeze({
  maxTurns: 90,
  maxMinutes: 30,
});

export interface PlanNode {
  id: string;
  title: string;
  role: PlanRole;
  needs: string[];
  writeScope: string[];
  readScope: string[];
  worktree: string;
  branch: string | null;
  artifacts: string[];
  checks: PlanCheck[];
  budget: PlanBudget;
  gate: PlanGate;
  parallelGroup: string | null;
  onFail: PlanOnFail;
  status: PlanStatus;
}

export interface Plan {
  version: typeof PLAN_VERSION;
  project: string;
  nodes: PlanNode[];
}

export interface PlanIssue {
  code: string;
  message: string;
  node?: string;
}

export interface PlanValidation {
  plan: Plan | null;
  errors: PlanIssue[];
  warnings: PlanIssue[];
}

export type EvaluationState =
  | "ready"
  | "waiting"
  | "running"
  | "done"
  | "failed"
  | "blocked"
  | "skipped";

export interface NodeEvaluation {
  node: PlanNode;
  state: EvaluationState;
  reason: string | null;
}

export interface PlanEvaluation {
  nodes: NodeEvaluation[];
  ready: PlanNode[];
}

type RawObject = Record<string, unknown>;

const TOP_KEYS: Record<string, true> = { version: true, project: true, defaults: true, nodes: true };
const DEFAULT_KEYS: Record<string, true> = {
  role: true,
  gate: true,
  worktree: true,
  on_fail: true,
  budget: true,
};
const NODE_KEYS: Record<string, true> = {
  id: true,
  title: true,
  role: true,
  needs: true,
  write_scope: true,
  read_scope: true,
  worktree: true,
  branch: true,
  artifacts: true,
  checks: true,
  budget: true,
  gate: true,
  parallel_group: true,
  on_fail: true,
  status: true,
};
const BUDGET_KEYS: Record<string, true> = {
  max_turns: true,
  max_minutes: true,
  max_tokens: true,
  stop_after: true,
};
const CHECK_KEYS: Record<string, true> = { name: true, run: true };
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function isObject(value: unknown): value is RawObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMember<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function checkUnknownKeys(
  value: RawObject,
  allowed: Record<string, true>,
  label: string,
  errors: PlanIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (allowed[key] !== true) {
      errors.push({
        code: "unknown_field",
        message: `${label} has unknown field "${key}"`,
      });
    }
  }
}

function optionalString(
  value: RawObject,
  key: string,
  label: string,
  errors: PlanIssue[],
): string | null {
  const raw = value[key];
  if (raw === undefined) return null;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    errors.push({
      code: "invalid_field",
      message: `${label}: ${key} must be a non-empty string`,
    });
    return null;
  }
  return raw.trim();
}

function requiredString(
  value: RawObject,
  key: string,
  label: string,
  errors: PlanIssue[],
): string | null {
  if (value[key] === undefined) {
    errors.push({
      code: "missing_field",
      message: `${label}: ${key} is required`,
    });
    return null;
  }
  return optionalString(value, key, label, errors);
}

function readEnum<T extends string>(
  value: RawObject,
  key: string,
  allowed: readonly T[],
  label: string,
  errors: PlanIssue[],
): T | null {
  const raw = value[key];
  if (raw === undefined) return null;
  if (isMember(raw, allowed)) return raw;
  errors.push({
    code: "invalid_field",
    message: `${label}: ${key} must be one of ${allowed.join(", ")}`,
  });
  return null;
}

function readPositiveInt(
  value: RawObject,
  key: string,
  label: string,
  errors: PlanIssue[],
): number | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  errors.push({
    code: "invalid_field",
    message: `${label}: ${key} must be a positive integer`,
  });
  return undefined;
}

function stringList(
  value: RawObject,
  key: string,
  label: string,
  errors: PlanIssue[],
): string[] {
  const raw = value[key];
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push({
      code: "invalid_field",
      message: `${label}: ${key} must be an array of non-empty strings`,
    });
    return [];
  }
  const result: string[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      errors.push({
        code: "invalid_field",
        message: `${label}: ${key}[${index}] must be a non-empty string`,
      });
      return;
    }
    result.push(entry.trim());
  });
  return result;
}

function isValidScope(raw: string): boolean {
  const normalized = normalizeScope(raw);
  if (normalized.length === 0) return false;
  if (normalized.startsWith("/") || normalized.startsWith("~")) return false;
  if (/^[A-Za-z]:\//.test(normalized)) return false;
  if (raw.includes("\\")) return false;
  return !normalized.split("/").includes("..");
}

function scopeList(
  value: RawObject,
  key: string,
  label: string,
  errors: PlanIssue[],
): string[] {
  const scopes = stringList(value, key, label, errors);
  scopes.forEach((scope, index) => {
    if (!isValidScope(scope)) {
      errors.push({
        code: "invalid_scope",
        message: `${label}: ${key}[${index}] "${scope}" must be a worktree-relative path without ".."`,
      });
    }
  });
  return scopes;
}

function parseCheck(
  value: unknown,
  label: string,
  errors: PlanIssue[],
): PlanCheck | null {
  if (!isObject(value)) {
    errors.push({
      code: "invalid_field",
      message: `${label} must be an object with a "run" command`,
    });
    return null;
  }
  checkUnknownKeys(value, CHECK_KEYS, label, errors);
  const run = requiredString(value, "run", label, errors);
  const name = optionalString(value, "name", label, errors);
  if (!run) return null;
  return { name, run };
}

function checksFrom(
  value: RawObject,
  label: string,
  errors: PlanIssue[],
): PlanCheck[] {
  const raw = value.checks;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push({
      code: "invalid_field",
      message: `${label}: checks must be an array`,
    });
    return [];
  }
  const checks: PlanCheck[] = [];
  raw.forEach((entry, index) => {
    const check = parseCheck(entry, `${label}: checks[${index}]`, errors);
    if (check) checks.push(check);
  });
  return checks;
}

function parseBudget(
  raw: unknown,
  label: string,
  errors: PlanIssue[],
): PlanBudget {
  if (raw === undefined) return {};
  if (!isObject(raw)) {
    errors.push({
      code: "invalid_field",
      message: `${label}: budget must be an object`,
    });
    return {};
  }
  checkUnknownKeys(raw, BUDGET_KEYS, `${label}: budget`, errors);
  const budget: PlanBudget = {};
  const maxTurns = readPositiveInt(raw, "max_turns", `${label}: budget`, errors);
  const maxMinutes = readPositiveInt(raw, "max_minutes", `${label}: budget`, errors);
  const maxTokens = readPositiveInt(raw, "max_tokens", `${label}: budget`, errors);
  const stopAfter = readPositiveInt(raw, "stop_after", `${label}: budget`, errors);
  if (maxTurns !== undefined) budget.maxTurns = maxTurns;
  if (maxMinutes !== undefined) budget.maxMinutes = maxMinutes;
  if (maxTokens !== undefined) budget.maxTokens = maxTokens;
  if (stopAfter !== undefined) budget.stopAfter = stopAfter;
  return budget;
}

function normalizeWorktree(raw: string): string {
  let value = raw.trim().replace(/\/+/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  if (value.length === 0) return ".";
  if (value.length > 1) value = value.replace(/\/+$/, "");
  return value;
}

interface ParsedDefaults {
  role: PlanRole | null;
  gate: PlanGate;
  worktree: string | null;
  onFail: PlanOnFail;
  budget: PlanBudget;
}

function parseDefaults(
  raw: unknown,
  errors: PlanIssue[],
  defaultBudget: PlanBudgetDefaults,
): ParsedDefaults {
  const fallback: ParsedDefaults = {
    role: null,
    gate: "auto",
    worktree: null,
    onFail: "block",
    budget: {
      maxTurns: defaultBudget.maxTurns,
      maxMinutes: defaultBudget.maxMinutes,
    },
  };
  if (raw === undefined) return fallback;
  if (!isObject(raw)) {
    errors.push({
      code: "invalid_field",
      message: "plan: defaults must be an object",
    });
    return fallback;
  }
  checkUnknownKeys(raw, DEFAULT_KEYS, "plan: defaults", errors);
  const role = readEnum(raw, "role", PLAN_ROLES, "plan: defaults", errors);
  const gate = readEnum(raw, "gate", PLAN_GATES, "plan: defaults", errors) ?? "auto";
  const worktreeRaw = optionalString(raw, "worktree", "plan: defaults", errors);
  const onFail = readEnum(raw, "on_fail", PLAN_ON_FAIL, "plan: defaults", errors) ?? "block";
  const parsedBudget = parseBudget(raw.budget, "plan: defaults", errors);
  const budget: PlanBudget = {
    maxTurns: parsedBudget.maxTurns ?? defaultBudget.maxTurns,
    maxMinutes: parsedBudget.maxMinutes ?? defaultBudget.maxMinutes,
    ...(parsedBudget.maxTokens === undefined ? {} : { maxTokens: parsedBudget.maxTokens }),
    ...(parsedBudget.stopAfter === undefined ? {} : { stopAfter: parsedBudget.stopAfter }),
  };
  return {
    role,
    gate,
    worktree: worktreeRaw === null ? null : normalizeWorktree(worktreeRaw),
    onFail,
    budget,
  };
}

function mergeBudget(nodeBudget: PlanBudget, defaults: PlanBudget): PlanBudget {
  const budget: PlanBudget = {};
  const maxTurns = nodeBudget.maxTurns ?? defaults.maxTurns;
  const maxMinutes = nodeBudget.maxMinutes ?? defaults.maxMinutes;
  const maxTokens = nodeBudget.maxTokens ?? defaults.maxTokens;
  if (maxTurns !== undefined) budget.maxTurns = maxTurns;
  if (maxMinutes !== undefined) budget.maxMinutes = maxMinutes;
  if (maxTokens !== undefined) budget.maxTokens = maxTokens;
  budget.stopAfter = nodeBudget.stopAfter ?? defaults.stopAfter ?? 1;
  return budget;
}

function parseNode(
  raw: unknown,
  index: number,
  defaults: ParsedDefaults,
  errors: PlanIssue[],
): PlanNode | null {
  if (!isObject(raw)) {
    errors.push({
      code: "invalid_field",
      message: `nodes[${index}] must be an object`,
    });
    return null;
  }

  const idRaw = raw.id;
  let id: string | null = null;
  if (idRaw === undefined) {
    errors.push({
      code: "missing_field",
      message: `nodes[${index}]: id is required`,
    });
  } else if (typeof idRaw !== "string" || !ID_PATTERN.test(idRaw)) {
    errors.push({
      code: "invalid_field",
      message: `nodes[${index}]: id must match ${ID_PATTERN.source}`,
    });
  } else {
    id = idRaw;
  }

  const label = id === null ? `nodes[${index}]` : `node "${id}"`;
  checkUnknownKeys(raw, NODE_KEYS, label, errors);
  if (id === null) return null;

  const title = requiredString(raw, "title", label, errors);

  let role = readEnum(raw, "role", PLAN_ROLES, label, errors);
  if (role === null) {
    if (raw.role === undefined && defaults.role === null) {
      errors.push({
        code: "missing_field",
        message: `${label}: role is required (no default role)`,
      });
    } else if (raw.role === undefined) {
      role = defaults.role;
    }
  }

  const gate = readEnum(raw, "gate", PLAN_GATES, label, errors) ?? defaults.gate;
  const onFail = readEnum(raw, "on_fail", PLAN_ON_FAIL, label, errors) ?? defaults.onFail;
  const status = readEnum(raw, "status", PLAN_STATUSES, label, errors) ?? "pending";

  const needs = stringList(raw, "needs", label, errors);
  const seenNeeds = new Set<string>();
  for (const need of needs) {
    if (seenNeeds.has(need)) {
      errors.push({
        code: "invalid_field",
        message: `${label}: needs contains "${need}" more than once`,
      });
    }
    seenNeeds.add(need);
  }

  const worktreeRaw = optionalString(raw, "worktree", label, errors);
  const worktree =
    worktreeRaw === null
      ? (defaults.worktree ?? ".")
      : normalizeWorktree(worktreeRaw);
  const branch = optionalString(raw, "branch", label, errors);
  const parallelGroup = optionalString(raw, "parallel_group", label, errors);
  const budget = mergeBudget(parseBudget(raw.budget, label, errors), defaults.budget);
  const writeScope = scopeList(raw, "write_scope", label, errors);
  const readScope = scopeList(raw, "read_scope", label, errors);
  const artifacts = stringList(raw, "artifacts", label, errors);
  const checks = checksFrom(raw, label, errors);

  if (!title || !role) return null;

  return {
    id,
    title,
    role,
    needs,
    writeScope,
    readScope,
    worktree,
    branch,
    artifacts,
    checks,
    budget,
    gate,
    parallelGroup,
    onFail,
    status,
  };
}

function findCycle(nodes: PlanNode[]): string[] | null {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    const node = byId.get(id);
    for (const need of node?.needs ?? []) {
      if (need === id) continue;
      const needState = state.get(need) ?? 0;
      if (needState === 1) {
        const start = stack.indexOf(need);
        return [...stack.slice(start), need];
      }
      if (needState === 0) {
        const cycle = visit(need);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const node of nodes) {
    if ((state.get(node.id) ?? 0) === 0) {
      const cycle = visit(node.id);
      if (cycle) return cycle;
    }
  }
  return null;
}

function ancestorsOf(
  id: string,
  byId: Map<string, PlanNode>,
  memo: Map<string, Set<string>>,
): Set<string> {
  const cached = memo.get(id);
  if (cached) return cached;
  const result = new Set<string>();
  memo.set(id, result);
  const node = byId.get(id);
  for (const need of node?.needs ?? []) {
    result.add(need);
    for (const further of ancestorsOf(need, byId, memo)) result.add(further);
  }
  return result;
}

function findWriteConflict(
  left: PlanNode,
  right: PlanNode,
  ancestors: Map<string, Set<string>>,
): { leftScope: string; rightScope: string } | null {
  if (left.worktree !== right.worktree) return null;
  if (left.writeScope.length === 0 || right.writeScope.length === 0) return null;
  if (ancestors.get(left.id)?.has(right.id) || ancestors.get(right.id)?.has(left.id)) {
    return null;
  }
  for (const leftScope of left.writeScope) {
    for (const rightScope of right.writeScope) {
      if (scopesOverlap(leftScope, rightScope)) {
        return { leftScope, rightScope };
      }
    }
  }
  return null;
}

export function validatePlan(
  value: unknown,
  defaultBudget: PlanBudgetDefaults = DEFAULT_PLAN_BUDGET,
): PlanValidation {
  const errors: PlanIssue[] = [];
  const warnings: PlanIssue[] = [];

  if (!isObject(value)) {
    return {
      plan: null,
      errors: [{ code: "invalid_root", message: "plan must be a JSON object" }],
      warnings,
    };
  }

  checkUnknownKeys(value, TOP_KEYS, "plan", errors);

  if (value.version !== PLAN_VERSION) {
    errors.push({
      code: "bad_version",
      message: `plan: version must be ${PLAN_VERSION}`,
    });
  }

  let project: string | null = null;
  const projectRaw = value.project;
  if (projectRaw === undefined) {
    errors.push({ code: "missing_field", message: "plan: project is required" });
  } else if (typeof projectRaw !== "string" || projectRaw.trim().length === 0) {
    errors.push({
      code: "invalid_field",
      message: "plan: project must be a non-empty string",
    });
  } else {
    project = projectRaw.trim();
  }

  const defaults = parseDefaults(value.defaults, errors, defaultBudget);
  const nodes: PlanNode[] = [];
  const nodesRaw = value.nodes;
  if (nodesRaw === undefined) {
    errors.push({ code: "missing_field", message: "plan: nodes is required" });
  } else if (!Array.isArray(nodesRaw) || nodesRaw.length === 0) {
    errors.push({
      code: "invalid_field",
      message: "plan: nodes must be a non-empty array",
    });
  } else {
    nodesRaw.forEach((entry, index) => {
      const node = parseNode(entry, index, defaults, errors);
      if (node) nodes.push(node);
    });
  }

  if (errors.length > 0) return { plan: null, errors, warnings };

  const byId = new Map<string, PlanNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      errors.push({
        code: "duplicate_id",
        message: `node "${node.id}" is declared more than once`,
        node: node.id,
      });
      continue;
    }
    byId.set(node.id, node);
  }
  if (errors.length > 0) return { plan: null, errors, warnings };

  for (const node of nodes) {
    for (const need of node.needs) {
      if (need === node.id) {
        errors.push({
          code: "self_dependency",
          message: `node "${node.id}" cannot depend on itself`,
          node: node.id,
        });
      } else if (!byId.has(need)) {
        errors.push({
          code: "unknown_dependency",
          message: `node "${node.id}" needs unknown node "${need}"`,
          node: node.id,
        });
      }
    }
  }
  if (errors.length > 0) return { plan: null, errors, warnings };

  const cycle = findCycle(nodes);
  if (cycle) {
    return {
      plan: null,
      errors: [
        {
          code: "cycle",
          message: `dependency cycle: ${cycle.join(" -> ")}`,
          node: cycle[0],
        },
      ],
      warnings,
    };
  }

  const ancestors = new Map<string, Set<string>>();
  for (const node of nodes) ancestorsOf(node.id, byId, ancestors);
  for (let leftIndex = 0; leftIndex < nodes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < nodes.length; rightIndex += 1) {
      const left = nodes[leftIndex]!;
      const right = nodes[rightIndex]!;
      const conflict = findWriteConflict(left, right, ancestors);
      if (!conflict) continue;
      errors.push({
        code: "write_conflict",
        message:
          `nodes "${left.id}" and "${right.id}" write overlapping paths ` +
          `("${conflict.leftScope}" vs "${conflict.rightScope}") in worktree "${left.worktree}" ` +
          `but neither depends on the other`,
        node: left.id,
      });
    }
  }

  for (const node of nodes) {
    if (node.status === "done" && node.checks.length === 0) {
      warnings.push({
        code: "done_without_checks",
        message: `node "${node.id}" is done but declares no checks; completion is not verifiable`,
        node: node.id,
      });
    }
    if (node.onFail === "retry" && (node.budget.stopAfter ?? 1) < 2) {
      warnings.push({
        code: "retry_without_attempts",
        message: `node "${node.id}" uses on_fail "retry" but stop_after is below 2; no retry can happen`,
        node: node.id,
      });
    }
  }

  if (errors.length > 0) return { plan: null, errors, warnings };
  return { plan: { version: PLAN_VERSION, project: project!, nodes }, errors, warnings };
}

export function planLevels(plan: Plan): PlanNode[][] {
  const byId = new Map(plan.nodes.map((node) => [node.id, node]));
  const depths = new Map<string, number>();

  const depth = (node: PlanNode): number => {
    const cached = depths.get(node.id);
    if (cached !== undefined) return cached;
    let value = 0;
    for (const need of node.needs) {
      const dependency = byId.get(need);
      if (dependency) value = Math.max(value, depth(dependency) + 1);
    }
    depths.set(node.id, value);
    return value;
  };

  const levels: PlanNode[][] = [];
  for (const node of plan.nodes) {
    const level = depth(node);
    while (levels.length <= level) levels.push([]);
    levels[level]!.push(node);
  }
  return levels;
}

export function dependentsOf(plan: Plan, id: string): string[] {
  return plan.nodes.filter((node) => node.needs.includes(id)).map((node) => node.id);
}

export function evaluatePlan(plan: Plan): PlanEvaluation {
  const evaluations = new Map<string, NodeEvaluation>();

  for (const level of planLevels(plan)) {
    for (const node of level) {
      let state: EvaluationState;
      let reason: string | null = null;

      if (node.status !== "pending") {
        state = node.status;
        if (state === "blocked") reason = "marked blocked";
      } else {
        const blockedBy = node.needs.filter((need) => {
          const stateOfNeed = evaluations.get(need)?.state;
          return stateOfNeed === "failed" || stateOfNeed === "blocked";
        });
        const skippedBy = node.needs.filter(
          (need) => evaluations.get(need)?.state === "skipped",
        );
        const pendingDeps = node.needs.filter(
          (need) => evaluations.get(need)?.state !== "done",
        );

        if (blockedBy.length > 0) {
          state = "blocked";
          reason = `dependency "${blockedBy[0]}" is failed or blocked`;
        } else if (skippedBy.length > 0) {
          state = "skipped";
          reason = `dependency "${skippedBy[0]}" is skipped`;
        } else if (pendingDeps.length > 0) {
          state = "waiting";
          reason = `waiting on ${pendingDeps.map((need) => `"${need}"`).join(", ")}`;
        } else {
          state = "ready";
        }
      }

      evaluations.set(node.id, { node, state, reason });
    }
  }

  const activeWriters = new Map<string, string>();
  for (const node of plan.nodes) {
    if (node.status === "running" && node.writeScope.length > 0) {
      if (!activeWriters.has(node.worktree)) {
        activeWriters.set(node.worktree, node.id);
      }
    }
  }

  const readyWriters = new Map<string, string>();
  for (const node of plan.nodes) {
    const evaluation = evaluations.get(node.id);
    if (!evaluation || evaluation.state !== "ready") continue;
    if (node.writeScope.length === 0) continue;

    const active = activeWriters.get(node.worktree);
    if (active !== undefined && active !== node.id) {
      evaluation.state = "waiting";
      evaluation.reason = `worktree "${node.worktree}" already has running writer "${active}"`;
      continue;
    }
    const earlier = readyWriters.get(node.worktree);
    if (earlier !== undefined) {
      evaluation.state = "waiting";
      evaluation.reason = `single writer per worktree: "${earlier}" is ready first`;
      continue;
    }
    readyWriters.set(node.worktree, node.id);
  }

  const nodes = plan.nodes.map((node) => evaluations.get(node.id)!);
  return {
    nodes,
    ready: nodes.filter((entry) => entry.state === "ready").map((entry) => entry.node),
  };
}

export function nodeToJson(node: PlanNode): Record<string, unknown> {
  return {
    id: node.id,
    title: node.title,
    role: node.role,
    needs: [...node.needs],
    write_scope: [...node.writeScope],
    read_scope: [...node.readScope],
    worktree: node.worktree,
    branch: node.branch,
    artifacts: [...node.artifacts],
    checks: node.checks.map((check) =>
      check.name === null ? { run: check.run } : { name: check.name, run: check.run },
    ),
    budget: {
      max_turns: node.budget.maxTurns ?? null,
      max_minutes: node.budget.maxMinutes ?? null,
      max_tokens: node.budget.maxTokens ?? null,
      stop_after: node.budget.stopAfter ?? 1,
    },
    gate: node.gate,
    parallel_group: node.parallelGroup,
    on_fail: node.onFail,
    status: node.status,
  };
}

/** Serialised plan document that `validatePlan` can read back losslessly. */
export function planDocument(plan: Plan): Record<string, unknown> {
  return {
    version: plan.version,
    project: plan.project,
    nodes: plan.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      role: node.role,
      needs: [...node.needs],
      write_scope: [...node.writeScope],
      read_scope: [...node.readScope],
      worktree: node.worktree,
      ...(node.branch === null ? {} : { branch: node.branch }),
      artifacts: [...node.artifacts],
      checks: node.checks.map((check) =>
        check.name === null ? { run: check.run } : { name: check.name, run: check.run },
      ),
      budget: {
        ...(node.budget.maxTurns === undefined ? {} : { max_turns: node.budget.maxTurns }),
        ...(node.budget.maxMinutes === undefined ? {} : { max_minutes: node.budget.maxMinutes }),
        ...(node.budget.maxTokens === undefined ? {} : { max_tokens: node.budget.maxTokens }),
        ...(node.budget.stopAfter === undefined ? {} : { stop_after: node.budget.stopAfter }),
      },
      gate: node.gate,
      ...(node.parallelGroup === null ? {} : { parallel_group: node.parallelGroup }),
      on_fail: node.onFail,
      status: node.status,
    })),
  };
}
