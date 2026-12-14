import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EmbeddedHost } from "../packages/daemon/src/index";
import {
  IntegrationManager,
  type ApprovalHook,
} from "../packages/integration/src/index";
import { planDocument } from "../packages/scheduler/src/index";
import {
  openStore,
  type EventStore,
} from "../packages/store/src/index";
import {
  EMPTY_USAGE,
  type AgentStartSpec,
  type AgentTransport,
  type AttemptOutcome,
  type ManagedAgent,
} from "../packages/transport/src/index";
import { OmpAttemptExecutor } from "../src/executor";
import { initGitRepo, makePlan, tempDir } from "./support/scheduler-fixture";

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

function temp(prefix: string): string {
  const dir = tempDir(prefix);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "wp11",
      GIT_AUTHOR_EMAIL: "wp11@example.invalid",
      GIT_COMMITTER_NAME: "wp11",
      GIT_COMMITTER_EMAIL: "wp11@example.invalid",
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

interface TaskRow {
  taskId: string;
  nodeId: string;
  state: string;
  attempt: number;
}

function settleOutcome(spec: AgentStartSpec, reason: string): AttemptOutcome {
  return {
    ref: spec.ref,
    status: "verifying",
    claim: "verifying",
    failure: null,
    budget: null,
    usage: EMPTY_USAGE,
    exit: null,
    pid: process.pid,
    pgid: process.pid,
    durationMs: 1,
    retryable: false,
    reason,
    recordError: null,
  };
}

/** A real transport seam whose "agent" writes the node deliverable in cwd. */
class WritingTransport implements AgentTransport {
  readonly kind = "writing-fake";
  constructor(private readonly writes: (taskId: string, cwd: string) => void) {}

  async start(spec: AgentStartSpec): Promise<ManagedAgent> {
    const transport = this;
    let settled = false;
    const outcome = settleOutcome(spec, "fake agent finished the node");
    return {
      ref: spec.ref,
      pid: process.pid,
      pgid: process.pid,
      async prompt() {
        transport.writes(spec.ref.taskId, spec.cwd);
        settled = true;
        return {
          id: "1",
          status: "completed" as const,
          error: null,
          sessionSettled: true,
        };
      },
      async steer() {},
      async abort() {},
      async getState() {
        return {
          sessionId: "fake",
          streaming: false,
          settled,
          pendingAsyncWork: false,
          messageCount: 1,
          contextTokens: null,
        };
      },
      async usage() {
        return EMPTY_USAGE;
      },
      transportEvents() {
        return [];
      },
      async settle() {
        return outcome;
      },
      async stop() {},
      outcome() {
        return settled ? outcome : null;
      },
    };
  }
}

async function waitSettled(host: EmbeddedHost, project: string, timeoutMs = 15_000): Promise<TaskRow[]> {
  const terminal = new Set(["succeeded", "failed", "canceled", "skipped"]);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tasks = await host.call<TaskRow[]>("task.list", { project });
    const status = host.scheduler.status();
    if (
      tasks.length > 0 &&
      status.active.length === 0 &&
      status.leases.length === 0 &&
      tasks.every((task) => terminal.has(task.state))
    ) {
      return tasks;
    }
    if (Date.now() >= deadline) return tasks;
    await Bun.sleep(10);
  }
}

describe("WP-11 dogfood: two-node plan through v2 transport and verification", () => {
  test("both nodes succeed with sealed evidence and content-addressed artifacts", async () => {
    const base = temp("herdctl-wp11-dogfood-");
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo);
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const plan = makePlan("wp11-dogfood", [
      {
        id: "build",
        writeScope: ["src/**", "reports/**"],
        checks: ["test -f src/app.txt"],
        artifacts: ["src/app.txt"],
      },
      {
        id: "test",
        needs: ["build"],
        writeScope: ["reports/**"],
        checks: ["test -f reports/test.txt"],
        artifacts: ["reports/test.txt"],
      },
    ]);
    const transport = new WritingTransport((taskId, cwd) => {
      if (taskId.endsWith("/build")) {
        mkdirSync(join(cwd, "src"), { recursive: true });
        writeFileSync(join(cwd, "src", "app.txt"), "hello\n");
        writeFileSync(join(cwd, "src", "helper.ts"), "export const hello = 1;\n");
      } else {
        mkdirSync(join(cwd, "reports"), { recursive: true });
        writeFileSync(join(cwd, "reports", "test.txt"), "green\n");
      }
    });
    const executor = new OmpAttemptExecutor({ stateDir, repoRoot: repo, transport });
    const dbPath = join(base, "events.db");
    const host = EmbeddedHost.open({
      dbPath,
      stateDir,
      repoRoot: repo,
      executor,
      schedulerConfig: { maxAgents: 2, maxAgentsPerProject: 2, tickMs: 5, heartbeatMs: 20, leaseTtlMs: 1000 },
    });
    try {
      await host.call("plan.register", { plan: planDocument(plan), path: join(base, "plan.json") });
      await host.scheduler.start();
      const tasks = await waitSettled(host, plan.project);
      expect(tasks.map((task) => task.state)).toEqual(["succeeded", "succeeded"]);
      for (const task of tasks) {
        const nodeId = task.nodeId;
        const evidenceDir = join(stateDir, "evidence", plan.project, nodeId, "0");
        const manifestPath = join(evidenceDir, "manifest.json");
        expect(existsSync(manifestPath)).toBe(true);
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          status: string;
          manifestHash: string;
          checks: Array<{ exitCode: number; evidenceHash: string }>;
          artifacts: Array<{ path: string; sha256: string; verified: boolean }>;
        };
        expect(manifest.status).toBe("succeeded");
        expect(manifest.manifestHash.length).toBe(64);
        expect(manifest.checks.every((check) => check.exitCode === 0)).toBe(true);
        expect(manifest.checks.every((check) => check.evidenceHash.length === 64)).toBe(true);
        expect(manifest.artifacts.length).toBeGreaterThan(0);
        expect(manifest.artifacts.every((artifact) => artifact.verified)).toBe(true);
        for (const artifact of manifest.artifacts) {
          const blob = join(stateDir, "artifacts", "sha256", artifact.sha256.slice(0, 2), artifact.sha256);
          expect(existsSync(blob)).toBe(true);
        }
      }
    } finally {
      await host.close();
    }

    const store: EventStore = openStore(dbPath);
    try {
      expect(store.verifyChain().ok).toBe(true);
      const succeeded = store
        .readEvents({ project: plan.project })
        .filter((event) => event.type === "task.succeeded");
      expect(succeeded).toHaveLength(2);
      const verification = store
        .readEvents({ project: plan.project })
        .filter((event) => event.type === "verification.completed");
      expect(verification).toHaveLength(2);
    } finally {
      store.close();
    }
  }, 60_000);
});

describe("WP-11 dogfood: merge queue clean, conflict and revert", () => {
  test("integrates a clean candidate, blocks a conflict with files, and reverts", async () => {
    const base = temp("herdctl-wp11-merge-");
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo);
    writeFileSync(join(repo, "shared.txt"), "base\n");
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-m", "shared base"]);
    const seed = git(repo, ["rev-parse", "HEAD"]);

    const commit = (branch: string, files: Record<string, string>, message: string): string => {
      git(repo, ["checkout", "-B", branch, seed]);
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(repo, path, ".."), { recursive: true });
        writeFileSync(join(repo, path), content);
      }
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-m", message]);
      return git(repo, ["rev-parse", "HEAD"]);
    };

    const store = openStore(join(base, "merge.db"));
    cleanup.push(() => store.close());
    const approved: ApprovalHook = { id: "test-approve", authorize: () => true };
    const queue = new IntegrationManager({
      store,
      stateDir: join(base, "state"),
      repoRoot: repo,
      approval: approved,
    });
    const checks = [{ name: "ok", command: "true" }];

    commit("candidate/clean", { "clean.txt": "clean\n" }, "clean candidate");
    const clean = await queue.enqueue({
      project: "merge-dogfood",
      target: "main",
      candidate: "candidate/clean",
      checks,
    });
    const integrated = await queue.integrate(clean.itemId);
    expect(integrated.status).toBe("integrated");
    expect(git(repo, ["show", "main:clean.txt"])).toBe("clean");

    // Revert the clean integration while the target still points at it.
    const reverted = await queue.revert(clean.itemId, {
      reason: "dogfood rollback",
      approval: approved,
    });
    expect(reverted.status).toBe("reverted");
    const afterRevert = Bun.spawnSync(["git", "cat-file", "-e", "main:clean.txt"], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(afterRevert.exitCode).not.toBe(0);

    // Move the target so a candidate cut from the seed conflicts on shared.txt.
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "shared.txt"), "ours\n");
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-m", "target moves shared"]);
    commit("candidate/conflict", { "shared.txt": "theirs\n" }, "conflicting candidate");
    const conflict = await queue.enqueue({
      project: "merge-dogfood",
      target: "main",
      candidate: "candidate/conflict",
      checks,
    });
    const blocked = await queue.integrate(conflict.itemId);
    expect(blocked.status).toBe("blocked");
    expect(blocked.conflict?.files.map((file) => file.path)).toEqual(["shared.txt"]);
    expect(git(repo, ["show", "main:shared.txt"])).toBe("ours");
  }, 60_000);
});
