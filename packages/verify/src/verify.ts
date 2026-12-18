import { existsSync, mkdirSync } from "node:fs";
import {
  hashJson,
  scopeCoversPath,
  type EventActor,
  type PlanGate,
  type VerificationManifestInput,
} from "../../core/src/index";
import type { EventStore } from "../../store/src/index";
import type { ArtifactStore } from "./artifact";
import { checkEnvironment, runChecks, type CheckIdentity } from "./check";
import { auditEvidence, writeEvidence } from "./evidence";
import { ArtifactError, VerificationError } from "./errors";
import { snapshotAttempt } from "./git";
import {
  assertIndependentVerifier,
  createEvidenceReviewer,
  ReadOnlyWorkspace,
  type Reviewer,
} from "./reviewer";
import type {
  ArtifactEvidence,
  CheckEvidence,
  CheckSpec,
  VerificationFailure,
  VerificationIdentity,
  VerificationManifest,
  VerificationRun,
  VerificationStatus,
  VerifierVerdict,
} from "./types";

export interface VerifyAttemptOptions {
  project: string;
  taskId: string;
  attempt: number;
  leaseEpoch: number;
  /** Attempt worktree; every check runs here. */
  worktree: string;
  writeScope: readonly string[];
  gate: PlanGate;
  checks: readonly CheckSpec[];
  inputs?: VerificationManifest["inputs"];
  /** Required artifact paths, relative to the worktree. */
  artifacts: readonly string[];
  /** Evidence directory for the manifest and bounded logs. */
  evidenceDir: string;
  artifactStore: ArtifactStore;
  /** Observed implementer identity; a verifier may not equal it. */
  producer: VerificationIdentity | null;
  verifier?: VerificationIdentity;
  reviewer?: Reviewer;
  /** A pre-registered hash for a path; a mismatch fails the attempt. */
  expectedArtifacts?: Readonly<Record<string, string>>;
  checkTimeoutMs?: number;
  maxLogBytes?: number;
  graceMs?: number;
  env?: Record<string, string>;
  now?: () => string;
}

function normalizeArtifacts(
  worktree: string,
  paths: readonly string[],
  store: ArtifactStore,
  expected: Readonly<Record<string, string>> | undefined,
): ArtifactEvidence[] {
  return paths.map((path) => {
    try {
      const record = store.register(worktree, path);
      const expectedHash = expected?.[path] ?? expected?.[record.path];
      if (expectedHash !== undefined && expectedHash !== record.sha256) {
        return { ...record, verified: false, reason: "artifact_hash_mismatch" };
      }
      return store.verify(worktree, record);
    } catch (error) {
      if (error instanceof ArtifactError) {
        return {
          path,
          sha256: "",
          bytes: 0,
          mediaType: null,
          verified: false,
          reason: error.code,
        };
      }
      throw error;
    }
  });
}

function failureFor(
  checks: readonly CheckEvidence[],
  artifacts: readonly ArtifactEvidence[],
  violations: readonly string[],
): VerificationFailure | null {
  const timedOut = checks.filter((check) => check.timedOut);
  if (timedOut.length > 0) {
    return {
      code: "check_timeout",
      message: `timed out: ${timedOut.map((check) => check.name ?? check.command).join(", ")}`,
      retryable: true,
    };
  }
  const red = checks.filter((check) => check.exitCode !== 0);
  if (red.length > 0) {
    return {
      code: "check_failed",
      message: red
        .map((check) => `${check.name ?? check.command} exited ${check.exitCode}`)
        .join("; "),
      retryable: true,
    };
  }
  const missing = artifacts.filter((artifact) => artifact.reason === "artifact_missing");
  if (missing.length > 0) {
    return {
      code: "artifact_missing",
      message: `missing artifacts: ${missing.map((artifact) => artifact.path).join(", ")}`,
      retryable: true,
    };
  }
  const escaped = artifacts.filter((artifact) => artifact.reason === "artifact_path_escape");
  if (escaped.length > 0) {
    return {
      code: "artifact_path_invalid",
      message: `artifacts resolve outside the worktree: ${escaped.map((artifact) => artifact.path).join(", ")}`,
      retryable: false,
    };
  }
  const notFiles = artifacts.filter((artifact) => artifact.reason === "artifact_not_file");
  if (notFiles.length > 0) {
    return {
      code: "artifact_path_invalid",
      message: `artifacts are not regular files: ${notFiles.map((artifact) => artifact.path).join(", ")}`,
      retryable: false,
    };
  }
  const mismatched = artifacts.filter((artifact) => artifact.reason === "artifact_hash_mismatch");
  if (mismatched.length > 0) {
    return {
      code: "artifact_hash_mismatch",
      message: `artifact hashes do not match: ${mismatched.map((artifact) => artifact.path).join(", ")}`,
      retryable: true,
    };
  }
  const other = artifacts.filter((artifact) => !artifact.verified);
  if (other.length > 0) {
    return {
      code: "artifact_invalid",
      message: other
        .map((artifact) => `${artifact.path} (${artifact.reason ?? "unverified"})`)
        .join("; "),
      retryable: true,
    };
  }
  if (violations.length > 0) {
    return {
      code: "scope_violation",
      message: `writes outside the declared scope: ${violations.join(", ")}`,
      retryable: true,
    };
  }
  return null;
}

function buildManifest(
  options: VerifyAttemptOptions,
  snapshot: VerificationManifest["snapshot"],
  checks: CheckEvidence[],
  artifacts: ArtifactEvidence[],
  violations: string[],
  status: VerificationStatus,
  verdict: VerifierVerdict | null,
  failure: VerificationFailure | null,
  startedAt: string,
  completedAt: string,
): VerificationManifest {
  return {
    schema: "herd.verification",
    taskId: options.taskId,
    project: options.project,
    attempt: options.attempt,
    leaseEpoch: options.leaseEpoch,
    gate: options.gate,
    producer: options.producer,
    verifier: options.verifier ?? null,
    snapshot,
    ...(options.inputs?.length ? { inputs: options.inputs } : {}),
    checks,
    artifacts,
    scope: { clean: violations.length === 0, violations },
    status,
    verdict,
    failure,
    startedAt,
    completedAt,
    manifestHash: "",
  };
}

/**
 * Verify one settled attempt: snapshot the revision, run every
 * check under a hard timeout, register and verify artifacts, enforce the write
 * scope, audit the evidence, then apply the gate. Returns a verdict; recording
 * events is a separate, explicit step.
 */
export async function runVerification(
  options: VerifyAttemptOptions,
): Promise<VerificationRun> {
  if (options.gate === "auto" && options.checks.length === 0) {
    throw new VerificationError(
      "gate \"auto\" requires at least one check; refusing silent success",
      "empty_checks",
    );
  }
  if (options.gate === "reviewer") {
    if (options.verifier === undefined) {
      throw new VerificationError("gate \"reviewer\" requires a verifier identity", "verifier_required");
    }
    assertIndependentVerifier(options.producer, options.verifier);
  } else if (options.verifier !== undefined) {
    assertIndependentVerifier(options.producer, options.verifier);
  }
  if (!existsSync(options.worktree)) {
    throw new VerificationError(
      `attempt worktree "${options.worktree}" does not exist`,
      "invalid_worktree",
    );
  }
  if (options.gate === "auto" && options.artifacts.length === 0 && options.checks.length === 0) {
    throw new VerificationError(
      "verification requires at least one check or artifact",
      "empty_checks",
    );
  }

  const now = options.now ?? (() => new Date().toISOString());
  const startedAt = now();
  mkdirSync(options.evidenceDir, { recursive: true, mode: 0o700 });
  const identity: CheckIdentity = {
    taskId: options.taskId,
    attempt: options.attempt,
    worktree: options.worktree,
  };
  const envHash = hashJson(
    options.checks.map((check) =>
      checkEnvironment({ ...options.env, ...check.env }, identity),
    ),
  );
  const before = await snapshotAttempt(options.worktree);

  const checks = await runChecks({
    cwd: options.worktree,
    checks: options.checks,
    logDir: options.evidenceDir,
    ...(options.checkTimeoutMs === undefined ? {} : { timeoutMs: options.checkTimeoutMs }),
    ...(options.maxLogBytes === undefined ? {} : { maxLogBytes: options.maxLogBytes }),
    ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
    ...(options.env === undefined ? {} : { env: options.env }),
    now,
    identity,
  });
  const after = await snapshotAttempt(options.worktree);
  const changedPaths = [...new Set([...before.changedPaths, ...after.changedPaths])].sort();
  const snapshot = { ...after, changedPaths, envHash, capturedAt: startedAt };
  const artifacts = normalizeArtifacts(
    options.worktree,
    options.artifacts,
    options.artifactStore,
    options.expectedArtifacts,
  );
  const violations = snapshot.changedPaths.filter(
    (path) => !options.writeScope.some((scope) => scopeCoversPath(scope, path)),
  );
  const failure = failureFor(checks, artifacts, violations);

  const provisional = writeEvidence(
    options.evidenceDir,
    buildManifest(
      options,
      snapshot,
      checks,
      artifacts,
      violations,
      failure === null ? "awaiting_approval" : "failed",
      null,
      failure,
      startedAt,
      now(),
    ),
  );
  const initialAudit = auditEvidence(provisional, {
    evidenceDir: options.evidenceDir,
    artifactStore: options.artifactStore,
    worktree: options.worktree,
  });

  let status: VerificationStatus;
  let verdict: VerifierVerdict | null = null;
  let finalFailure = failure;
  if (!initialAudit.ok) {
    status = "failed";
    finalFailure = {
      code: "evidence_tampered",
      message: initialAudit.issues.map((issue) => issue.message).join("; "),
      retryable: false,
    };
  } else if (failure !== null) {
    status = "failed";
  } else if (options.gate === "auto") {
    status = "succeeded";
  } else if (options.gate === "human_approve") {
    status = "awaiting_approval";
  } else {
    const verifier = options.verifier!;
    const reviewer = options.reviewer ?? createEvidenceReviewer(verifier);
    const reviewBefore = await snapshotAttempt(options.worktree);
    verdict = await reviewer({
      manifest: provisional,
      audit: initialAudit,
      workspace: new ReadOnlyWorkspace(options.worktree),
    });
    const reviewAfter = await snapshotAttempt(options.worktree);
    if (reviewAfter.dirtyHash !== reviewBefore.dirtyHash) {
      throw new VerificationError(
        "the verifier mutated the attempt worktree",
        "verifier_read_only",
      );
    }
    assertIndependentVerifier(options.producer, verdict.reviewer);
    if (verdict.reviewer.kind !== verifier.kind || verdict.reviewer.id !== verifier.id) {
      throw new VerificationError(
        `verdict identity "${verdict.reviewer.kind}:${verdict.reviewer.id}" does not match the declared verifier`,
        "invalid_verifier",
      );
    }
    if (verdict.decision === "reject") {
      status = "failed";
      finalFailure = {
        code: "verifier_rejected",
        message: verdict.reasons.join("; ") || "verifier rejected the attempt",
        retryable: true,
      };
    } else {
      status = "succeeded";
    }
  }

  let sealed = writeEvidence(
    options.evidenceDir,
    buildManifest(
      options,
      snapshot,
      checks,
      artifacts,
      violations,
      status,
      verdict,
      finalFailure,
      startedAt,
      now(),
    ),
  );
  const finalAudit = auditEvidence(sealed, {
    evidenceDir: options.evidenceDir,
    artifactStore: options.artifactStore,
    worktree: options.worktree,
  });
  if (!finalAudit.ok) {
    status = "failed";
    finalFailure = {
      code: "evidence_tampered",
      message: finalAudit.issues.map((issue) => issue.message).join("; "),
      retryable: false,
    };
    sealed = writeEvidence(
      options.evidenceDir,
      buildManifest(
        options,
        snapshot,
        checks,
        artifacts,
        violations,
        status,
        verdict,
        finalFailure,
        startedAt,
        now(),
      ),
    );
  }

  return { status, manifest: sealed, failure: finalFailure };
}

export function toManifestInput(run: VerificationRun): VerificationManifestInput {
  const manifest = run.manifest;
  return {
    gate: manifest.gate,
    checks: manifest.checks.map((check) => ({
      name: check.name,
      command: check.command,
      exitCode: check.exitCode,
      evidenceHash: check.evidenceHash,
      timedOut: check.timedOut,
      durationMs: check.durationMs,
      signal: check.signal,
      stdoutPath: check.stdoutPath,
      stderrPath: check.stderrPath,
    })),
    artifacts: manifest.artifacts.map((artifact) => ({
      path: artifact.path,
      sha256: artifact.sha256,
      verified: artifact.verified,
      bytes: artifact.bytes,
      reason: artifact.reason,
    })),
    scopeClean: manifest.scope.clean,
    changedPaths: manifest.snapshot.changedPaths,
    headSha: manifest.snapshot.headSha,
    dirtyHash: manifest.snapshot.dirtyHash,
    envHash: manifest.snapshot.envHash,
    manifestHash: manifest.manifestHash,
    startedAt: manifest.startedAt,
    endedAt: manifest.completedAt,
    ...(manifest.verifier === null
      ? {}
      : { verifier: { kind: manifest.verifier.kind, id: manifest.verifier.id } }),
    ...(manifest.verdict === null
      ? {}
      : { verdict: manifest.verdict.decision === "approve" ? "approved" : "rejected" }),
  };
}

export interface VerificationRef {
  project: string;
  taskId: string;
  attempt: number;
  leaseEpoch: number;
}

export interface RecordVerificationOptions {
  actor?: EventActor;
  reason?: string;
}

/**
 * Record a completed verification as events. Green auto gates and approved
 * reviewer gates move the task to `succeeded`; red checks, timeouts, missing or
 * mismatched artifacts and scope violations fail it. Human gates stop at
 * `awaiting_approval` because a human or reviewer approval closes it.
 */
export function recordVerification(
  store: EventStore,
  ref: VerificationRef,
  run: VerificationRun,
  options: RecordVerificationOptions = {},
): void {
  const actor: EventActor = options.actor ?? { kind: "daemon", id: "herdcored" };
  const reason = options.reason ?? `verification for attempt ${ref.attempt}`;
  const base = `task:${ref.taskId}:attempt:${ref.attempt}`;
  const manifest = run.manifest;
  store.appendEvent({
    type: "verification.completed",
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: ref.leaseEpoch,
    actor,
    reason,
    idempotencyKey: `${base}:verification:${manifest.manifestHash}`,
    payload: toManifestInput(run),
  });
  if (run.status === "failed" && run.failure !== null) {
    store.appendEvent({
      type: "task.failed",
      project: ref.project,
      taskId: ref.taskId,
      attempt: ref.attempt,
      leaseEpoch: ref.leaseEpoch,
      actor,
      reason: run.failure.message,
      idempotencyKey: `${base}:failed:${manifest.manifestHash}`,
      payload: {
        code: run.failure.code,
        message: run.failure.message,
        retryable: run.failure.retryable,
      },
    });
    return;
  }
  if (run.status !== "succeeded") return;
  if (manifest.gate === "reviewer" && manifest.verifier !== null) {
    store.appendEvent({
      type: "approval.granted",
      project: ref.project,
      taskId: ref.taskId,
      attempt: ref.attempt,
      leaseEpoch: ref.leaseEpoch,
      actor: { kind: manifest.verifier.kind, id: manifest.verifier.id },
      reason: manifest.verdict?.reasons.join("; ") ?? "reviewer approved",
      idempotencyKey: `approval:${ref.taskId}:${ref.attempt}:complete`,
      payload: { action: "complete", reason: "independent verifier approved" },
    });
  }
  store.appendEvent({
    type: "task.succeeded",
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: ref.leaseEpoch,
    actor,
    reason,
    idempotencyKey: `${base}:succeeded:${manifest.manifestHash}`,
    payload: { summary: `${manifest.checks.length} check(s) and ${manifest.artifacts.length} artifact(s) verified` },
  });
}
