import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForDaemon, waitForDaemonStop } from "../src/daemon";
import { initGitRepo, tempDir } from "./support/scheduler-fixture";

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

function temp(prefix: string): string {
  const dir = tempDir(prefix);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "wp11",
      GIT_AUTHOR_EMAIL: "wp11@example.invalid",
      GIT_COMMITTER_NAME: "wp11",
      GIT_COMMITTER_EMAIL: "wp11@example.invalid",
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

function commitFiles(
  repo: string,
  branch: string,
  base: string,
  files: Record<string, string>,
  message: string,
): string {
  git(repo, ["checkout", "-B", branch, base]);
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(repo, path);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string, env: Record<string, string>): RunResult {
  const result = Bun.spawnSync([process.execPath, "run", CLI, ...args], {
    cwd,
    env: { ...process.env, ...env, USER: "checker" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function ok(result: RunResult, label: string): string {
  if (result.code !== 0) {
    throw new Error(`${label} failed (${result.code}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function json<T>(result: RunResult, label: string): T {
  return JSON.parse(ok(result, label)) as T;
}

interface CliItem {
  itemId: string;
  status: string;
  target: string;
  candidate: { sha: string };
  conflict: { files: { path: string }[] } | null;
  integrated: { integratedSha: string } | null;
  reverted: { newTargetSha: string } | null;
  approval: {
    merge: { taskId: string; scope: string[] } | null;
    revert: { taskId: string; scope: string[] } | null;
  };
}

describe("integrate CLI over a real daemon", () => {
  test("two branches: prepare, conflict manifest, approval, integrate and revert", async () => {
    const root = temp("herdctl-integrate-cli-");
    const repo = join(root, "repo");
    const state = join(root, "state");
    mkdirSync(repo, { recursive: true });
    mkdirSync(state, { recursive: true });
    initGitRepo(repo);
    writeFileSync(join(repo, "shared.txt"), "base\n");
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-m", "seed shared"]);
    const seed = git(repo, ["rev-parse", "HEAD"]);
    const targetSha = commitFiles(
      repo,
      "herd/target",
      seed,
      { "shared.txt": "target\n" },
      "target change",
    );
    const clean = commitFiles(repo, "cand-clean", seed, { "clean.txt": "clean\n" }, "clean work");
    const conflict = commitFiles(
      repo,
      "cand-conflict",
      seed,
      { "shared.txt": "candidate\n" },
      "conflicting work",
    );
    git(repo, ["checkout", "main"]);

    const socket = join(state, "daemon.sock");
    const dbPath = join(state, "events.db");
    const env = {
      HERD_STATE_DIR: join(root, "state-root"),
      HERD_DB: dbPath,
      HERD_SOCKET: socket,
    };
    const daemon = Bun.spawn([process.execPath, "run", CLI, "up", "--foreground"], {
      cwd: repo,
      env: { ...process.env, ...env },
      stdout: "ignore",
      stderr: "ignore",
    });
    cleanup.push(() => {
      try {
        daemon.kill();
      } catch {
        // already stopped
      }
    });
    expect(await waitForDaemon(socket, 10_000)).toBe(true);

    ok(runCli(["integrate", "enqueue", "--project", "demo", "--target", "herd/target",
      "--candidate", "cand-clean", "--check", "true", "--json"], repo, env), "enqueue clean");
    ok(runCli(["integrate", "enqueue", "--project", "demo", "--target", "herd/target",
      "--candidate", "cand-conflict", "--check", "true", "--json"], repo, env), "enqueue conflict");

    const list = json<{ items: CliItem[] }>(
      runCli(["integrate", "list", "--json"], repo, env),
      "list",
    );
    expect(list.items).toHaveLength(2);
    const cleanId = list.items.find((item) => item.candidate.sha === clean)!.itemId;
    const conflictId = list.items.find((item) => item.candidate.sha === conflict)!.itemId;

    const preparedClean = json<CliItem>(
      runCli(["integrate", "prepare", cleanId, "--json"], repo, env),
      "prepare clean",
    );
    expect(preparedClean.status).toBe("prepared");
    const preparedConflict = json<CliItem>(
      runCli(["integrate", "prepare", conflictId, "--json"], repo, env),
      "prepare conflict",
    );
    expect(preparedConflict.status).toBe("blocked");
    expect(preparedConflict.conflict?.files.map((file) => file.path)).toEqual(["shared.txt"]);

    const mergeApproval = json<{ token: string | null }>(
      runCli(["integrate", "approve", cleanId, "--for", "merge", "--yes", "--json"], repo, env),
      "approve merge",
    );
    expect(mergeApproval.token).toBeString();

    const applied = json<CliItem>(
      runCli(["integrate", "apply", cleanId, "--token", mergeApproval.token!, "--json"], repo, env),
      "apply",
    );
    expect(applied.status).toBe("integrated");
    const integratedSha = applied.integrated?.integratedSha;
    expect(integratedSha).toBeString();
    expect(git(repo, ["rev-parse", "herd/target"])).toBe(integratedSha!);

    const revertApproval = json<{ token: string | null }>(
      runCli(["integrate", "approve", cleanId, "--for", "revert", "--yes", "--json"], repo, env),
      "approve revert",
    );
    expect(revertApproval.token).toBeString();
    const reverted = json<CliItem>(
      runCli(["integrate", "revert", cleanId, "--token", revertApproval.token!,
        "--reason", "cli drill", "--json"], repo, env),
      "revert",
    );
    expect(reverted.status).toBe("reverted");
    const targetNow = git(repo, ["rev-parse", "herd/target"]);
    expect(targetNow).toBe(reverted.reverted?.newTargetSha ?? "");
    expect(targetNow).not.toBe(integratedSha!);

    const help = ok(runCli(["integrate", "--help"], repo, env), "help");
    expect(help).toContain("enqueue");
    expect(help).toContain("approve");

    ok(runCli(["down", "--socket", socket], repo, env), "down");
    expect(await waitForDaemonStop(socket, 5000)).toBe(true);

    const doctor = runCli(["doctor", "--invariants", "--store", dbPath], repo, env);
    expect(doctor.code).toBe(0);
    const stats = runCli(["stats", "--store", dbPath], repo, env);
    expect(stats.code).toBe(0);
    expect(stats.stdout).toContain("integration.queued");
    expect(stats.stdout).toContain("integration.reverted");
    expect(stats.stdout).toContain("projection: ok");
  }, 30_000);

  test("prepare waits past the default RPC timeout for slow checks", async () => {
    const root = temp("herdctl-integrate-slow-");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const seed = initGitRepo(repo, "a.txt");
    git(repo, ["branch", "feature", seed]);
    git(repo, ["checkout", "feature"]);
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(repo, ["add", "b.txt"]);
    git(repo, ["commit", "-m", "feature"]);
    git(repo, ["checkout", "main"]);

    const state = join(root, "state");
    const socket = join(state, "daemon.sock");
    const dbPath = join(state, "events.db");
    const env = {
      HERD_STATE_DIR: join(root, "state-root"),
      HERD_DB: dbPath,
      HERD_SOCKET: socket,
    };
    const daemon = Bun.spawn([process.execPath, "run", CLI, "up", "--foreground"], {
      cwd: repo,
      env: { ...process.env, ...env },
      stdout: "ignore",
      stderr: "ignore",
    });
    cleanup.push(() => {
      try {
        daemon.kill();
      } catch {
        // already stopped
      }
    });
    expect(await waitForDaemon(socket, 10_000)).toBe(true);

    const enqueued = ok(
      runCli(
        ["integrate", "enqueue", "--project", "slow", "--target", "main",
          "--candidate", "feature", "--check", "sleep 6", "--json"],
        repo,
        env,
      ),
      "enqueue slow",
    );
    const itemId = (JSON.parse(enqueued) as CliItem).itemId;
    const started = Date.now();
    const prepared = json<CliItem>(
      runCli(["integrate", "prepare", itemId, "--project", "slow", "--json"], repo, env),
      "prepare slow",
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(6000);
    expect(prepared.status).toBe("prepared");

    ok(runCli(["down", "--socket", socket], repo, env), "down");
    expect(await waitForDaemonStop(socket, 5000)).toBe(true);
  }, 60_000);
});
