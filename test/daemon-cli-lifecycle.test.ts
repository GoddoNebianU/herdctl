import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callOnce } from "../packages/daemon/src/index";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

function spawnCli(args: string[], cwd: string, extra: Record<string, string>): Promise<CliResult> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key === "HERD_STATE_DIR" ||
      key === "HERD_PLAN" ||
      key === "HERD_SOCKET" ||
      key === "HERD_DB" ||
      key === "XDG_DATA_HOME"
    ) {
      continue;
    }
    env[key] = value;
  }
  env.NO_COLOR = "1";
  Object.assign(env, extra);
  const child = Bun.spawn([process.execPath, "run", CLI, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, code]) => ({ code: code ?? 1, stdout, stderr }));
}

describe("CLI daemon lifecycle", () => {
  test("up detaches, serves reads, is idempotent, survives restart and stops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-cli-daemon-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, "state");
    const socketPath = join(dir, "daemon.sock");
    const dbPath = join(dir, "events.db");
    const env = { HERD_STATE_DIR: root, HERD_SOCKET: socketPath, HERD_DB: dbPath };
    cleanup.push(async () => {
      await callOnce(socketPath, "daemon.shutdown", undefined, {
        connectTimeoutMs: 500,
        timeoutMs: 500,
      }).catch(() => {});
    });

    const up = await spawnCli(["up", "--json", "--socket", socketPath, "--db", dbPath], dir, env);
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    const started = JSON.parse(up.stdout) as Record<string, unknown>;
    expect(started.running).toBe(true);
    expect(started.socket).toBe(socketPath);

    const again = await spawnCli(["up", "--json", "--socket", socketPath, "--db", dbPath], dir, env);
    expect((JSON.parse(again.stdout) as Record<string, unknown>).already).toBe(true);

    const planPath = join(dir, "plan.json");
    writeFileSync(
      planPath,
      JSON.stringify({
        version: 1,
        project: "alpha",
        nodes: [{ id: "alpha", title: "Alpha", role: "implement" }],
      }),
    );
    const listing = await spawnCli(
      ["task", "list", "--file", planPath, "--socket", socketPath],
      dir,
      env,
    );
    expect(listing.code).toBe(0);
    expect(listing.stdout).toContain("alpha");
    expect(listing.stdout).toContain("not started");

    const fleet = await spawnCli(["status", "--socket", socketPath], dir, env);
    expect(fleet.code).toBe(0);
    expect(fleet.stdout).toContain("no tasks in the event store");

    const down = await spawnCli(["down", "--json", "--socket", socketPath], dir, env);
    expect((JSON.parse(down.stdout) as Record<string, unknown>).stopped).toBe(true);

    const restarted = await spawnCli(
      ["up", "--json", "--socket", socketPath, "--db", dbPath],
      dir,
      env,
    );
    expect((JSON.parse(restarted.stdout) as Record<string, unknown>).already).toBe(false);

    const afterRestart = await spawnCli(
      ["task", "list", "--file", planPath, "--socket", socketPath],
      dir,
      env,
    );
    expect(afterRestart.code).toBe(0);

    const finalDown = await spawnCli(["down", "--json", "--socket", socketPath], dir, env);
    expect((JSON.parse(finalDown.stdout) as Record<string, unknown>).stopped).toBe(true);
  }, 30000);
});
