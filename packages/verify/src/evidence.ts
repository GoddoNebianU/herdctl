import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { canonicalJson, hashJson, sha256, sha256File } from "../../core/src/index";
import type { ArtifactStore } from "./artifact";
import { VerificationError } from "./errors";
import type {
  CheckEvidence,
  EvidenceAudit,
  EvidenceIssue,
  VerificationManifest,
} from "./types";

export const MANIFEST_FILE = "manifest.json";

export interface CheckDigestInput {
  command: string;
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  stdoutSha256: string;
  stderrSha256: string;
}

/** One digest over the command result and both captured streams. */
export function checkEvidenceHash(input: CheckDigestInput): string {
  return hashJson(input);
}

export function computeManifestHash(manifest: VerificationManifest): string {
  const { manifestHash: _ignored, ...body } = manifest;
  return sha256(canonicalJson(body));
}

export function sealManifest(manifest: VerificationManifest): VerificationManifest {
  return { ...manifest, manifestHash: computeManifestHash(manifest) };
}

export function manifestPath(evidenceDir: string): string {
  return join(evidenceDir, MANIFEST_FILE);
}

export function writeEvidence(
  evidenceDir: string,
  manifest: VerificationManifest,
): VerificationManifest {
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const sealed = sealManifest(manifest);
  const path = manifestPath(evidenceDir);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(sealed, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return sealed;
}

export function readEvidence(evidenceDir: string): VerificationManifest {
  const path = manifestPath(evidenceDir);
  if (!existsSync(path)) {
    throw new VerificationError(`evidence manifest "${path}" is missing`, "evidence_error");
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new VerificationError(
      `evidence manifest "${path}" is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      "evidence_error",
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new VerificationError(`evidence manifest "${path}" has an unknown schema`, "evidence_error");
  }
  if (!("schema" in value) || value.schema !== "herd.verification") {
    throw new VerificationError(`evidence manifest "${path}" has an unknown schema`, "evidence_error");
  }
  if (
    !("checks" in value) ||
    !Array.isArray(value.checks) ||
    ("inputs" in value && !Array.isArray(value.inputs)) ||
    !("artifacts" in value) ||
    !Array.isArray(value.artifacts) ||
    !("snapshot" in value) ||
    typeof value.snapshot !== "object" ||
    value.snapshot === null ||
    !("scope" in value) ||
    typeof value.scope !== "object" ||
    value.scope === null ||
    !("manifestHash" in value) ||
    typeof value.manifestHash !== "string"
  ) {
    throw new VerificationError(`evidence manifest "${path}" is malformed`, "evidence_error");
  }
  // Boundary cast after shape checks; auditEvidence revalidates hashes.
  return value as VerificationManifest;
}

export interface AuditEvidenceOptions {
  evidenceDir: string;
  artifactStore?: ArtifactStore;
  worktree?: string;
  /** The manifest hash recorded in `verification.completed`; anchors the file. */
  expectedManifestHash?: string;
}

function resolveEvidenceFile(evidenceDir: string, relative: string): string | null {
  if (relative.length === 0 || isAbsolute(relative)) return null;
  const root = resolve(evidenceDir);
  const target = resolve(root, relative);
  if (!target.startsWith(`${root}${sep}`)) return null;
  return target;
}

function auditCheck(
  check: CheckEvidence,
  index: number,
  evidenceDir: string,
  issues: EvidenceIssue[],
): void {
  const label = check.name === null ? `check ${index}` : `check "${check.name}"`;
  for (const [kind, path, expected] of [
    ["stdout", check.stdoutPath, check.stdoutSha256],
    ["stderr", check.stderrPath, check.stderrSha256],
  ] as const) {
    const absolute = resolveEvidenceFile(evidenceDir, path);
    if (absolute === null || !existsSync(absolute)) {
      issues.push({
        code: "evidence_missing",
        message: `${label} ${kind} log "${path}" is missing`,
        check: check.name,
      });
      continue;
    }
    const actual = sha256File(absolute);
    if (actual !== expected) {
      issues.push({
        code: "log_tampered",
        message: `${label} ${kind} log hash ${actual} does not match ${expected}`,
        check: check.name,
      });
    }
  }
  const digest = checkEvidenceHash({
    command: check.command,
    exitCode: check.exitCode,
    signal: check.signal,
    timedOut: check.timedOut,
    stdoutSha256: check.stdoutSha256,
    stderrSha256: check.stderrSha256,
  });
  if (digest !== check.evidenceHash) {
    issues.push({
      code: "check_evidence_tampered",
      message: `${label} evidence digest ${digest} does not match ${check.evidenceHash}`,
      check: check.name,
    });
  }
}

/**
 * Recompute the manifest hash, every log digest and every artifact hash from
 * bytes on disk. A manual edit of a log, a check field or the manifest itself
 * cannot survive this pass.
 */
export function auditEvidence(
  manifest: VerificationManifest,
  options: AuditEvidenceOptions,
): EvidenceAudit {
  const issues: EvidenceIssue[] = [];
  if (computeManifestHash(manifest) !== manifest.manifestHash) {
    issues.push({
      code: "manifest_tampered",
      message: "manifest hash does not match its canonical body",
      check: null,
    });
  }
  if (
    options.expectedManifestHash !== undefined &&
    options.expectedManifestHash !== manifest.manifestHash
  ) {
    issues.push({
      code: "manifest_mismatch",
      message: `manifest hash ${manifest.manifestHash} does not match the event anchor ${options.expectedManifestHash}`,
      check: null,
    });
  }
  for (const [index, check] of manifest.checks.entries()) {
    auditCheck(check, index, options.evidenceDir, issues);
  }
  for (const input of manifest.inputs ?? []) {
    if (!options.artifactStore?.verifyBlob(input.sha256)) {
      issues.push({
        code: "input_unverified",
        message: `cannot verify input ${input.nodeId}/${input.path} from attempt ${input.attempt}`,
        check: null,
      });
    }
  }
  for (const artifact of manifest.artifacts) {
    if (!artifact.verified) continue;
    const store = options.artifactStore;
    if (store === undefined) {
      issues.push({
        code: "artifact_unverified",
        message: `artifact "${artifact.path}" cannot be audited without an artifact store`,
        check: null,
      });
      continue;
    }
    const verified =
      options.worktree === undefined
        ? store.verifyBlob(artifact.sha256)
          ? artifact
          : { ...artifact, verified: false, reason: "artifact_missing" }
        : store.verify(options.worktree, artifact);
    if (!verified.verified) {
      issues.push({
        code: verified.reason ?? "artifact_tampered",
        message: `artifact "${artifact.path}" no longer verifies (${verified.reason ?? "unknown"})`,
        check: null,
      });
    }
  }
  const green =
    manifest.checks.length > 0 &&
    manifest.checks.every(
      (check) => check.exitCode === 0 && !check.timedOut && check.evidenceHash.length > 0,
    ) &&
    manifest.artifacts.every((artifact) => artifact.verified) &&
    manifest.scope.clean;
  if (manifest.status === "succeeded" && !green) {
    issues.push({
      code: "success_without_proof",
      message: "manifest claims success but its checks, artifacts or scope are not green",
      check: null,
    });
  }
  if (manifest.status === "succeeded" && manifest.verdict?.decision === "reject") {
    issues.push({
      code: "success_after_rejection",
      message: "manifest claims success after the verifier rejected it",
      check: null,
    });
  }
  return { ok: issues.length === 0, issues };
}

/** Total bytes of the bounded check logs; used by retention and reporting. */
export function evidenceBytes(manifest: VerificationManifest, evidenceDir: string): number {
  let total = 0;
  for (const check of manifest.checks) {
    for (const relative of [check.stdoutPath, check.stderrPath]) {
      const absolute = resolveEvidenceFile(evidenceDir, relative);
      if (absolute !== null && existsSync(absolute)) total += statSync(absolute).size;
    }
  }
  return total;
}
