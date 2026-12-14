import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

type Raw = Record<string, unknown>;

function node(id: string, extra: Raw = {}): Raw {
  return { id, title: `Node ${id}`, role: "research", ...extra };
}

function planRaw(nodes: Raw[]): Raw {
  return { version: 1, project: "cli runtime", nodes };
}

function runCli(args: string[], cwd: string, env: Record<string, string>) {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "HERD_STATE_DIR" || key === "HERD_PLAN" || key === "HERD_ENGINE" || key === "XDG_DATA_HOME") continue;
    merged[key] = value;
  }
  merged.NO_COLOR = "1";
  Object.assign(merged, env);
  const result = Bun.spawnSync([process.execPath, "run", CLI, ...args], {
    cwd,
    env: merged,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function withRuntime(
  nodes: Raw[],
  run: (context: { dir: string; file: string; env: Record<string, string>; stateRoot: string }) => void,
  setup?: (dir: string) => void,
): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-task-runtime-"));
  try {
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(planRaw(nodes)));
    const xdg = join(dir, "xdg");
    setup?.(dir);
    run({
      dir,
      file,
      env: { XDG_DATA_HOME: xdg, HERD_ENGINE: "v1" },
      stateRoot: join(xdg, "herdctl", "orchestration"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("task run", () => {
  test("dry-run reports the next node and writes neither state nor evidence", () => {
    withRuntime(
      [
        node("a", { checks: [{ run: "true" }], artifacts: ["out.txt"] }),
        node("b", { needs: ["a"], checks: [{ run: "true" }] }),
      ],
      ({ dir, file, env, stateRoot }) => {
        const result = runCli(["task", "run", "--file", file, "--dry-run", "--json"], dir, env);
        expect(result.stderr).toBe("");
        expect(result.code).toBe(0);
        const payload = JSON.parse(result.stdout) as {
          dryRun: boolean;
          actions: Array<{ node: string; session: string; brief: string }>;
        };
        expect(payload.dryRun).toBe(true);
        expect(payload.actions.map((action) => action.node)).toEqual(["a"]);
        expect(payload.actions[0]?.session).toContain("hctl-cli-runtime-a");
        expect(existsSync(join(stateRoot, "state"))).toBe(false);
        expect(existsSync(join(stateRoot, "runs"))).toBe(false);
      },
    );
  });

  test("invalid plans fail validation before dispatch", () => {
    withRuntime(
      [node("a", { needs: ["b"] }), node("b", { needs: ["a"] })],
      ({ dir, file, env }) => {
        const result = runCli(["task", "run", "--file", file, "--dry-run"], dir, env);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("dependency cycle");
      },
    );
  });

  test("a worktree that cannot be created fails the node with exit 2", () => {
    withRuntime(
      [node("a", { worktree: "wt-a", checks: [{ run: "true" }] })],
      ({ dir, file, env, stateRoot }) => {
        const result = runCli(["task", "run", "--file", file], dir, env);
        expect(result.code).toBe(2);
        expect(result.stdout).toContain("failed");
        const state = JSON.parse(
          readFileSync(join(stateRoot, "state", "cli-runtime.json"), "utf8"),
        ) as { nodes: Record<string, { status: string; lastError: string }> };
        expect(state.nodes.a?.status).toBe("failed");
        expect(state.nodes.a?.lastError).toContain("git");
      },
    );
  });

  test("rejects a non-positive max-parallel", () => {
    withRuntime([node("a", { checks: [{ run: "true" }] })], ({ dir, file, env }) => {
      const result = runCli(["task", "run", "--file", file, "--max-parallel", "0", "--dry-run"], dir, env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("positive integer");
    });
  });
});

describe("task state commands", () => {
  const oneNode = [node("a", { checks: [{ name: "ok", run: "true" }], artifacts: ["out.txt"] })];

  test("mark requires --force past missing checks and refuses via report", () => {
    withRuntime(oneNode, ({ dir, file, env, stateRoot }) => {
      const refused = runCli(["task", "mark", "a", "done", "--file", file], dir, env);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("--force");

      const forced = runCli(["task", "mark", "a", "done", "--file", file, "--force"], dir, env);
      expect(forced.code).toBe(0);
      const state = JSON.parse(
        readFileSync(join(stateRoot, "state", "cli-runtime.json"), "utf8"),
      ) as { nodes: Record<string, { status: string }> };
      expect(state.nodes.a?.status).toBe("done");

      const report = runCli(
        ["task", "report", "a", "--status", "failed", "--error", "boom", "--file", file],
        dir,
        env,
      );
      expect(report.code).toBe(0);
      const after = JSON.parse(
        readFileSync(join(stateRoot, "state", "cli-runtime.json"), "utf8"),
      ) as { nodes: Record<string, { status: string; lastError: string }> };
      expect(after.nodes.a?.status).toBe("failed");
      expect(after.nodes.a?.lastError).toBe("boom");

      const toDone = runCli(["task", "report", "a", "--status", "done", "--file", file], dir, env);
      expect(toDone.code).toBe(1);
      expect(toDone.stderr).toContain("cannot set done");
    });
  });

  test("state overlays readiness and status lists attempts and locks", () => {
    withRuntime(
      [
        node("a", { role: "research" }),
        node("b", { needs: ["a"], role: "research" }),
      ],
      ({ dir, file, env }) => {
        const before = runCli(["task", "next", "--file", file, "--json"], dir, env);
        expect((JSON.parse(before.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["a"]);

        const marked = runCli(["task", "mark", "a", "done", "--file", file, "--force"], dir, env);
        expect(marked.code).toBe(0);

        const after = runCli(["task", "next", "--file", file, "--json"], dir, env);
        expect((JSON.parse(after.stdout) as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["b"]);

        const status = runCli(["task", "status", "--file", file, "--json"], dir, env);
        expect(status.code).toBe(0);
        const payload = JSON.parse(status.stdout) as {
          nodes: Array<{ id: string; status: string; state: string }>;
        };
        expect(payload.nodes.find((entry) => entry.id === "a")?.status).toBe("done");
        expect(payload.nodes.find((entry) => entry.id === "b")?.state).toBe("ready");
      },
    );
  });
});

describe("task verify and logs", () => {
  test("runs real checks in the worktree, writes evidence and enables mark done", () => {
    withRuntime(
      [node("a", { checks: [{ name: "ok", run: "true" }], artifacts: ["out.txt"] })],
      ({ dir, file, env, stateRoot }) => {
        writeFileSync(join(dir, "out.txt"), "artifact\n");
        const verify = runCli(["task", "verify", "a", "--file", file, "--json"], dir, env);
        expect(verify.stderr).toBe("");
        expect(verify.code).toBe(0);
        const payload = JSON.parse(verify.stdout) as {
          ok: boolean;
          evidenceDir: string;
          checks: Array<{ name: string; exitCode: number }>;
        };
        expect(payload.ok).toBe(true);
        expect(payload.checks[0]?.exitCode).toBe(0);
        expect(existsSync(join(payload.evidenceDir, "checks.json"))).toBe(true);

        const marked = runCli(["task", "mark", "a", "done", "--file", file], dir, env);
        expect(marked.code).toBe(0);

        const logs = runCli(["task", "logs", "a", "--file", file, "--json"], dir, env);
        expect(logs.code).toBe(0);
        const logged = JSON.parse(logs.stdout) as { files: string[]; evidenceDir: string };
        expect(logged.files).toContain("checks.json");
        expect(logged.evidenceDir).toBe(payload.evidenceDir);

        // state root is used, never a repo-local state file
        expect(existsSync(join(dir, "state"))).toBe(false);
        expect(existsSync(join(stateRoot, "state", "cli-runtime.json"))).toBe(true);
      },
      (setupDir) => mkdirSync(join(setupDir, "nested"), { recursive: true }),
    );
  });

  test("fails verify on a missing artifact with exit 2", () => {
    withRuntime(
      [node("a", { checks: [{ run: "true" }], artifacts: ["absent.txt"] })],
      ({ dir, file, env }) => {
        const result = runCli(["task", "verify", "a", "--file", file, "--json"], dir, env);
        expect(result.code).toBe(2);
        const payload = JSON.parse(result.stdout) as { ok: boolean; missingArtifacts: string[] };
        expect(payload.ok).toBe(false);
        expect(payload.missingArtifacts).toEqual(["absent.txt"]);
      },
    );
  });

  test("fails verify on a missing worktree with exit 3", () => {
    withRuntime(
      [node("a", { worktree: "nowhere", checks: [{ run: "true" }] })],
      ({ dir, file, env }) => {
        const result = runCli(["task", "verify", "a", "--file", file, "--json"], dir, env);
        expect(result.code).toBe(3);
        const payload = JSON.parse(result.stdout) as { error: string };
        expect(payload.error).toContain("worktree does not exist");
      },
    );
  });

  test("logs without evidence is a usage error", () => {
    withRuntime([node("a", { checks: [{ run: "true" }] })], ({ dir, file, env }) => {
      const result = runCli(["task", "logs", "a", "--file", file], dir, env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("no evidence");
    });
  });
});
