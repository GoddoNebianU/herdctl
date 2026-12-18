import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const action of cleanup.splice(0)) action();
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-read-no-daemon-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(dir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      [
        "HERD_STATE_DIR",
        "HERD_PLAN",
        "HERD_DB",
        "HERD_SOCKET",
        "XDG_DATA_HOME",
        "HERDCTL_PREFERENCES_PATH",
      ].includes(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  env.NO_COLOR = "1";
  env.HERD_STATE_DIR = join(dir, "state");
  env.HERD_SOCKET = join(dir, "dead.sock");
  env.HERDCTL_PREFERENCES_PATH = join(dir, "preferences.json");
  return env;
}

function runCli(args: string[], cwd: string, env: Record<string, string>): CliResult {
  const result = Bun.spawnSync([process.execPath, "run", CLI, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@t"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "README.md"), "x\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-qm", "init"]);
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("read commands without a daemon", () => {
  test("empty state prints empty results and exits 0 without creating a store or socket", () => {
    const dir = workspace();
    const repo = join(dir, "repo");
    initRepo(repo);
    const plan = join(dir, "plan.json");
    writeFileSync(
      plan,
      JSON.stringify({
        version: 1,
        project: "emptycheck",
        nodes: [
          {
            id: "n",
            title: "n",
            role: "research",
            checks: [{ name: "c", run: "true" }],
          },
        ],
      }),
    );
    const env = baseEnv(dir);

    const status = runCli(["status"], repo, env);
    expect({ code: status.code, stderr: status.stderr }).toEqual({ code: 0, stderr: "" });
    expect(status.stdout).toContain("no tasks in the event store");

    const json = runCli(["status", "--json"], repo, env);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual([]);

    const porcelain = runCli(["status", "--porcelain"], repo, env);
    expect(porcelain.code).toBe(0);
    expect(porcelain.stdout).toContain("no tasks in the event store");

    const list = runCli(["task", "list", "--file", plan], repo, env);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("not started");

    const next = runCli(["task", "next", "--file", plan, "--json"], repo, env);
    expect(next.code).toBe(0);
    expect((JSON.parse(next.stdout) as { id: string }[]).map((node) => node.id)).toEqual(["n"]);

    const show = runCli(["task", "show", "n", "--file", plan], repo, env);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("state: not started");

    const taskStatus = runCli(["task", "status", "--file", plan], repo, env);
    expect(taskStatus.code).toBe(0);

    const logs = runCli(["task", "logs", "n", "--file", plan], repo, env);
    expect(logs.code).toBe(0);

    const audit = runCli(["audit"], repo, env);
    expect(audit.code).toBe(0);
    expect(audit.stdout).toContain("no security events");

    const wait = runCli(["wait", "--project", "emptycheck", "--timeout", "5"], repo, env);
    expect({ code: wait.code, stderr: wait.stderr }).toEqual({ code: 0, stderr: "" });
    expect(wait.stdout).toContain("settled: 0 task(s)");

    expect(existsSync(join(dir, "state", "events.db"))).toBe(false);
    expect(existsSync(env.HERD_SOCKET!)).toBe(false);
  });

  test("reads ignore the daemon socket and leave the store file unchanged", () => {
    const dir = workspace();
    const repo = join(dir, "repo");
    initRepo(repo);
    const plan = join(dir, "plan.json");
    writeFileSync(
      plan,
      JSON.stringify({
        version: 1,
        project: "readcheck",
        defaults: { role: "implement", gate: "auto", worktree: ".", on_fail: "block" },
        nodes: [
          {
            id: "ok",
            title: "ok",
            write_scope: ["."],
            checks: [{ name: "c", run: "true" }],
          },
        ],
      }),
    );
    const env = baseEnv(dir);
    const run = runCli(["run", "--file", plan, "--executor", "scripted"], repo, env);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });

    const db = join(dir, "state", "events.db");
    expect(existsSync(db)).toBe(true);
    const before = hashFile(db);

    const connections: number[] = [];
    const listener = Bun.listen<unknown>({
      unix: env.HERD_SOCKET!,
      socket: {
        open: () => {
          connections.push(1);
        },
        data: () => {
          connections.push(1);
        },
      },
    });
    cleanup.push(() => listener.stop(true));

    const status = runCli(["status", "--project", "readcheck", "--porcelain"], repo, env);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("readcheck|ok|succeeded");

    for (const args of [
      ["task", "list", "--file", plan],
      ["task", "show", "ok", "--file", plan],
      ["task", "status", "--file", plan],
      ["task", "next", "--file", plan],
      ["task", "logs", "ok", "--file", plan],
      ["audit", "--json"],
      ["stats", "--store", db],
      ["wait", "--project", "readcheck", "--timeout", "5"],
    ]) {
      const result = runCli(args, repo, env);
      expect({ args, code: result.code, stderr: result.stderr }).toEqual({
        args,
        code: 0,
        stderr: "",
      });
    }

    const audit = runCli(["audit", "--json"], repo, env);
    expect(JSON.parse(audit.stdout)).toMatchObject({
      schema: "herd.audit",
      count: 0,
      events: [],
    });
    expect(connections).toEqual([]);
    expect(hashFile(db)).toBe(before);
    expect(existsSync(`${db}-wal`)).toBe(false);
    expect(existsSync(`${db}-shm`)).toBe(false);
  });

  test("wait and reads work while a run is actively writing the store", async () => {
    const dir = workspace();
    const repo = join(dir, "repo");
    initRepo(repo);
    const plan = join(dir, "plan.json");
    writeFileSync(
      plan,
      JSON.stringify({
        version: 1,
        project: "livecheck",
        defaults: { role: "implement", gate: "auto", worktree: ".", on_fail: "block" },
        nodes: [
          {
            id: "slow",
            title: "slow",
            write_scope: ["."],
            checks: [{ name: "wait", run: "sleep 1" }],
          },
        ],
      }),
    );
    const env = baseEnv(dir);
    const child = Bun.spawn(
      [process.execPath, "run", CLI, "run", "--file", plan, "--executor", "scripted"],
      { cwd: repo, env, stdout: "ignore", stderr: "pipe" },
    );
    cleanup.push(() => {
      try {
        child.kill();
      } catch {
        // already exited
      }
    });

    const db = join(dir, "state", "events.db");
    const deadline = Date.now() + 5000;
    let during: CliResult | null = null;
    while (Date.now() < deadline) {
      if (existsSync(db)) {
        during = runCli(["status", "--project", "livecheck", "--porcelain"], repo, env);
        if (during.code === 0 && during.stdout.includes("livecheck|slow|")) break;
      }
      await Bun.sleep(25);
    }
    expect(existsSync(db)).toBe(true);
    expect(during).not.toBeNull();
    expect({ code: during!.code, stderr: during!.stderr }).toEqual({ code: 0, stderr: "" });
    expect(during!.stdout).toContain("livecheck|slow|");

    const waited = runCli(["wait", "--project", "livecheck", "--timeout", "20"], repo, env);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain("livecheck/slow succeeded");

    const code = await child.exited;
    expect(code).toBe(0);

    const after = runCli(["status", "--project", "livecheck", "--porcelain"], repo, env);
    expect(after.code).toBe(0);
    expect(after.stdout).toContain("livecheck|slow|succeeded");
    expect(existsSync(env.HERD_SOCKET!)).toBe(false);
  }, 30000);
});
