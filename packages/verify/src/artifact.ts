import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { sha256File } from "../../core/src/index";
import { ArtifactError } from "./errors";
import type { ArtifactEvidence } from "./types";

export interface RegisterArtifactOptions {
  mediaType?: string | null;
}

function declaredPath(path: string): string {
  if (path.trim().length === 0 || isAbsolute(path) || /^[A-Za-z]:/.test(path)) {
    throw new ArtifactError(`artifact path "${path}" must be repo-relative`, "artifact_path_invalid");
  }
  const normalized = normalize(path).replace(/\\/g, "/");
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new ArtifactError(
      `artifact path "${path}" escapes the worktree`,
      "artifact_path_escape",
    );
  }
  return normalized;
}

function resolveArtifact(worktree: string, path: string): string {
  const normalized = declaredPath(path);
  const root = resolve(worktree);
  const target = resolve(root, normalized);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new ArtifactError(
      `artifact path "${path}" escapes the worktree`,
      "artifact_path_escape",
    );
  }
  if (!existsSync(target)) {
    throw new ArtifactError(`artifact "${normalized}" does not exist`, "artifact_missing");
  }
  const realRoot = realpathSync(root);
  const realTarget = realpathSync(target);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new ArtifactError(
      `artifact "${normalized}" resolves outside the worktree`,
      "artifact_path_escape",
    );
  }
  if (!statSync(realTarget).isFile()) {
    throw new ArtifactError(`artifact "${normalized}" is not a regular file`, "artifact_not_file");
  }
  return realTarget;
}

/**
 * Content-addressed artifact blobs. Blobs live under
 * `<root>/sha256/<prefix>/<hash>` and are never overwritten; metadata stays in
 * the evidence manifest. Paths are validated against the attempt worktree,
 * including symlink resolution.
 */
export class ArtifactStore {
  constructor(readonly root: string) {}

  blobPath(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new ArtifactError(
        `artifact hash "${sha256}" is not a sha256 digest`,
        "artifact_hash_mismatch",
      );
    }
    return join(this.root, "sha256", sha256.slice(0, 2), sha256);
  }

  register(
    worktree: string,
    path: string,
    options: RegisterArtifactOptions = {},
  ): ArtifactEvidence {
    const target = resolveArtifact(worktree, path);
    const sha256 = sha256File(target);
    const bytes = statSync(target).size;
    const blob = this.blobPath(sha256);
    if (!existsSync(blob)) {
      mkdirSync(dirname(blob), { recursive: true, mode: 0o700 });
      copyFileSync(target, blob);
    }
    return {
      path: declaredPath(path),
      sha256,
      bytes,
      mediaType: options.mediaType ?? null,
      verified: true,
      reason: null,
    };
  }

  verify(worktree: string, record: ArtifactEvidence): ArtifactEvidence {
    let target: string;
    try {
      target = resolveArtifact(worktree, record.path);
    } catch (error) {
      if (error instanceof ArtifactError) {
        return { ...record, verified: false, reason: error.code };
      }
      throw error;
    }
    const actual = sha256File(target);
    if (actual !== record.sha256) {
      return { ...record, verified: false, reason: "artifact_hash_mismatch" };
    }
    const blob = this.blobPath(record.sha256);
    if (!existsSync(blob)) {
      return { ...record, verified: false, reason: "artifact_missing" };
    }
    if (sha256File(blob) !== record.sha256) {
      return { ...record, verified: false, reason: "artifact_hash_mismatch" };
    }
    return { ...record, verified: true, reason: null };
  }

  verifyBlob(sha256: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return false;
    const blob = this.blobPath(sha256);
    return existsSync(blob) && sha256File(blob) === sha256;
  }

  read(sha256: string): Buffer {
    const blob = this.blobPath(sha256);
    if (!existsSync(blob)) {
      throw new ArtifactError(`artifact blob "${sha256}" is missing`, "artifact_missing");
    }
    return readFileSync(blob);
  }
}
