import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parseAgentReport, type PlanGate } from "../packages/core/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";
import {
  ArtifactStore,
  ReadOnlyViolationError,
  ReadOnlyWorkspace,
  VerificationError,
  auditEvidence,
  readEvidence,
  recordVerification,
  runVerification,
  type CheckSpec,
  type Reviewer,
  type VerificationIdentity,
  type VerifyAttemptOptions,
} from "../packages/verify/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const dirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-gate-"));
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

interface Fixture {
  repo: string;
  store: ArtifactStore;
}

function fixture(): Fixture {
  return {
    repo: initRepo(),
    store: new ArtifactStore(join(temp(), "artifacts")),
  };
}

interface AttemptOptions {
  gate: PlanGate;
  checks: CheckSpec[];
  artifacts?: string[];
  writeScope?: string[];
  verifier?: VerificationIdentity;
  expectedArtifacts?: Record<string, string>;
  reviewer?: Reviewer;
  checkTimeoutMs?: number;
}

function attempt(fix: Fixture, options: AttemptOptions): VerifyAttemptOptions {
  return {
    project: "demo",
    taskId: "demo/a",
    attempt: 0,
    leaseEpoch: 1,
    worktree: fix.repo,
    artifactStore: fix.store,
    evidenceDir: temp(),
    producer: { kind: "agent", id: "worker" },
    now: () => TS,
    gate: options.gate,
    checks: options.checks,
    artifacts: options.artifacts ?? [],
    writeScope: options.writeScope ?? ["."],
    ...(options.verifier === undefined ? {} : { verifier: options.verifier }),
    ...(options.expectedArtifacts === undefined
      ? {}
      : { expectedArtifacts: options.expectedArtifacts }),
    ...(options.reviewer === undefined ? {} : { reviewer: options.reviewer }),
    ...(options.checkTimeoutMs === undefined ? {} : { checkTimeoutMs: options.checkTimeoutMs }),
  };
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(VerificationError);
    return error instanceof VerificationError ? error.code : "unknown";
  }
  throw new Error("expected a VerificationError");
}

function setupVerifying(
  store: EventStore,
  project: string,
  nodeId: string,
  worker: string,
): string {
  const taskId = `${project}/${nodeId}`;
  store.appendEvent({
    type: "task.created",
    project,
    taskId,
    actor: { kind: "daemon", id: "sup" },
    idempotencyKey: `${taskId}:created`,
    payload: { nodeId, specHash: "spec", priority: 0 },
  });
  store.appendEvent({
    type: "task.admitted",
    project,
    taskId,
    actor: { kind: "daemon", id: "sup" },
    idempotencyKey: `${taskId}:admitted`,
    payload: {},
  });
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
    payload: { pid: 1 },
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
        payload: { summary: "done", changedPaths: [], claims: [] },
      }),
    },
  });
  return taskId;
}

function openTestStore(): EventStore {
  return openStore(join(temp(), "events.db"), {
    verifyChain: false,
    verifyProjection: false,
    now: () => TS,
  });
}

describe("verification gates", () => {
  test("empty check list under gate auto is a validation error", async () => {
    const fix = fixture();
    expect(
      await codeOf(async () => runVerification(attempt(fix, { gate: "auto", checks: [] }))),
    ).toBe("empty_checks");
    expect(
      await codeOf(async () =>
        runVerification(attempt(fix, { gate: "auto", checks: [], artifacts: ["a.txt"] })),
      ),
    ).toBe("empty_checks");
  });

  test("green checks plus a matching artifact succeed with an auditable manifest", async () => {
    const fix = fixture();
    writeFileSync(join(fix.repo, "out.txt"), "report");
    const options = attempt(fix, {
      gate: "auto",
      checks: [{ name: "has artifact", command: "test -f out.txt" }],
      artifacts: ["out.txt"],
      writeScope: ["out.txt"],
    });
    const run = await runVerification(options);
    expect(run.status).toBe("succeeded");
    expect(run.failure).toBeNull();
    expect(run.manifest.snapshot.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(run.manifest.snapshot.dirtyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(run.manifest.artifacts[0]!.verified).toBe(true);
    expect(run.manifest.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    const audit = auditEvidence(readEvidence(options.evidenceDir), {
      evidenceDir: options.evidenceDir,
      artifactStore: fix.store,
      worktree: fix.repo,
    });
    expect(audit.ok).toBe(true);
  });

  test("a red check fails the attempt", async () => {
    const fix = fixture();
    const run = await runVerification(
      attempt(fix, { gate: "auto", checks: [{ name: "red", command: "exit 5" }] }),
    );
    expect(run.status).toBe("failed");
    expect(run.failure?.code).toBe("check_failed");
    expect(run.manifest.checks[0]!.exitCode).toBe(5);
  });

  test("a timed-out check fails the attempt and is recorded", async () => {
    const store = openTestStore();
    try {
      setupVerifying(store, "demo", "a", "worker");
      const fix = fixture();
      const run = await runVerification(
        attempt(fix, {
          gate: "auto",
          checks: [{ name: "hang", command: "trap '' TERM; sleep 30" }],
          checkTimeoutMs: 250,
        }),
      );
      expect(run.status).toBe("failed");
      expect(run.failure?.code).toBe("check_timeout");
      expect(run.manifest.checks[0]?.timedOut).toBe(true);
      recordVerification(
        store,
        { project: "demo", taskId: "demo/a", attempt: 0, leaseEpoch: 1 },
        run,
      );
      const projection = store.getProjection("demo/a")!;
      expect(projection.state).toBe("failed");
      expect(projection.failure?.code).toBe("check_timeout");
    } finally {
      store.close();
    }
  });

  test("a missing artifact fails the attempt", async () => {
    const fix = fixture();
    const run = await runVerification(
      attempt(fix, {
        gate: "auto",
        checks: [{ name: "ok", command: "true" }],
        artifacts: ["missing.txt"],
      }),
    );
    expect(run.status).toBe("failed");
    expect(run.failure?.code).toBe("artifact_missing");
    expect(run.manifest.artifacts[0]!.verified).toBe(false);
  });

  test("an artifact hash mismatch fails the attempt", async () => {
    const fix = fixture();
    writeFileSync(join(fix.repo, "out.txt"), "report");
    const run = await runVerification(
      attempt(fix, {
        gate: "auto",
        checks: [{ name: "ok", command: "true" }],
        artifacts: ["out.txt"],
        expectedArtifacts: { "out.txt": "0".repeat(64) },
      }),
    );
    expect(run.status).toBe("failed");
    expect(run.failure?.code).toBe("artifact_hash_mismatch");
  });

  test("files written by checks count toward the write scope", async () => {
    const fix = fixture();
    const run = await runVerification(
      attempt(fix, {
        gate: "auto",
        checks: [{ name: "writes", command: "printf x > sneaked.txt" }],
        writeScope: ["a.txt"],
      }),
    );
    expect(run.status).toBe("failed");
    expect(run.failure?.code).toBe("scope_violation");
    expect(run.manifest.scope.violations).toContain("sneaked.txt");
  });

  test("a write-scope violation fails the attempt", async () => {
    const fix = fixture();
    writeFileSync(join(fix.repo, "a.txt"), "changed\n");
    const run = await runVerification(
      attempt(fix, {
        gate: "auto",
        checks: [{ name: "ok", command: "true" }],
        writeScope: ["other.txt"],
      }),
    );
    expect(run.status).toBe("failed");
    expect(run.failure?.code).toBe("scope_violation");
    expect(run.manifest.scope.violations).toContain("a.txt");
  });

  test("the verifier cannot be the implementer", async () => {
    const fix = fixture();
    expect(
      await codeOf(async () =>
        runVerification(
          attempt(fix, {
            gate: "reviewer",
            checks: [{ name: "ok", command: "true" }],
            verifier: { kind: "agent", id: "worker" },
          }),
        ),
      ),
    ).toBe("self_verification");
  });

  test("the verifier workspace is read-only", () => {
    const fix = fixture();
    const workspace = new ReadOnlyWorkspace(fix.repo);
    expect(workspace.read("a.txt")).toBe("one\n");
    expect(() => workspace.write("a.txt", "changed")).toThrow(ReadOnlyViolationError);
    expect(() => workspace.remove("a.txt")).toThrow(ReadOnlyViolationError);
  });

  test("a reviewer gate produces a real verdict", async () => {
    const fix = fixture();
    const approved = await runVerification(
      attempt(fix, {
        gate: "reviewer",
        checks: [{ name: "ok", command: "true" }],
        verifier: { kind: "agent", id: "reviewer" },
      }),
    );
    expect(approved.status).toBe("succeeded");
    expect(approved.manifest.verdict?.decision).toBe("approve");
    expect(approved.manifest.verifier?.id).toBe("reviewer");

    const rejected = await runVerification(
      attempt(fix, {
        gate: "reviewer",
        checks: [{ name: "ok", command: "true" }],
        verifier: { kind: "agent", id: "reviewer" },
        reviewer: () => ({
          decision: "reject",
          reasons: ["not convinced"],
          findings: [],
          reviewer: { kind: "agent", id: "reviewer" },
        }),
      }),
    );
    expect(rejected.status).toBe("failed");
    expect(rejected.failure?.code).toBe("verifier_rejected");

    expect(
      await codeOf(async () =>
        runVerification(
          attempt(fix, {
            gate: "reviewer",
            checks: [{ name: "ok", command: "true" }],
            verifier: { kind: "agent", id: "reviewer" },
            reviewer: () => ({
              decision: "approve",
              reasons: [],
              findings: [],
              reviewer: { kind: "agent", id: "impostor" },
            }),
          }),
        ),
      ),
    ).toBe("invalid_verifier");

    expect(
      await codeOf(async () =>
        runVerification(
          attempt(fix, {
            gate: "reviewer",
            checks: [{ name: "ok", command: "true" }],
            verifier: { kind: "agent", id: "reviewer" },
            reviewer: () => {
              writeFileSync(join(fix.repo, "cheat.txt"), "changed");
              return {
                decision: "approve",
                reasons: [],
                findings: [],
                reviewer: { kind: "agent", id: "reviewer" },
              };
            },
          }),
        ),
      ),
    ).toBe("verifier_read_only");
  });

  test("recording a green verification moves the task to succeeded", async () => {
    const store = openTestStore();
    try {
      setupVerifying(store, "demo", "a", "worker");
      const fix = fixture();
      const run = await runVerification(
        attempt(fix, { gate: "auto", checks: [{ name: "ok", command: "true" }] }),
      );
      expect(store.getProjection("demo/a")?.state).toBe("verifying");
      recordVerification(
        store,
        { project: "demo", taskId: "demo/a", attempt: 0, leaseEpoch: 1 },
        run,
      );
      const projection = store.getProjection("demo/a")!;
      expect(projection.state).toBe("succeeded");
      expect(projection.evidence?.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(projection.evidence?.manifestHash).toMatch(/^[0-9a-f]{64}$/);
      expect(projection.evidence?.checks[0]?.timedOut).toBe(false);
      expect(store.verifyChain().ok).toBe(true);
    } finally {
      store.close();
    }
  });

  test("recording a red verification fails the task", async () => {
    const store = openTestStore();
    try {
      setupVerifying(store, "demo", "a", "worker");
      const fix = fixture();
      const run = await runVerification(
        attempt(fix, { gate: "auto", checks: [{ name: "red", command: "exit 3" }] }),
      );
      expect(run.status).toBe("failed");
      recordVerification(
        store,
        { project: "demo", taskId: "demo/a", attempt: 0, leaseEpoch: 1 },
        run,
      );
      const projection = store.getProjection("demo/a")!;
      expect(projection.state).toBe("failed");
      expect(projection.failure?.code).toBe("check_failed");
    } finally {
      store.close();
    }
  });

  test("recording an approved reviewer verdict records the non-worker approval", async () => {
    const store = openTestStore();
    try {
      setupVerifying(store, "demo", "a", "worker");
      const fix = fixture();
      const run = await runVerification(
        attempt(fix, {
          gate: "reviewer",
          checks: [{ name: "ok", command: "true" }],
          verifier: { kind: "agent", id: "reviewer" },
        }),
      );
      recordVerification(
        store,
        { project: "demo", taskId: "demo/a", attempt: 0, leaseEpoch: 1 },
        run,
      );
      const projection = store.getProjection("demo/a")!;
      expect(projection.state).toBe("succeeded");
      expect(projection.approval?.action).toBe("complete");
      expect(projection.approval?.actor.id).toBe("reviewer");
    } finally {
      store.close();
    }
  });
});
