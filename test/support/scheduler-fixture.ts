import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validatePlan,
  type Plan,
  type PlanGate,
  type PlanNode,
  type PlanOnFail,
} from "../../packages/core/src/index";
import type {
  AttemptContext,
  AttemptExecutor,
  AttemptLaunch,
  AttemptResult,
} from "../../packages/scheduler/src/index";
import { sha256 } from "../../packages/store/src/index";

export interface NodeSpec {
  id: string;
  title?: string;
  needs?: string[];
  worktree?: string;
  writeScope?: string[];
  artifacts?: string[];
  checks?: string[];
  gate?: PlanGate;
  onFail?: PlanOnFail;
  stopAfter?: number;
}

export function makePlan(project: string, nodes: NodeSpec[]): Plan {
  const validation = validatePlan({
    version: 1,
    project,
    nodes: nodes.map((node) => ({
      id: node.id,
      title: node.title ?? node.id,
      role: "implement",
      needs: node.needs ?? [],
      worktree: node.worktree ?? ".",
      write_scope: node.writeScope ?? [],
      artifacts: node.artifacts ?? [],
      checks: (node.checks ?? []).map((run) => ({ run })),
      gate: node.gate ?? "auto",
      on_fail: node.onFail ?? "block",
      ...(node.stopAfter === undefined ? {} : { budget: { stop_after: node.stopAfter } }),
    })),
  });
  if (validation.plan === null) {
    throw new Error(validation.errors.map((issue) => issue.message).join("; "));
  }
  return validation.plan;
}

export function tempDir(prefix = "herdctl-scheduler-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function initGitRepo(dir: string, file = "README.md"): string {
  const run = (args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
    }
    return result.stdout.toString().trim();
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "worker@example.invalid"]);
  run(["config", "user.name", "wp5 worker"]);
  writeFileSync(join(dir, file), "seed\n");
  run(["add", file]);
  run(["commit", "-m", "seed"]);
  return run(["rev-parse", "HEAD"]);
}

export function greenVerification(node: PlanNode, taskId: string, attempt: number) {
  return {
    gate: node.gate,
    checks: node.checks.map((check) => ({
      name: check.name,
      command: check.run,
      exitCode: 0,
      evidenceHash: sha256(`${taskId}:${attempt}:${check.run}`),
    })),
    artifacts: node.artifacts.map((path) => ({
      path,
      sha256: sha256(`${taskId}:${attempt}:${path}`),
      verified: true,
    })),
    scopeClean: true,
    changedPaths: [] as string[],
  };
}

interface ManualHandle {
  context: AttemptContext;
  deferred: PromiseWithResolvers<AttemptResult>;
}

/** A transport-free executor whose completion each test controls explicitly. */
export class ManualExecutor implements AttemptExecutor {
  readonly name = "manual";
  readonly started = new Map<string, AttemptContext>();
  readonly killed: string[] = [];
  private readonly handles = new Map<string, ManualHandle>();

  async start(context: AttemptContext): Promise<AttemptLaunch> {
    const deferred = Promise.withResolvers<AttemptResult>();
    this.started.set(context.taskId, context);
    this.handles.set(context.taskId, { context, deferred });
    return { done: deferred.promise };
  }

  kill(lease: { taskId: string }): void {
    this.killed.push(lease.taskId);
    const handle = this.handles.get(lease.taskId);
    if (handle === undefined) return;
    this.handles.delete(lease.taskId);
    handle.deferred.resolve({
      kind: "failed",
      code: "killed",
      message: "killed by supervisor",
      retryable: true,
    });
  }

  /** Settle with green evidence derived from the node's declared checks. */
  settle(taskId: string): boolean {
    const handle = this.handles.get(taskId);
    if (handle === undefined) return false;
    this.handles.delete(taskId);
    handle.deferred.resolve({
      kind: "settled",
      summary: `manual settle ${taskId}`,
      verification: greenVerification(
        handle.context.node,
        handle.context.taskId,
        handle.context.attempt,
      ),
    });
    return true;
  }

  settleWithoutEvidence(taskId: string): boolean {
    const handle = this.handles.get(taskId);
    if (handle === undefined) return false;
    this.handles.delete(taskId);
    handle.deferred.resolve({ kind: "settled", summary: `no evidence ${taskId}` });
    return true;
  }

  fail(taskId: string, code = "agent_error"): boolean {
    const handle = this.handles.get(taskId);
    if (handle === undefined) return false;
    this.handles.delete(taskId);
    handle.deferred.resolve({ kind: "failed", code, message: `manual failure ${taskId}`, retryable: true });
    return true;
  }

  active(): string[] {
    return [...this.handles.keys()];
  }
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error(`condition not met within ${timeoutMs}ms`);
    await Bun.sleep(intervalMs);
  }
}
