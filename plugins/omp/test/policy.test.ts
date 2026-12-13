import { describe, expect, test } from "bun:test";
import { buildPolicyBlock, buildTurnBlock, summarizePreferences, type PolicyInput } from "../ext/policy";

function input(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return {
    agent: "hcr",
    role: "implement",
    mode: "observe",
    writeRoots: ["/repo/.herd-worktrees/project/hcr"],
    worktree: "/repo/.herd-worktrees/project/hcr",
    repo: "/repo/project",
    brief: "/home/u/.local/state/herdctl/briefs/hcr.md",
    ready: ["scope", "design"],
    status: "goal: ship plugin · next: verify load",
    prefs: "orchestration.delegation=tmux, interaction.challengeAssumptions=true",
    ...overrides,
  };
}

describe("session policy block", () => {
  test("includes boundaries, ready nodes, status and prefs", () => {
    const block = buildPolicyBlock(input());
    expect(block).toContain('<herd-policy v="1"');
    expect(block).toContain("Write only: /repo/.herd-worktrees/project/hcr");
    expect(block).toContain("Ready: scope, design");
    expect(block).toContain("Status: goal: ship plugin");
    expect(block).toContain("orchestration.delegation=tmux");
    expect(block.trimEnd().endsWith("</herd-policy>")).toBe(true);
  });

  test("stays within 1500 bytes even with hostile fields", () => {
    const block = buildPolicyBlock(
      input({
        agent: "x".repeat(500),
        role: "y".repeat(500),
        writeRoots: Array.from({ length: 30 }, (_, index) => `/root/${index}/${"z".repeat(200)}`),
        ready: Array.from({ length: 50 }, (_, index) => `node-${index}`),
        status: "s".repeat(5_000),
        prefs: "p".repeat(5_000),
      }),
    );
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(1_500);
    expect(block.endsWith("</herd-policy>")).toBe(true);
  });

  test("read-only sessions are labeled", () => {
    const block = buildPolicyBlock(input({ writeRoots: [] }));
    expect(block).toContain("read-only");
  });

  test("escapes attribute values", () => {
    const block = buildPolicyBlock(input({ agent: 'a"b<c' }));
    expect(block).toContain("a&quot;b&lt;c");
    expect(block).not.toContain('agent="a"b');
  });
});

describe("per-turn policy block", () => {
  test("is stable and under 400 bytes", () => {
    const first = buildTurnBlock(input());
    const second = buildTurnBlock(input());
    expect(first).toBe(second);
    expect(Buffer.byteLength(first, "utf8")).toBeLessThanOrEqual(400);
    expect(first.trimEnd().endsWith("</herd>")).toBe(true);
  });

  test("stays within budget with hostile fields", () => {
    const block = buildTurnBlock(
      input({
        writeRoots: ["w".repeat(1_000)],
        ready: ["n".repeat(1_000), "m".repeat(1_000)],
      }),
    );
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(400);
    expect(block.endsWith("</herd>")).toBe(true);
  });
});

describe("preference summary", () => {
  test("keeps known namespaces and short values only", () => {
    const summary = summarizePreferences([
      { key: "games.deploy", value: "github-pages" },
      { key: "orchestration.taskSubagents", value: "read-only" },
      { key: "interaction.challengeAssumptions", value: true },
      { key: "docs.readme.screenshots", value: true },
      { key: "games.secretToken", value: "x" },
      { key: "games.long", value: "x".repeat(300) },
      { key: "games.list", value: ["zh-CN", "en"] },
    ]);
    expect(summary).toContain("games.deploy=github-pages");
    expect(summary).toContain("orchestration.taskSubagents=read-only");
    expect(summary).toContain("interaction.challengeAssumptions=true");
    expect(summary).toContain('games.list=["zh-CN","en"]');
    expect(summary).not.toContain("docs.readme");
    expect(summary).not.toContain("secretToken");
    expect(summary).not.toContain("games.long");
  });

  test("caps the total size", () => {
    const entries = Array.from({ length: 50 }, (_, index) => ({
      key: `games.key${index}`,
      value: "v".repeat(150),
    }));
    expect(Buffer.byteLength(summarizePreferences(entries), "utf8")).toBeLessThanOrEqual(500);
  });
});
