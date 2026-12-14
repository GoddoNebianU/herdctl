import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient, startDaemon, type Daemon, type TaskView } from "../packages/daemon/src/index";
import { planDocument } from "../packages/scheduler/src/index";
import { ManualExecutor, initGitRepo, makePlan, waitUntil } from "./support/scheduler-fixture";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

describe("scheduler and verification compose", () => {
  test("a settle without evidence stays verifying until a green task.verify succeeds it", async () => {
    const base = mkdtempSync(join(tmpdir(), "herdctl-sched-verify-"));
    cleanup.push(() => rmSync(base, { recursive: true, force: true }));
    const repo = join(base, "repo");
    mkdirSync(repo);
    initGitRepo(repo);
    const stateDir = join(base, "state");
    mkdirSync(stateDir);
    const socketPath = join(base, "d.sock");
    const executor = new ManualExecutor();
    const daemon: Daemon = await startDaemon({
      socketPath,
      dbPath: join(base, "events.db"),
      stateDir,
      repoRoot: repo,
      executor,
      worktrees: false,
      schedulerConfig: { maxAgents: 1, heartbeatMs: 10, leaseTtlMs: 500, tickMs: 10 },
    });
    cleanup.push(() => daemon.stop());
    const client = await RpcClient.dial(socketPath);
    cleanup.push(() => client.close());

    await client.call("plan.register", {
      plan: planDocument(makePlan("compose", [{ id: "a", checks: ["true"] }])),
    });
    await client.call("schedule.start");
    await waitUntil(() => executor.active().includes("compose/a"));

    expect(executor.settleWithoutEvidence("compose/a")).toBe(true);
    await waitUntil(async () => {
      const task = await client.call<TaskView>("task.get", { taskId: "compose/a" });
      return task.state === "verifying";
    });
    const status = await client.call<{ leases: unknown[] }>("scheduler.status");
    expect(status.leases).toHaveLength(0);
    const settled = await client.call<TaskView>("task.get", { taskId: "compose/a" });
    expect(settled.state).toBe("verifying");
    expect(settled.evidence).toBeNull();

    const verified = await client.call<{ status: string; failure: unknown }>("task.verify", {
      taskId: "compose/a",
      worktree: repo,
    });
    expect(verified.status).toBe("succeeded");
    expect(verified.failure).toBeNull();
    const final = await client.call<TaskView>("task.get", { taskId: "compose/a" });
    expect(final.state).toBe("succeeded");
    expect(final.evidence?.autoReady).toBe(true);
  });
});
