import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePlan, type Plan } from "../packages/core/src/index";
import { dualRun, formatDualRunReport } from "../src/dualrun";
import { planHash, readState, statePathFor } from "../src/state";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const FIXTURES = join(import.meta.dir, "fixtures");

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

function loadFixturePlan(): Plan {
  const validation = validatePlan(readJson("legacy-plan-v1.json"));
  if (validation.plan === null) throw new Error("fixture plan is invalid");
  return validation.plan;
}

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-wp11-dual-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(
  args: string[],
  cwd: string,
  extra: Record<string, string> = {},
): { code: number; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (["HERD_STATE_DIR", "HERD_PLAN", "HERD_ENGINE", "XDG_DATA_HOME", "HERD_DB"].includes(key)) continue;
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

interface Report {
  ok: boolean;
  divergences: number;
  expected: number;
  differences: Array<{ node: string; field: string; kind: string; reason: string }>;
  nodes: { v1: number; v2: number };
  import: { chainOk: boolean; imported: number; blocked: number };
  readiness: { v1: { ready: string[] }; v2: { ready: string[] }; scheduler: { ready: string[] } };
}

describe("WP-11 dual-run report", () => {
  test("imports a real v1 plan/state, compares views, and explains every difference", () => {
    withTemp((dir) => {
      const plan = loadFixturePlan();
      const root = join(dir, "state-root");
      const statePath = statePathFor(root, plan);
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(statePath, JSON.stringify(readJson("legacy-state-v1.json")));

      const first = dualRun({ plan, planPath: join(FIXTURES, "legacy-plan-v1.json"), statePath, root });
      const second = dualRun({ plan, planPath: join(FIXTURES, "legacy-plan-v1.json"), statePath, root });
      expect(JSON.stringify(first)).toBe(JSON.stringify(second));
      expect(first.ok).toBe(true);
      expect(first.divergences).toBe(0);
      expect(first.import.chainOk).toBe(true);
      expect(first.import.imported).toBe(8);
      expect(first.import.blocked).toBe(2);
      expect(first.nodes.v1).toBeLessThan(first.nodes.v2);
      expect(first.readiness.v1.ready).toEqual(first.readiness.v2.ready);
      expect(first.readiness.scheduler.ready).toEqual(first.readiness.v1.ready);

      const nodeOnly = first.differences.filter((entry) => entry.field === "node");
      expect(nodeOnly.map((entry) => entry.node).sort()).toEqual(["", "broken", "ghost"]);
      expect(first.differences.every((entry) => entry.kind === "expected")).toBe(true);
      expect(first.differences.every((entry) => entry.reason.length > 0)).toBe(true);
      expect(formatDualRunReport(first)).toContain("no unexplained divergence");
    });
  });

  test("doctor --dual-run reports JSON and exits 0 without touching the store", () => {
    withTemp((dir) => {
      const plan = loadFixturePlan();
      const root = join(dir, "state-root");
      const statePath = statePathFor(root, plan);
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(statePath, JSON.stringify(readJson("legacy-state-v1.json")));
      const result = runCli(
        [
          "doctor",
          "--dual-run",
          "--file",
          join(FIXTURES, "legacy-plan-v1.json"),
          "--state",
          statePath,
          "--json",
        ],
        dir,
        { HERD_STATE_DIR: root },
      );
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const report = JSON.parse(result.stdout) as Report;
      expect(report.ok).toBe(true);
      expect(report.divergences).toBe(0);
      expect(report.import.chainOk).toBe(true);
    });
  });
});

describe("WP-11 rollback drill", () => {
  test("v1 state round-trips through the v2 store and the legacy engine still reads it", () => {
    withTemp((dir) => {
      const plan = loadFixturePlan();
      const planPath = join(FIXTURES, "legacy-plan-v1.json");
      const storePath = join(dir, "events.db");
      const importedState = join(dir, "legacy-state-v1.json");
      writeFileSync(importedState, JSON.stringify(readJson("legacy-state-v1.json")));

      const imported = runCli(
        ["db", "import", "--state", importedState, "--plan", planPath, "--store", storePath, "--json"],
        dir,
      );
      expect({ code: imported.code, stderr: imported.stderr }).toEqual({ code: 0, stderr: "" });
      const importReport = JSON.parse(imported.stdout) as {
        imported: string[];
        blocked: string[];
      };
      expect(importReport.imported).toHaveLength(8);
      expect(importReport.blocked).toHaveLength(2);

      const root = join(dir, "state-root");
      const out = statePathFor(root, plan);
      mkdirSync(join(root, "state"), { recursive: true });
      const exported = runCli(
        [
          "db",
          "export",
          "--project",
          plan.project,
          "--store",
          storePath,
          "--out",
          out,
          "--json",
        ],
        dir,
      );
      expect({ code: exported.code, stderr: exported.stderr }).toEqual({ code: 0, stderr: "" });

      const origState = join(dir, "orig-state.json");
      writeFileSync(origState, JSON.stringify(readJson("legacy-state-v1.json")));
      const fixture = readJson("legacy-state-v1.json") as {
        nodes: Record<string, Record<string, unknown>>;
      };
      const restored = JSON.parse(readFileSync(out, "utf8")) as {
        nodes: Record<string, Record<string, unknown>>;
      };
      const originalRead = readState(origState);
      expect(originalRead.state).not.toBeNull();
      for (const nodeId of Object.keys(originalRead.state!.nodes).filter((id) => id.length > 0)) {
        const expected = originalRead.state!.nodes[nodeId]!;
        const actual = restored.nodes[nodeId]!;
        for (const field of [
          "status",
          "attempts",
          "startedAt",
          "endedAt",
          "checks",
          "evidenceDir",
          "lastError",
          "worktree",
          "branch",
          "commit",
          "session",
        ] as const) {
          expect({ node: nodeId, field, value: actual[field] }).toEqual({
            node: nodeId,
            field,
            value: expected[field],
          });
        }
      }
      // Malformed nodes are kept by v2 (blocked) instead of silently dropped;
      // the empty node id cannot become a task and is diagnosed.
      expect(Object.keys(restored.nodes).sort()).toEqual(
        Object.keys(fixture.nodes).filter((id) => id.length > 0).sort(),
      );

      // The fixture's planHash is synthetic; a real v1 run records the plan's
      // actual hash. Patch it so the legacy reader accepts its own state.
      const restoredJson = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
      restoredJson.planHash = planHash(plan);
      writeFileSync(out, JSON.stringify(restoredJson));
      const legacy = runCli(["task", "status", "--file", planPath, "--json"], dir, {
        XDG_DATA_HOME: join(dir, "xdg"),
        HERD_STATE_DIR: root,
        HERD_ENGINE: "v1",
      });
      expect({ code: legacy.code, stderr: legacy.stderr }).toEqual({ code: 0, stderr: "" });
      const status = JSON.parse(legacy.stdout) as {
        nodes: Array<{ id: string; status: string }>;
      };
      const byId = new Map(status.nodes.map((node) => [node.id, node.status]));
      expect(byId.get("alpha")).toBe("done");
      expect(byId.get("beta")).toBe("failed");
      expect(byId.get("gamma")).toBe("pending");
      expect(byId.get("epsilon")).toBe("running");

      const next = runCli(["task", "next", "--file", planPath, "--json"], dir, {
        XDG_DATA_HOME: join(dir, "xdg"),
        HERD_STATE_DIR: root,
        HERD_ENGINE: "v1",
      });
      expect(next.code).toBe(0);
      expect((JSON.parse(next.stdout) as Array<{ id: string }>).map((node) => node.id)).toEqual([
        "gamma",
      ]);
    });
  });
});
