import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IntegrationScope } from "../packages/integration/src/index";
import {
  DENY_ALL_APPROVALS,
  IntegrationManager,
  defaultGitRunner,
  type ApprovalHook,
  type GitRunner,
} from "../packages/integration/src/index";
import {
  checkStoreInvariants,
  openStore,
  type EventStore,
} from "../packages/store/src/index";
import { initGitRepo, tempDir } from "./support/scheduler-fixture";

const dirs: string[] = [];
const stores: EventStore[] = [];
const actor = { kind: "daemon" as const, id: "integration-test" };

function temp(prefix: string): string {
  const dir = tempDir(prefix);
  dirs.push(dir);
  return dir;
}

function storeAt(dir: string): EventStore {
  const store = openStore(join(dir, "events.db"));
  stores.push(store);
  return store;
}

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

function commitFiles(
  repo: string,
  branch: string,
  base: string,
  files: Record<string, string>,
  message: string,
): string {
  git(repo, ["checkout", "-B", branch, base]);
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(repo, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function fileAt(repo: string, ref: string, path: string): string | null {
  const result = Bun.spawnSync(["git", "show", `${ref}:${path}`], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  return result.exitCode === 0 ? result.stdout.toString() : null;
}

interface Fixture {
  repo: string;
  stateDir: string;
  store: EventStore;
  seed: string;
  targetSha: string;
}

/**
 * `herd/target` moves shared.txt once; candidates are cut from the seed so a
 * candidate that edits shared.txt conflicts and one that adds a file does not.
 */
function fixture(): Fixture {
  const repo = temp("herdctl-integration-repo-");
  initGitRepo(repo);
  writeFileSync(join(repo, "shared.txt"), "base\n");
  git(repo, ["add", "shared.txt"]);
  git(repo, ["commit", "-m", "seed shared"]);
  const seed = git(repo, ["rev-parse", "HEAD"]);
  const targetSha = commitFiles(
    repo,
    "herd/target",
    seed,
    { "shared.txt": "target\n" },
    "target change",
  );
  git(repo, ["checkout", "main"]);
  const stateDir = temp("herdctl-integration-state-");
  return {
    repo,
    stateDir,
    store: storeAt(stateDir),
    seed,
    targetSha,
  };
}

const allowAll: ApprovalHook = { id: "test-allow", authorize: () => true };

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("merge queue", () => {
  test("clean merge builds a candidate, runs checks and records events", async () => {
    const f = fixture();
    const candidate = commitFiles(
      f.repo,
      "cand-clean",
      f.seed,
      { "clean.txt": "clean\n" },
      "clean work",
    );
    git(f.repo, ["checkout", "main"]);
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
    });

    const item = await manager.enqueue({
      project: "demo",
      target: "herd/target",
      itemId: "clean-1",
      candidate: "cand-clean",
      tasks: ["demo/clean"],
      checks: [{ name: "clean", command: "test -f clean.txt" }],
    });
    expect(item.attempt).toBe(1);
    const integrated = await manager.integrate("clean-1");

    expect(integrated.status).toBe("integrated");
    expect(integrated.candidate.sha).toBe(candidate);
    expect(integrated.prepared?.candidateCommit).toMatch(/^[0-9a-f]{40,64}$/);
    expect(integrated.checkResult?.passed).toBe(true);
    expect(integrated.checkResult?.checks).toHaveLength(1);
    expect(integrated.checkResult?.checks[0]?.exitCode).toBe(0);
    expect(integrated.integrated?.previousTargetSha).toBe(f.targetSha);
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(
      integrated.integrated?.integratedSha ?? "",
    );
    expect(fileAt(f.repo, "herd/target", "clean.txt")).toBe("clean\n");
    expect(git(f.repo, ["rev-list", "--parents", "-n", "1", "herd/target"]).split(" ")).toHaveLength(3);

    const events = f.store.readIntegrationEvents({ project: "demo" });
    const types = events.map((entry) => entry.event.type);
    expect(types).toContain("integration.queued");
    expect(types).toContain("integration.prepared");
    expect(types).toContain("integration.checks");
    expect(types).toContain("integration.integrated");
    expect(f.store.eventTypeCounts().some((row) => row.type === "integration.integrated")).toBe(true);
    expect(checkStoreInvariants(f.store).ok).toBe(true);

    const restarted = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
    });
    expect(restarted.get("clean-1")?.status).toBe("integrated");
  });

  test("a completed attempt worktree can be queued and must be committed", async () => {
    const f = fixture();
    const worktree = join(temp("herdctl-attempt-wt-"), "wt");
    git(f.repo, ["worktree", "add", "-b", "attempt-3", worktree, f.seed]);
    writeFileSync(join(worktree, "attempt.txt"), "attempt\n");
    git(worktree, ["add", "attempt.txt"]);
    git(worktree, ["commit", "-m", "attempt work"]);
    const sha = git(worktree, ["rev-parse", "HEAD"]);
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
    });
    const item = await manager.enqueue({
      project: "demo",
      target: "herd/target",
      itemId: "worktree-1",
      candidate: { worktree, attempt: 3, tasks: ["demo/attempt"] },
      checks: [{ name: "noop", command: "true" }],
    });
    expect(item.candidate.sha).toBe(sha);
    expect(item.candidate.attempt).toBe(3);
    expect(item.candidate.tasks).toEqual(["demo/attempt"]);
    const integrated = await manager.integrate("worktree-1");
    expect(integrated.status).toBe("integrated");
    expect(fileAt(f.repo, "herd/target", "attempt.txt")).toBe("attempt\n");

    writeFileSync(join(worktree, "dirty.txt"), "not committed\n");
    await expect(
      manager.enqueue({
        project: "demo",
        target: "herd/target",
        itemId: "worktree-dirty",
        candidate: { worktree },
        checks: [{ name: "noop", command: "true" }],
      }),
    ).rejects.toMatchObject({ code: "candidate_dirty" });
  });

  test("conflict records exact files and hunks, blocks and never moves the target", async () => {
    const f = fixture();
    commitFiles(
      f.repo,
      "cand-conflict",
      f.seed,
      { "shared.txt": "candidate\n" },
      "conflicting work",
    );
    git(f.repo, ["checkout", "main"]);
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
    });
    await manager.enqueue({
      project: "demo",
      target: "herd/target",
      itemId: "conflict-1",
      candidate: "cand-conflict",
      tasks: ["demo/conflict"],
      checks: [{ name: "noop", command: "true" }],
    });

    const blocked = await manager.integrate("conflict-1");
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockReason).toBe("merge_conflict");
    expect(blocked.conflict?.files.map((file) => file.path)).toEqual(["shared.txt"]);
    const manifest = blocked.conflict?.files[0];
    expect(manifest?.stages).toEqual(["base", "ours", "theirs"]);
    expect(manifest?.hunks.length).toBeGreaterThan(0);
    expect(manifest?.hunks[0]?.startLine).toBeGreaterThan(0);
    expect(manifest?.hunks[0]?.endLine).toBeGreaterThan(manifest?.hunks[0]?.startLine ?? 0);
    expect(blocked.integrated).toBeNull();
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    const conflictEvent = f.store
      .readIntegrationEvents({ project: "demo", itemId: "conflict-1" })
      .find((entry) => entry.event.type === "integration.conflict");
    expect(conflictEvent?.event.type).toBe("integration.conflict");
    if (conflictEvent?.event.type === "integration.conflict") {
      expect(conflictEvent.event.payload.files[0]?.path).toBe("shared.txt");
      expect(conflictEvent.event.payload.tasks).toEqual(["demo/conflict"]);
    }

    await expect(manager.integrate("conflict-1")).rejects.toMatchObject({
      code: "conflict_unresolved",
    });
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    // Resolution is a new candidate and a fresh check run, never auto-merge.
    const resolvedSha = commitFiles(
      f.repo,
      "cand-resolved",
      f.targetSha,
      { "resolved.txt": "resolved\n" },
      "resolved work",
    );
    git(f.repo, ["checkout", "main"]);
    const queued = await manager.resolve("conflict-1", {
      candidate: "cand-resolved",
      reason: "human resolved the conflict on a new branch",
    });
    expect(queued.status).toBe("queued");
    expect(queued.attempt).toBe(2);
    expect(queued.conflict).toBeNull();

    const integrated = await manager.integrate("conflict-1");
    expect(integrated.status).toBe("integrated");
    expect(integrated.candidate.sha).toBe(resolvedSha);
    expect(integrated.checkResult?.passed).toBe(true);
    expect(integrated.checkResult?.checks).toHaveLength(1);
    expect(fileAt(f.repo, "herd/target", "resolved.txt")).toBe("resolved\n");
    expect(fileAt(f.repo, "herd/target", "shared.txt")).toBe("target\n");

    const prepared = f.store
      .readIntegrationEvents({ project: "demo", itemId: "conflict-1" })
      .filter((entry) => entry.event.type === "integration.prepared");
    expect(prepared).toHaveLength(1);
  });

  test("no declared checks fail closed, and a target check list can retry it", async () => {
    const f = fixture();
    commitFiles(f.repo, "cand-unchecked", f.seed, { "unchecked.txt": "x\n" }, "unchecked work");
    git(f.repo, ["checkout", "main"]);
    const bare = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
    });
    await bare.enqueue({
      project: "demo",
      target: "herd/target",
      itemId: "unchecked",
      candidate: "cand-unchecked",
    });
    const blocked = await bare.integrate("unchecked");
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockReason).toBe("no_checks_declared");
    expect(blocked.prepared).toBeNull();
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    const withChecks = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
      checks: [{ name: "target", command: "test -f unchecked.txt" }],
    });
    const integrated = await withChecks.integrate("unchecked");
    expect(integrated.status).toBe("integrated");
    expect(integrated.attempt).toBe(2);
    expect(integrated.checkResult?.passed).toBe(true);
    expect(fileAt(f.repo, "herd/target", "unchecked.txt")).toBe("x\n");
  });

  test("a red post-merge check blocks integration and keeps evidence", async () => {
    const f = fixture();
    commitFiles(
      f.repo,
      "cand-red",
      f.seed,
      { "red.txt": "red\n" },
      "red work",
    );
    git(f.repo, ["checkout", "main"]);
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
    });
    await manager.enqueue({
      project: "demo",
      target: "herd/target",
      itemId: "red-1",
      candidate: "cand-red",
      checks: [{ name: "must-fail", command: "test -f definitely-missing" }],
    });

    const blocked = await manager.integrate("red-1");
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockReason).toBe("post_merge_checks_failed");
    expect(blocked.checkResult?.passed).toBe(false);
    expect(blocked.checkResult?.checks[0]?.exitCode).not.toBe(0);
    expect(blocked.integrated).toBeNull();
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    const evidenceDir = blocked.checkResult?.evidenceDir ?? "";
    expect(existsSync(evidenceDir)).toBe(true);
    expect(existsSync(blocked.prepared?.worktree ?? "")).toBe(true);
    const checksEvent = f.store
      .readIntegrationEvents({ project: "demo", itemId: "red-1" })
      .find((entry) => entry.event.type === "integration.checks");
    if (checksEvent?.event.type !== "integration.checks") throw new Error("checks event missing");
    expect(checksEvent.event.payload.passed).toBe(false);
    expect(checksEvent.event.payload.evidenceDir).toBe(evidenceDir);
  });

  test("two candidates for one target never interleave", async () => {
    const repo = temp("herdctl-integration-serial-");
    const seed = initGitRepo(repo);
    git(repo, ["branch", "herd/serial", seed]);
    const aSha = commitFiles(repo, "cand-a", seed, { "a.txt": "a\n" }, "work a");
    const bSha = commitFiles(repo, "cand-b", seed, { "b.txt": "b\n" }, "work b");
    git(repo, ["checkout", "main"]);
    const stateDir = temp("herdctl-integration-serial-state-");
    const store = storeAt(stateDir);
    const scopes: IntegrationScope[] = [];
    const hook: ApprovalHook = {
      id: "serial",
      authorize: (_action, scope) => {
        scopes.push({ ...scope });
        return true;
      },
    };
    const manager = new IntegrationManager({
      store,
      stateDir,
      repoRoot: repo,
      actor,
      approval: hook,
    });
    await manager.enqueue({
      project: "serial",
      target: "herd/serial",
      itemId: "a",
      candidate: "cand-a",
      checks: [{ name: "noop", command: "true" }],
    });
    await manager.enqueue({
      project: "serial",
      target: "herd/serial",
      itemId: "b",
      candidate: "cand-b",
      checks: [{ name: "noop", command: "true" }],
    });

    const [first, second] = await Promise.all([
      manager.integrate("a"),
      manager.integrate("b"),
    ]);
    expect(first.status).toBe("integrated");
    expect(second.status).toBe("integrated");
    expect(first.candidate.sha).toBe(aSha);
    expect(second.candidate.sha).toBe(bSha);
    expect(first.integrated?.previousTargetSha).toBe(seed);
    expect(second.integrated?.previousTargetSha).toBe(first.integrated?.integratedSha);
    expect(scopes[0]?.expectedTargetSha).toBe(seed);
    expect(scopes[1]?.expectedTargetSha).toBe(first.integrated?.integratedSha);
    expect(scopes[0]?.expectedTargetSha).not.toBe(scopes[1]?.expectedTargetSha);
    expect(fileAt(repo, "herd/serial", "a.txt")).toBe("a\n");
    expect(fileAt(repo, "herd/serial", "b.txt")).toBe("b\n");
  });

  test("revert creates a new commit, records the reason and never forces", async () => {
    const f = fixture();
    commitFiles(f.repo, "cand-revert", f.seed, { "revert-me.txt": "x\n" }, "revert work");
    git(f.repo, ["checkout", "main"]);
    const calls: string[][] = [];
    const loggingGit: GitRunner = (args, cwd) => {
      calls.push([...args]);
      return defaultGitRunner(args, cwd);
    };
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
      git: loggingGit,
    });
    await manager.enqueue({
      project: "demo",
      target: "herd/target",
      itemId: "revert-1",
      candidate: "cand-revert",
      checks: [{ name: "noop", command: "true" }],
    });
    const integrated = await manager.integrate("revert-1");
    expect(integrated.status).toBe("integrated");
    const integratedSha = integrated.integrated?.integratedSha ?? "";
    expect(fileAt(f.repo, "herd/target", "revert-me.txt")).toBe("x\n");

    const reverted = await manager.revert("revert-1", {
      reason: "regression found in review",
      approval: allowAll,
    });
    expect(reverted.status).toBe("reverted");
    expect(reverted.reverted?.revertedSha).toBe(integratedSha);
    expect(reverted.reverted?.reason).toBe("regression found in review");
    const newSha = reverted.reverted?.newTargetSha ?? "";
    expect(newSha).not.toBe(integratedSha);
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(newSha);
    expect(fileAt(f.repo, "herd/target", "revert-me.txt")).toBeNull();
    expect(git(f.repo, ["rev-parse", `${newSha}^`])).toBe(integratedSha);
    expect(git(f.repo, ["log", "-1", "--format=%s", newSha])).toContain("Revert");

    const audit = f.store
      .readIntegrationEvents({ project: "demo", itemId: "revert-1" })
      .find((entry) => entry.event.type === "integration.reverted");
    if (audit?.event.type !== "integration.reverted") throw new Error("revert event missing");
    expect(audit.event.payload.reason).toBe("regression found in review");
    expect(audit.event.payload.newTargetSha).toBe(newSha);

    expect(calls.some((args) => args[0] === "push")).toBe(false);
    for (const args of calls) {
      expect(args).not.toContain("--force");
      expect(args).not.toContain("-f");
      expect(args).not.toContain("--force-with-lease");
    }
  });

  test("approval hook denies by default, allows explicitly and refuses bad scope", async () => {
    const f = fixture();
    commitFiles(f.repo, "cand-approval", f.seed, { "approval.txt": "x\n" }, "approval work");
    git(f.repo, ["branch", "herd/other", f.seed]);
    commitFiles(f.repo, "cand-other", f.seed, { "other.txt": "y\n" }, "other work");
    git(f.repo, ["branch", "herd/stale", f.seed]);
    git(f.repo, ["checkout", "main"]);
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
    });
    await manager.enqueue({
      project: "approval",
      target: "herd/target",
      itemId: "denied",
      candidate: "cand-approval",
      checks: [{ name: "noop", command: "true" }],
    });
    const denied = await manager.integrate("denied");
    expect(denied.status).toBe("blocked");
    expect(denied.blockReason).toBe("approval_denied");
    expect(denied.integrated).toBeNull();
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    const allowed = await manager.integrate("denied", { approval: allowAll });
    expect(allowed.status).toBe("integrated");
    expect(allowed.attempt).toBe(2);
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(
      allowed.integrated?.integratedSha ?? "",
    );

    const wrongTarget: ApprovalHook = {
      id: "wrong-scope",
      authorize: (_action, scope) => scope.target === "herd/target",
    };
    await manager.enqueue({
      project: "approval",
      target: "herd/other",
      itemId: "wrong",
      candidate: "cand-other",
      checks: [{ name: "noop", command: "true" }],
    });
    const refused = await manager.integrate("wrong", { approval: wrongTarget });
    expect(refused.status).toBe("blocked");
    expect(refused.blockReason).toBe("approval_denied");
    expect(git(f.repo, ["rev-parse", "herd/other"])).toBe(f.seed);

    const staleHook: ApprovalHook = {
      id: "moves-target",
      authorize: async (_action, scope) => {
        // Simulate another writer moving the target between the check and CAS.
        git(f.repo, [
          "update-ref",
          `refs/heads/${scope.target}`,
          scope.candidateSha,
          scope.expectedTargetSha,
        ]);
        return true;
      },
    };
    await manager.enqueue({
      project: "approval",
      target: "herd/stale",
      itemId: "stale",
      candidate: "cand-approval",
      checks: [{ name: "noop", command: "true" }],
    });
    const stale = await manager.integrate("stale", { approval: staleHook });
    expect(stale.status).toBe("blocked");
    expect(stale.blockReason).toBe("stale_scope");
    expect(stale.integrated).toBeNull();
  });

  test("push needs its own approval, never force-pushes and verifies the remote SHA", async () => {
    const repo = temp("herdctl-integration-push-");
    const seed = initGitRepo(repo);
    git(repo, ["branch", "herd/push", seed]);
    commitFiles(repo, "cand-push", seed, { "push.txt": "p\n" }, "push work");
    git(repo, ["checkout", "main"]);
    const remote = temp("herdctl-integration-remote-");
    git(remote, ["init", "--bare", "-b", "main"]);
    const stateDir = temp("herdctl-integration-push-state-");
    const store = storeAt(stateDir);
    const calls: string[][] = [];
    const loggingGit: GitRunner = (args, cwd) => {
      calls.push([...args]);
      return defaultGitRunner(args, cwd);
    };
    const manager = new IntegrationManager({
      store,
      stateDir,
      repoRoot: repo,
      actor,
      approval: allowAll,
      git: loggingGit,
    });
    await manager.enqueue({
      project: "push",
      target: "herd/push",
      itemId: "p1",
      candidate: "cand-push",
      checks: [{ name: "noop", command: "true" }],
    });
    const integrated = await manager.integrate("p1");
    expect(integrated.status).toBe("integrated");
    const sha = integrated.integrated?.integratedSha ?? "";

    await expect(
      manager.push("p1", { remote, approval: DENY_ALL_APPROVALS }),
    ).rejects.toMatchObject({ code: "approval_denied" });
    const before = Bun.spawnSync(["git", "rev-parse", "--verify", "refs/heads/herd/push"], {
      cwd: remote,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(before.exitCode).not.toBe(0);

    const pushed = await manager.push("p1", { remote, reason: "ship it", approval: allowAll });
    expect(pushed.pushed?.sha).toBe(sha);
    expect(pushed.pushed?.remote).toBe(remote);
    expect(git(remote, ["rev-parse", "refs/heads/herd/push"])).toBe(sha);
    const pushedEvents = store
      .readIntegrationEvents({ project: "push", itemId: "p1" })
      .filter((entry) => entry.event.type === "integration.pushed");
    expect(pushedEvents).toHaveLength(1);
    const pushCall = calls.find((args) => args[0] === "push");
    expect(pushCall).toBeDefined();
    expect(pushCall).not.toContain("--force");
    expect(pushCall).not.toContain("-f");
  });

  test("a checked-out target worktree is synced, while a dirty target blocks", async () => {
    const f = fixture();
    commitFiles(f.repo, "cand-main", f.seed, { "main.txt": "m\n" }, "main work");
    commitFiles(f.repo, "cand-dirty", f.seed, { "dirty-cand.txt": "d\n" }, "dirty candidate");
    git(f.repo, ["checkout", "main"]);
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
    });

    await manager.enqueue({
      project: "sync",
      target: "main",
      itemId: "main-1",
      candidate: "cand-main",
      checks: [{ name: "has", command: "test -f main.txt" }],
    });
    const integrated = await manager.integrate("main-1");
    expect(integrated.status).toBe("integrated");
    expect(git(f.repo, ["rev-parse", "main"])).toBe(integrated.integrated?.integratedSha ?? "");
    expect(fileAt(f.repo, "main", "main.txt")).toBe("m\n");
    expect(readFileSync(join(f.repo, "main.txt"), "utf8")).toBe("m\n");
    expect(git(f.repo, ["status", "--porcelain=v1"])).toBe("");

    await manager.enqueue({
      project: "sync",
      target: "main",
      itemId: "main-dirty",
      candidate: "cand-dirty",
      checks: [{ name: "noop", command: "true" }],
    });
    const mainSha = git(f.repo, ["rev-parse", "main"]);
    writeFileSync(join(f.repo, "shared.txt"), "local dirty\n");
    const blocked = await manager.integrate("main-dirty");
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockReason).toBe("target_checked_out_dirty");
    expect(git(f.repo, ["rev-parse", "main"])).toBe(mainSha);
    expect(readFileSync(join(f.repo, "shared.txt"), "utf8")).toBe("local dirty\n");
  });

  test("smoke: two real branches, clean integrates, conflicting blocks, revert restores", async () => {
    const f = fixture();
    commitFiles(f.repo, "smoke-clean", f.seed, { "smoke.txt": "ok\n" }, "smoke clean");
    commitFiles(f.repo, "smoke-conflict", f.seed, { "shared.txt": "other\n" }, "smoke conflict");
    git(f.repo, ["checkout", "main"]);
    const manager = new IntegrationManager({
      store: f.store,
      stateDir: f.stateDir,
      repoRoot: f.repo,
      actor,
      approval: allowAll,
    });
    await manager.enqueue({
      project: "smoke",
      target: "herd/target",
      itemId: "clean",
      candidate: "smoke-clean",
      checks: [{ name: "smoke", command: "test -f smoke.txt" }],
    });
    await manager.enqueue({
      project: "smoke",
      target: "herd/target",
      itemId: "conflict",
      candidate: "smoke-conflict",
      checks: [{ name: "noop", command: "true" }],
    });

    const clean = await manager.integrate("clean");
    expect(clean.status).toBe("integrated");
    const conflict = await manager.integrate("conflict");
    expect(conflict.status).toBe("blocked");
    expect(conflict.conflict?.files[0]?.path).toBe("shared.txt");
    const targetAfterClean = clean.integrated?.integratedSha ?? "";
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(targetAfterClean);

    const reverted = await manager.revert("clean", {
      reason: "smoke rollback",
      approval: allowAll,
    });
    expect(reverted.status).toBe("reverted");
    expect(fileAt(f.repo, "herd/target", "smoke.txt")).toBeNull();
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(
      reverted.reverted?.newTargetSha ?? "",
    );
  });
});
