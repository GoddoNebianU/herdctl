import type { AttemptInput, PlanGate } from "../../core/src/index";

/** A human or agent identity. Daemons and plugins cannot verify. */
export interface VerificationIdentity {
  kind: "agent" | "human";
  id: string;
}

export interface CheckSpec {
  name: string | null;
  command: string;
  /** Overrides the run-level default. Zero or negative is rejected. */
  timeoutMs?: number;
  /** Check-declared environment variables; the rest of the daemon env is dropped. */
  env?: Record<string, string>;
}

/** The exact revision and environment a check batch ran against. */
export interface AttemptSnapshot {
  worktree: string;
  branch: string | null;
  headSha: string;
  /** sha256(git status --porcelain=v2 + unstaged diff). */
  dirtyHash: string;
  changedPaths: string[];
  envHash: string;
  capturedAt: string;
}

export interface CheckEvidence {
  name: string | null;
  command: string;
  cwd: string;
  pid: number | null;
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  startedAt: string;
  endedAt: string;
  /** Relative to the evidence directory. */
  stdoutPath: string;
  stderrPath: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutSha256: string;
  stderrSha256: string;
  /** Hashes the command and both log digests; any log edit breaks it. */
  evidenceHash: string;
}

export interface ArtifactEvidence {
  path: string;
  sha256: string;
  bytes: number;
  mediaType: string | null;
  verified: boolean;
  reason: string | null;
}

export interface VerifierVerdict {
  decision: "approve" | "reject";
  reasons: string[];
  findings: string[];
  reviewer: VerificationIdentity;
}

export interface VerificationFailure {
  code: string;
  message: string;
  retryable: boolean;
}

export type VerificationStatus = "succeeded" | "awaiting_approval" | "failed";

export interface VerificationManifest {
  schema: "herd.verification";
  taskId: string;
  project: string;
  attempt: number;
  leaseEpoch: number;
  gate: PlanGate;
  producer: VerificationIdentity | null;
  verifier: VerificationIdentity | null;
  snapshot: AttemptSnapshot;
  checks: CheckEvidence[];
  inputs?: readonly AttemptInput[];
  artifacts: ArtifactEvidence[];
  scope: { clean: boolean; violations: string[] };
  status: VerificationStatus;
  verdict: VerifierVerdict | null;
  failure: VerificationFailure | null;
  startedAt: string;
  completedAt: string;
  /** sha256 of the canonical manifest without this field. */
  manifestHash: string;
}

export interface EvidenceIssue {
  code: string;
  message: string;
  check: string | null;
}

export interface EvidenceAudit {
  ok: boolean;
  issues: EvidenceIssue[];
}

export interface VerificationRun {
  status: VerificationStatus;
  manifest: VerificationManifest;
  failure: VerificationFailure | null;
}
