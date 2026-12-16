import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { planDocument } from "../packages/core/src/index";
import { RpcFailure, EmbeddedHost } from "../packages/daemon/src/index";
import {
  resolveSchedulerConfig,
  SchedulerConfigError,
  Scheduler,
  sortAdmissionCandidates,
  type AdmissionCandidate,
} from "../packages/scheduler/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";
import { ManualExecutor, makePlan, tempDir, waitUntil } from "./support/scheduler-fixture";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

function setup(
  plan: ReturnType<typeof makePlan>,
  options: { maxAgents?: number; maxAgentsPerProject?: number; allowConcurrentWorktrees?: boolean },
): { scheduler: Scheduler; executor: ManualExecutor; store: EventStore; dir: string } {
  const dir = tempDir();
  const store = openStore(join(dir, "events.db"));
  const executor = new ManualExecutor();
  const scheduler = new Scheduler({
    store,
    stateDir: dir,
    repoRoot: dir,
    config: {
      maxAgents: options.maxAgents ?? 4,
      maxAgentsPerProject: options.maxAgentsPerProject ?? options.maxAgents ?? 4,
      allowConcurrentWorktrees: options.allowConcurrentWorktrees ?? false,
      heartbeatMs: 5,
      leaseTtlMs: 200,
      tickMs: 5,
    },
    executor,
    worktrees: false,
    autoTick: false,
  });
  scheduler.registerPlan(plan, null, "2026-12-14T00:00:00.000Z");
  cleanup.push(async () => {
    await scheduler.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { scheduler, executor, store, dir };
}

describe("scheduler config", () => {
  test("refuses invalid widths instead of repairing them", () => {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolveSchedulerConfig({ maxAgents: value })).toThrow(SchedulerConfigError);
    }
    expect(() => resolveSchedulerConfig({ maxQueue: 0 })).toThrow(SchedulerConfigError);
    expect(resolveSchedulerConfig({ maxAgents: 2 }).maxAgents).toBe(2);
  });

  test("lease ttl shorter than the heartbeat is refused", () => {
    expect(() => resolveSchedulerConfig({ heartbeatMs: 20, leaseTtlMs: 10 })).toThrow(
      SchedulerConfigError,
    );
  });
});

describe("admission control", () => {
  test("the global width cap holds across completions", async () => {
    const plan = makePlan("width", [
      { id: "a", worktree: "wt-a", writeScope: ["src/a.ts"], checks: ["true"] },
      { id: "b", worktree: "wt-b", writeScope: ["src/b.ts"], checks: ["true"] },
      { id: "c", worktree: "wt-c", writeScope: ["src/c.ts"], checks: ["true"] },
      { id: "d", worktree: "wt-d", writeScope: ["src/d.ts"], checks: ["true"] },
    ]);
    const { scheduler, executor } = setup(plan, { maxAgents: 2 });
    await scheduler.start();
    await waitUntil(() => executor.active().length === 2);
    expect(scheduler.status().active).toHaveLength(2);
    expect(executor.active()).toEqual(["width/a", "width/b"]);

    expect(executor.settle("width/a")).toBe(true);
    await waitUntil(() => scheduler.status().leases.length === 1);
    await scheduler.tick();
    await waitUntil(() => executor.active().length === 2);
    expect(executor.active()).toEqual(["width/b", "width/c"]);
    expect(scheduler.status().config.maxAgents).toBe(2);
  });

  test("one writer per worktree blocks parallel writers", async () => {
    const plan = makePlan("writers", [
      { id: "a", worktree: "shared", writeScope: ["src/a.ts"], checks: ["true"] },
      { id: "b", worktree: "shared", writeScope: ["src/b.ts"], checks: ["true"] },
    ]);
    const { scheduler, executor } = setup(plan, { maxAgents: 4 });
    await scheduler.start();
    await waitUntil(() => executor.active().length === 1);
    await scheduler.tick();
    expect(executor.active()).toEqual(["writers/a"]);
    const refusal = scheduler.status().refusals.find((entry) => entry.kind === "writer_conflict");
    expect(refusal?.reason).toContain("one writer per worktree");
  });

  test("explicit concurrent-worktree mode admits only disjoint scopes", async () => {
    const disjoint = makePlan("disjoint", [
      { id: "a", worktree: "shared", writeScope: ["src/a.ts"], checks: ["true"] },
      { id: "b", worktree: "shared", writeScope: ["src/b.ts"], checks: ["true"] },
    ]);
    const first = setup(disjoint, { maxAgents: 4, allowConcurrentWorktrees: true });
    await first.scheduler.start();
    await waitUntil(() => first.executor.active().length === 2);
    expect(first.executor.active()).toEqual(["disjoint/a", "disjoint/b"]);
    await first.scheduler.stop();

    // The plan validator refuses overlapping scopes by design; build the
    // overlap after validation to exercise the scheduler's own guard.
    const overlap = makePlan("overlap", [
      { id: "a", worktree: "shared", writeScope: ["src/a.ts"], checks: ["true"] },
      { id: "b", worktree: "shared", writeScope: ["src/b.ts"], checks: ["true"] },
    ]);
    overlap.nodes[0]!.writeScope = ["src/**"];
    const second = setup(overlap, { maxAgents: 4, allowConcurrentWorktrees: true });
    await second.scheduler.start();
    await waitUntil(() => second.executor.active().length === 1);
    await second.scheduler.tick();
    expect(second.executor.active()).toEqual(["overlap/a"]);
    expect(second.scheduler.status().refusals.some((entry) => entry.kind === "writer_conflict")).toBe(
      true,
    );
  });

  test("read-only nodes do not block a writer in the same worktree", async () => {
    const plan = makePlan("reader", [
      { id: "w", worktree: "shared", writeScope: ["src/a.ts"], checks: ["true"] },
      { id: "r", worktree: "shared", checks: ["true"] },
    ]);
    const { scheduler, executor } = setup(plan, { maxAgents: 4 });
    await scheduler.start();
    await waitUntil(() => executor.active().length === 2);
    expect(executor.active()).toEqual(["reader/w", "reader/r"]);
  });

  test("a full queue refuses a new submission with a reason", async () => {
    const dir = tempDir();
    const host = EmbeddedHost.open({
      dbPath: join(dir, "events.db"),
      executor: new ManualExecutor(),
      schedulerConfig: { maxQueue: 2 },
      worktrees: false,
      now: () => "2026-12-14T00:00:00.000Z",
    });
    cleanup.push(async () => {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const plan = makePlan("cap", [
      { id: "a", checks: ["true"] },
      { id: "b", checks: ["true"] },
      { id: "c", checks: ["true"] },
    ]);
    await host.call("plan.register", { plan: planDocument(plan) });
    await host.call("task.submit", { project: "cap", nodeId: "a" });
    await host.call("task.submit", { project: "cap", nodeId: "b" });
    let error: unknown = null;
    try {
      await host.call("task.submit", { project: "cap", nodeId: "c" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RpcFailure);
    const failure = error as RpcFailure;
    expect(failure.code).toBe(-32020);
    expect(failure.data).toMatchObject({ code: "queue_full", queued: 2, maxQueue: 2 });
  });

  test("seeding respects the queue cap and drains into the next tick", async () => {
    const plan = makePlan("drain", [
      { id: "a", checks: ["true"] },
      { id: "b", checks: ["true"] },
      { id: "c", checks: ["true"] },
    ]);
    const dir = tempDir();
    const store = openStore(join(dir, "events.db"));
    const executor = new ManualExecutor();
    const scheduler = new Scheduler({
      store,
      stateDir: dir,
      repoRoot: dir,
      config: { maxAgents: 2, maxQueue: 2, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor,
      worktrees: false,
      autoTick: false,
    });
    cleanup.push(async () => {
      await scheduler.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    scheduler.registerPlan(plan, null, "2026-12-14T00:00:00.000Z");
    await scheduler.start();
    await waitUntil(() => executor.active().length === 2);
    expect(store.listProjectionEntries()).toHaveLength(2);
    expect(scheduler.status().refusals.some((entry) => entry.kind === "queue_full")).toBe(true);

    for (const taskId of [...executor.active()]) expect(executor.settle(taskId)).toBe(true);
    await waitUntil(() => scheduler.status().leases.length === 0);
    await scheduler.tick();
    await waitUntil(() => store.listProjectionEntries().length === 3, 2000);
    expect(store.getProjection("drain/c")).not.toBeNull();
  });
});

describe("deterministic admission order", () => {
  const candidate = (
    taskId: string,
    priority: number,
    depth: number,
    createdOrder: number,
  ): AdmissionCandidate => ({
    taskId,
    project: "p",
    node: makePlan("p", [{ id: taskId.split("/")[1]! }]).nodes[0]!,
    priority,
    depth,
    createdOrder,
  });

  test("priority, depth, FIFO offset then id is a total order", () => {
    const shuffled = [
      candidate("p/low", 0, 0, 1),
      candidate("p/deep", 0, 3, 2),
      candidate("p/high", 5, 0, 3),
      candidate("p/first", 0, 0, 0),
    ];
    const once = sortAdmissionCandidates(shuffled).map((entry) => entry.taskId);
    const twice = sortAdmissionCandidates([...shuffled].reverse()).map((entry) => entry.taskId);
    expect(once).toEqual(["p/high", "p/deep", "p/first", "p/low"]);
    expect(twice).toEqual(once);
  });

  test("critical-path depth wins over plan order, FIFO breaks ties", async () => {
    const plan = makePlan("order", [
      { id: "root", needs: ["deep"], checks: ["true"] },
      { id: "fifo1", checks: ["true"] },
      { id: "fifo2", checks: ["true"] },
      { id: "deep", checks: ["true"] },
    ]);
    const { scheduler, executor } = setup(plan, { maxAgents: 1 });
    await scheduler.start();
    await waitUntil(() => executor.active().length === 1);
    expect(executor.active()).toEqual(["order/deep"]);
    expect(executor.settle("order/deep")).toBe(true);
    await waitUntil(() => scheduler.status().leases.length === 0);
    await scheduler.tick();
    await waitUntil(() => executor.active().length === 1);
    expect(executor.active()).toEqual(["order/root"]);
  });
});
