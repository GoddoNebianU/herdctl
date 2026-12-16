import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { planDocument } from "../packages/core/src/index";
import {
  Scheduler,
  nodeSpecHash,
  type AttemptExecutor,
} from "../packages/scheduler/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";
import { ManualExecutor, makePlan, tempDir, waitUntil } from "./support/scheduler-fixture";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

const START = Date.parse("2026-12-14T00:00:00.000Z");

interface Harness {
  dir: string;
  store: EventStore;
  scheduler: Scheduler;
  executor: AttemptExecutor;
  clock: { now: number };
}

function harness(
  project: string,
  options: { stopAfter?: number; executor?: ManualExecutor } = {},
): Harness {
  const dir = tempDir("herdctl-lease-");
  const store = openStore(join(dir, "events.db"));
  const clock = { now: START };
  const executor = options.executor ?? new ManualExecutor();
  const scheduler = new Scheduler({
    store,
    stateDir: dir,
    repoRoot: dir,
    config: { maxAgents: 2, heartbeatMs: 5, leaseTtlMs: 100, tickMs: 5 },
    executor,
    worktrees: false,
    autoTick: false,
    now: () => clock.now,
  });
  const plan = makePlan(project, [
    { id: "retry", checks: ["true"], stopAfter: options.stopAfter ?? 2 },
  ]);
  scheduler.registerPlan(plan, null, new Date(START).toISOString());
  cleanup.push(async () => {
    await scheduler.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, scheduler, executor, clock };
}

function enqueue(harness: Harness, project: string, nodeId: string): string {
  const taskId = `${project}/${nodeId}`;
  const plan = harness.scheduler.getPlan(project)!.plan;
  const node = plan.nodes.find((candidate) => candidate.id === nodeId)!;
  const specHash = nodeSpecHash(node);
  const ts = new Date(harness.clock.now).toISOString();
  harness.store.appendEvent({
    type: "task.created",
    project,
    taskId,
    actor: { kind: "daemon", id: "test" },
    idempotencyKey: `${taskId}:created`,
    ts,
    payload: { nodeId, specHash, priority: 0 },
  });
  harness.store.appendEvent({
    type: "task.admitted",
    project,
    taskId,
    actor: { kind: "daemon", id: "test" },
    idempotencyKey: `${taskId}:admitted`,
    ts,
    payload: {},
  });
  return taskId;
}

describe("fenced leases", () => {
  test("the first lease is epoch 1 and settlements from an older epoch are rejected", async () => {
    const h = harness("lease");
    await h.scheduler.start();
    await waitUntil(() => h.store.getProjection("lease/retry")?.state === "running");
    const lease = h.store.getLease("lease/retry")!;
    expect(lease.epoch).toBe(1);
    expect(lease.attempt).toBe(0);

    const before = h.store.eventCount();
    expect(() =>
      h.store.appendEvent({
        type: "task.settled",
        project: "lease",
        taskId: "lease/retry",
        attempt: 0,
        leaseEpoch: 0,
        actor: { kind: "agent", id: "stale" },
        reason: "stale settle",
        idempotencyKey: "lease/retry:stale",
        payload: { summary: "stale" },
      }),
    ).toThrow();
    expect(h.store.eventCount()).toBe(before);

    h.store.appendEvent({
      type: "task.settled",
      project: "lease",
      taskId: "lease/retry",
      attempt: 0,
      leaseEpoch: lease.epoch,
      actor: { kind: "agent", id: "current" },
      reason: "current settle",
      idempotencyKey: "lease/retry:current",
      payload: { summary: "current" },
    });
    expect(h.store.eventCount()).toBe(before + 1);
    expect(h.store.getProjection("lease/retry")?.state).toBe("verifying");
  });

  test("expired lease is recovered by exactly one new owner with a higher epoch", async () => {
    const h = harness("expiry");
    const taskId = enqueue(h, "expiry", "retry");
    const acquired = h.store.acquireLease({
      taskId,
      owner: h.scheduler.owner,
      now: new Date(h.clock.now).toISOString(),
      ttlMs: 50,
      host: "test-host",
      bootId: null,
      idempotencyKey: `${taskId}:0:lease:1`,
    });
    expect(acquired.acquired).toBe(true);
    expect(acquired.lease?.epoch).toBe(1);
    // No heartbeat from this supervisor: the lease goes stale on the clock.
    h.clock.now += 1000;
    await h.scheduler.start();
    await waitUntil(() => h.store.getLease(taskId)?.epoch === 2);
    const leases = h.store.listLeases();
    expect(leases).toHaveLength(1);
    expect(leases[0]!.epoch).toBe(2);
    expect(leases[0]!.attempt).toBe(1);
    const projection = h.store.getProjection(taskId)!;
    expect(["leased", "running"]).toContain(projection.state);
    expect(projection.attempt).toBe(1);

    const events = h.store.readEvents({ taskId });
    const failed = events.find((event) => event.type === "task.failed");
    expect(failed?.attempt).toBe(0);
    expect(failed?.type === "task.failed" ? failed.payload.code : null).toBe("lease_expired");
    expect(events.some((event) => event.type === "task.reopened")).toBe(true);

    expect(h.store.getLease(taskId)?.epoch).toBe(2);
    expect(() =>
      h.store.appendEvent({
        type: "task.settled",
        project: "expiry",
        taskId,
        attempt: 0,
        leaseEpoch: 1,
        actor: { kind: "agent", id: "old-owner" },
        reason: "stale settle",
        idempotencyKey: `${taskId}:stale-settle`,
        payload: { summary: "stale" },
      }),
    ).toThrow();
  });

  test("an expired lease without retry budget ends failed once", async () => {
    const h = harness("noretry", { stopAfter: 1 });
    const taskId = enqueue(h, "noretry", "retry");
    h.store.acquireLease({
      taskId,
      owner: h.scheduler.owner,
      now: new Date(h.clock.now).toISOString(),
      ttlMs: 20,
      host: "test-host",
      bootId: null,
      idempotencyKey: `${taskId}:0:lease:1`,
    });
    h.clock.now += 1000;
    await h.scheduler.start();
    await waitUntil(() => h.store.getProjection(taskId)?.state === "failed");
    expect(h.store.listLeases()).toHaveLength(0);
    const failures = h.store
      .readEvents({ taskId })
      .filter((event) => event.type === "task.failed");
    expect(failures).toHaveLength(1);
    await h.scheduler.tick();
    expect(h.store.getProjection(taskId)?.state).toBe("failed");
  });

  test("a supervisor restart fails the old attempt and resumes with a new epoch", async () => {
    const h = harness("restart");
    await h.scheduler.start();
    await waitUntil(() => h.store.getLease("restart/retry") !== null);
    const old = h.store.getLease("restart/retry")!;
    expect(old.epoch).toBe(1);
    await h.scheduler.stop();

    const secondExecutor = new ManualExecutor();
    const second = new Scheduler({
      store: h.store,
      stateDir: h.dir,
      repoRoot: h.dir,
      config: { maxAgents: 2, heartbeatMs: 5, leaseTtlMs: 100, tickMs: 5 },
      executor: secondExecutor,
      worktrees: false,
      autoTick: false,
      now: () => h.clock.now,
    });
    cleanup.push(() => second.stop());
    const recovery = second.status().recovery;
    expect(recovery?.leasesExpired).toBe(0); // stop() already closed the lease
    await second.start();
    await waitUntil(() => secondExecutor.active().length === 1);
    const fresh = h.store.getLease("restart/retry")!;
    expect(fresh.epoch).toBeGreaterThan(old.epoch);
    expect(h.store.listLeases()).toHaveLength(1);
  });

  test("heartbeats extend the expiry while the supervisor is alive", async () => {
    const h = harness("beat");
    await h.scheduler.start();
    await waitUntil(() => h.store.getLease("beat/retry") !== null);
    const before = h.store.getLease("beat/retry")!;
    h.clock.now += 50;
    await h.scheduler.tick();
    const after = h.store.getLease("beat/retry")!;
    expect(Date.parse(after.expiresAt)).toBeGreaterThan(Date.parse(before.expiresAt));
    expect(after.heartbeatAt).not.toBe(before.heartbeatAt);
  });

  test("graceful drain lets the attempt settle instead of killing it", async () => {
    const h = harness("drain");
    const executor = h.executor as ManualExecutor;
    await h.scheduler.start();
    await waitUntil(() => executor.active().includes("drain/retry"));
    const stopped = h.scheduler.stop({ drainMs: 50 });
    expect(executor.settle("drain/retry")).toBe(true);
    await stopped;
    expect(h.store.getProjection("drain/retry")?.state).toBe("succeeded");
    expect(executor.killed).not.toContain("drain/retry");
    const after = await h.scheduler.tick();
    expect(after.started).toBe(false);
    expect(h.store.listLeases()).toHaveLength(0);
  });

  test("plan documents survive persistence and produce the same task ids", async () => {
    const h = harness("persist");
    const document = planDocument(h.scheduler.getPlan("persist")!.plan);
    const stored = h.store.getPlanByProject("persist");
    expect(stored).not.toBeNull();
    expect(JSON.parse(stored!.document)).toEqual(document);
  });
});
