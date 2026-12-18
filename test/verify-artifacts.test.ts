import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactError,
  ArtifactStore,
} from "../packages/verify/src/index";

const dirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-artifact-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("content-addressed artifacts", () => {
  test("registers bytes by hash and verifies them", () => {
    const worktree = temp();
    const store = new ArtifactStore(join(temp(), "blobs"));
    writeFileSync(join(worktree, "report.txt"), "one\n");
    const record = store.register(worktree, "report.txt", { mediaType: "text/plain" });
    expect(record.verified).toBe(true);
    expect(record.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(record.bytes).toBe(4);
    expect(store.verifyBlob(record.sha256)).toBe(true);
    expect(store.read(record.sha256).toString("utf8")).toBe("one\n");
    expect(store.verify(worktree, record).verified).toBe(true);
  });

  test("same bytes at different paths share one blob", () => {
    const worktree = temp();
    const store = new ArtifactStore(join(temp(), "blobs"));
    writeFileSync(join(worktree, "one.txt"), "same");
    writeFileSync(join(worktree, "two.txt"), "same");
    const one = store.register(worktree, "one.txt");
    const two = store.register(worktree, "two.txt");
    expect(one.sha256).toBe(two.sha256);
    expect(store.blobPath(one.sha256)).toBe(store.blobPath(two.sha256));
  });

  test("a modified artifact fails verification", () => {
    const worktree = temp();
    const store = new ArtifactStore(join(temp(), "blobs"));
    writeFileSync(join(worktree, "report.txt"), "one");
    const record = store.register(worktree, "report.txt");
    writeFileSync(join(worktree, "report.txt"), "two");
    const verified = store.verify(worktree, record);
    expect(verified.verified).toBe(false);
    expect(verified.reason).toBe("artifact_hash_mismatch");
  });

  test("missing, directory and escaping paths are rejected", () => {
    const worktree = temp();
    const outside = temp();
    const store = new ArtifactStore(join(temp(), "blobs"));
    mkdirSync(join(worktree, "dir"));
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(join(outside, "secret.txt"), join(worktree, "link.txt"));

    expect(() => store.register(worktree, "missing.txt")).toThrow(ArtifactError);
    expect(() => store.register(worktree, "dir")).toThrow(ArtifactError);
    expect(() => store.register(worktree, "../escape.txt")).toThrow(ArtifactError);
    expect(() => store.register(worktree, "link.txt")).toThrow(ArtifactError);

    try {
      store.register(worktree, "missing.txt");
    } catch (error) {
      expect(error).toBeInstanceOf(ArtifactError);
      if (error instanceof ArtifactError) expect(error.code).toBe("artifact_missing");
    }
    try {
      store.register(worktree, "link.txt");
    } catch (error) {
      expect(error).toBeInstanceOf(ArtifactError);
      if (error instanceof ArtifactError) expect(error.code).toBe("artifact_path_escape");
    }
  });
});

test("staged inputs survive producer cleanup and detect tampering in either copy", () => {
  const source = temp();
  const store = new ArtifactStore(join(temp(), "blobs"));
  writeFileSync(join(source, "report"), "original");
  const record = store.register(source, "report");
  const input = { nodeId: "build", path: "report", sha256: record.sha256 };
  rmSync(source, { recursive: true });
  const staged = store.stageInputs(temp(), [input]);
  staged.verify();
  const target = join(staged.root, "build", "report");
  rmSync(target);
  writeFileSync(target, "changed");
  expect(staged.verify).toThrow("hash mismatch");
  expect(store.verifyBlob(input.sha256)).toBe(true);
  expect(() => store.stageInputs(temp(), [{ ...input, path: "../escape" }])).toThrow();
  writeFileSync(store.blobPath(input.sha256), "corrupt");
  expect(() => store.stageInputs(temp(), [input])).toThrow("hash mismatch");
});
