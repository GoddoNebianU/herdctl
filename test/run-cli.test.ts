import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initGitRepo } from "./support/scheduler-fixture";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

type Raw = Record<string, unknown>;

function node(id: string, extra: Raw = {}): Raw {
  return { id, title: `Node ${id}`, role: "research", ...extra };
}

function planRaw(nodes: Raw[]): Raw {
  return { version: 1, project: "cli run", nodes };
}

function runCli(args: string[], cwd: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      [
        "HERD_STATE_DIR",
        "HERD_PLAN",
        "HERD_DB",
        "HERD_SOCKET",
        "XDG_DATA_HOME",
        "HERDCTL_PREFERENCES_PATH",
        "HERD_SETTLE_MINUTES",
      ].includes(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  env.NO_COLOR = "1";
  env.HERD_STATE_DIR = join(cwd, "state");
  env.HERDCTL_PREFERENCES_PATH = join(cwd, "preferences.json");
  Object.assign(env, extraEnv);
  const result = Bun.spawnSync([process.execPath, "run", CLI, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function withPlan(nodes: Raw[], run: (context: { dir: string; file: string }) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-run-cli-"));
  try {
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(planRaw(nodes)));
    run({ dir, file });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("run command", () => {
  test("dry-run reports every node and creates no store", () => {
    withPlan([node("a", { checks: [{ run: "true" }] }), node("b", { needs: ["a"] })], ({ dir, file }) => {
      const result = runCli(
        ["run", "--file", file, "--dry-run", "--executor", "scripted", "--json"],
        dir,
      );
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      const summary = JSON.parse(result.stdout) as {
        dryRun: boolean;
        storePath: string;
        actions: Array<{ node: string; evidence: string }>;
      };
      expect(summary.dryRun).toBe(true);
      expect(summary.actions.map((action) => action.node)).toEqual(["a", "b"]);
      expect(summary.actions[0]?.evidence).toContain("/evidence/cli_run/a/0");
      expect(existsSync(summary.storePath)).toBe(false);
    });
  });

  test("an invalid plan fails before anything is created", () => {
    withPlan([node("a", { needs: ["ghost"] })], ({ dir, file }) => {
      const result = runCli(["run", "--file", file, "--executor", "scripted"], dir);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('unknown node "ghost"');
      expect(existsSync(join(dir, "events.db"))).toBe(false);
    });
  });

  test("rejects a non-positive max-parallel", () => {
    withPlan([node("a")], ({ dir, file }) => {
      const result = runCli(["run", "--file", file, "--max-parallel", "0"], dir);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--max-parallel needs a positive integer");
    });
  });

  test("an absent executor refuses with exit 3", () => {
    withPlan([node("a")], ({ dir, file }) => {
      const result = runCli(["run", "--file", file, "--executor", "none", "--json"], dir);
      expect(result.code).toBe(3);
      const summary = JSON.parse(result.stdout) as { error: string };
      expect(summary.error).toContain("no attempt executor");
      expect(existsSync(join(dir, "events.db"))).toBe(false);
    });
  });

  test("reports the effective settle budget and state root", () => {
    withPlan([node("a")], ({ dir, file }) => {
      writeFileSync(
        join(dir, "preferences.json"),
        JSON.stringify({ "orchestration.run.settleMinutes": 7 }),
      );
      const fromPreference = runCli(
        ["run", "--file", file, "--dry-run", "--executor", "scripted", "--json"],
        dir,
      );
      expect(fromPreference.code).toBe(0);
      const summary = JSON.parse(fromPreference.stdout) as {
        settleMinutes: number;
        stateRoot: string;
        storePath: string;
      };
      expect(summary.settleMinutes).toBe(7);
      expect(summary.stateRoot).toBe(dirname(summary.storePath));

      const fromEnv = runCli(
        ["run", "--file", file, "--dry-run", "--executor", "scripted", "--json"],
        dir,
        { HERD_SETTLE_MINUTES: "9" },
      );
      expect(JSON.parse(fromEnv.stdout).settleMinutes).toBe(9);

      const fromFlag = runCli(
        [
          "run",
          "--file",
          file,
          "--dry-run",
          "--executor",
          "scripted",
          "--json",
          "--settle-minutes",
          "3",
        ],
        dir,
        { HERD_SETTLE_MINUTES: "9" },
      );
      expect(JSON.parse(fromFlag.stdout).settleMinutes).toBe(3);

      const text = runCli(["run", "--file", file, "--dry-run", "--executor", "scripted"], dir);
      expect(text.code).toBe(0);
      expect(text.stdout).toContain(`state root: ${dirname(join(dir, "state", "events.db"))}`);
      expect(text.stdout).toContain("settle budget: 7 minute(s)");
    });
  });

  test("refuses a non-positive settle budget", () => {
    withPlan([node("a")], ({ dir, file }) => {
      const result = runCli(
        ["run", "--file", file, "--dry-run", "--settle-minutes", "0"],
        dir,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--settle-minutes needs a positive number of minutes");
    });
  });
});

const execute = ["run", "--executor", "scripted", "--json", "--settle-minutes", "0.04", "--file"];
const checked = { checks: [{ run: "true" }] };

describe("durable plan boundaries", () => {
  test("a human gate leaves descendants resumable, drains independent work and isolates the next run", () => {
    withPlan([
      node("gate", { gate: "human_approve", ...checked }),
      node("child", { needs: ["gate"], ...checked }),
      node("other", checked),
    ], ({ dir, file }) => {
      initGitRepo(dir);
      const first = runCli([...execute, file], dir);
      const report = JSON.parse(first.stdout);
      expect(report.error).toBeNull();
      expect(first.code).toBe(3);
      expect(report.awaitingApproval).toEqual(["gate"]);
      expect(report.blocked).toEqual(["gate", "child"]);
      expect(report.completed).toEqual([{ id: "other", attempts: 1 }]);
      const wait = runCli(["wait", "--project", "cli run", "--timeout", "0", "--json"], dir);
      expect(wait.code).toBe(3);
      expect(JSON.parse(wait.stdout).settled).toBe(true);
      writeFileSync(file, JSON.stringify({ ...planRaw([node("fresh", checked)]), project: "cli_run" }));
      const collision = runCli([...execute, file], dir);
      expect(collision.stderr).toContain("evidence directory");
      writeFileSync(file, JSON.stringify({ ...planRaw([node("fresh", checked)]), project: "fresh" }));
      const fresh = runCli([...execute, file, "--max-queue", "1"], dir);
      expect(fresh.code).toBe(0);
      expect(JSON.parse(fresh.stdout).completed).toEqual([{ id: "fresh", attempts: 1 }]);
    });
  });

  test("a failed prerequisite reports the cause without waiting out the budget", () => {
    withPlan([node("a", checked), node("b", { needs: ["a"], ...checked })], ({ dir, file }) => {
      // No git repository, so the first worktree cannot be prepared.
      const result = runCli([...execute, file], dir);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: null, failed: ["a"], blocked: ["b"],
        reasons: [{ id: "a", reason: expect.stringContaining("worktree") },
          { id: "b", reason: expect.stringContaining('dependency "a"') }],
      });
    });
  });

  test("a reverse-order DAG drains with one queue slot and rejects changed contracts on resume", () => {
    const nodes = [node("b", { needs: ["a"], ...checked }), node("a", checked)];
    withPlan(nodes, ({ dir, file }) => {
      initGitRepo(dir);
      const args = [...execute, file, "--max-queue", "1"];
      const first = runCli(args, dir);
      expect(first.code).toBe(0);
      expect(JSON.parse(first.stdout).completed).toHaveLength(2);
      writeFileSync(file, JSON.stringify(planRaw([node("a", { checks: [{ run: "false" }] })])));
      const changed = runCli(args, dir);
      expect(changed.code).toBe(2);
      expect(changed.stderr).toContain("plan changed");
      writeFileSync(file, JSON.stringify(planRaw(nodes)));
      const resumed = runCli(args, dir);
      expect(resumed.code).toBe(0);
      expect(JSON.parse(resumed.stdout).completed).toEqual(JSON.parse(first.stdout).completed);
    });
  });
});

test("task verify rechecks upstream inputs after a restart without rerunning the work", () => {
  withPlan([
    node("produce", { write_scope: ["result.txt"], artifacts: ["result.txt"],
      checks: [{ run: "echo verified > result.txt" }] }),
    node("consume", { needs: ["produce"],
      checks: [{ run: 'grep -qx verified "$HERD_INPUTS/produce/result.txt"' }] }),
  ], ({ dir, file }) => {
    initGitRepo(dir);
    const omp = join(dir, "fake-omp");
    const fixture = join(import.meta.dir, "fixtures", "fake-omp-rpc.ts");
    writeFileSync(omp, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" normal\n`, { mode: 0o755 });
    const run = runCli(["run", "--file", file, "--json", "--executor", "omp"], dir, { HERD_OMP_BIN: omp });
    expect(run.code).toBe(0);
    const verify = ["task", "verify", "consume", "--file", file, "--json"];
    const result = runCli(verify, dir);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).ok).toBe(true);
    const hash = new Bun.CryptoHasher("sha256").update("verified\n").digest("hex");
    writeFileSync(join(dir, "state", "artifacts", "sha256", hash.slice(0, 2), hash), "tampered");
    const corrupt = runCli(verify, dir);
    expect(corrupt.code).toBe(2);
    expect(JSON.parse(corrupt.stdout).issues[0].code).toBe("input_unverified");
  });
});

test("an interrupted run resumes at the next attempt with the correct evidence path", () => {
  withPlan([node("a", { ...checked, budget: { stop_after: 2 } })], ({ dir, file }) => {
    initGitRepo(dir);
    const stopped = runCli(["run", "--executor", "scripted", "--json", "--settle-minutes", "0.001", "--file", file],
      dir, { HERD_SCRIPTED_DELAY_MS: "5000" });
    expect(stopped.code).toBe(3);
    const resumed = runCli([...execute, file], dir);
    expect(resumed.code).toBe(0);
    const report = JSON.parse(resumed.stdout);
    expect(report.completed).toEqual([{ id: "a", attempts: 2 }]);
    expect(report.actions[0].evidence).toEndWith("/evidence/cli_run/a/1");
  });
});
