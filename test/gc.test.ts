import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EmbeddedHost } from "../packages/daemon/src/index";
import { WorktreeManager } from "../packages/scheduler/src/index";
import { openStore } from "../packages/store/src/index";
import { collectGarbage } from "../src/gc";
import { initGitRepo, makePlan, tempDir } from "./support/scheduler-fixture";

const dirs: string[] = [];
const stores: Array<{ close(): void }> = [];

function baseDir(): string {
  const dir = tempDir("herdctl-gc-");
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("retention garbage collection", () => {
  test("removes expired clean terminal worktrees and old evidence, keeping dirty, recent and events", () => {
    const base = baseDir();
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    initGitRepo(repo);
    const store = openStore(join(stateDir, "events.db"));
    stores.push(store);
    store.appendEvent({
      type: "task.created",
      project: "demo",
      taskId: "demo/a",
      actor: { kind: "daemon", id: "test" },
      idempotencyKey: "demo/a:created",
      payload: { nodeId: "a", specHash: "spec", priority: 0 },
    });

    const manager = new WorktreeManager({ stateDir, repoRoot: repo });
    const plan = makePlan("demo", [{ id: "a", checks: ["true"] }]);
    const node = plan.nodes[0]!;
    const oldWt = manager.prepare({ project: "demo", node, attempt: 0 });
    const dirtyWt = manager.prepare({ project: "demo", node, attempt: 1 });
    const recentWt = manager.prepare({ project: "demo", node, attempt: 2 });
    writeFileSync(join(dirtyWt.path, "unfinished.txt"), "keep\n");

    const oldAt = "2026-08-01T00:00:00.000Z";
    const recentAt = "2026-12-10T00:00:00.000Z";
    for (const [index, prepared, state, at] of [
      [0, oldWt, "failed", oldAt],
      [1, dirtyWt, "failed", oldAt],
      [2, recentWt, "succeeded", recentAt],
    ] as const) {
      store.updateAttempt("demo/a", index, {
        state,
        worktree: prepared.path,
        branch: prepared.branch,
        repo,
        baseSha: prepared.baseSha,
        headSha: prepared.headSha,
        startedAt: at,
        endedAt: at,
      });
      const evidenceDir = join(stateDir, "evidence", "demo", "a", String(index));
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(join(evidenceDir, "manifest.json"), "{}\n");
    }

    const nowMs = Date.parse("2026-12-14T12:00:00.000Z");
    const dry = collectGarbage({ store, storePath: store.path, nowMs, dryRun: true });
    expect(dry.removedWorktrees).toBe(0);
    expect(dry.removedEvidence).toBe(0);
    expect(dry.attempts.find((entry) => entry.attempt === 0)).toMatchObject({
      worktreeAction: "would_remove",
      evidenceAction: "would_remove",
    });
    expect(existsSync(oldWt.path)).toBe(true);
    expect(existsSync(join(stateDir, "evidence", "demo", "a", "0"))).toBe(true);

    const report = collectGarbage({ store, storePath: store.path, nowMs });
    expect(report.removedWorktrees).toBe(1);
    expect(report.removedEvidence).toBe(2);
    expect(report.attempts.find((entry) => entry.attempt === 0)?.worktreeAction).toBe("removed");
    expect(report.attempts.find((entry) => entry.attempt === 1)?.worktreeAction).toBe("dirty");
    expect(report.attempts.find((entry) => entry.attempt === 2)?.worktreeAction).toBe("recent");
    expect(existsSync(oldWt.path)).toBe(false);
    expect(existsSync(dirtyWt.path)).toBe(true);
    expect(existsSync(recentWt.path)).toBe(true);
    expect(existsSync(join(stateDir, "evidence", "demo", "a", "0"))).toBe(false);
    expect(existsSync(join(stateDir, "evidence", "demo", "a", "1"))).toBe(false);
    expect(existsSync(join(stateDir, "evidence", "demo", "a", "2"))).toBe(true);
    expect(store.verifyChain().ok).toBe(true);
    expect(store.eventCount()).toBe(1);
  });

  test("task.cleanup removes one finished attempt worktree through the daemon", async () => {
    const base = baseDir();
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    initGitRepo(repo);
    const dbPath = join(stateDir, "events.db");
    const store = openStore(dbPath);
    store.appendEvent({
      type: "task.created",
      project: "demo",
      taskId: "demo/a",
      actor: { kind: "daemon", id: "test" },
      idempotencyKey: "demo/a:created",
      payload: { nodeId: "a", specHash: "spec", priority: 0 },
    });
    const manager = new WorktreeManager({ stateDir, repoRoot: repo });
    const plan = makePlan("demo", [{ id: "a", checks: ["true"] }]);
    const prepared = manager.prepare({ project: "demo", node: plan.nodes[0]!, attempt: 0 });
    store.updateAttempt("demo/a", 0, {
      state: "failed",
      worktree: prepared.path,
      branch: prepared.branch,
      repo,
      baseSha: prepared.baseSha,
      headSha: prepared.headSha,
      startedAt: "2026-12-14T00:00:00.000Z",
      endedAt: "2026-12-14T00:01:00.000Z",
    });
    store.close();

    const host = EmbeddedHost.open({ dbPath, stateDir, repoRoot: repo });
    try {
      const result = await host.call<{ removed: boolean }>("task.cleanup", {
        taskId: "demo/a",
        attempt: 0,
      });
      expect(result.removed).toBe(true);
      expect(existsSync(prepared.path)).toBe(false);
    } finally {
      await host.close();
    }
  });
});
