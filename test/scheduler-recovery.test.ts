import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EmbeddedHost } from "../packages/daemon/src/index";
import {
  acquireSupervisorLock,
  nodeSpecHash,
  Scheduler,
  SupervisorLockError,
} from "../packages/scheduler/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";
import { ManualExecutor, makePlan, tempDir, waitUntil } from "./support/scheduler-fixture";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

function fresh(project: string, stopAfter = 2): { dir: string; store: EventStore; plan: ReturnType<typeof makePlan> } {
  const dir = tempDir("herdctl-recovery-");
  const store = openStore(join(dir, "events.db"));
  const plan = makePlan(project, [{ id: "a", checks: ["true"], stopAfter, onFail: "retry" }]);
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, plan };
}

function schedulerFor(
  dir: string,
  store: EventStore,
  executor: ManualExecutor,
  project: string,
  plan: ReturnType<typeof makePlan>,
): Scheduler {
  const scheduler = new Scheduler({
    store,
    stateDir: dir,
    repoRoot: dir,
    config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
    executor,
    worktrees: false,
    autoTick: false,
  });
  scheduler.registerPlan(plan, null, "2026-12-14T00:00:00.000Z");
  return scheduler;
}

function enqueueWithLease(
  store: EventStore,
  project: string,
  plan: ReturnType<typeof makePlan>,
  owner: string,
): string {
  const node = plan.nodes[0]!;
  const taskId = `${project}/${node.id}`;
  const ts = "2026-12-14T00:00:00.000Z";
  store.appendEvent({
    type: "task.created",
    project,
    taskId,
    actor: { kind: "daemon", id: "test" },
    idempotencyKey: `${taskId}:created`,
    ts,
    payload: { nodeId: node.id, specHash: nodeSpecHash(node), priority: 0 },
  });
  store.appendEvent({
    type: "task.admitted",
    project,
    taskId,
    actor: { kind: "daemon", id: "test" },
    idempotencyKey: `${taskId}:admitted`,
    ts,
    payload: {},
  });
  const acquired = store.acquireLease({
    taskId,
    owner,
    now: ts,
    ttlMs: 200,
    host: "old-host",
    bootId: "old-boot",
    idempotencyKey: `${taskId}:0:lease:1`,
  });
  expect(acquired.acquired).toBe(true);
  store.updateAttempt(taskId, 0, { state: "running", startedAt: ts });
  return taskId;
}

describe("supervisor lock", () => {
  test("a live holder is refused and a dead one is reclaimed", () => {
    const dir = tempDir("herdctl-lock-");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "state.lock");
    const live = acquireSupervisorLock({
      path,
      host: "test-host",
      bootId: null,
      startedAt: "2026-12-14T00:00:00.000Z",
    });
    expect(() =>
      acquireSupervisorLock({
        path,
        host: "test-host",
        bootId: null,
        startedAt: "2026-12-14T00:00:01.000Z",
      }),
    ).toThrow(SupervisorLockError);
    live.release();
    expect(existsSync(path)).toBe(false);

    writeFileSync(
      path,
      JSON.stringify({
        v: 1,
        pid: 999_999,
        pidStart: null,
        host: "test-host",
        bootId: null,
        startedAt: "2026-12-13T00:00:00.000Z",
      }),
    );
    const reclaimed = acquireSupervisorLock({
      path,
      host: "test-host",
      bootId: null,
      startedAt: "2026-12-14T00:00:02.000Z",
    });
    expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(process.pid);
    reclaimed.release();
  });

  test("two embedded hosts cannot own the same store", async () => {
    const dir = tempDir("herdctl-embedded-lock-");
    const dbPath = join(dir, "events.db");
    const first = EmbeddedHost.open({
      dbPath,
      executor: new ManualExecutor(),
      worktrees: false,
      now: () => "2026-12-14T00:00:00.000Z",
    });
    expect(() =>
      EmbeddedHost.open({
        dbPath,
        executor: new ManualExecutor(),
        worktrees: false,
        now: () => "2026-12-14T00:00:00.000Z",
      }),
    ).toThrow(SupervisorLockError);
    await first.close();
    const second = EmbeddedHost.open({
      dbPath,
      executor: new ManualExecutor(),
      worktrees: false,
      now: () => "2026-12-14T00:00:00.000Z",
    });
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("crash recovery", () => {
  test("a restart fails the orphaned attempt and requeues exactly one successor", async () => {
    const { dir, store, plan } = fresh("crash");
    const first = schedulerFor(dir, store, new ManualExecutor(), "crash", plan);
    const taskId = enqueueWithLease(store, "crash", plan, "old-supervisor");
    const executor = new ManualExecutor();
    const recovered = new Scheduler({
      store,
      stateDir: dir,
      repoRoot: dir,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor,
      worktrees: false,
      autoTick: false,
    });
    cleanup.push(() => recovered.stop());
    expect(recovered.status().recovery?.leasesExpired).toBe(1);
    expect(recovered.status().recovery?.tasksRequeued).toBe(1);
    expect(store.listLeases()).toHaveLength(0);
    const projection = store.getProjection(taskId)!;
    expect(projection.state).toBe("queued");
    expect(projection.attempt).toBe(1);
    expect(store.getAttempt(taskId, 0)?.state).toBe("failed");
    expect(store.getAttempt(taskId, 1)?.state).toBe("pending");

    await recovered.start();
    await waitUntil(() => executor.active().length === 1);
    expect(executor.started.get(taskId)?.attempt).toBe(1);
    expect(executor.settle(taskId)).toBe(true);
    await waitUntil(() => store.getProjection(taskId)?.state === "succeeded");
    expect(store.listLeases()).toHaveLength(0);
    const succeeds = store.readEvents({ taskId }).filter((event) => event.type === "task.succeeded");
    expect(succeeds).toHaveLength(1);
    expect(store.verifyChain().ok).toBe(true);
    // The first supervisor object holds no state that can overwrite the new one.
    await first.stop();
  });

  test("a queued task survives recovery untouched and then runs", async () => {
    const { dir, store, plan } = fresh("queued");
    const first = schedulerFor(dir, store, new ManualExecutor(), "queued", plan);
    const node = plan.nodes[0]!;
    const taskId = "queued/a";
    store.appendEvent({
      type: "task.created",
      project: "queued",
      taskId,
      actor: { kind: "daemon", id: "test" },
      idempotencyKey: `${taskId}:created`,
      ts: "2026-12-14T00:00:00.000Z",
      payload: { nodeId: node.id, specHash: nodeSpecHash(node), priority: 0 },
    });
    store.appendEvent({
      type: "task.admitted",
      project: "queued",
      taskId,
      actor: { kind: "daemon", id: "test" },
      idempotencyKey: `${taskId}:admitted`,
      ts: "2026-12-14T00:00:00.000Z",
      payload: {},
    });
    const executor = new ManualExecutor();
    const recovered = new Scheduler({
      store,
      stateDir: dir,
      repoRoot: dir,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor,
      worktrees: false,
      autoTick: false,
    });
    cleanup.push(() => recovered.stop());
    expect(store.getProjection(taskId)?.state).toBe("queued");
    await recovered.start();
    await waitUntil(() => executor.active().includes(taskId));
    expect(executor.settle(taskId)).toBe(true);
    await waitUntil(() => store.getProjection(taskId)?.state === "succeeded");
    await first.stop();
  });

  test("a completed task is never double-completed by recovery", async () => {
    const { dir, store, plan } = fresh("done");
    const executor = new ManualExecutor();
    const scheduler = schedulerFor(dir, store, executor, "done", plan);
    cleanup.push(() => scheduler.stop());
    await scheduler.start();
    await waitUntil(() => executor.active().includes("done/a"));
    expect(executor.settle("done/a")).toBe(true);
    await waitUntil(() => store.getProjection("done/a")?.state === "succeeded");
    await scheduler.stop();
    const before = store.eventCount();
    const recovered = new Scheduler({
      store,
      stateDir: dir,
      repoRoot: dir,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor: new ManualExecutor(),
      worktrees: false,
      autoTick: false,
    });
    cleanup.push(() => recovered.stop());
    expect(store.eventCount()).toBe(before);
    expect(store.getProjection("done/a")?.state).toBe("succeeded");
    expect(
      store.readEvents({ taskId: "done/a" }).filter((event) => event.type === "task.succeeded"),
    ).toHaveLength(1);
  });

  test("a failed transaction leaves the lease and event log intact", () => {
    const dir = tempDir("herdctl-fault-");
    const dbPath = join(dir, "events.db");
    const base = openStore(dbPath);
    const plan = makePlan("fault", [{ id: "a", checks: ["true"], stopAfter: 2 }]);
    schedulerFor(dir, base, new ManualExecutor(), "fault", plan);
    const taskId = enqueueWithLease(base, "fault", plan, "old-supervisor");
    expect(base.getLease(taskId)).not.toBeNull();
    base.close();

    const faulty = openStore(dbPath, {
      faults: {
        beforeCommit: (event) => {
          if (event.type === "task.reopened") throw new Error("simulated crash before commit");
        },
      },
    });
    expect(
      () =>
        new Scheduler({
          store: faulty,
          stateDir: dir,
          repoRoot: dir,
          config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
          executor: new ManualExecutor(),
          worktrees: false,
          autoTick: false,
        }),
    ).toThrow("simulated crash before commit");
    expect(faulty.getLease(taskId)).not.toBeNull();
    expect(faulty.getProjection(taskId)?.state).toBe("leased");
    expect(faulty.readEvents({ taskId }).some((event) => event.type === "task.failed")).toBe(false);
    faulty.close();

    const reopened = openStore(dbPath);
    cleanup.push(() => {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    });
    expect(reopened.verifyChain().ok).toBe(true);
    const recovered = new Scheduler({
      store: reopened,
      stateDir: dir,
      repoRoot: dir,
      config: { maxAgents: 1, heartbeatMs: 5, leaseTtlMs: 200, tickMs: 5 },
      executor: new ManualExecutor(),
      worktrees: false,
      autoTick: false,
    });
    cleanup.push(() => recovered.stop());
    expect(reopened.getProjection(taskId)?.attempt).toBe(1);
  });
});

test("an embedded run never reaps a different project's interrupted attempt", async () => {
  const { dir, store, plan } = fresh("interrupted");
  const owner = schedulerFor(dir, store, new ManualExecutor(), plan.project, plan);
  const taskId = enqueueWithLease(store, plan.project, plan, "dead");
  const before = store.getLease(taskId);
  const other = new Scheduler({
    store, stateDir: dir, runProject: "other", executor: new ManualExecutor(),
    worktrees: false, autoTick: false,
  });
  await other.start();
  expect(other.status().plans).toEqual([]);
  expect(other.status().leases).toEqual([]);
  await other.stop();
  expect(store.getLease(taskId)).toEqual(before);
  expect(store.getAttempt(taskId, 0)?.state).toBe("running");
  expect(owner.getPlan(plan.project)).not.toBeNull();
  const resume = new Scheduler({ store, stateDir: dir, runProject: plan.project, worktrees: false });
  expect(resume.status().recovery?.tasksRequeued).toBe(1);
  expect(store.getProjection(taskId)?.attempt).toBe(1);
});
