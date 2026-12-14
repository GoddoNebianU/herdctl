import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  ArtifactStore,
  auditEvidence,
  manifestPath,
  readEvidence,
  runVerification,
  sealManifest,
  snapshotAttempt,
  type VerificationManifest,
} from "../packages/verify/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const dirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-evidence-"));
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

describe("attempt evidence", () => {
  test("records head SHA, dirty hash, changed paths and env hash", async () => {
    const repo = initRepo();
    const first = await snapshotAttempt(repo);
    expect(first.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(first.dirtyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.changedPaths).toEqual([]);

    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(join(repo, "b.txt"), "new\n");
    const second = await snapshotAttempt(repo);
    expect(second.headSha).toBe(first.headSha);
    expect(second.dirtyHash).not.toBe(first.dirtyHash);
    expect(second.changedPaths).toContain("a.txt");
    expect(second.changedPaths).toContain("b.txt");
  });

  test("manifest and logs are tamper-evident", async () => {
    const repo = initRepo();
    const evidence = temp();
    const store = new ArtifactStore(join(temp(), "artifacts"));
    const run = await runVerification({
      project: "demo",
      taskId: "demo/a",
      attempt: 0,
      leaseEpoch: 1,
      worktree: repo,
      writeScope: ["."],
      gate: "auto",
      checks: [{ name: "log", command: "printf hello" }],
      artifacts: [],
      evidenceDir: evidence,
      artifactStore: store,
      producer: { kind: "agent", id: "worker" },
      now: () => TS,
    });
    expect(run.status).toBe("succeeded");
    expect(run.manifest.snapshot.envHash).toMatch(/^[0-9a-f]{64}$/);

    const clean = auditEvidence(readEvidence(evidence), {
      evidenceDir: evidence,
      artifactStore: store,
      worktree: repo,
    });
    expect(clean.ok).toBe(true);

    appendFileSync(join(evidence, run.manifest.checks[0]!.stdoutPath), "tampered");
    const logAudit = auditEvidence(readEvidence(evidence), {
      evidenceDir: evidence,
      artifactStore: store,
      worktree: repo,
    });
    expect(logAudit.ok).toBe(false);
    expect(logAudit.issues.some((issue) => issue.code === "log_tampered")).toBe(true);
  });

  test("editing the manifest without resealing is detected", async () => {
    const repo = initRepo();
    const evidence = temp();
    const store = new ArtifactStore(join(temp(), "artifacts"));
    const run = await runVerification({
      project: "demo",
      taskId: "demo/a",
      attempt: 0,
      leaseEpoch: 1,
      worktree: repo,
      writeScope: ["."],
      gate: "auto",
      checks: [{ name: "ok", command: "true" }],
      artifacts: [],
      evidenceDir: evidence,
      artifactStore: store,
      producer: { kind: "agent", id: "worker" },
      now: () => TS,
    });
    expect(run.status).toBe("succeeded");
    const path = manifestPath(evidence);
    const manifest = JSON.parse(readFileSync(path, "utf8")) as VerificationManifest;
    manifest.checks[0]!.exitCode = 1;
    writeFileSync(path, JSON.stringify(manifest));
    const audit = auditEvidence(readEvidence(evidence), {
      evidenceDir: evidence,
      artifactStore: store,
      worktree: repo,
    });
    expect(audit.ok).toBe(false);
    expect(audit.issues.some((issue) => issue.code === "manifest_tampered")).toBe(true);

    const resealed = sealManifest({
      ...manifest,
      manifestHash: "",
      startedAt: "2026-12-14T11:00:00.000Z",
    });
    const anchored = auditEvidence(resealed, {
      evidenceDir: evidence,
      artifactStore: store,
      worktree: repo,
      expectedManifestHash: run.manifest.manifestHash,
    });
    expect(anchored.ok).toBe(false);
    expect(anchored.issues.some((issue) => issue.code === "manifest_mismatch")).toBe(true);
  });

  test("env hash changes when the allowlisted environment changes", async () => {
    const repo = initRepo();
    const store = new ArtifactStore(join(temp(), "artifacts"));
    const base = {
      project: "demo",
      taskId: "demo/a",
      attempt: 0,
      leaseEpoch: 1,
      worktree: repo,
      writeScope: ["."],
      gate: "auto" as const,
      checks: [{ name: "ok", command: "true" }],
      artifacts: [],
      artifactStore: store,
      producer: { kind: "agent" as const, id: "worker" },
      now: () => TS,
    };
    const first = await runVerification({
      ...base,
      evidenceDir: temp(),
      env: { HERDCTL_TEST_ENV: "one" },
    });
    const second = await runVerification({
      ...base,
      evidenceDir: temp(),
      env: { HERDCTL_TEST_ENV: "two" },
    });
    expect(first.manifest.snapshot.envHash).not.toBe(second.manifest.snapshot.envHash);
  });
});
