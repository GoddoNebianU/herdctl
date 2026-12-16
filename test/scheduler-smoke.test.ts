import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { planDocument } from "../packages/core/src/index";
import { RpcClient } from "../packages/daemon/src/index";
import {
  type SchedulerStatus,
} from "../packages/scheduler/src/index";
import { openStore } from "../packages/store/src/index";
import { initGitRepo, makePlan, tempDir } from "./support/scheduler-fixture";

const WORKER = join(import.meta.dir, "support", "scheduler-worker.ts");
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

interface Child {
  pid: number;
  exited: Promise<number>;
  exitCode(): number | null;
  stderr: ReadableStream<Uint8Array> | undefined;
}

function spawnHost(args: string[]): Child {
  const child = Bun.spawn([process.execPath, WORKER, ...args], {
    cwd: import.meta.dir,
    stdout: "ignore",
    stderr: "pipe",
  });
  let code: number | null = null;
  const exited = child.exited.then((value) => {
    code = value;
    return value;
  });
  return {
    pid: child.pid,
    exited,
    exitCode: () => code,
    stderr: child.stderr as ReadableStream<Uint8Array>,
  };
}

async function waitReady(stateDir: string, child: Child, timeoutMs = 5000): Promise<void> {
  const readyPath = join(stateDir, "ready");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode() !== null) {
      const stderr = child.stderr === undefined ? "" : await Bun.readableStreamToText(child.stderr);
      throw new Error(`daemon host exited before ready: ${stderr}`);
    }
    try {
      readFileSync(readyPath);
      return;
    } catch {
      // not ready yet
    }
    if (Date.now() >= deadline) throw new Error("daemon host did not become ready");
    await Bun.sleep(3);
  }
}

interface TaskRow {
  taskId: string;
  nodeId: string;
  state: string;
  attempt: number;
}

describe("real smoke: kill the daemon mid-run and restart", () => {
  test(
    "width 2, four nodes, one terminal state per task after SIGKILL",
    async () => {
      const base = tempDir("herdctl-smoke-");
      cleanup.push(() => rmSync(base, { recursive: true, force: true }));
      const repo = join(base, "repo");
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);
      const stateDir = join(base, "state");
      mkdirSync(stateDir, { recursive: true });
      const dbPath = join(base, "events.db");
      const socketPath = join(base, "d.sock");
      const plan = makePlan("smoke", [
        { id: "a", writeScope: ["src/a.txt"], checks: ["true"], stopAfter: 2, onFail: "retry" },
        { id: "b", writeScope: ["src/b.txt"], checks: ["true"], stopAfter: 2, onFail: "retry" },
        { id: "c", writeScope: ["src/c.txt"], checks: ["true"], stopAfter: 2, onFail: "retry" },
        { id: "d", writeScope: ["src/d.txt"], checks: ["true"], stopAfter: 2, onFail: "retry" },
      ]);
      const common = [
        "--mode",
        "host",
        "--db",
        dbPath,
        "--state",
        stateDir,
        "--socket",
        socketPath,
        "--project",
        "smoke",
        "--width",
        "2",
        "--delay",
        "120",
        "--repo",
        repo,
        "--allow-concurrent",
      ];

      rmSync(join(stateDir, "ready"), { force: true });
      const first = spawnHost(common);
      await waitReady(stateDir, first);
      const firstClient = await RpcClient.dial(socketPath);
      // Write scopes are disjoint and the host enables concurrent worktrees.
      await firstClient.call("plan.register", { plan: planDocument(plan) });
      await firstClient.call("schedule.start");
      let observed = 0;
      let maxObserved = 0;
      const startDeadline = Date.now() + 5000;
      while (Date.now() < startDeadline) {
        const status = await firstClient.call<SchedulerStatus>("scheduler.status");
        observed = status.active.length;
        maxObserved = Math.max(maxObserved, observed);
        if (observed === 2) break;
        await Bun.sleep(5);
      }
      expect(observed).toBe(2);
      expect(maxObserved).toBeLessThanOrEqual(2);

      try {
        process.kill(first.pid, "SIGKILL");
      } catch {
        // already gone
      }
      await first.exited;
      firstClient.close();
      expect(first.exitCode()).not.toBe(0);

      rmSync(join(stateDir, "ready"), { force: true });
      const second = spawnHost(common);
      await waitReady(stateDir, second);
      const secondClient = await RpcClient.dial(socketPath);
      cleanup.push(() => secondClient.close());
      await secondClient.call("plan.register", { plan: planDocument(plan) });
      await secondClient.call("schedule.start");
      let tasks: TaskRow[] = [];
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const status = await secondClient.call<SchedulerStatus>("scheduler.status");
        maxObserved = Math.max(maxObserved, status.active.length);
        expect(status.active.length).toBeLessThanOrEqual(2);
        tasks = await secondClient.call<TaskRow[]>("task.list", { project: "smoke" });
        if (
          tasks.length === 4 &&
          tasks.every((task) => ["succeeded", "failed", "canceled", "skipped"].includes(task.state))
        ) {
          break;
        }
        await Bun.sleep(5);
      }
      expect(maxObserved).toBe(2);
      expect(tasks).toHaveLength(4);
      for (const task of tasks) {
        expect(task.state).toBe("succeeded");
      }
      expect(await secondClient.call("schedule.stop")).toMatchObject({ running: false });

      const store = openStore(dbPath);
      try {
        expect(store.verifyChain().ok).toBe(true);
        expect(store.listLeases()).toHaveLength(0);
        for (const task of tasks) {
          const events = store.readEvents({ taskId: task.taskId });
          const succeeded = events.filter(
            (event) => event.type === "task.succeeded" && event.attempt === task.attempt,
          );
          expect(succeeded).toHaveLength(1);
          const failedAttempt = events.find(
            (event) => event.type === "task.failed" && event.attempt === 0,
          );
          // At least the two tasks that were running at the kill were retried.
          if (task.attempt > 0) expect(failedAttempt?.type).toBe("task.failed");
          for (const attempt of store.listAttempts(task.taskId)) {
            if (attempt.state === "succeeded") {
              expect(attempt.worktree).not.toBeNull();
              expect(existsSync(attempt.worktree!)).toBe(true);
              expect(attempt.branch).not.toBeNull();
              expect(attempt.repo).toBe(repo);
            }
          }
        }
        expect(tasks.filter((task) => task.attempt > 0).length).toBeGreaterThanOrEqual(2);
      } finally {
        store.close();
      }
      try {
        process.kill(second.pid, "SIGTERM");
      } catch {
        // already gone
      }
      await second.exited;
    },
    60_000,
  );
});
