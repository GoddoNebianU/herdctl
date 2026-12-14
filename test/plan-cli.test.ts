import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDaemon } from "../packages/daemon/src/index";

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

async function runCliAsync(
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "HERD_STATE_DIR" || key === "HERD_PLAN" || key === "XDG_DATA_HOME") continue;
    env[key] = value;
  }
  env.NO_COLOR = "1";
  Object.assign(env, extraEnv);
  const child = Bun.spawn([process.execPath, "run", CLI, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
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
  const dirs: string[] = [];
  const sockets: string[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      await runCliAsync(["down", "--socket", socket], tmpdir()).catch(() => {});
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function withDaemon(
    raw: Raw,
    run: (
      context: {
        file: string;
        dir: string;
        socket: string;
        env: Record<string, string>;
      },
    ) => Promise<void>,
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-task-cli-"));
    dirs.push(dir);
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(raw));
    const socket = join(dir, "daemon.sock");
    sockets.push(socket);
    const env = {
      HERD_STATE_DIR: join(dir, "state"),
      HERD_DB: join(dir, "events.db"),
    };
    const up = await runCliAsync(
      ["up", "--json", "--socket", socket, "--db", join(dir, "events.db")],
      dir,
      env,
    );
    expect(up.code).toBe(0);
    await run({ file, dir, socket, env });
  }

  test("reads the store with no daemon running", () => {
    withTempPlan(diamond(), (file, dir) => {
      const next = runCli(["task", "next", "--file", file, "--json"], dir);
      expect({ code: next.code, stderr: next.stderr }).toEqual({ code: 0, stderr: "" });
      const ready = JSON.parse(next.stdout) as Array<{ id: string }>;
      expect(ready.map((entry) => entry.id)).toEqual(["a"]);
    });
  });

  test("reports readiness and contract state from the projection", async () => {
    await withDaemon(diamond(), async ({ file, dir, socket, env }) => {
      const next = await runCliAsync(
        ["task", "next", "--file", file, "--socket", socket, "--json"],
        dir,
        env,
      );
      expect(next.code).toBe(0);
      const ready = JSON.parse(next.stdout) as Array<{ id: string; state: string }>;
      expect(ready.map((entry) => entry.id)).toEqual(["a"]);
      expect(ready[0]?.state).toBe("not started");

      const list = await runCliAsync(["task", "list", "--file", file, "--socket", socket], dir, env);
      expect(list.code).toBe(0);
      expect(list.stdout).toContain("STATE");
      expect(list.stdout).toContain("not started");

      const show = await runCliAsync(["task", "show", "b", "--file", file, "--socket", socket], dir, env);
      expect(show.code).toBe(0);
      expect(show.stdout).toContain("id: b");
      expect(show.stdout).toContain("state: not started");
      expect(show.stdout).toContain("dependents: d");

      const json = await runCliAsync(
        ["task", "show", "c", "--file", file, "--socket", socket, "--json"],
        dir,
        env,
      );
      expect(json.code).toBe(0);
      const payload = JSON.parse(json.stdout) as {
        id: string;
        write_scope: string[];
        state: string;
      };
      expect(payload.id).toBe("c");
      expect(payload.write_scope).toEqual(["src/a.ts"]);
      expect(payload.state).toBe("not started");

      const status = await runCliAsync(["task", "status", "--file", file, "--socket", socket], dir, env);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain("CHECKS");
    });
  });

  test("rejects unknown ids, short shows and states without a task", async () => {
    await withDaemon(diamond(), async ({ file, dir, socket, env }) => {
      const unknown = await runCliAsync(["task", "show", "ghost", "--file", file, "--socket", socket], dir, env);
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('unknown node "ghost"');

      const short = await runCliAsync(["task", "show", "--file", file, "--socket", socket], dir, env);
      expect(short.code).toBe(1);
      expect(short.stderr).toContain("exactly one node id");

      const mark = await runCliAsync(["task", "mark", "a", "--file", file, "--socket", socket], dir, env);
      expect(mark.code).toBe(1);
      expect(mark.stderr).toContain("unknown task action");

      const retry = await runCliAsync(["task", "retry", "a", "--file", file, "--socket", socket], dir, env);
      expect(retry.code).toBe(3);
      expect(retry.stderr).toContain("has no task yet");
    });
  });
});
