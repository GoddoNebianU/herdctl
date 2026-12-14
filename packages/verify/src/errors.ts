/**
 * Typed failures for verification (RFC §4.9, §4.10, §7).
 *
 * A failure here never means "maybe": checks, evidence and artifacts either
 * prove the attempt or fail it.
 */
export type VerificationErrorCode =
  | "empty_checks"
  | "verifier_required"
  | "self_verification"
  | "invalid_verifier"
  | "invalid_worktree"
  | "not_a_repo"
  | "git_unavailable"
  | "evidence_error"
  | "artifact_missing"
  | "artifact_not_file"
  | "artifact_path_invalid"
  | "artifact_path_escape"
  | "artifact_hash_mismatch"
  | "verifier_read_only";

export class VerificationError extends Error {
  constructor(
    message: string,
    readonly code: VerificationErrorCode,
  ) {
    super(message);
    this.name = "VerificationError";
  }
}

export class ArtifactError extends VerificationError {
  constructor(message: string, code: VerificationErrorCode) {
    super(message, code);
    this.name = "ArtifactError";
  }
}

export class ReadOnlyViolationError extends VerificationError {
  constructor(readonly path: string) {
    super(`the verifier workspace is read-only; refused to write "${path}"`, "verifier_read_only");
    this.name = "ReadOnlyViolationError";
  }
}
