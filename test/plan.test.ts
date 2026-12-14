import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultPlanPath,
  evaluatePlan,
  loadPlan,
  nodeToJson,
  planLevels,
  resolvePlanPath,
  stateRoot,
  validatePlan,
  type Plan,
  type PlanNode,
} from "../src/plan";

type Raw = Record<string, unknown>;

function node(id: string, extra: Raw = {}): Raw {
  return { id, title: `Node ${id}`, role: "research", ...extra };
}

function makePlan(nodes: Raw[], extra: Raw = {}): Raw {
  return { version: 1, project: "demo", nodes, ...extra };
}

function valid(value: unknown): Plan {
  const result = validatePlan(value);
  expect(result.errors).toEqual([]);
  expect(result.plan).not.toBeNull();
  return result.plan!;
}

function errorCodes(value: unknown): string[] {
  return validatePlan(value).errors.map((issue) => issue.code);
}

function nodeOf(plan: Plan, id: string): PlanNode {
  const found = plan.nodes.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`missing node ${id}`);
  return found;
}

function evaluationOf(plan: Plan, id: string) {
  const found = evaluatePlan(plan).nodes.find((entry) => entry.node.id === id);
  if (!found) throw new Error(`missing evaluation ${id}`);
  return found;
}

describe("plan schema", () => {
  test("applies defaults and resolves budgets", () => {
    const plan = valid(
      makePlan([{ id: "a", title: "Node a" }], {
        defaults: {
          role: "implement",
          gate: "reviewer",
          worktree: "./repo/",
          on_fail: "skip",
          budget: { max_turns: 10, max_minutes: 20, max_tokens: 1000, stop_after: 2 },
        },
      }),
    );
    const entry = nodeOf(plan, "a");
    expect(entry.role).toBe("implement");
    expect(entry.gate).toBe("reviewer");
    expect(entry.worktree).toBe("repo");
    expect(entry.onFail).toBe("skip");
    expect(entry.status).toBe("pending");
    expect(entry.budget).toEqual({
      maxTurns: 10,
      maxMinutes: 20,
      maxTokens: 1000,
      stopAfter: 2,
    });
  });

  test("applies the default plan budget when omitted", () => {
    const plan = valid(makePlan([node("a", { title: "Node a" })]));
    expect(nodeOf(plan, "a").budget).toEqual({
      maxTurns: 24,
      maxMinutes: 20,
      stopAfter: 1,
    });
  });

  test("lets a node override default budget fields", () => {
    const plan = valid(
      makePlan([node("a", { budget: { max_minutes: 5 } })], {
        defaults: { budget: { max_turns: 10, max_minutes: 20, stop_after: 3 } },
      }),
    );
    expect(nodeOf(plan, "a").budget).toEqual({
      maxTurns: 10,
      maxMinutes: 5,
      stopAfter: 3,
    });
  });

  test("rejects a bad version, project, nodes and unknown top-level fields", () => {
    const result = validatePlan({
      version: 2,
      project: "",
      nodes: [],
      surprise: true,
    });
    expect(result.errors.map((issue) => issue.code)).toContain("bad_version");
    expect(result.errors.map((issue) => issue.code)).toContain("invalid_field");
    expect(result.errors.map((issue) => issue.code)).toContain("unknown_field");
  });

  test("reports a missing role and unknown node fields with the node id", () => {
    const result = validatePlan(
      makePlan([
        { id: "a", title: "No role" },
        node("b", { surprise: true }),
      ]),
    );
    const missing = result.errors.find((issue) => issue.message.includes("node \"a\""));
    const unknown = result.errors.find((issue) => issue.code === "unknown_field");
    expect(missing?.message).toContain("role is required");
    expect(unknown?.message).toContain("node \"b\"");
    expect(unknown?.message).toContain("surprise");
  });

  test("rejects invalid enums, budgets, checks and scopes", () => {
    const result = validatePlan(
      makePlan([
        node("a", {
          role: "boss",
          gate: "maybe",
          status: "queued",
          budget: { max_turns: 0 },
          checks: [{ run: "" }],
          write_scope: ["../outside"],
        }),
        node("b", { read_scope: ["/etc/passwd"] }),
        node("c", { needs: "a" }),
      ]),
    );
    const codes = result.errors.map((issue) => issue.code);
    expect(codes).toContain("invalid_field");
    expect(codes).toContain("invalid_scope");
    expect(result.errors.some((issue) => issue.message.includes("write_scope[0]"))).toBe(true);
    expect(result.errors.some((issue) => issue.message.includes("read_scope[0]"))).toBe(true);
  });

  test("rejects duplicate ids, unknown needs and self dependencies", () => {
    expect(errorCodes(makePlan([node("a"), node("a")]))).toContain("duplicate_id");
    expect(
      errorCodes(makePlan([node("a", { needs: ["ghost"] })])),
    ).toContain("unknown_dependency");
    expect(errorCodes(makePlan([node("a", { needs: ["a"] })]))).toContain(
      "self_dependency",
    );
  });

  test("reports a dependency cycle with its path", () => {
    const result = validatePlan(
      makePlan([
        node("a", { needs: ["c"] }),
        node("b", { needs: ["a"] }),
        node("c", { needs: ["b"] }),
      ]),
    );
    expect(result.plan).toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("cycle");
    expect(result.errors[0]?.message).toContain("cycle");
    expect(result.errors[0]?.message).toContain("a -> c -> b -> a");
  });
});

describe("write conflicts", () => {
  test("rejects unrelated writers with overlapping paths in one worktree", () => {
    const result = validatePlan(
      makePlan([
        node("a", { role: "implement", write_scope: ["src/**"] }),
        node("b", { role: "implement", write_scope: ["src/cli.ts"] }),
      ]),
    );
    expect(result.plan).toBeNull();
    expect(result.errors[0]?.code).toBe("write_conflict");
    expect(result.errors[0]?.message).toContain("\"src/**\"");
    expect(result.errors[0]?.message).toContain("\"src/cli.ts\"");
  });

  test("allows ordering, disjoint scopes, read-only nodes and separate worktrees", () => {
    expect(
      errorCodes(
        makePlan([
          node("a", { role: "implement", write_scope: ["src/**"] }),
          node("b", { role: "implement", write_scope: ["src/cli.ts"], needs: ["a"] }),
        ]),
      ),
    ).toEqual([]);
    expect(
      errorCodes(
        makePlan([
          node("a", { role: "implement", write_scope: ["src/**"] }),
          node("b", { role: "implement", write_scope: ["test/**"] }),
        ]),
      ),
    ).toEqual([]);
    expect(
      errorCodes(
        makePlan([
          node("a", { role: "research", read_scope: ["src/**"] }),
          node("b", { role: "review", read_scope: ["src/cli.ts"] }),
        ]),
      ),
    ).toEqual([]);
    expect(
      errorCodes(
        makePlan([
          node("a", { role: "implement", worktree: "one", write_scope: ["src/**"] }),
          node("b", { role: "implement", worktree: "two", write_scope: ["src/cli.ts"] }),
        ]),
      ),
    ).toEqual([]);
  });
});

describe("readiness", () => {
  test("walks a diamond in dependency order", () => {
    const plan = valid(
      makePlan([
        node("a"),
        node("b", { needs: ["a"] }),
        node("c", { needs: ["a"] }),
        node("d", { needs: ["b", "c"] }),
      ]),
    );
    expect(planLevels(plan).map((level) => level.map((entry) => entry.id))).toEqual([
      ["a"],
      ["b", "c"],
      ["d"],
    ]);
    expect(evaluatePlan(plan).ready.map((entry) => entry.id)).toEqual(["a"]);

    nodeOf(plan, "a").status = "done";
    expect(evaluatePlan(plan).ready.map((entry) => entry.id)).toEqual(["b", "c"]);

    nodeOf(plan, "b").status = "done";
    nodeOf(plan, "c").status = "done";
    expect(evaluatePlan(plan).ready.map((entry) => entry.id)).toEqual(["d"]);
  });

  test("gates on done dependencies and propagates failure", () => {
    const plan = valid(
      makePlan([
        node("a"),
        node("b", { needs: ["a"] }),
        node("c", { needs: ["b"] }),
      ]),
    );
    expect(evaluationOf(plan, "b").state).toBe("waiting");
    expect(evaluationOf(plan, "c").state).toBe("waiting");

    nodeOf(plan, "a").status = "done";
    expect(evaluationOf(plan, "b").state).toBe("ready");
    expect(evaluationOf(plan, "c").state).toBe("waiting");

    nodeOf(plan, "b").status = "failed";
    expect(evaluationOf(plan, "c").state).toBe("blocked");
    expect(evaluationOf(plan, "c").reason).toContain("failed or blocked");
  });

  test("propagates skipped dependencies downstream", () => {
    const plan = valid(
      makePlan([
        node("a"),
        node("b", { needs: ["a"] }),
        node("c", { needs: ["b"] }),
      ]),
    );
    nodeOf(plan, "a").status = "skipped";
    expect(evaluationOf(plan, "b").state).toBe("skipped");
    expect(evaluationOf(plan, "c").state).toBe("skipped");
  });

  test("allows parallel readers but one writer per worktree", () => {
    const readers = valid(makePlan([node("a"), node("b")]));
    expect(evaluatePlan(readers).ready.map((entry) => entry.id)).toEqual(["a", "b"]);

    const writers = valid(
      makePlan([
        node("w1", { role: "implement", write_scope: ["src/a.ts"] }),
        node("w2", { role: "implement", write_scope: ["src/b.ts"] }),
      ]),
    );
    expect(evaluatePlan(writers).ready.map((entry) => entry.id)).toEqual(["w1"]);
    expect(evaluationOf(writers, "w2").state).toBe("waiting");
    expect(evaluationOf(writers, "w2").reason).toContain("single writer per worktree");

    nodeOf(writers, "w1").status = "done";
    expect(evaluatePlan(writers).ready.map((entry) => entry.id)).toEqual(["w2"]);
  });

  test("blocks a second writer behind a running writer", () => {
    const plan = valid(
      makePlan([
        node("w1", { role: "implement", write_scope: ["src/a.ts"], status: "running" }),
        node("w2", { role: "implement", write_scope: ["src/b.ts"] }),
      ]),
    );
    expect(evaluatePlan(plan).ready).toEqual([]);
    expect(evaluationOf(plan, "w2").reason).toContain("running writer");
  });

  test("runs writers in different worktrees together", () => {
    const plan = valid(
      makePlan([
        node("w1", {
          role: "implement",
          worktree: "one",
          write_scope: ["src/a.ts"],
        }),
        node("w2", {
          role: "implement",
          worktree: "two",
          write_scope: ["src/b.ts"],
        }),
      ]),
    );
    expect(evaluatePlan(plan).ready.map((entry) => entry.id)).toEqual(["w1", "w2"]);
  });
});

describe("warnings and serialization", () => {
  test("warns about done nodes without checks and retries without attempts", () => {
    const result = validatePlan(
      makePlan([
        node("a", { status: "done" }),
        node("b", { on_fail: "retry", budget: { stop_after: 1 } }),
      ]),
    );
    expect(result.plan).not.toBeNull();
    expect(result.warnings.map((issue) => issue.code)).toEqual([
      "done_without_checks",
      "retry_without_attempts",
    ]);
  });

  test("serializes resolved nodes with snake_case fields", () => {
    const plan = valid(
      makePlan([
        node("a", {
          role: "implement",
          needs: [],
          write_scope: ["src/a.ts"],
          checks: [{ name: "unit", run: "bun test" }],
          parallel_group: "p0",
        }),
      ]),
    );
    const json = nodeToJson(nodeOf(plan, "a"));
    expect(json.write_scope).toEqual(["src/a.ts"]);
    expect(json.parallel_group).toBe("p0");
    expect(json.budget).toEqual({
      max_turns: 24,
      max_minutes: 20,
      max_tokens: null,
      stop_after: 1,
    });
    expect(json.checks).toEqual([{ name: "unit", run: "bun test" }]);
  });
});

describe("plan path resolution", () => {
  test("resolves the central state root from override, XDG, then HOME", () => {
    expect(stateRoot({ HERD_STATE_DIR: "/srv/herd", XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      "/srv/herd",
    );
    expect(stateRoot({ XDG_DATA_HOME: "/tmp/xdg" })).toBe("/tmp/xdg/herdctl/orchestration");
    expect(stateRoot({ HOME: "/home/u" })).toBe(
      "/home/u/.local/share/herdctl/orchestration",
    );
  });

  test("defaults to plans/default.json under the state root", () => {
    expect(defaultPlanPath({ XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      "/tmp/xdg/herdctl/orchestration/plans/default.json",
    );
    expect(defaultPlanPath({ HERD_STATE_DIR: "/srv/herd" })).toBe(
      "/srv/herd/plans/default.json",
    );
  });

  test("prefers --file, then HERD_PLAN, then the central default", () => {
    const env = { HERD_PLAN: "/tmp/env.json", XDG_DATA_HOME: "/tmp/xdg" };
    expect(resolvePlanPath("/tmp/explicit.json", env)).toBe("/tmp/explicit.json");
    expect(resolvePlanPath(undefined, env)).toBe("/tmp/env.json");
    expect(resolvePlanPath(undefined, { XDG_DATA_HOME: "/tmp/xdg" })).toBe(
      "/tmp/xdg/herdctl/orchestration/plans/default.json",
    );
  });

  test("names the default path and the override flags when a plan is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-plan-missing-"));
    try {
      const missing = join(dir, "missing.json");
      expect(() => loadPlan(missing)).toThrow(missing);
      expect(() => loadPlan(missing)).toThrow("--file");
      expect(() => loadPlan(missing)).toThrow("HERD_PLAN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("example plan", () => {
  test("loads and validates the shipped example", () => {
    const file = join(import.meta.dir, "..", "examples", "plan.json");
    const loaded = loadPlan(file);
    expect(loaded.validation.errors).toEqual([]);
    expect(loaded.validation.plan?.project).toBe("demo");
    expect(loaded.validation.plan?.nodes.length).toBe(3);
  });

  test("reports invalid JSON and missing files", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-plan-"));
    try {
      const broken = join(dir, "broken.json");
      writeFileSync(broken, "{ not json");
      const loaded = loadPlan(broken);
      expect(loaded.validation.errors[0]?.code).toBe("invalid_json");

      expect(() => loadPlan(join(dir, "missing.json"))).toThrow("no plan file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
