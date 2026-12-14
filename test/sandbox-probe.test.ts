import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxSummary } from "../packages/core/src/index";
import { probeSandbox } from "../packages/daemon/src/index";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-sandbox-"));
  dirs.push(dir);
  return dir;
}

const NOW = "2026-12-14T00:00:00.000Z";

describe("sandbox probe", () => {
  test("absent bwrap is reported, never silently treated as sandboxed", () => {
    const empty = tempDir();
    const assessment = probeSandbox({
      env: { PATH: empty },
      now: () => NOW,
    });
    expect(assessment.mode).toBe("none");
    expect(assessment.available).toBe(false);
    expect(assessment.isolation).toBe("none");
    expect(assessment.bwrapPath).toBeNull();
    expect(assessment.reasons.join(" ")).toContain("bwrap");
    expect(assessment.checkedAt).toBe(NOW);
  });

  test("a working bwrap probe reports os isolation", () => {
    const bin = tempDir();
    const bwrap = join(bin, "bwrap");
    writeFileSync(bwrap, "#!/bin/sh\nexit 0\n");
    chmodSync(bwrap, 0o755);
    const assessment = probeSandbox({ env: { PATH: bin }, now: () => NOW });
    expect(assessment.mode).toBe("bwrap");
    expect(assessment.available).toBe(true);
    expect(assessment.isolation).toBe("os");
    expect(assessment.bwrapPath).toBe(bwrap);
    expect(sandboxSummary(assessment)).toContain("unsandboxed");
    expect(sandboxSummary(assessment)).toContain("do not run under it");
  });

  test("a bwrap that cannot create a namespace is reported as absent", () => {
    const bin = tempDir();
    const bwrap = join(bin, "bwrap");
    writeFileSync(bwrap, "#!/bin/sh\necho 'bwrap: no permissions' >&2\nexit 1\n");
    chmodSync(bwrap, 0o755);
    const assessment = probeSandbox({ env: { PATH: bin }, now: () => NOW });
    expect(assessment.mode).toBe("none");
    expect(assessment.available).toBe(false);
    expect(assessment.reasons.join(" ")).toContain("no permissions");
  });
});
