import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

type Raw = Record<string, unknown>;

function node(id: string, extra: Raw = {}): Raw {
  return { id, title: `Node ${id}`, role: "research", ...extra };
}

function diamond(): Raw {
  return {
    version: 1,
    project: "cli-demo",
    nodes: [
      node("a", { title: "Scope" }),
      node("b", { title: "Design", needs: ["a"] }),
      node("c", { title: "Build", needs: ["a"], role: "implement", write_scope: ["src/a.ts"] }),
      node("d", { title: "Verify", needs: ["b", "c"] }),
    ],
  };
}

function cyclePlan(): Raw {
  return {
    version: 1,
    project: "cycle-demo",
    nodes: [
      node("a", { needs: ["c"] }),
      node("b", { needs: ["a"] }),
      node("c", { needs: ["b"] }),
    ],
  };
}

function runCli(args: string[], cwd: string) {
  const result = Bun.spawnSync([process.execPath, "run", CLI, ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function withTempPlan(
  raw: Raw,
  run: (file: string, dir: string) => void,
  options: { nested?: boolean } = {},
): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-plan-cli-"));
  try {
    const file = options.nested ? join(dir, ".herd", "plan.json") : join(dir, "plan.json");
    mkdirSync(join(dir, ".herd"), { recursive: true });
    writeFileSync(file, JSON.stringify(raw));
    run(file, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("plan command", () => {
  test("validates a plan and prints a machine-readable result", () => {
    withTempPlan(diamond(), (file, dir) => {
      const result = runCli(["plan", "validate", "--file", file, "--json"], dir);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as {
        ok: boolean;
        nodes: number;
        project: string;
      };
      expect(payload).toEqual(
        expect.objectContaining({ ok: true, nodes: 4, project: "cli-demo" }),
      );
    });
  });

  test("rejects a cycle with exit 1 in text and JSON modes", () => {
    withTempPlan(cyclePlan(), (file, dir) => {
      const text = runCli(["plan", "validate", "--file", file], dir);
      expect(text.code).toBe(1);
      expect(text.stderr).toContain("dependency cycle");
      expect(text.stderr).toContain("plan invalid");

      const json = runCli(["plan", "validate", "--file", file, "--json"], dir);
      expect(json.code).toBe(1);
      const payload = JSON.parse(json.stdout) as {
        ok: boolean;
        errors: Array<{ code: string }>;
      };
      expect(payload.ok).toBe(false);
      expect(payload.errors[0]?.code).toBe("cycle");
    });
  });

  test("prints topological levels and a Mermaid graph", () => {
    withTempPlan(diamond(), (file, dir) => {
      const graph = runCli(["plan", "graph", "--file", file], dir);
      expect(graph.code).toBe(0);
      expect(graph.stdout).toContain("level 0");
      expect(graph.stdout).toContain("level 2");
      expect(graph.stdout).toContain("cli-demo");

      const mermaid = runCli(["plan", "graph", "--file", file, "--mermaid"], dir);
      expect(mermaid.code).toBe(0);
      expect(mermaid.stdout.startsWith("graph TD")).toBe(true);
      expect(mermaid.stdout).toContain("n0 --> n1");
    });
  });

  test("rejects unknown actions, missing files and conflicting flags", () => {
    withTempPlan(diamond(), (file, dir) => {
      const action = runCli(["plan", "wat", "--file", file], dir);
      expect(action.code).toBe(1);
      expect(action.stderr).toContain("unknown plan action");

      const missing = runCli(["plan", "validate", "--file", join(dir, "absent.json")], dir);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("no plan file");

      const flag = runCli(["plan", "validate", "--file", file, "--mermaid"], dir);
      expect(flag.code).toBe(1);
      expect(flag.stderr).toContain("only valid for plan graph");
    });
  });
});

describe("task command", () => {
  test("returns only dispatchable nodes and reads the default plan path", () => {
    withTempPlan(
      diamond(),
      (_file, dir) => {
        const next = runCli(["task", "next", "--json"], dir);
        expect(next.code).toBe(0);
        const nodes = JSON.parse(next.stdout) as Array<{ id: string; state: string }>;
        expect(nodes.map((entry) => entry.id)).toEqual(["a"]);
        expect(nodes[0]?.state).toBe("ready");
      },
      { nested: true },
    );
  });

  test("lists derived state and shows one node contract", () => {
    withTempPlan(diamond(), (file, dir) => {
      const list = runCli(["task", "list", "--file", file], dir);
      expect(list.code).toBe(0);
      expect(list.stdout).toContain("STATE");
      expect(list.stdout).toContain("waiting");

      const show = runCli(["task", "show", "b", "--file", file], dir);
      expect(show.code).toBe(0);
      expect(show.stdout).toContain("id: b");
      expect(show.stdout).toContain('reason: waiting on "a"');
      expect(show.stdout).toContain("dependents: d");

      const json = runCli(["task", "show", "c", "--file", file, "--json"], dir);
      expect(json.code).toBe(0);
      const payload = JSON.parse(json.stdout) as {
        id: string;
        write_scope: string[];
        state: string;
      };
      expect(payload.id).toBe("c");
      expect(payload.write_scope).toEqual(["src/a.ts"]);
      expect(payload.state).toBe("waiting");
    });
  });

  test("rejects unknown ids, short shows and P1 mark", () => {
    withTempPlan(diamond(), (file, dir) => {
      const unknown = runCli(["task", "show", "ghost", "--file", file], dir);
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('unknown node "ghost"');

      const short = runCli(["task", "show", "--file", file], dir);
      expect(short.code).toBe(1);
      expect(short.stderr).toContain("exactly one node id");

      const mark = runCli(["task", "mark", "a", "--file", file], dir);
      expect(mark.code).toBe(1);
      expect(mark.stderr).toContain("P1");
    });
  });
});
