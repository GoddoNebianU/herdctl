import { describe, expect, test } from "bun:test";
import {
  approvalActionForCapability,
  capabilityDecision,
  capabilityModeOf,
  compileCapabilityManifest,
  hasCapability,
  scopeContainsPath,
  type CapabilityManifest,
} from "../packages/core/src/index";

const BASE = "/work/repo";

function compile(
  subject: CapabilityManifest["subject"],
  overrides: Partial<Parameters<typeof compileCapabilityManifest>[0]> = {},
): CapabilityManifest {
  return compileCapabilityManifest({
    subject,
    taskId: "game/terrain",
    attempt: 1,
    baseDir: BASE,
    worktree: ".",
    readScope: ["."],
    writeScope: ["src/"],
    ...overrides,
  });
}

describe("capability manifests", () => {
  test("an implementer writes only inside its scope", () => {
    const manifest = compile("implement");
    expect(manifest.filesystem.read).toEqual([BASE]);
    expect(manifest.filesystem.write).toEqual([`${BASE}/src`]);
    expect(manifest.sandbox).toBe("none");

    expect(capabilityDecision(manifest, { capability: "repo.read", path: "README.md" }).allowed).toBe(true);
    expect(capabilityDecision(manifest, { capability: "repo.read", path: "/etc/passwd" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "worktree.write", path: "src/terrain.ts" }).allowed).toBe(true);
    expect(capabilityDecision(manifest, { capability: "worktree.write", path: "src/deep/a.ts" }).allowed).toBe(true);
    expect(capabilityDecision(manifest, { capability: "worktree.write", path: "lib/a.ts" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "worktree.write", path: "../escape.ts" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "worktree.write" }).allowed).toBe(false);
  });

  test("implementers cannot push, merge or spawn, even with an approval", () => {
    const manifest = compile("implement");
    for (const capability of ["git.push", "deploy", "merge", "worktree.delete", "agent.spawn"]) {
      const decision = capabilityDecision(manifest, { capability });
      expect(decision.allowed).toBe(false);
      expect(decision.decision).toBe("deny");
      expect(decision.requiresApproval).toBe(false);
    }
    expect(capabilityDecision(manifest, { capability: "checks.run" }).allowed).toBe(true);
  });

  test("verifiers are read-only and may approve a different task", () => {
    const manifest = compile("verify");
    expect(manifest.filesystem.write).toEqual([]);
    expect(capabilityDecision(manifest, { capability: "worktree.write", path: "src/a.ts" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "checks.run" }).allowed).toBe(true);
    expect(capabilityDecision(manifest, { capability: "approval.complete" }).allowed).toBe(true);
    expect(capabilityDecision(manifest, { capability: "git.push" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "tools.use", tool: "write" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "tools.use", tool: "read" }).allowed).toBe(true);
  });

  test("integrators merge and push only through an approval", () => {
    const manifest = compile("integrate", { writeScope: [] });
    expect(manifest.filesystem.write).toEqual([BASE]);
    expect(capabilityModeOf(manifest, "merge")).toBe("allow");
    expect(capabilityModeOf(manifest, "git.push")).toBe("approval");
    expect(capabilityModeOf(manifest, "deploy")).toBe("approval");
    const push = capabilityDecision(manifest, { capability: "git.push" });
    expect(push.allowed).toBe(false);
    expect(push.requiresApproval).toBe(true);
    expect(approvalActionForCapability("git.push")).toBe("push");
    expect(approvalActionForCapability("secrets.use")).toBe("secret");
  });

  test("humans are allowed destructive actions; the orchestrator is not a merger", () => {
    const human = compile("human");
    expect(capabilityDecision(human, { capability: "git.push" }).allowed).toBe(true);
    expect(capabilityDecision(human, { capability: "merge" }).allowed).toBe(true);
    expect(capabilityDecision(human, { capability: "agent.spawn" }).allowed).toBe(true);

    const orchestrator = compile("orchestrator", { writeScope: ["."] });
    expect(orchestrator.filesystem.write).toEqual([]);
    expect(capabilityModeOf(orchestrator, "agent.spawn")).toBe("allow");
    expect(capabilityModeOf(orchestrator, "merge")).toBe("deny");
    expect(capabilityModeOf(orchestrator, "git.push")).toBe("approval");
  });

  test("unknown capabilities, wrong tasks and wrong attempts are denied", () => {
    const manifest = compile("implement");
    expect(capabilityDecision(manifest, { capability: "root.everything" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "repo.read", path: "a.ts", taskId: "game/other" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "repo.read", path: "a.ts", attempt: 2 }).allowed).toBe(false);
    expect(hasCapability(manifest, "root.everything")).toBe(false);
  });

  test("secrets require both an explicit grant and an approval", () => {
    const none = compile("implement");
    expect(capabilityDecision(none, { capability: "secrets.use", secret: "NPM_TOKEN" }).allowed).toBe(false);

    const granted = compile("implement", { secrets: ["NPM_TOKEN"] });
    const token = capabilityDecision(granted, { capability: "secrets.use", secret: "NPM_TOKEN" });
    expect(token.allowed).toBe(false);
    expect(token.requiresApproval).toBe(true);
    expect(capabilityDecision(granted, { capability: "secrets.use", secret: "AWS_KEY" }).allowed).toBe(false);
    expect(granted.grants).toContain("secrets.use");
  });

  test("only explicitly declared tools are granted", () => {
    const manifest = compile("implement");
    expect(capabilityDecision(manifest, { capability: "tools.use", tool: "write" }).allowed).toBe(true);
    expect(capabilityDecision(manifest, { capability: "tools.use", tool: "todo" }).allowed).toBe(false);
    expect(capabilityDecision(manifest, { capability: "tools.use" }).allowed).toBe(false);
  });

  test("scope containment understands globs and directory prefixes", () => {
    expect(scopeContainsPath(`${BASE}/src`, `${BASE}/src`)).toBe(true);
    expect(scopeContainsPath(`${BASE}/src`, `${BASE}/src/a.ts`)).toBe(false);
    expect(scopeContainsPath(`${BASE}/src/`, `${BASE}/src/a.ts`)).toBe(true);
    expect(scopeContainsPath(`${BASE}/src/`, `${BASE}/src/a/b.ts`)).toBe(true);
    expect(scopeContainsPath(`${BASE}/src/**`, `${BASE}/src/a/b.ts`)).toBe(true);
    expect(scopeContainsPath(`${BASE}/src/*.ts`, `${BASE}/src/a.ts`)).toBe(true);
    expect(scopeContainsPath(`${BASE}/src/*.ts`, `${BASE}/src/a.js`)).toBe(false);
    expect(scopeContainsPath(`${BASE}/src`, `${BASE}/src2/a.ts`)).toBe(false);
    expect(scopeContainsPath("/", `${BASE}/anything`)).toBe(true);
  });
});
