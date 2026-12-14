import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parseAgentReport } from "../packages/core/src/index";
import { DaemonCore, RPC_ERROR_CODES, RpcFailure } from "../packages/daemon/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const dirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-verify-daemon-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function initRepo(): string {
  const dir = temp();
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}

function moveToVerifying(store: EventStore, project: string, nodeId: string, worker: string): string {
  const taskId = `${project}/${nodeId}`;
  store.appendEvent({
    type: "task.leased",
    project,
    taskId,
    leaseEpoch: 1,
    actor: { kind: "daemon", id: "sup" },
    idempotencyKey: `${taskId}:lease`,
    payload: { owner: "sup", epoch: 1 },
  });
  store.appendEvent({
    type: "task.started",
    project,
    taskId,
    leaseEpoch: 1,
    actor: { kind: "agent", id: worker },
    idempotencyKey: `${taskId}:started`,
    payload: { pid: process.pid },
  });
  store.appendEvent({
    type: "task.reported",
    project,
    taskId,
    leaseEpoch: 1,
    actor: { kind: "daemon", id: "sup" },
    idempotencyKey: `${taskId}:report`,
    payload: {
      report: parseAgentReport({
        v: 1,
        taskId,
        attempt: 0,
        leaseEpoch: 1,
        idempotencyKey: `${taskId}:report`,
        kind: "settled",
        payload: { summary: "done", changedPaths: ["out.txt"], claims: [] },
      }),
    },
  });
  return taskId;
}

interface VerifyResult {
  schema: string;
  status: string;
  failure: { code: string } | null;
  manifest: {
    manifestHash: string;
    snapshot: { headSha: string; dirtyHash: string; envHash: string };
    artifacts: { path: string; verified: boolean; sha256: string }[];
  };
}

interface TaskResult {
  state: string;
  evidence: { manifestHash: string } | null;
}

describe("daemon task.verify", () => {
  test("a small node with one green check and one artifact succeeds", async () => {
    const repo = initRepo();
    const dbPath = join(temp(), "events.db");
    const store = openStore(dbPath, {
      verifyChain: false,
      verifyProjection: false,
      now: () => TS,
    });
    try {
      const core = new DaemonCore({
        store,
        dbPath,
        socketPath: null,
        lockPath: null,
        version: "0.0.0",
        pid: process.pid,
        startedAt: TS,
        now: () => TS,
      });
      await core.call("plan.register", {
        plan: {
          version: 1,
          project: "demo",
          nodes: [
            {
              id: "a",
              title: "artifact node",
              role: "implement",
              write_scope: ["out.txt"],
              artifacts: ["out.txt"],
              checks: [{ name: "exists", run: "test -f out.txt" }],
              gate: "auto",
            },
          ],
        },
      });
      await core.call("task.submit", { project: "demo", nodeId: "a" });
      moveToVerifying(store, "demo", "a", "worker");
      writeFileSync(join(repo, "out.txt"), "built\n");

      // Boundary cast: the daemon returns an untyped RPC result.
      const result = (await core.call("task.verify", {
        taskId: "demo/a",
        worktree: repo,
      })) as VerifyResult;
      expect(result.status).toBe("succeeded");
      expect(result.failure).toBeNull();
      expect(result.manifest.snapshot.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(result.manifest.snapshot.dirtyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.manifest.artifacts[0]!.verified).toBe(true);
      expect(result.manifest.artifacts[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);

      const task = (await core.call("task.get", { taskId: "demo/a" })) as TaskResult;
      expect(task.state).toBe("succeeded");
      expect(task.evidence?.manifestHash).toBe(result.manifest.manifestHash);
    } finally {
      store.close();
    }
  });

  test("an empty auto check list is rejected as invalid params", async () => {
    const repo = initRepo();
    const dbPath = join(temp(), "events.db");
    const store = openStore(dbPath, {
      verifyChain: false,
      verifyProjection: false,
      now: () => TS,
    });
    try {
      const core = new DaemonCore({
        store,
        dbPath,
        socketPath: null,
        lockPath: null,
        version: "0.0.0",
        pid: process.pid,
        startedAt: TS,
        now: () => TS,
      });
      await core.call("plan.register", {
        plan: {
          version: 1,
          project: "empty",
          nodes: [
            {
              id: "b",
              title: "unverifiable node",
              role: "implement",
              write_scope: ["."],
              checks: [],
              gate: "auto",
            },
          ],
        },
      });
      await core.call("task.submit", { project: "empty", nodeId: "b" });
      moveToVerifying(store, "empty", "b", "worker");

      try {
        await core.call("task.verify", { taskId: "empty/b", worktree: repo });
        throw new Error("expected task.verify to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(RpcFailure);
        if (error instanceof RpcFailure) {
          expect(error.code).toBe(RPC_ERROR_CODES.invalidParams);
          const data = error.data;
          if (typeof data === "object" && data !== null && "code" in data) {
            expect(data.code).toBe("empty_checks");
          } else {
            throw new Error("missing error data code");
          }
        }
      }
      expect(store.getProjection("empty/b")?.state).toBe("verifying");
    } finally {
      store.close();
    }
  });
});
