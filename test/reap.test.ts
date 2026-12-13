import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentStatus } from "../src/agents";
import {
  currentSession,
  executeReap,
  selectReapable,
  sessionWindowCounts,
} from "../src/reap";
import {
  buildSpawnCommand,
  readSessionMarker,
  removeSessionMarker,
  sessionMarkerPath,
  writeSessionMarker,
} from "../src/session";
import type { Pane } from "../src/tmux";

function agent(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    name: "alpha",
    target: "%1",
    paneId: "%1",
    session: "alpha",
    window: "alpha:0",
    windowIndex: 0,
    windowName: "alpha",
    paneIndex: 0,
    pid: 100,
    dir: "/tmp/alpha",
    command: "bun",
    title: "π > alpha",
    task: "alpha",
    state: "idle",
    elapsed: "5m",
    elapsedSeconds: 300,
    attached: false,
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("selectReapable", () => {
  test("only idle agents at or above the threshold qualify", () => {
    const agents = [
      agent({ name: "old", session: "old", elapsedSeconds: 900 }),
      agent({ name: "fresh", session: "fresh", elapsedSeconds: 30 }),
      agent({ name: "busy", session: "busy", state: "busy" }),
      agent({ name: "blocked", session: "blocked", state: "blocked" }),
      agent({ name: "unknown", session: "unknown", state: "unknown" }),
      agent({ name: "timeless", session: "timeless", elapsedSeconds: undefined }),
    ];
    const selection = selectReapable(agents, { idleMinutes: 5 });
    expect(selection.kill.map((entry) => entry.name)).toEqual(["old"]);
    expect(selection.skipped.map((entry) => entry.name)).toEqual([
      "fresh",
      "busy",
      "blocked",
      "unknown",
      "timeless",
    ]);
    expect(selection.skipped[0]!.reason).toContain("5m");
    expect(selection.skipped[1]!.reason).toBe("state=busy");
  });

  test("keep, current session and multi-window sessions never qualify", () => {
    const agents = [
      agent({ name: "kept", session: "kept" }),
      agent({ name: "here", session: "here" }),
      agent({ name: "group", session: "group", windowIndex: 2 }),
    ];
    const selection = selectReapable(agents, {
      keep: ["kept"],
      currentSession: "here",
      windowCounts: new Map([["group", 3]]),
    });
    expect(selection.kill).toHaveLength(0);
    expect(selection.skipped.map((entry) => entry.reason)).toEqual([
      "kept (--keep)",
      "current session",
      "multi-window session (3 windows)",
    ]);
  });

  test("a session is selected once even with split panes", () => {
    const agents = [
      agent({ name: "split", session: "split", paneId: "%1", pid: 1 }),
      agent({ name: "split", session: "split", paneId: "%2", pid: 2 }),
    ];
    const selection = selectReapable(agents, {});
    expect(selection.kill.map((entry) => entry.session)).toEqual(["split"]);
    expect(selection.skipped[0]!.reason).toBe("session already selected");
  });

  test("idle minutes defaults to zero", () => {
    const selection = selectReapable([agent({ elapsedSeconds: 0 })], {});
    expect(selection.kill).toHaveLength(1);
  });

  test("idle agents without elapsed qualify at threshold zero", () => {
    const selection = selectReapable(
      [agent({ elapsed: undefined, elapsedSeconds: undefined, sessionCreatedAt: undefined })],
      {},
    );
    expect(selection.kill.map((entry) => entry.session)).toEqual(["alpha"]);
    expect(selection.skipped).toEqual([]);
  });

  test("idle agents without elapsed fall back to session age", () => {
    const now = Date.UTC(2026, 0, 1);
    const nowSeconds = Math.floor(now / 1000);
    const selection = selectReapable(
      [
        agent({ name: "old", session: "old", elapsed: undefined, elapsedSeconds: undefined, sessionCreatedAt: nowSeconds - 20 * 60 }),
        agent({ name: "fresh", session: "fresh", elapsed: undefined, elapsedSeconds: undefined, sessionCreatedAt: nowSeconds - 5 * 60 }),
      ],
      { idleMinutes: 10, now },
    );
    expect(selection.kill.map((entry) => entry.session)).toEqual(["old"]);
    expect(selection.skipped).toEqual([{ name: "fresh", session: "fresh", reason: "idle 5m < 10m" }]);
  });

  test("idle agents without elapsed or session age are skipped past threshold zero", () => {
    const selection = selectReapable(
      [agent({ elapsed: undefined, elapsedSeconds: undefined, sessionCreatedAt: undefined })],
      { idleMinutes: 10 },
    );
    expect(selection.kill).toHaveLength(0);
    expect(selection.skipped.map((entry) => entry.reason)).toEqual(["no idle duration"]);
  });

  test("keep, current and multi-window still win without elapsed", () => {
    const stale = { elapsed: undefined, elapsedSeconds: undefined, sessionCreatedAt: 1 };
    const selection = selectReapable(
      [
        agent({ name: "kept", session: "kept", ...stale }),
        agent({ name: "here", session: "here", ...stale }),
        agent({ name: "group", session: "group", ...stale }),
      ],
      { keep: ["kept"], currentSession: "here", windowCounts: new Map([["group", 2]]), idleMinutes: 10 },
    );
    expect(selection.kill).toHaveLength(0);
    expect(selection.skipped.map((entry) => entry.reason)).toEqual([
      "kept (--keep)",
      "current session",
      "multi-window session (2 windows)",
    ]);
  });
});

describe("executeReap", () => {
  test("dry run reports the selection without calling kill", () => {
    const agents = [agent({ name: "one", session: "one" }), agent({ name: "two", session: "two", state: "busy" })];
    const selection = selectReapable(agents, {});
    const calls: string[] = [];
    const report = executeReap(selection, true, (session) => {
      calls.push(session);
      return { ok: true, stdout: "", stderr: "" };
    });
    expect(calls).toEqual([]);
    expect(report).toEqual({
      killed: ["one"],
      skipped: [{ name: "two", session: "two", reason: "state=busy" }],
      dryRun: true,
    });
  });

  test("kills only selected sessions and records failures", () => {
    const agents = [agent({ name: "one", session: "one" }), agent({ name: "two", session: "two" })];
    const selection = selectReapable(agents, {});
    const calls: string[] = [];
    const report = executeReap(selection, false, (session) => {
      calls.push(session);
      return session === "two"
        ? { ok: false, stdout: "", stderr: "can't find session: two" }
        : { ok: true, stdout: "", stderr: "" };
    });
    expect(calls).toEqual(["one", "two"]);
    expect(report.killed).toEqual(["one"]);
    expect(report.skipped).toEqual([
      { name: "two", session: "two", reason: "kill failed: can't find session: two" },
    ]);
    expect(JSON.parse(JSON.stringify(report))).toMatchObject({ killed: ["one"], skipped: [{}], dryRun: false });
  });
});

describe("sessionWindowCounts", () => {
  test("counts distinct windows per session", () => {
    const pane = (session: string, windowIndex: number): Pane => ({
      session,
      windowIndex,
      windowName: `${session}${windowIndex}`,
      paneIndex: 0,
      paneId: `%${session}${windowIndex}`,
      pid: 1,
      command: "bun",
      path: "/tmp",
      attached: false,
      title: "π > x",
    });
    const counts = sessionWindowCounts([pane("a", 0), pane("a", 0), pane("a", 1), pane("b", 0)]);
    expect(counts.get("a")).toBe(2);
    expect(counts.get("b")).toBe(1);
  });
});

describe("currentSession", () => {
  test("returns null for an invalid pane target", () => {
    expect(currentSession({ TMUX_PANE: "%999999" })).toBeNull();
  });
});

describe("ephemeral spawn", () => {
  test("buildSpawnCommand injects the auto-exit environment", () => {
    const command = buildSpawnCommand({
      prompt: "do it",
      autoApprove: true,
      ephemeral: true,
      agentName: "worker-1",
      model: "deepseek-chat",
    });
    expect(command).toContain("HERD_AUTO_EXIT=1");
    expect(command).toContain("HERD_AGENT_NAME='worker-1'");
    expect(command).toContain("omp --auto-approve --model 'deepseek-chat'");
    expect(command).not.toContain("--hook");
  });

  test("interactive spawn keeps the plain omp command", () => {
    const command = buildSpawnCommand({ prompt: "stay", autoApprove: false });
    expect(command).toBe("omp 'stay'");
    expect(command).not.toContain("HERD_AUTO_EXIT");
  });

  test("writes, reads and removes the session marker", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-marker-"));
    const env = { HERD_STATE_DIR: dir };
    try {
      const path = writeSessionMarker(
        {
          name: "worker",
          dir: "/tmp/project",
          prompt: "do it",
          target: "worker:0.0",
          ephemeral: true,
          createdAt: "2026-12-13T00:00:00.000Z",
        },
        env,
      );
      expect(path).toBe(sessionMarkerPath("worker", env));
      expect(path).toBe(join(dir, "sessions", "worker.json"));
      expect(existsSync(path)).toBe(true);
      expect(readSessionMarker("worker", env)?.target).toBe("worker:0.0");
      expect(removeSessionMarker("worker", env)).toBe(true);
      expect(removeSessionMarker("worker", env)).toBe(false);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the idle hook exits a terminal turn and removes the marker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-hook-"));
    const marker = sessionMarkerPath("hook-worker", { HERD_STATE_DIR: dir });
    writeSessionMarker(
      {
        name: "hook-worker",
        dir: "/tmp/project",
        prompt: "do it",
        ephemeral: true,
        createdAt: new Date().toISOString(),
      },
      { HERD_STATE_DIR: dir },
    );
    const spool = join(dir, "spool.panes");
    const script = join(dir, "run-hook.mjs");
    const hookPath = resolve("hooks/herdctl-idle.ts");
    writeFileSync(
      script,
      [
        `import hook from ${JSON.stringify(hookPath)};`,
        "const handlers = [];",
        "hook({ on: (_name, fn) => handlers.push(fn) });",
        "handlers[0]({ willContinue: false, awaitingAsyncWork: false });",
        "// Integration fixture: the hook's own 100ms exit timer is under test.",
        "setTimeout(() => process.exit(7), 2000);",
        "",
      ].join("\n"),
    );
    try {
      const proc = Bun.spawnSync(["bun", script], {
        env: {
          ...process.env,
          HERD_STATE_DIR: dir,
          HERD_AUTO_EXIT: "1",
          HERD_AGENT_NAME: "hook-worker",
          HERDCTL_SPOOL: spool,
          TMUX_PANE: "%99",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      expect(proc.exitCode).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(spool, "utf8")).toBe("%99\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a single-command tmux session disappears after the command exits", () => {
    if (!Bun.which("tmux")) return;
    const socket = `herdctl-test-${process.pid}-${Date.now().toString(36)}`;
    const run = (...args: string[]) =>
      Bun.spawnSync(["tmux", "-L", socket, ...args], { stdout: "pipe", stderr: "pipe" });
    try {
      expect(run("new-session", "-d", "-s", "eph", "HERD_AUTO_EXIT=1 sh -c 'sleep 0.1'").exitCode).toBe(0);
      let gone = false;
      // Integration test against real tmux: poll the session existence condition.
      for (let attempt = 0; attempt < 40 && !gone; attempt += 1) {
        gone = run("has-session", "-t", "eph").exitCode !== 0;
        if (!gone) Bun.sleepSync(50);
      }
      expect(gone).toBe(true);
    } finally {
      run("kill-server");
    }
  }, 10_000);
});
