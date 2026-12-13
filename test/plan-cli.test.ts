import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

function runCli(args: string[], cwd: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "HERD_STATE_DIR" || key === "HERD_PLAN" || key === "XDG_DATA_HOME") continue;
    env[key] = value;
  }
  env.NO_COLOR = "1";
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

function withTempPlan(
  raw: Raw,
  run: (file: string, dir: string, env: Record<string, string>) => void,
  options: { central?: boolean } = {},
): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-plan-cli-"));
  try {
    if (options.central) {
      const xdg = join(dir, "xdg");
      const file = join(xdg, "herdctl", "orchestration", "plans", "default.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(raw));
      run(file, dir, { XDG_DATA_HOME: xdg });
    } else {
      const file = join(dir, "plan.json");
      writeFileSync(file, JSON.stringify(raw));
      run(file, dir, {});
    }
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
  test("returns only dispatchable nodes and reads the central default plan", () => {
    withTempPlan(
      diamond(),
      (_file, dir, env) => {
        const next = runCli(["task", "next", "--json"], dir, env);
        expect(next.code).toBe(0);
        const nodes = JSON.parse(next.stdout) as Array<{ id: string; state: string }>;
        expect(nodes.map((entry) => entry.id)).toEqual(["a"]);
        expect(nodes[0]?.state).toBe("ready");
        expect(existsSync(join(dir, ".herd"))).toBe(false);
      },
      { central: true },
    );
  });

  test("reports the central default path when no plan exists", () => {
    withTempPlan(diamond(), (_file, dir) => {
      const xdg = join(dir, "empty-xdg");
      const result = runCli(["plan", "validate"], dir, { XDG_DATA_HOME: xdg });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        join(xdg, "herdctl", "orchestration", "plans", "default.json"),
      );
      expect(result.stderr).toContain("--file");
      expect(result.stderr).toContain("HERD_PLAN");
    });
  });

  test("HERD_STATE_DIR wins over XDG_DATA_HOME", () => {
    withTempPlan(diamond(), (_file, dir) => {
      const state = join(dir, "state-root");
      const xdg = join(dir, "xdg");
      const file = join(state, "plans", "default.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ ...diamond(), project: "state-root-plan" }));

      const result = runCli(["plan", "validate", "--json"], dir, {
        HERD_STATE_DIR: state,
        XDG_DATA_HOME: xdg,
      });
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as { file: string; project: string };
      expect(payload.file).toBe(file);
      expect(payload.project).toBe("state-root-plan");
      expect(existsSync(xdg)).toBe(false);
    });
  });

  test("HERD_PLAN overrides the default and --file overrides both", () => {
    withTempPlan(diamond(), (_file, dir, env) => {
      const envFile = join(dir, "env-plan.json");
      writeFileSync(envFile, JSON.stringify({ ...diamond(), project: "env-plan" }));
      const explicitFile = join(dir, "explicit-plan.json");
      writeFileSync(explicitFile, JSON.stringify({ ...diamond(), project: "explicit-plan" }));

      const fromEnv = runCli(["plan", "validate", "--json"], dir, {
        ...env,
        HERD_PLAN: envFile,
      });
      expect(fromEnv.code).toBe(0);
      const envPayload = JSON.parse(fromEnv.stdout) as { project: string };
      expect(envPayload.project).toBe("env-plan");

      const fromFlag = runCli(["plan", "validate", "--file", explicitFile, "--json"], dir, {
        ...env,
        HERD_PLAN: envFile,
      });
      expect(fromFlag.code).toBe(0);
      const flaggedPayload = JSON.parse(fromFlag.stdout) as { project: string };
      expect(flaggedPayload.project).toBe("explicit-plan");

      const next = runCli(["task", "next", "--json"], dir, { ...env, HERD_PLAN: envFile });
      expect(next.code).toBe(0);
    }, { central: true });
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

  test("rejects unknown ids, short shows and an incomplete mark", () => {
    withTempPlan(diamond(), (file, dir) => {
      const unknown = runCli(["task", "show", "ghost", "--file", file], dir);
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('unknown node "ghost"');

      const short = runCli(["task", "show", "--file", file], dir);
      expect(short.code).toBe(1);
      expect(short.stderr).toContain("exactly one node id");

      const mark = runCli(["task", "mark", "a", "--file", file], dir);
      expect(mark.code).toBe(1);
      expect(mark.stderr).toContain("needs <id> <status>");
    });
  });
});
