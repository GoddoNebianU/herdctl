import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanGroup } from "../packages/transport/src/proc";
import {
  checkEnvironment,
  runChecks,
} from "../packages/verify/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const dirs: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-check-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("check runner", () => {
  test("captures stdout, stderr, exit codes and digests", async () => {
    const worktree = temp();
    const evidence = join(temp(), "evidence");
    const results = await runChecks({
      cwd: worktree,
      checks: [
        { name: "ok", command: "printf hello" },
        { name: "bad", command: "printf boom >&2; exit 7" },
      ],
      timeoutMs: 5_000,
      logDir: evidence,
      now: () => TS,
    });

    expect(results).toHaveLength(2);
    expect(results[0]!.exitCode).toBe(0);
    expect(results[0]!.timedOut).toBe(false);
    expect(readFileSync(join(evidence, results[0]!.stdoutPath), "utf8")).toBe("hello");
    expect(results[0]!.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(results[0]!.stdoutSha256).toMatch(/^[0-9a-f]{64}$/);

    expect(results[1]!.exitCode).toBe(7);
    expect(readFileSync(join(evidence, results[1]!.stderrPath), "utf8")).toBe("boom");
    expect(results[1]!.evidenceHash).not.toBe(results[0]!.evidenceHash);
  });

  test("a SIGTERM-ignoring check is killed as a process group", async () => {
    const worktree = temp();
    const evidence = join(temp(), "evidence");
    const started = Date.now();
    const results = await runChecks({
      cwd: worktree,
      checks: [{ name: "hang", command: "trap '' TERM; sleep 30" }],
      timeoutMs: 300,
      graceMs: 100,
      logDir: evidence,
    });
    const result = results[0]!;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.signal).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.pid).not.toBeNull();
    expect(scanGroup(result.pid!)).toEqual([]);
  });

  test("logs are bounded and keep the tail with a marker", async () => {
    const worktree = temp();
    const evidence = join(temp(), "evidence");
    const results = await runChecks({
      cwd: worktree,
      checks: [{ name: "noisy", command: "yes herdctl | head -c 500000" }],
      timeoutMs: 5_000,
      maxLogBytes: 4_096,
      logDir: evidence,
    });
    const result = results[0]!;
    const path = join(evidence, result.stdoutPath);
    expect(statSync(path).size).toBeLessThanOrEqual(4_096);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdoutBytes).toBeGreaterThan(4_096);
    expect(readFileSync(path, "utf8")).toContain("log cap");
  });

  test("check environment is an allowlist", () => {
    process.env.HERDCTL_SECRET_TEST = "leak-me";
    process.env.HERD_SOCKET = "/tmp/herd.sock";
    try {
      const env = checkEnvironment(
        { FOO: "bar" },
        { taskId: "demo/a", attempt: 2, worktree: "/work" },
      );
      expect(env.CI).toBe("true");
      expect(env.FOO).toBe("bar");
      expect(env.HERD_TASK_ID).toBe("demo/a");
      expect(env.HERD_ATTEMPT).toBe("2");
      expect(env.HERD_SOCKET).toBeUndefined();
      expect(env.HERDCTL_SECRET_TEST).toBeUndefined();
    } finally {
      delete process.env.HERDCTL_SECRET_TEST;
      delete process.env.HERD_SOCKET;
    }
  });
});
