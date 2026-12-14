import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { RpcClient, RpcFailure, startDaemon, type Daemon } from "../packages/daemon/src/index";
import { planDocument, type SchedulerStatus } from "../packages/scheduler/src/index";
import { ManualExecutor, makePlan, tempDir, waitUntil } from "./support/scheduler-fixture";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

function plan(project = "rpc") {
  return makePlan(project, [{ id: "a", checks: ["true"], stopAfter: 2, onFail: "retry" }]);
}

describe("scheduler RPC surface", () => {
  test("start, status, fenced report, stop and submit after restart", async () => {
    const dir = tempDir("herdctl-rpc-sched-");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "d.sock");
    const executor = new ManualExecutor();
    const daemon: Daemon = await startDaemon({
      socketPath,
      dbPath: join(dir, "events.db"),
      stateDir: dir,
      repoRoot: dir,
      executor,
      worktrees: false,
      schedulerConfig: { maxAgents: 1, heartbeatMs: 10, leaseTtlMs: 500, tickMs: 20 },
      now: () => "2026-12-14T00:00:00.000Z",
    });
    cleanup.push(() => daemon.stop());
    const client = await RpcClient.dial(socketPath);
    cleanup.push(() => client.close());
    await client.call("plan.register", { plan: planDocument(plan()) });
    const started = await client.call<SchedulerStatus>("schedule.start");
    expect(started.executor).toBe("manual");
    expect(started.running).toBe(true);
    await waitUntil(() => executor.active().includes("rpc/a"));

    const status = await client.call<SchedulerStatus>("scheduler.status");
    expect(status.active).toHaveLength(1);
    expect(status.config.maxAgents).toBe(1);
    const lease = status.leases[0]!;
    expect(lease.epoch).toBe(1);

    const stale = await client.call<{ accepted: boolean; reason: string }>("task.report", {
      report: {
        v: 1,
        taskId: "rpc/a",
        attempt: 0,
        leaseEpoch: 0,
        idempotencyKey: "rpc/a:0:progress:stale",
        kind: "progress",
        payload: { summary: "stale" },
      },
    });
    expect(stale.accepted).toBe(false);
    expect(stale.reason).toBe("stale_lease");

    const current = await client.call<{ accepted: boolean; state: string }>("task.report", {
      report: {
        v: 1,
        taskId: "rpc/a",
        attempt: 0,
        leaseEpoch: lease.epoch,
        idempotencyKey: "rpc/a:0:progress:current",
        kind: "progress",
        payload: { summary: "working" },
      },
    });
    expect(current.accepted).toBe(true);

    const stopped = await client.call<SchedulerStatus>("schedule.stop", { drainMs: 0 });
    expect(stopped.running).toBe(false);
    expect(executor.active()).toHaveLength(0);
    const afterStop = await client.call<{ state: string; attempt: number }>("task.get", {
      taskId: "rpc/a",
    });
    expect(afterStop.state).toBe("queued");
    expect(afterStop.attempt).toBe(1);

    client.close();
    await daemon.stop();
    const restarted = await startDaemon({
      socketPath,
      dbPath: join(dir, "events.db"),
      stateDir: dir,
      repoRoot: dir,
      executor: new ManualExecutor(),
      worktrees: false,
      schedulerConfig: { maxAgents: 1, heartbeatMs: 10, leaseTtlMs: 500, tickMs: 20 },
      now: () => "2026-12-14T00:00:00.000Z",
    });
    cleanup.push(() => restarted.stop());
    const second = await RpcClient.dial(socketPath);
    cleanup.push(() => second.close());
    // No plan.register in this process: the persisted DAG must serve submit.
    const submitted = await second.call<{ taskId: string; attempt: number }>("task.submit", {
      project: "rpc",
      nodeId: "a",
    });
    expect(submitted.taskId).toBe("rpc/a");
    expect(submitted.attempt).toBe(1);
  });

  test("schedule.start without an executor refuses with a reason", async () => {
    const dir = tempDir("herdctl-rpc-noexec-");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const daemon = await startDaemon({
      socketPath: join(dir, "d.sock"),
      dbPath: join(dir, "events.db"),
      now: () => "2026-12-14T00:00:00.000Z",
    });
    cleanup.push(() => daemon.stop());
    let error: unknown = null;
    try {
      await daemon.call("schedule.start");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RpcFailure);
    expect((error as RpcFailure).code).toBe(-32020);
    expect((error as RpcFailure).data).toMatchObject({ code: "executor_unavailable" });
  });

  test("cancel kills the active attempt and closes its lease", async () => {
    const dir = tempDir("herdctl-rpc-cancel-");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const executor = new ManualExecutor();
    const daemon = await startDaemon({
      socketPath: join(dir, "d.sock"),
      dbPath: join(dir, "events.db"),
      stateDir: dir,
      repoRoot: dir,
      executor,
      worktrees: false,
      schedulerConfig: { maxAgents: 1, heartbeatMs: 10, leaseTtlMs: 500, tickMs: 20 },
    });
    cleanup.push(() => daemon.stop());
    await daemon.call("plan.register", { plan: planDocument(plan()) });
    await daemon.call("schedule.start");
    await waitUntil(() => executor.active().includes("rpc/a"));
    await daemon.call("task.cancel", { taskId: "rpc/a", reason: "test cancel" });
    const view = await daemon.call<{ state: string }>("task.get", { taskId: "rpc/a" });
    expect(view.state).toBe("canceled");
    const scheduler = daemon.core.scheduler.status();
    expect(scheduler.leases).toHaveLength(0);
    expect(scheduler.active).toHaveLength(0);
    expect(executor.active()).toHaveLength(0);
  });
});
