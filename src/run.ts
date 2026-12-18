/**
 * Managed plan execution for one plan.
 *
 * The scheduler, leases and recovery live in `packages/scheduler`. This host
 * runs them for the duration of one plan. It has no agent transport of its
 * own: when no executor is configured, a real run refuses with exit 3 instead
 * of pretending a task happened.
 */
import { dirname } from "node:path";
import {
  evidenceDirFor,
  planDocument,
} from "../packages/core/src/index";
import { EmbeddedHost, type TaskView } from "../packages/daemon/src/index";
import { HerdError } from "./errors";
import {
  evaluatePlanTasks,
  resolveSchedulerConfig,
  SchedulerConfigError,
  SupervisorLockError,
  type AttemptExecutor,
  type SchedulerConfig,
} from "../packages/scheduler/src/index";
import type { Plan } from "./plan";
import { storePath } from "./observability";
import {
  SETTLE_MINUTES_KEY,
  getPreference,
  isValidSettleMinutes,
  preferencesPath,
} from "./prefs";

export interface RunPlanOptions {
  /** Validate and report only; create no store and execute nothing. */
  dryRun?: boolean;
  /** Concurrent leases (finite positive integer; never unbounded). */
  maxParallel?: number;
  /** Queue cap; submissions past it are refused with a reason. */
  maxQueue?: number;
  executor?: AttemptExecutor;
  repoRoot?: string;
  /** Settle budget in minutes; defaults to `orchestration.run.settleMinutes`. */
  settleMinutes?: number;
  /** Wall-clock budget for the embedded run; overrides `settleMinutes`. */
  timeoutMs?: number;
}

export interface SettleMinutesInput {
  /** `--settle-minutes` value, which wins over every other source. */
  flag?: string | undefined;
  env?: NodeJS.ProcessEnv;
  preferencesPath?: string;
}

function parseSettleMinutes(raw: string, source: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new HerdError(`${source} needs a positive number of minutes, got "${raw}"`);
  }
  return value;
}

/**
 * Effective settle budget: `--settle-minutes`, then `HERD_SETTLE_MINUTES`,
 * then the preference, then 15. Invalid values fail closed; they are never
 * clamped.
 */
export function resolveSettleMinutes(input: SettleMinutesInput = {}): number {
  const env = input.env ?? process.env;
  if (input.flag !== undefined) return parseSettleMinutes(input.flag, "--settle-minutes");
  const fromEnv = env.HERD_SETTLE_MINUTES;
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return parseSettleMinutes(fromEnv, "HERD_SETTLE_MINUTES");
  }
  const preference = getPreference(SETTLE_MINUTES_KEY, input.preferencesPath ?? preferencesPath());
  if (!isValidSettleMinutes(preference.value)) {
    throw new HerdError(
      `${SETTLE_MINUTES_KEY} needs a positive number of minutes, got ${JSON.stringify(
        preference.value,
      )} (${preference.source}); run herdctl prefs set ${SETTLE_MINUTES_KEY} 15`,
    );
  }
  return preference.value;
}

export interface RunAction {
  node: string;
  role: string;
  worktree: string;
  checks: number;
  artifacts: string[];
  evidence: string;
}

export interface RunSummary {
  dryRun: boolean;
  project: string;
  planFile: string;
  stateRoot: string;
  settleMinutes: number;
  storePath: string;
  actions: RunAction[];
  completed: Array<{ id: string; attempts: number }>;
  failed: string[];
  blocked: string[];
  awaitingApproval: string[];
  reasons: Array<{ id: string; reason: string }>;
  error: string | null;
  exitCode: number;
}

function emptySummary(
  plan: Plan,
  planFile: string,
  storePath: string,
  dryRun: boolean,
  settleMinutes: number,
): RunSummary {
  return {
    dryRun,
    project: plan.project,
    planFile,
    stateRoot: dirname(storePath),
    settleMinutes,
    storePath,
    actions: [],
    completed: [],
    failed: [],
    blocked: [],
    awaitingApproval: [],
    reasons: [],
    error: null,
    exitCode: 0,
  };
}

function plannedActions(plan: Plan, storePath: string): RunAction[] {
  return plan.nodes.map((node) => ({
    node: node.id,
    role: node.role,
    worktree: node.worktree,
    checks: node.checks.length,
    artifacts: [...node.artifacts],
    evidence: evidenceDirFor(dirname(storePath), plan.project, node.id, 0),
  }));
}

export async function runPlan(
  plan: Plan,
  planFile: string,
  options: RunPlanOptions = {},
): Promise<RunSummary> {
  const dbPath = storePath();
  const stateDir = dirname(dbPath);
  const settleMinutes = options.settleMinutes ?? resolveSettleMinutes();
  const timeoutMs = options.timeoutMs ?? settleMinutes * 60_000;
  const summary = emptySummary(plan, planFile, dbPath, options.dryRun === true, settleMinutes);
  let config: SchedulerConfig;
  try {
    config = resolveSchedulerConfig({
      ...(options.maxParallel === undefined ? {} : { maxAgents: options.maxParallel, maxAgentsPerProject: options.maxParallel }),
      ...(options.maxQueue === undefined ? {} : { maxQueue: options.maxQueue }),
    });
  } catch (error) {
    if (error instanceof SchedulerConfigError) {
      summary.error = error.message;
      summary.exitCode = 1;
      return summary;
    }
    throw error;
  }

  if (options.dryRun === true) {
    summary.actions = plannedActions(plan, dbPath);
    if (options.executor === undefined) {
      summary.error = "dry run only: no attempt executor is configured (--executor none)";
      summary.exitCode = 3;
    }
    return summary;
  }
  if (options.executor === undefined) {
    summary.error =
      "no attempt executor is configured (--executor none); nothing was enqueued";
    summary.exitCode = 3;
    return summary;
  }

  let host: EmbeddedHost;
  try {
    host = EmbeddedHost.open({
      dbPath,
      runProject: plan.project,
      stateDir,
      repoRoot: options.repoRoot ?? process.cwd(),
      executor: options.executor,
      schedulerConfig: config,
    });
  } catch (error) {
    summary.error = error instanceof Error ? error.message : String(error);
    summary.exitCode = error instanceof SupervisorLockError ? 3 : 2;
    return summary;
  }
  try {
    await host.call("plan.register", { plan: planDocument(plan), path: planFile });
    summary.actions = plannedActions(plan, dbPath);
    await host.scheduler.start();
    const settled = await waitForQuiescence(host, timeoutMs);
    const tasks = await host.call<TaskView[]>("task.list", { project: plan.project });
    const projections = new Map(tasks.map(task => [task.taskId, task]));
    const evaluation = evaluatePlanTasks(plan, projections, new Map());
    for (const action of summary.actions) {
      const entry = evaluation.nodes.get(action.node)!;
      const task = projections.get(entry.taskId);
      if (task) action.evidence = evidenceDirFor(stateDir, plan.project, action.node, task.attempt);
      if (entry.state === "done") {
        if (task?.state === "succeeded") summary.completed.push({ id: action.node, attempts: task.attempt + 1 });
        continue;
      }
      if (entry.state === "failed" || task?.state === "canceled") {
        summary.failed.push(action.node);
      } else {
        if (task?.state === "awaiting_approval") summary.awaitingApproval.push(action.node);
        summary.blocked.push(action.node);
      }
      summary.reasons.push({
        id: action.node,
        reason: task?.failure?.message ?? entry.reason ?? task?.state ?? "not admitted",
      });
    }
    if (!settled) {
      summary.error = `run did not settle within ${timeoutMs}ms (${settleMinutes} minute(s))`;
      summary.exitCode = 3;
    } else {
      summary.exitCode = summary.failed.length > 0 ? 2 : summary.blocked.length > 0 ? 3 : 0;
    }
    return summary;
  } catch (error) {
    summary.error = error instanceof Error ? error.message : String(error);
    summary.exitCode = error instanceof SupervisorLockError ? 3 : 2;
    return summary;
  } finally {
    await host.close();
  }
}

async function waitForQuiescence(host: EmbeddedHost, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A final scheduling pass drains retries and newly ready descendants.
    // Queued work behind a failed or human gate cannot progress in this host.
    if (!host.scheduler.hasActiveAttempts) {
      const tick = await host.scheduler.tick();
      if (!host.scheduler.hasActiveAttempts && tick.admitted.length === 0) return true;
    }
    if (Date.now() >= deadline) return false;
    await Bun.sleep(25);
  }
}

export function summaryText(summary: RunSummary): string {
  const lines: string[] = [];
  if (summary.dryRun) {
    lines.push(`dry-run: plan "${summary.project}" with ${summary.actions.length} node(s)`);
  } else {
    lines.push(`plan "${summary.project}": ${summary.completed.length} node(s) succeeded`);
  }
  lines.push(`state root: ${summary.stateRoot}`);
  lines.push(`settle budget: ${summary.settleMinutes} minute(s)`);
  lines.push(`store: ${summary.storePath}`);
  for (const action of summary.actions) {
    lines.push(`  ${action.node} ${action.role} worktree ${action.worktree}`);
    lines.push(`    checks ${action.checks}, artifacts ${action.artifacts.length}`);
    lines.push(`    evidence ${action.evidence}`);
  }
  for (const entry of summary.completed) {
    lines.push(`  ${entry.id}: succeeded (attempt ${entry.attempts})`);
  }
  if (summary.failed.length) lines.push(`failed: ${summary.failed.join(", ")}`);
  if (summary.blocked.length) lines.push(`blocked: ${summary.blocked.join(", ")}`);
  if (summary.awaitingApproval.length) lines.push(`awaiting approval: ${summary.awaitingApproval.join(", ")}`);
  for (const { id, reason } of summary.reasons) lines.push(`  ${id}: ${reason}`);
  if (summary.error) lines.push(`error: ${summary.error}`);
  return lines.join("\n");
}
