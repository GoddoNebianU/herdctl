import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EmbeddedHost,
  RpcFailure,
  type ApprovalDecideResult,
  type ApprovalView,
  type IntegrationItemView,
} from "../packages/daemon/src/index";
import { initGitRepo, tempDir } from "./support/scheduler-fixture";

const NOW = Date.parse("2026-12-14T00:00:00.000Z");
const SANDBOX = {
  v: 1 as const,
  mode: "none" as const,
  available: false,
  isolation: "none" as const,
  bwrapPath: null,
  userNamespaces: null,
  reasons: ["test host"],
  checkedAt: new Date(NOW).toISOString(),
};

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

function temp(prefix: string): string {
  const dir = tempDir(prefix);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "wp11",
      GIT_AUTHOR_EMAIL: "wp11@example.invalid",
      GIT_COMMITTER_NAME: "wp11",
      GIT_COMMITTER_EMAIL: "wp11@example.invalid",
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
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

interface Fixture {
  repo: string;
  stateDir: string;
  host: EmbeddedHost;
  clock: { value: number };
  seed: string;
  targetSha: string;
}

function fixture(): Fixture {
  const root = temp("herdctl-integration-daemon-");
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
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
  const clock = { value: NOW };
  const host = EmbeddedHost.open({
    dbPath: join(stateDir, "events.db"),
    repoRoot: repo,
    stateDir,
    now: () => new Date(clock.value).toISOString(),
    startedAt: new Date(NOW).toISOString(),
    sandbox: SANDBOX,
  });
  cleanup.push(() => host.close());
  return { repo, stateDir, host, clock, seed, targetSha };
}

const project = "demo";
const checks = [{ run: "true" }];
const human = { kind: "human" as const, id: "checker" };

async function enqueue(f: Fixture, branch: string, itemId?: string): Promise<IntegrationItemView> {
  return f.host.call<IntegrationItemView>("integration.enqueue", {
    project,
    target: "herd/target",
    candidate: branch,
    checks,
    ...(itemId === undefined ? {} : { itemId }),
  });
}

async function prepare(f: Fixture, itemId: string): Promise<IntegrationItemView> {
  return f.host.call<IntegrationItemView>("integration.prepare", { itemId });
}

async function grant(
  f: Fixture,
  offer: NonNullable<IntegrationItemView["approval"]["merge"]>,
  options: { identity?: string; scope?: string[]; ttlSeconds?: number } = {},
): Promise<string> {
  const request = await f.host.call<ApprovalView>("approval.request", {
    taskId: offer.taskId,
    attempt: offer.attempt,
    action: offer.action,
    identity: options.identity ?? "agent",
    scope: options.scope ?? offer.scope,
    ttlSeconds: options.ttlSeconds ?? 900,
    actor: human,
  });
  const decided = await f.host.call<ApprovalDecideResult>("approval.decide", {
    approvalId: request.approvalId,
    decision: "approved",
    actor: human,
  });
  if (decided.token === null) throw new Error("approval returned no token");
  return decided.token;
}

async function rejection(promise: Promise<unknown>): Promise<RpcFailure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RpcFailure) return error;
    throw error;
  }
  throw new Error("expected the RPC to fail");
}

describe("integration daemon surface", () => {
  test("enqueue, prepare, conflict manifest, approval, integrate and revert", async () => {
    const f = fixture();
    const clean = commitFiles(f.repo, "cand-clean", f.seed, { "clean.txt": "clean\n" }, "clean");
    const conflict = commitFiles(
      f.repo,
      "cand-conflict",
      f.seed,
      { "shared.txt": "candidate\n" },
      "conflict",
    );
    git(f.repo, ["checkout", "main"]);
    expect(clean).not.toBe(conflict);

    const cleanItem = await enqueue(f, "cand-clean");
    const conflictItem = await enqueue(f, "cand-conflict");
    expect(cleanItem.status).toBe("queued");
    expect(conflictItem.candidate.sha).toBe(conflict);

    const [preparedClean, preparedConflict] = await Promise.all([
      prepare(f, cleanItem.itemId),
      prepare(f, conflictItem.itemId),
    ]);
    expect(preparedClean.status).toBe("prepared");
    expect(preparedClean.checkResult?.passed).toBe(true);
    expect(preparedConflict.status).toBe("blocked");
    expect(preparedConflict.conflict?.reason).toBe("merge_conflict");
    expect(preparedConflict.conflict?.files.map((file) => file.path)).toEqual(["shared.txt"]);
    expect(preparedConflict.conflict?.files[0]?.stages).toEqual(
      expect.arrayContaining(["ours", "theirs"]),
    );

    const list = await f.host.call<{ items: IntegrationItemView[] }>("integration.list", {
      project,
    });
    expect(list.items).toHaveLength(2);

    const offer = preparedClean.approval.merge;
    expect(offer).not.toBeNull();
    const token = await grant(f, offer!);
    const applied = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: cleanItem.itemId,
      token,
    });
    expect(applied.status).toBe("integrated");
    expect(applied.integrated?.authorizedBy).toBe("policy");
    expect(applied.integrated?.candidateCommit).toBe(preparedClean.prepared?.candidateCommit);
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(
      applied.integrated?.candidateCommit ?? "",
    );

    const revertOffer = applied.approval.revert;
    expect(revertOffer).not.toBeNull();
    const revertToken = await grant(f, revertOffer!);
    const reverted = await f.host.call<IntegrationItemView>("integration.revert", {
      itemId: cleanItem.itemId,
      token: revertToken,
      reason: "drill",
    });
    expect(reverted.status).toBe("reverted");
    expect(reverted.reverted?.reason).toBe("drill");
    const targetNow = git(f.repo, ["rev-parse", "herd/target"]);
    expect(targetNow).toBe(reverted.reverted?.newTargetSha ?? "");
    expect(targetNow).not.toBe(clean);
    expect(git(f.repo, ["log", "-1", "--format=%s", "herd/target"])).toContain("Revert");

    const replay = await f.host.call<{ events: { type: string }[] }>("event.replay", {
      project,
    });
    const types = replay.events.map((event) => event.type);
    expect(types).toEqual(
      expect.arrayContaining([
        "integration.queued",
        "integration.prepared",
        "integration.checks",
        "integration.integrated",
        "integration.reverted",
      ]),
    );
    expect(types).not.toContain("integration.pushed");
    expect(git(f.repo, ["reflog", "-1", "--format=%gs"])).not.toContain("force");

    const doctor = await f.host.call<{ ok: boolean }>("doctor.run");
    expect(doctor.ok).toBe(true);
    const tasks = await f.host.call<unknown[]>("task.list", {});
    expect(tasks).toHaveLength(0);
    const stats = await f.host.call<{ tasks: number; events: number }>("stats.query");
    expect(stats.tasks).toBe(0);
    expect(stats.events).toBeGreaterThan(0);
  });

  test("policy token: require, consume once, reject replay/scope/identity/expiry", async () => {
    const f = fixture();
    commitFiles(f.repo, "cand-token", f.seed, { "token.txt": "x\n" }, "token candidate");
    git(f.repo, ["checkout", "main"]);
    const item = await enqueue(f, "cand-token");
    const prepared = await prepare(f, item.itemId);
    const offer = prepared.approval.merge!;
    expect(offer).not.toBeNull();

    // No grant at all.
    const unknown = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: "not-a-token",
    });
    expect(unknown.blockReason).toBe("approval_unknown");
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    // Wrong scope: the token is issued for a different candidate string.
    const wrongScopeToken = await grant(f, offer, {
      scope: [...offer.scope, "extra:value"],
    });
    const wrongScope = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: wrongScopeToken,
    });
    expect(wrongScope.blockReason).toBe("approval_scope_mismatch");
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    // Wrong identity: bound to alice, used by the default agent.
    const aliceToken = await grant(f, offer, { identity: "alice" });
    const wrongIdentity = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: aliceToken,
    });
    expect(wrongIdentity.blockReason).toBe("approval_identity_mismatch");
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    // Expiry: a one-second grant is dead after the clock advances.
    const shortToken = await grant(f, offer, { ttlSeconds: 1 });
    f.clock.value += 10_000;
    const expired = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: shortToken,
    });
    expect(expired.blockReason).toBe("approval_expired");

    // Replay: consume the token through approval.use, then reuse it.
    const replayToken = await grant(f, offer);
    const useParams = {
      token: replayToken,
      taskId: offer.taskId,
      attempt: offer.attempt,
      action: offer.action,
      identity: "agent",
      scope: offer.scope,
      actor: { kind: "agent" as const, id: "tester" },
    };
    const first = await f.host.call<{ approvalId: string }>("approval.use", useParams);
    expect(first.approvalId).toBeString();
    const replay = await rejection(f.host.call("approval.use", useParams));
    expect(replay.data).toMatchObject({ code: "approval_replayed" });
    const replayed = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: replayToken,
    });
    expect(replayed.blockReason).toBe("approval_replayed");
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);

    // A fresh token still moves the ref exactly once.
    const goodToken = await grant(f, offer);
    const integrated = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: goodToken,
    });
    expect(integrated.status).toBe("integrated");
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(
      integrated.integrated?.integratedSha ?? "",
    );

    const doctor = await f.host.call<{ ok: boolean }>("doctor.run");
    expect(doctor.ok).toBe(true);
  });

  test("serialized candidates lose a stale target with stale_scope and never overwrite", async () => {
    const f = fixture();
    commitFiles(f.repo, "cand-a", f.seed, { "a.txt": "a\n" }, "candidate a");
    commitFiles(f.repo, "cand-b", f.seed, { "b.txt": "b\n" }, "candidate b");
    git(f.repo, ["checkout", "main"]);
    const a = await enqueue(f, "cand-a");
    const b = await enqueue(f, "cand-b");
    const [preparedA, preparedB] = await Promise.all([prepare(f, a.itemId), prepare(f, b.itemId)]);
    expect(preparedA.prepared?.baseSha).toBe(f.targetSha);
    expect(preparedB.prepared?.baseSha).toBe(f.targetSha);

    const tokenA = await grant(f, preparedA.approval.merge!);
    const appliedA = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: a.itemId,
      token: tokenA,
    });
    expect(appliedA.status).toBe("integrated");

    const tokenB = await grant(f, preparedB.approval.merge!);
    const appliedB = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: b.itemId,
      token: tokenB,
    });
    expect(appliedB.status).toBe("blocked");
    expect(appliedB.blockReason).toBe("stale_scope");
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(
      appliedA.integrated?.integratedSha ?? "",
    );
  });

  test("push needs its own token and verifies the remote SHA", async () => {
    const f = fixture();
    const remote = join(temp("herdctl-integration-remote-"), "origin.git");
    git(f.repo, ["init", "--bare", remote]);
    git(f.repo, ["remote", "add", "origin", remote]);
    commitFiles(f.repo, "cand-push", f.seed, { "push.txt": "x\n" }, "push candidate");
    git(f.repo, ["checkout", "main"]);
    const item = await enqueue(f, "cand-push");
    const prepared = await prepare(f, item.itemId);
    const mergeToken = await grant(f, prepared.approval.merge!);
    const applied = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: mergeToken,
    });
    expect(applied.status).toBe("integrated");
    const offer = applied.approval.push!;
    expect(offer).not.toBeNull();
    const pushToken = await grant(f, offer);
    const pushed = await f.host.call<IntegrationItemView>("integration.push", {
      itemId: item.itemId,
      remote: "origin",
      token: pushToken,
    });
    expect(pushed.pushed?.remote).toBe("origin");
    expect(pushed.pushed?.sha).toBe(applied.integrated?.integratedSha);
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(pushed.pushed?.sha ?? "");
    expect(git(remote, ["rev-parse", "herd/target"])).toBe(pushed.pushed?.sha ?? "");
    const events = await f.host.call<{ events: { type: string }[] }>("event.replay", {
      project,
    });
    expect(events.events.map((event) => event.type)).toContain("integration.pushed");
  });

  test("a rejected approval leaves the target unchanged", async () => {
    const f = fixture();
    commitFiles(f.repo, "cand-deny", f.seed, { "deny.txt": "x\n" }, "deny candidate");
    git(f.repo, ["checkout", "main"]);
    const item = await enqueue(f, "cand-deny");
    const prepared = await prepare(f, item.itemId);
    const offer = prepared.approval.merge!;
    const request = await f.host.call<ApprovalView>("approval.request", {
      taskId: offer.taskId,
      attempt: offer.attempt,
      action: offer.action,
      identity: "agent",
      scope: offer.scope,
      actor: human,
    });
    const decided = await f.host.call<ApprovalDecideResult>("approval.decide", {
      approvalId: request.approvalId,
      decision: "rejected",
      actor: human,
    });
    expect(decided.token).toBeNull();
    const applied = await f.host.call<IntegrationItemView>("integration.apply", {
      itemId: item.itemId,
      token: "rejected-token",
    });
    expect(applied.blockReason).toBe("approval_unknown");
    expect(git(f.repo, ["rev-parse", "herd/target"])).toBe(f.targetSha);
  });
});
