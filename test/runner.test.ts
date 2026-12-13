import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, lockPathFor, releaseLock } from "../src/locks";
import { validatePlan, type Plan } from "../src/plan";
import { runPlan, sessionNameFor, type RunnerDeps } from "../src/runner";
import { newState, statePathFor, writeState } from "../src/state";

type Raw = Record<string, unknown>;

function node(id: string, extra: Raw = {}): Raw {
  return { id, title: `Node ${id}`, role: "implement", ...extra };
}

function planOf(nodes: Raw[], project = "runner demo"): Plan {
  const result = validatePlan({ version: 1, project, nodes });
  expect(result.errors).toEqual([]);
  return result.plan!;
}

function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "herdctl-runner-"));
  return run(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

interface Harness {
  deps: Partial<RunnerDeps>;
  spawned: string[];
  killed: string[];
  worktrees: string[];
  warnings: string[];
}

function harness(options: { checkCodes?: number[]; wait?: "idle" | "timeout"; artifacts?: boolean } = {}): Harness {
  let clock = 1_000_000;
  const codes = [...(options.checkCodes ?? [])];
  const harnessed: Harness = {
    spawned: [],
    killed: [],
    worktrees: [],
    warnings: [],
    deps: {
      now: () => clock,
      ensureWorktree: (plan, named) => {
        harnessed.worktrees.push(named.id);
        return Promise.resolve({
          path: join("/tmp", "fake-wt", plan.project.replaceAll(" ", "-"), named.id),
          branch: `herd/${named.id}`,
          created: true,
          reused: false,
        });
      },
      spawn: (named, context) => {
        harnessed.spawned.push(named.id);
        return Promise.resolve({ session: context.session, target: `%${harnessed.spawned.length}` });
      },
      sessionExists: () => false,
      killSession: (session) => {
        harnessed.killed.push(session);
      },
      waitIdle: () => Promise.resolve(options.wait ?? "idle"),
      runCheck: () => {
        clock += 1000;
        const code = codes.shift() ?? 0;
        return Promise.resolve({ code, stdout: "out", stderr: code === 0 ? "" : "boom", durationMs: 1000 });
      },
      exists: (path) => (options.artifacts === false ? false : !path.endsWith("missing.txt")),
    },
  };
  return harnessed;
}

const twoNodes = () => [
  node("a", {
    write_scope: ["a.txt"],
    artifacts: ["a.txt"],
    checks: [{ name: "unit", run: "true" }],
  }),
  node("b", {
    needs: ["a"],
    write_scope: ["b.txt"],
    artifacts: ["b.txt"],
    checks: [{ name: "unit", run: "true" }],
  }),
];

describe("runner", () => {
  test("advances two dependent nodes serially and only marks done after checks", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf(twoNodes());
      const fake = harness();
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: fake.deps,
      });
      expect(summary.exitCode).toBe(0);
      expect(fake.spawned).toEqual(["a", "b"]);
      expect(summary.completed.map((entry) => `${entry.id}:${entry.status}`)).toEqual([
        "a:done",
        "b:done",
      ]);
      const state = JSON.parse(
        await Bun.file(statePathFor(root, plan)).text(),
      ) as { nodes: Record<string, { status: string; attempts: number; checks: unknown[] }> };
      expect(state.nodes.a?.status).toBe("done");
      expect(state.nodes.a?.attempts).toBe(1);
      expect(state.nodes.a?.checks.length).toBe(1);
      expect(state.nodes.b?.status).toBe("done");
    });
  });

  test("a red check keeps the node out of done and blocks downstream", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf(twoNodes());
      const fake = harness({ checkCodes: [1] });
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: fake.deps,
      });
      expect(summary.exitCode).toBe(2);
      expect(fake.spawned).toEqual(["a"]);
      expect(summary.failed).toEqual(["a"]);
      const state = JSON.parse(
        await Bun.file(statePathFor(root, plan)).text(),
      ) as { nodes: Record<string, { status: string }> };
      expect(state.nodes.a?.status).toBe("failed");
      expect(state.nodes.b?.status).toBe("pending");
      const evidence = join(root, "runs", "runner-demo", "a", "1");
      expect(existsSync(join(evidence, "failure.md"))).toBe(true);
      expect(existsSync(join(evidence, "checks.json"))).toBe(true);
    });
  });

  test("retries under stop_after and succeeds on the second attempt", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf([
        node("a", {
          write_scope: ["a.txt"],
          artifacts: ["a.txt"],
          checks: [{ name: "unit", run: "true" }],
          on_fail: "retry",
          budget: { stop_after: 2 },
        }),
      ]);
      const fake = harness({ checkCodes: [1, 0] });
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: fake.deps,
      });
      expect(summary.exitCode).toBe(0);
      expect(fake.spawned).toEqual(["a", "a"]);
      expect(summary.completed.at(-1)?.status).toBe("done");
      const state = JSON.parse(
        await Bun.file(statePathFor(root, plan)).text(),
      ) as { nodes: Record<string, { status: string; attempts: number }> };
      expect(state.nodes.a?.status).toBe("done");
      expect(state.nodes.a?.attempts).toBe(2);
    });
  });

  test("requires declared artifacts before done", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf([
        node("a", { artifacts: ["missing.txt"], checks: [{ run: "true" }] }),
      ]);
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: harness().deps,
      });
      expect(summary.exitCode).toBe(2);
      expect(summary.failed).toEqual(["a"]);
      expect(existsSync(join(root, "runs", "runner-demo", "a", "1", "failure.md"))).toBe(true);
    });
  });

  test("a node with neither checks nor artifacts cannot become done", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf([node("a", { role: "research" })]);
      const fake = harness();
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: fake.deps,
      });
      expect(summary.exitCode).toBe(2);
      expect(summary.failed).toEqual(["a"]);
    });
  });

  test("max_minutes timeout kills only its own session and fails the node", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf([
        node("a", {
          write_scope: ["a.txt"],
          checks: [{ run: "true" }],
          budget: { max_minutes: 5 },
        }),
      ]);
      const fake = harness({ wait: "timeout" });
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: fake.deps,
      });
      expect(summary.exitCode).toBe(2);
      expect(fake.killed).toEqual([sessionNameFor(plan, "a")]);
      const state = JSON.parse(
        await Bun.file(statePathFor(root, plan)).text(),
      ) as { nodes: Record<string, { status: string; lastError: string }> };
      expect(state.nodes.a?.status).toBe("failed");
      expect(state.nodes.a?.lastError).toContain("max_minutes");
    });
  });

  test("refuses to continue when the plan hash changed, unless reset", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf(twoNodes());
      const planFile = join(root, "plan.json");
      const statePath = statePathFor(root, plan);
      const stale = newState(plan, planFile);
      stale.planHash = "0".repeat(64);
      writeState(statePath, stale);

      const blocked = await runPlan(plan, {
        planFile,
        root,
        cwd: root,
        deps: harness().deps,
      });
      expect(blocked.exitCode).toBe(1);
      expect(blocked.error).toContain("plan changed");

      const fake = harness();
      const reset = await runPlan(plan, {
        planFile,
        root,
        cwd: root,
        resetState: true,
        deps: fake.deps,
      });
      expect(reset.exitCode).toBe(0);
      expect(fake.spawned).toEqual(["a", "b"]);
    });
  });

  test("treats a corrupt state file as a recoverable error and resets on demand", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf(twoNodes());
      const statePath = statePathFor(root, plan);
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(statePath, "{not json");

      const fake = harness();
      const refused = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: fake.deps,
      });
      expect(refused.exitCode).toBe(1);
      expect(refused.error).toContain("corrupt state");
      expect(fake.spawned).toEqual([]);

      const reset = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        resetState: true,
        deps: harness().deps,
      });
      expect(reset.exitCode).toBe(0);
      expect(existsSync(statePath)).toBe(true);
    });
  });

  test("dry-run does not spawn, create worktrees, or write state", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf(twoNodes());
      const fake = harness();
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        dryRun: true,
        deps: fake.deps,
      });
      expect(summary.exitCode).toBe(0);
      expect(summary.actions.map((action) => action.node)).toEqual(["a"]);
      expect(summary.actions[0]?.session).toBe(sessionNameFor(plan, "a"));
      expect(fake.spawned).toEqual([]);
      expect(fake.worktrees).toEqual([]);
      expect(existsSync(statePathFor(root, plan))).toBe(false);
    });
  });

  test("a held worktree lock yields exit 3 and spawns nothing", async () => {
    await withTempRoot(async (root) => {
      const plan = planOf(twoNodes());
      const lock = acquireLock(root, ".", "other-node", { pid: 42, host: "here", isAlive: () => true });
      expect(lock).not.toBeNull();
      const fake = harness();
      const summary = await runPlan(plan, {
        planFile: join(root, "plan.json"),
        root,
        cwd: root,
        deps: fake.deps,
      });
      expect(summary.exitCode).toBe(3);
      expect(summary.lockConflicts.length).toBe(1);
      expect(fake.spawned).toEqual([]);
      releaseLock(lock);
    });
  });
});

describe("locks", () => {
  test("normalizes worktree labels onto one lock path", () => {
    const root = "/tmp/locks-root";
    expect(lockPathFor(root, "./repo/")).toBe(lockPathFor(root, "repo"));
  });

  test("reclaims a stale lock with a warning and keeps a live one", () => {
    const root = mkdtempSync(join(tmpdir(), "herdctl-locks-"));
    try {
      const warnings: string[] = [];
      const live = acquireLock(root, "wt", "a", {
        pid: 10,
        host: "h",
        now: 1000,
        isAlive: () => true,
      });
      expect(live).not.toBeNull();
      const blocked = acquireLock(root, "wt", "b", {
        pid: 11,
        host: "h",
        now: 1001,
        isAlive: () => true,
      });
      expect(blocked).toBeNull();

      const reclaimed = acquireLock(root, "wt", "b", {
        pid: 11,
        host: "h",
        now: 1000 + 60 * 60 * 1000,
        ttlMs: 30 * 60 * 1000,
        isAlive: () => true,
        warn: (message) => warnings.push(message),
      });
      expect(reclaimed?.reclaimed).toBe(true);
      expect(warnings[0]).toContain("reclaiming stale lock");
      releaseLock(reclaimed);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reclaims a lock whose pid is gone on this host", () => {
    const root = mkdtempSync(join(tmpdir(), "herdctl-locks-"));
    try {
      const warnings: string[] = [];
      const first = acquireLock(root, "wt", "a", {
        pid: 123456,
        host: "h",
        now: 1000,
        isAlive: () => true,
      });
      expect(first).not.toBeNull();
      const handle = acquireLock(root, "wt", "b", {
        pid: 222,
        host: "h",
        now: 2000,
        isAlive: () => false,
        warn: (message) => warnings.push(message),
      });
      expect(handle?.reclaimed).toBe(true);
      expect(warnings.length).toBe(1);
      releaseLock(handle);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
