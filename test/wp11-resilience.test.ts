import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EmbeddedHost, RpcClient } from "../packages/daemon/src/index";
import {
  ScriptedExecutor,
  planDocument,
  type SchedulerStatus,
} from "../packages/scheduler/src/index";
import { openStore } from "../packages/store/src/index";
import { initGitRepo, makePlan, tempDir } from "./support/scheduler-fixture";

const WORKER = join(import.meta.dir, "support", "scheduler-worker.ts");
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

function temp(prefix: string): string {
  const dir = tempDir(prefix);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
    stderr: child.stderr as ReadableStream<Uint8Array> | undefined,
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

describe("WP-11 kill/restart dogfood", () => {
  test(
    "a two-node plan killed mid-run reaches one terminal state per task",
    async () => {
      const base = temp("herdctl-wp11-kill-");
      const repo = join(base, "repo");
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);
      const stateDir = join(base, "state");
      mkdirSync(stateDir, { recursive: true });
      const dbPath = join(base, "events.db");
      const socketPath = join(base, "d.sock");
      const plan = makePlan("wp11-kill", [
        { id: "a", checks: ["true"], stopAfter: 2, onFail: "retry" },
        { id: "b", checks: ["true"], stopAfter: 2, onFail: "retry" },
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
        "wp11-kill",
        "--width",
        "1",
        "--delay",
        "120",
        "--repo",
        repo,
      ];

      rmSync(join(stateDir, "ready"), { force: true });
      const first = spawnHost(common);
      await waitReady(stateDir, first);
      const firstClient = await RpcClient.dial(socketPath);
      await firstClient.call("plan.register", { plan: planDocument(plan) });
      await firstClient.call("schedule.start");
      const startDeadline = Date.now() + 5000;
      while (Date.now() < startDeadline) {
        const status = await firstClient.call<SchedulerStatus>("scheduler.status");
        if (status.active.length > 0) break;
        await Bun.sleep(5);
      }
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
      const terminal = new Set(["succeeded", "failed", "canceled", "skipped"]);
      let tasks: TaskRow[] = [];
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        tasks = await secondClient.call<TaskRow[]>("task.list", { project: "wp11-kill" });
        if (
          tasks.length === 2 &&
          tasks.every((task) => terminal.has(task.state))
        ) {
          break;
        }
        await Bun.sleep(5);
      }
      expect(tasks).toHaveLength(2);
      for (const task of tasks) expect(task.state).toBe("succeeded");

      const store = openStore(dbPath);
      try {
        expect(store.verifyChain().ok).toBe(true);
        for (const task of tasks) {
          const events = store.readEvents({ taskId: task.taskId });
          expect(
            events.filter(
              (event) => event.type === "task.succeeded" && event.attempt === task.attempt,
            ),
          ).toHaveLength(1);
          expect(store.listLeases().filter((lease) => lease.taskId === task.taskId)).toHaveLength(0);
        }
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

describe("WP-11 completion approval", () => {
  test("approving a human gate appends task.succeeded exactly once", async () => {
    const base = temp("herdctl-wp11-approval-");
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const plan = makePlan("wp11-approval", [
      { id: "ship", checks: ["true"], gate: "human_approve", stopAfter: 1 },
    ]);
    const host = EmbeddedHost.open({
      dbPath: join(base, "events.db"),
      stateDir,
      repoRoot: base,
      executor: new ScriptedExecutor({ delayMs: 5 }),
      worktrees: false,
      schedulerConfig: { tickMs: 5, heartbeatMs: 20, leaseTtlMs: 1000 },
    });
    try {
      await host.call("plan.register", { plan: planDocument(plan) });
      await host.scheduler.start();
      const taskId = "wp11-approval/ship";
      const deadline = Date.now() + 5000;
      for (;;) {
        const view = await host.call<{ state: string }>("task.get", { taskId });
        if (view.state === "awaiting_approval") break;
        if (Date.now() >= deadline) throw new Error(`task stayed ${view.state}`);
        await Bun.sleep(5);
      }
      const request = await host.call<{ approvalId: string }>("approval.request", {
        taskId,
        attempt: 0,
        action: "complete",
        identity: `agent:${taskId}`,
        actor: { kind: "agent", id: `agent:${taskId}` },
      });
      const decision = await host.call<{ status: string; token: string }>("approval.decide", {
        approvalId: request.approvalId,
        decision: "approved",
        actor: { kind: "human", id: "wp11-reviewer" },
        reason: "dogfood approval",
      });
      expect(decision.status).toBe("granted");
      expect(decision.token.length).toBeGreaterThan(20);

      const view = await host.call<{ state: string; attempt: number }>("task.get", { taskId });
      expect(view.state).toBe("succeeded");
      expect(view.attempt).toBe(0);

      const events = await host.call<{ events: Array<{ type: string }> }>("event.replay", {
        taskId,
      });
      const types = events.events.map((event) => event.type);
      expect(types.filter((type) => type === "task.succeeded")).toHaveLength(1);
      expect(types).toContain("approval.requested");
      expect(types).toContain("approval.granted");
    } finally {
      await host.close();
    }
  }, 30_000);
});

describe("WP-11 CLI cutover", () => {
  const CLI = join(import.meta.dir, "..", "src", "cli.ts");

  function cliEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (["HERD_STATE_DIR", "HERD_PLAN", "HERD_ENGINE", "HERD_EXECUTOR", "XDG_DATA_HOME", "HERD_DB"].includes(key)) continue;
      env[key] = value;
    }
    env.NO_COLOR = "1";
    env.HERD_STATE_DIR = root;
    return { ...env, ...extra };
  }

  test("herdctl run defaults to v2 and executes with the scheduled executor", async () => {
    const base = temp("herdctl-wp11-cli-");
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo);
    const root = join(base, "state-root");
    const planFile = join(base, "plan.json");
    const plan = makePlan("wp11-cli", [
      { id: "a", checks: ["true"] },
      { id: "b", checks: ["true"] },
    ]);
    writeFileSync(planFile, JSON.stringify(planDocument(plan)));
    const result = Bun.spawnSync(
      [
        process.execPath,
        "run",
        CLI,
        "run",
        "--file",
        planFile,
        "--executor",
        "scripted",
        "--max-parallel",
        "2",
        "--json",
      ],
      { cwd: repo, env: cliEnv(root), stdout: "pipe", stderr: "pipe" },
    );
    expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({
      code: 0,
      stderr: "",
    });
    const summary = JSON.parse(result.stdout.toString()) as {
      completed: Array<{ id: string; status: string }>;
      failed: string[];
      exitCode: number;
    };
    expect(summary.completed.map((entry) => entry.id).sort()).toEqual(["a", "b"]);
    expect(summary.failed).toEqual([]);
    expect(summary.exitCode).toBe(0);

    const store = openStore(join(root, "events.db"));
    try {
      expect(store.verifyChain().ok).toBe(true);
      expect(
        store.readEvents({ project: "wp11-cli" }).filter((event) => event.type === "task.succeeded"),
      ).toHaveLength(2);
    } finally {
      store.close();
    }
  }, 60_000);

  test("HERD_ENGINE=v1 still dry-runs the legacy runner through herdctl run", () => {
    const base = temp("herdctl-wp11-cli-v1-");
    const planFile = join(base, "plan.json");
    const plan = makePlan("wp11-cli-v1", [{ id: "a", checks: ["true"] }]);
    writeFileSync(planFile, JSON.stringify(planDocument(plan)));
    const result = Bun.spawnSync(
      [process.execPath, "run", CLI, "run", "--file", planFile, "--dry-run", "--json"],
      {
        cwd: base,
        env: cliEnv(join(base, "state-root"), { HERD_ENGINE: "v1" }),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({
      code: 0,
      stderr: "",
    });
    const summary = JSON.parse(result.stdout.toString()) as {
      dryRun: boolean;
      actions: Array<{ node: string; session: string }>;
    };
    expect(summary.dryRun).toBe(true);
    expect(summary.actions.map((action) => action.node)).toEqual(["a"]);
    expect(summary.actions[0]?.session).toContain("hctl-wp11-cli-v1-a");
  });
});
