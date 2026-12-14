import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Scheduler, SchedulerError, WorktreeError, WorktreeManager } from "../packages/scheduler/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";
import { ManualExecutor, initGitRepo, makePlan, tempDir, waitUntil } from "./support/scheduler-fixture";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

function repoFixture(): { repo: string; stateDir: string } {
  const base = tempDir("herdctl-wt-");
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  initGitRepo(repo);
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  return { repo, stateDir };
}

describe("attempt worktrees", () => {
  test("prepare creates an isolated worktree and quarantine preserves dirty work", () => {
    const { repo, stateDir } = repoFixture();
    const manager = new WorktreeManager({ stateDir, repoRoot: repo });
    const plan = makePlan("wt", [{ id: "a", checks: ["true"] }]);
    const node = plan.nodes[0]!;
    const first = manager.prepare({ project: "wt", node, attempt: 0 });
    expect(existsSync(first.path)).toBe(true);
    expect(first.baseSha).toBeTruthy();
    expect(first.branch).toContain("herd/");
    expect(manager.inspect(first.path).clean).toBe(true);

    writeFileSync(join(first.path, "dirty.txt"), "uncommitted\n");
    expect(manager.inspect(first.path).clean).toBe(false);
    const quarantined = manager.quarantine(first.attemptDir, "stale attempt path");
    expect(quarantined).not.toBeNull();
    expect(existsSync(quarantined!)).toBe(true);
    expect(existsSync(join(quarantined!, "dirty.txt"))).toBe(true);
    expect(manager.readQuarantine(first.attemptDir)?.reason).toContain("stale");

    const second = manager.prepare({ project: "wt", node, attempt: 1 });
    expect(second.path).not.toBe(first.path);
    expect(manager.inspect(second.path).clean).toBe(true);
    // The occupied attempt 0 is never silently re-created: its branch is evidence.
    expect(() => manager.prepare({ project: "wt", node, attempt: 0 })).toThrow(WorktreeError);

    manager.cleanup({ path: second.path, repo }, { removeAttemptDir: true });
    expect(existsSync(second.path)).toBe(false);
    expect(existsSync(second.attemptDir)).toBe(false);
  });

  test("an existing branch is never reused blindly", () => {
    const { repo, stateDir } = repoFixture();
    const manager = new WorktreeManager({ stateDir, repoRoot: repo });
    const plan = makePlan("branch", [{ id: "a", checks: ["true"] }]);
    const node = plan.nodes[0]!;
    const branch = manager.branchFor("branch", "a", 0);
    const created = Bun.spawnSync(["git", "branch", branch], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    expect(created.exitCode).toBe(0);
    expect(() => manager.prepare({ project: "branch", node, attempt: 0 })).toThrow(WorktreeError);
  });

  test("retry gets a new attempt directory and a failed dirty worktree is quarantined", async () => {
    const { repo, stateDir } = repoFixture();
    const store = openStore(join(stateDir, "events.db"));
    const executor = new ManualExecutor();
    const plan = makePlan("retry", [
      { id: "a", checks: ["true"], stopAfter: 2, onFail: "retry" },
    ]);
    const scheduler = new Scheduler({
      store,
      stateDir,
      repoRoot: repo,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor,
      autoTick: false,
    });
    cleanup.push(async () => {
      await scheduler.stop();
      store.close();
    });
    scheduler.registerPlan(plan, null, "2026-12-14T00:00:00.000Z");
    await scheduler.start();
    await waitUntil(() => executor.active().includes("retry/a"));
    const firstContext = executor.started.get("retry/a")!;
    const firstAttempt = store.getAttempt("retry/a", 0)!;
    expect(firstAttempt.worktree).toBe(firstContext.worktree.path);
    expect(firstAttempt.branch).toBe(firstContext.worktree.branch);
    expect(firstAttempt.repo).toBe(repo);
    writeFileSync(join(firstContext.worktree.path, "partial.txt"), "unfinished\n");

    expect(executor.fail("retry/a", "agent_error")).toBe(true);
    await waitUntil(() => store.getProjection("retry/a")?.attempt === 1);
    await scheduler.tick();
    await waitUntil(() => executor.active().includes("retry/a"));
    const secondContext = executor.started.get("retry/a")!;
    expect(secondContext.attempt).toBe(1);
    expect(secondContext.worktree.path).not.toBe(firstContext.worktree.path);
    expect(secondContext.worktree.path.endsWith(join("1", "wt"))).toBe(true);
    expect(store.getAttempt("retry/a", 1)?.worktree).toBe(secondContext.worktree.path);

    await scheduler.stop();
    const recovered = new Scheduler({
      store,
      stateDir,
      repoRoot: repo,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor: new ManualExecutor(),
      autoTick: false,
    });
    cleanup.push(() => recovered.stop());
    const attemptZero = store.getAttempt("retry/a", 0)!;
    expect(attemptZero.quarantined).not.toBeNull();
    expect(existsSync(attemptZero.worktree!)).toBe(false);
    expect(existsSync(attemptZero.quarantined!)).toBe(true);
    expect(existsSync(join(attemptZero.quarantined!, "partial.txt"))).toBe(true);
    expect(store.getAttempt("retry/a", 1)?.quarantined).toBeNull();

    expect(recovered.cleanupWorktree("retry/a", 1)).toBe(true);
    expect(existsSync(secondContext.worktree.path)).toBe(false);
  });

  test("cleanup of a live attempt is refused", async () => {
    const { repo, stateDir } = repoFixture();
    const store = openStore(join(stateDir, "events.db"));
    const executor = new ManualExecutor();
    const plan = makePlan("live", [{ id: "a", checks: ["true"] }]);
    const scheduler = new Scheduler({
      store,
      stateDir,
      repoRoot: repo,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor,
      autoTick: false,
    });
    cleanup.push(async () => {
      await scheduler.stop();
      store.close();
    });
    scheduler.registerPlan(plan, null, "2026-12-14T00:00:00.000Z");
    await scheduler.start();
    await waitUntil(() => executor.active().includes("live/a"));
    expect(() => scheduler.cleanupWorktree("live/a", 0)).toThrow(SchedulerError);
  });

  test("a deleted attempt worktree is recorded as missing on recovery", async () => {
    const { repo, stateDir } = repoFixture();
    const store: EventStore = openStore(join(stateDir, "events.db"));
    const executor = new ManualExecutor();
    const plan = makePlan("gone", [{ id: "a", checks: ["true"] }]);
    const scheduler = new Scheduler({
      store,
      stateDir,
      repoRoot: repo,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor,
      autoTick: false,
    });
    cleanup.push(async () => {
      await scheduler.stop();
      store.close();
    });
    scheduler.registerPlan(plan, null, "2026-12-14T00:00:00.000Z");
    await scheduler.start();
    await waitUntil(() => executor.active().includes("gone/a"));
    const context = executor.started.get("gone/a")!;
    await scheduler.stop();
    rmSync(context.worktree.path, { recursive: true, force: true });
    const recovered = new Scheduler({
      store,
      stateDir,
      repoRoot: repo,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor: new ManualExecutor(),
      autoTick: false,
    });
    cleanup.push(() => recovered.stop());
    const attempt = store.getAttempt("gone/a", 0)!;
    expect(attempt.quarantined).toContain("missing:");
  });
});
