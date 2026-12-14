import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RpcClient,
  RpcFailure,
  startDaemon,
  type Daemon,
} from "../packages/daemon/src/index";
import type { SandboxAssessment, TaskEvent } from "../packages/core/src/index";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const NOW = "2026-12-14T00:00:00.000Z";

const NONE_SANDBOX: SandboxAssessment = {
  v: 1,
  mode: "none",
  available: false,
  isolation: "none",
  bwrapPath: null,
  userNamespaces: null,
  reasons: ["test host has no bwrap"],
  checkedAt: NOW,
};

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

function spawnCli(args: string[], cwd: string): Promise<CliResult> {
  const child = Bun.spawn([process.execPath, "run", CLI, ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: "1", HERD_DB: join(cwd, "events.db") },
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, code]) => ({ code: code ?? 1, stdout, stderr }));
}

async function harness(): Promise<{
  dir: string;
  socketPath: string;
  daemon: Daemon;
  client: RpcClient;
}> {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-policy-cli-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "daemon.sock");
  const daemon = await startDaemon({
    socketPath,
    dbPath: join(dir, "events.db"),
    now: () => NOW,
    startedAt: NOW,
    sandbox: NONE_SANDBOX,
  });
  cleanup.push(() => daemon.stop());
  const client = await RpcClient.dial(socketPath);
  cleanup.push(() => client.close());
  await client.call("plan.register", {
    path: join(dir, "plan.json"),
    plan: {
      version: 1,
      project: "policy",
      nodes: [
        {
          id: "build",
          title: "Build",
          role: "implement",
          read_scope: ["."],
          write_scope: ["src/"],
          worktree: ".",
        },
      ],
    },
  });
  await client.call("task.submit", { project: "policy", nodeId: "build" });
  return { dir, socketPath, daemon, client };
}

function failureCode(error: unknown): string | null {
  if (!(error instanceof RpcFailure)) return null;
  const data = error.data;
  if (typeof data !== "object" || data === null || !("code" in data)) return null;
  return typeof data.code === "string" ? data.code : null;
}

describe("approve and audit CLI", () => {
  test("approve prints a single-use token; audit shows the use and guard block", async () => {
    const { dir, socketPath, client } = await harness();
    const approval = await spawnCli(
      [
        "approve",
        "policy/build",
        "--yes",
        "--action",
        "push",
        "--identity",
        "agent:build",
        "--scope",
        "origin/main",
        "--reason",
        "ship it",
        "--socket",
        socketPath,
        "--json",
      ],
      dir,
    );
    expect({ code: approval.code, stderr: approval.stderr }).toEqual({ code: 0, stderr: "" });
    const decision = JSON.parse(approval.stdout) as {
      approvalId: string;
      status: string;
      token: string;
    };
    expect(decision.status).toBe("granted");
    expect(decision.token.length).toBeGreaterThan(20);

    const used = await client.call<{ approvalId: string }>("approval.use", {
      token: decision.token,
      taskId: "policy/build",
      attempt: 0,
      action: "push",
      scope: ["origin/main"],
      identity: "agent:build",
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(used.approvalId).toBe(decision.approvalId);

    try {
      await client.call("approval.use", {
        token: decision.token,
        taskId: "policy/build",
        attempt: 0,
        action: "push",
        scope: ["origin/main"],
        identity: "agent:build",
      });
      throw new Error("expected replay to fail");
    } catch (error) {
      expect(failureCode(error)).toBe("approval_replayed");
    }

    await client.call("guard.check", {
      command: "rm -rf /",
      cwd: dir,
      taskId: "policy/build",
      attempt: 0,
    });

    const audit = await spawnCli(["audit", "--task", "policy/build", "--socket", socketPath, "--json"], dir);
    expect({ code: audit.code, stderr: audit.stderr }).toEqual({ code: 0, stderr: "" });
    const report = JSON.parse(audit.stdout) as { events: { event: TaskEvent }[] };
    const types = report.events.map((entry) => entry.event.type);
    expect(types).toContain("approval.requested");
    expect(types).toContain("approval.granted");
    expect(types).toContain("approval.used");
    expect(types).toContain("guard.blocked");
    expect(types).not.toContain("task.created");

    const human = await spawnCli(["audit", "--task", "policy/build", "--socket", socketPath], dir);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("approval.used");
    expect(human.stdout).toContain("guard.blocked");
  });

  test("approve resolves a bare node id to its task", async () => {
    const { dir, socketPath } = await harness();
    const approval = await spawnCli(
      ["approve", "build", "--yes", "--action", "push", "--socket", socketPath, "--json"],
      dir,
    );
    expect({ code: approval.code, stderr: approval.stderr }).toEqual({ code: 0, stderr: "" });
    const decision = JSON.parse(approval.stdout) as { taskId: string; status: string };
    expect(decision.taskId).toBe("policy/build");
    expect(decision.status).toBe("granted");
  });
});
