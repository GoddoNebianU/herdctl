import { describe, expect, test } from "bun:test";
import {
  HERD_TOOL_NAMES,
  digestArgs,
  nextArgs,
  planArgs,
  prefsArgs,
  reflectArgs,
  sendArgs,
  spawnArgs,
  statusArgs,
  tailArgs,
  timeoutStates,
  waitArgs,
} from "../ext/tools";
import herdTools from "../ext/tools";

describe("read-only tool arguments", () => {
  test("status forwards selectors and --json", () => {
    expect(statusArgs({ agents: ["a", "b"] })).toEqual(["status", "--json", "a", "b"]);
    expect(statusArgs({})).toEqual(["status", "--json"]);
  });

  test("digest clamps lines and maps files:false", () => {
    expect(digestArgs({ agent: "a", lines: 99, files: false })).toEqual([
      "digest",
      "a",
      "--json",
      "--lines",
      "20",
      "--no-files",
    ]);
    expect(digestArgs({ lines: 0 })).toEqual(["digest", "--json", "--lines", "1"]);
  });

  test("tail clamps lines to 80 and only adds grep when present", () => {
    expect(tailArgs({ agent: "a", lines: 500, grep: "error" })).toEqual([
      "tail",
      "a",
      "--lines",
      "80",
      "--grep",
      "error",
    ]);
    expect(tailArgs({ agent: "a" })).toEqual(["tail", "a", "--lines", "40"]);
  });

  test("prefs is read-only", () => {
    expect(prefsArgs({})).toEqual(["prefs", "list", "--json"]);
    expect(prefsArgs({ key: "games.deploy" })).toEqual(["prefs", "get", "games.deploy", "--json"]);
    expect(prefsArgs({ key: "  " })).toEqual(["prefs", "list", "--json"]);
  });

  test("reflect and next forward selectors/file", () => {
    expect(reflectArgs({ agents: ["a"] })).toEqual(["reflect", "a", "--json"]);
    expect(nextArgs({ file: "plan.json" })).toEqual(["task", "next", "--json", "--file", "plan.json"]);
  });

  test("plan maps a node to task show and a summary to validate+list", () => {
    expect(planArgs({ node: "scope", file: "p.json" })).toEqual([
      ["task", "show", "scope", "--json", "--file", "p.json"],
    ]);
    expect(planArgs({})).toEqual([
      ["plan", "validate", "--json"],
      ["task", "list", "--json"],
    ]);
  });
});

describe("orchestration tool arguments", () => {
  test("send waits by default and never forces unless queue:true", () => {
    const args = sendArgs({ agent: "a", text: "hi" });
    expect(args).toContain("--wait");
    expect(args).not.toContain("--force");
    expect(args.slice(0, 3)).toEqual(["send", "a", "hi"]);
  });

  test("queue:true is the only path to --force", () => {
    expect(sendArgs({ agent: "a", text: "hi", queue: true })).toContain("--force");
    expect(sendArgs({ agent: "a", text: "hi", wait: false })).not.toContain("--wait");
  });

  test("wait clamps timeout and settle", () => {
    expect(waitArgs({ agents: ["a"], timeoutSeconds: 999, settle: 9 })).toEqual([
      "wait",
      "a",
      "--json",
      "--timeout",
      "600",
      "--settle",
      "5",
    ]);
  });

  test("spawn carries HERD env and role", () => {
    const args = spawnArgs(
      { name: "w1", model: "m", group: "g" },
      "/state/briefs/w1.md",
      "/repo",
      "implement",
      { worktree: true, base: false },
    );
    expect(args).toContain("--role");
    expect(args).toContain("implement");
    expect(args).toContain("--no-title");
    expect(args).toContain("HERD_AGENT_NAME=w1");
    expect(args).toContain("HERD_WRITE_ROOTS=/repo");
  });

  test("spawn marks a read-only role with an empty write-root", () => {
    const args = spawnArgs(
      { name: "r1" },
      "/state/briefs/r1.md",
      "/repo",
      "research",
      { worktree: false, base: false },
    );
    expect(args).toContain("HERD_WRITE_ROOTS=");
    expect(args).not.toContain("--worktree");
  });
});

describe("wait timeout", () => {
  test("exit 2 with a timeout message becomes structured states", () => {
    const states = timeoutStates({
      ok: false,
      code: 2,
      stdout: "",
      stderr: "herdctl: timeout after 30s waiting for idle; a idle 0s ctx 1.0% cost $0.01; b busy 5s ctx 2.0% cost $0.02",
    });
    expect(states).toEqual([
      "a idle 0s ctx 1.0% cost $0.01",
      "b busy 5s ctx 2.0% cost $0.02",
    ]);
  });

  test("other failures stay failures", () => {
    expect(timeoutStates({ ok: false, code: 1, stdout: "", stderr: "boom" })).toBeUndefined();
    expect(timeoutStates({ ok: false, code: 3, stdout: "", stderr: "busy" })).toBeUndefined();
  });
});

describe("tool registration", () => {
  test("every herd tool registers active by default", () => {
    const registered: Array<{ name: string; defaultInactive?: boolean }> = [];
    const fakePi = {
      arktype: ((shape: unknown) => shape) as never,
      registerTool: (definition: { name: string; defaultInactive?: boolean }) => {
        registered.push(definition);
      },
      on: () => {},
      logger: { warn: () => {} },
    };
    herdTools(fakePi as never);
    expect(registered.map((tool) => tool.name)).toEqual([...HERD_TOOL_NAMES]);
    expect(registered.every((tool) => tool.defaultInactive !== true)).toBe(true);
  });
});
