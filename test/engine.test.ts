import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareEngines, engineFromEnv, parseEngine } from "../src/engine";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function spawnCli(
  args: string[],
  cwd: string,
  extra: Record<string, string> = {},
): { code: number; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "HERD_STATE_DIR" || key === "HERD_PLAN" || key === "HERD_ENGINE" || key === "XDG_DATA_HOME") {
      continue;
    }
    env[key] = value;
  }
  env.NO_COLOR = "1";
  Object.assign(env, extra);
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

function withTemp(run: (dir: string, stateRoot: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-engine-"));
  try {
    run(dir, join(dir, "state-root"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("HERD_ENGINE parsing", () => {
  test("defaults to v1 when unset", () => {
    const selection = parseEngine(undefined);
    expect(selection.engine).toBe("v1");
    expect(selection.source).toBe("default");
    expect(selection.invalid).toBe(false);
    expect(engineFromEnv({}).engine).toBe("v1");
  });

  test("accepts v1 and v2, trimming surrounding whitespace", () => {
    expect(parseEngine("v1")).toEqual({ engine: "v1", requested: "v1", source: "env", invalid: false });
    expect(parseEngine(" v2 ")).toEqual({ engine: "v2", requested: " v2 ", source: "env", invalid: false });
    expect(engineFromEnv({ HERD_ENGINE: "v2" }).engine).toBe("v2");
  });

  test("falls back to v1 for unknown values but flags them", () => {
    const selection = parseEngine("legacy");
    expect(selection.engine).toBe("v1");
    expect(selection.source).toBe("env");
    expect(selection.invalid).toBe(true);
    expect(engineFromEnv({ HERD_ENGINE: "V2" }).invalid).toBe(true);
  });

  test("compare reports both engines ready and v2 as the managed default", () => {
    const comparison = compareEngines(parseEngine(undefined));
    expect(comparison.engine).toBe("v1");
    expect(comparison.managed).toBe("v2");
    expect(comparison.engines.v1).toMatchObject({ status: "ready", implemented: true });
    expect(comparison.engines.v2).toMatchObject({ status: "ready", implemented: true });
    expect(comparison.engines.v2.defaultFor).toContain("task run");
  });
});

describe("doctor --compare", () => {
  test("reports the default engine and exits 0 without creating state", () => {
    withTemp((dir, stateRoot) => {
      const result = spawnCli(["doctor", "--compare"], dir, { HERD_STATE_DIR: stateRoot });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("engine: v1 (default)");
      expect(result.stdout).toContain("managed execution (run, task run): v2");
      expect(result.stdout).toContain("v1: ready");
      expect(result.stdout).toContain("v2: ready");
      expect(existsSync(stateRoot)).toBe(false);
    });
  });

  test("--json reports the active HERD_ENGINE and readiness", () => {
    withTemp((dir, stateRoot) => {
      const result = spawnCli(["doctor", "--compare", "--json"], dir, {
        HERD_STATE_DIR: stateRoot,
        HERD_ENGINE: "v2",
      });
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as {
        engine: string;
        source: string;
        invalid: boolean;
        managed: string;
        engines: Record<string, { status: string; implemented: boolean }>;
      };
      expect(payload.engine).toBe("v2");
      expect(payload.source).toBe("env");
      expect(payload.invalid).toBe(false);
      expect(payload.engines.v1?.status).toBe("ready");
      expect(payload.engines.v2).toEqual(expect.objectContaining({ status: "ready", implemented: true }));
      expect(payload.managed).toBe("v2");
      expect(existsSync(stateRoot)).toBe(false);
    });
  });

  test("an unknown HERD_ENGINE falls back to v1 and is reported", () => {
    withTemp((dir, stateRoot) => {
      const result = spawnCli(["doctor", "--compare"], dir, {
        HERD_STATE_DIR: stateRoot,
        HERD_ENGINE: "legacy",
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('engine: v1 (fallback from invalid HERD_ENGINE="legacy")');
      expect(existsSync(stateRoot)).toBe(false);
    });
  });
});

describe("task run engine selection", () => {
  const plan = JSON.stringify({
    version: 1,
    project: "engine test",
    nodes: [{ id: "a", title: "Node a", role: "research", checks: [{ run: "true" }] }],
  });

  function withPlan(run: (dir: string, file: string, stateRoot: string) => void): void {
    withTemp((dir, stateRoot) => {
      const file = join(dir, "plan.json");
      writeFileSync(file, plan);
      run(dir, file, stateRoot);
    });
  }

  test("managed execution defaults to v2 and dry-runs without state", () => {
    withPlan((dir, file, stateRoot) => {
      const result = spawnCli(["task", "run", "--file", file, "--dry-run", "--json"], dir, {
        HERD_STATE_DIR: stateRoot,
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const payload = JSON.parse(result.stdout) as {
        dryRun: boolean;
        statePath: string;
        actions: Array<{ node: string }>;
      };
      expect(payload.dryRun).toBe(true);
      expect(payload.statePath.endsWith("events.db")).toBe(true);
      expect(payload.actions.map((action) => action.node)).toEqual(["a"]);
      expect(existsSync(stateRoot)).toBe(false);
    });
  });

  test("HERD_ENGINE=v1 reproduces the legacy runner on the same fixture", () => {
    withPlan((dir, file, stateRoot) => {
      const result = spawnCli(["task", "run", "--file", file, "--dry-run", "--json"], dir, {
        HERD_STATE_DIR: stateRoot,
        HERD_ENGINE: "v1",
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const payload = JSON.parse(result.stdout) as { dryRun: boolean; actions: Array<{ node: string }> };
      expect(payload.dryRun).toBe(true);
      expect(payload.actions.map((action) => action.node)).toEqual(["a"]);
      expect(existsSync(stateRoot)).toBe(false);
    });
  });

  test("--engine v1 overrides the managed default", () => {
    withPlan((dir, file, stateRoot) => {
      const result = spawnCli(
        ["task", "run", "--file", file, "--dry-run", "--json", "--engine", "v1"],
        dir,
        { HERD_STATE_DIR: stateRoot },
      );
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as { actions: Array<{ session: string }> };
      expect(payload.actions[0]?.session).toContain("hctl-engine-test-a");
      expect(existsSync(stateRoot)).toBe(false);
    });
  });

  test("v2 refuses an invalid --max-parallel instead of clamping it", () => {
    withPlan((dir, file, stateRoot) => {
      const result = spawnCli(["run", "--file", file, "--max-parallel", "0", "--dry-run"], dir, {
        HERD_STATE_DIR: stateRoot,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("invalid scheduler config maxAgents");
      expect(existsSync(join(stateRoot, "events.db"))).toBe(false);
    });
  });

  test("v2 with --executor none refuses a real run and enqueues nothing", () => {
    withPlan((dir, file, stateRoot) => {
      const result = spawnCli(["task", "run", "--file", file, "--executor", "none"], dir, {
        HERD_STATE_DIR: stateRoot,
      });
      expect(result.code).toBe(3);
      expect(result.stdout).toContain('plan "engine test": 0 node(s) processed');
      expect(result.stderr).toContain("no attempt executor");
      expect(existsSync(join(stateRoot, "events.db"))).toBe(false);
    });
  });
});
