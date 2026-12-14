import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

type Raw = Record<string, unknown>;

function node(id: string, extra: Raw = {}): Raw {
  return { id, title: `Node ${id}`, role: "research", ...extra };
}

function planRaw(nodes: Raw[]): Raw {
  return { version: 1, project: "cli run", nodes };
}

function runCli(args: string[], cwd: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (["HERD_STATE_DIR", "HERD_PLAN", "HERD_DB", "HERD_SOCKET", "XDG_DATA_HOME"].includes(key)) continue;
    env[key] = value;
  }
  env.NO_COLOR = "1";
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
});
