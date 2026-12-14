import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { ReadOnlyViolationError, VerificationError } from "./errors";
import type { EvidenceAudit, VerificationIdentity, VerificationManifest, VerifierVerdict } from "./types";

/**
 * A verifier-facing view of the attempt worktree. Reads resolve inside the
 * root; every write method throws, so an in-process reviewer cannot edit the
 * evidence it is judging (RFC §4.10, §8).
 */
export class ReadOnlyWorkspace {
  private readonly realRoot: string;

  constructor(readonly root: string) {
    this.realRoot = realpathSync(resolve(root));
  }

  private absolute(path: string): string {
    if (isAbsolute(path)) throw new VerificationError("verifier paths must be relative", "verifier_read_only");
    const target = resolve(this.realRoot, path);
    if (target !== this.realRoot && !target.startsWith(`${this.realRoot}${sep}`)) {
      throw new VerificationError("verifier path escapes the worktree", "verifier_read_only");
    }
    return target;
  }

  exists(path: string): boolean {
    return existsSync(this.absolute(path));
  }

  read(path: string): string {
    return readFileSync(this.absolute(path), "utf8");
  }

  readBytes(path: string): Buffer {
    return readFileSync(this.absolute(path));
  }

  list(path = "."): string[] {
    return readdirSync(this.absolute(path));
  }

  write(path: string, _data: string | Uint8Array): never {
    throw new ReadOnlyViolationError(path);
  }

  remove(path: string): never {
    throw new ReadOnlyViolationError(path);
  }
}

export function assertIndependentVerifier(
  producer: VerificationIdentity | null,
  verifier: VerificationIdentity,
): void {
  if (verifier.id.trim().length === 0) {
    throw new VerificationError("verifier id must be non-empty", "invalid_verifier");
  }
  if (verifier.kind !== "agent" && verifier.kind !== "human") {
    throw new VerificationError("verifier must be an agent or human", "invalid_verifier");
  }
  if (producer !== null && producer.id === verifier.id) {
    throw new VerificationError(
      `identity "${verifier.id}" cannot verify its own attempt`,
      "self_verification",
    );
  }
}

export interface ReviewerInput {
  manifest: VerificationManifest;
  audit: EvidenceAudit;
  workspace: ReadOnlyWorkspace;
}

export type Reviewer = (input: ReviewerInput) => Promise<VerifierVerdict> | VerifierVerdict;

function green(manifest: VerificationManifest): boolean {
  return (
    manifest.checks.length > 0 &&
    manifest.checks.every((check) => check.exitCode === 0 && !check.timedOut) &&
    manifest.artifacts.every((artifact) => artifact.verified) &&
    manifest.scope.clean
  );
}

/**
 * The default independent reviewer. It does not trust the worker's prose: it
 * requires a clean evidence audit, green checks, verified artifacts and a clean
 * scope, and returns a typed verdict bound to its own identity.
 */
export function createEvidenceReviewer(identity: VerificationIdentity): Reviewer {
  assertIndependentVerifier(null, identity);
  return (input: ReviewerInput): VerifierVerdict => {
    const reasons: string[] = [];
    if (!input.audit.ok) {
      for (const issue of input.audit.issues) reasons.push(`${issue.code}: ${issue.message}`);
    }
    if (input.manifest.checks.length === 0) reasons.push("no checks were declared");
    for (const check of input.manifest.checks) {
      if (check.timedOut) reasons.push(`check "${check.name ?? check.command}" timed out`);
      else if (check.exitCode !== 0) {
        reasons.push(`check "${check.name ?? check.command}" exited ${check.exitCode}`);
      }
    }
    for (const artifact of input.manifest.artifacts) {
      if (!artifact.verified) reasons.push(`artifact "${artifact.path}" is not verified`);
    }
    if (!input.manifest.scope.clean) {
      for (const violation of input.manifest.scope.violations) {
        reasons.push(`write-scope violation: ${violation}`);
      }
    }
    const decision = reasons.length === 0 && green(input.manifest) ? "approve" : "reject";
    return {
      decision,
      reasons: reasons.length === 0 ? ["checks, artifacts and scope are green"] : reasons,
      findings: [],
      reviewer: identity,
    };
  };
}
