/**
 * Git primitives for the merge queue.
 *
 * Every mutating command is explicit: `--no-ff` merges, compare-and-swap
 * `update-ref`, and no force flag anywhere. A failed command is returned, not
 * retried; the caller decides whether it is a conflict, a stale tip or an
 * ordinary failure.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { IntegrationConflictFile, IntegrationConflictHunk } from "../../core/src/index";
import { IntegrationError } from "./errors";
import type { GitResult, GitRunner } from "./types";

export function defaultGitRunner(args: readonly string[], cwd: string): GitResult {
  try {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "herdctl",
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "herdctl@localhost",
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "herdctl",
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "herdctl@localhost",
      },
    });
    return {
      ok: result.exitCode === 0,
      code: result.exitCode ?? -1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  } catch (error) {
    throw new IntegrationError(
      "git_unavailable",
      `cannot execute git: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const FORBIDDEN_GIT_FLAGS: Readonly<Record<string, true>> = {
  "--force": true,
  "-f": true,
  "--force-with-lease": true,
  "--force-if-includes": true,
};

/** Defence in depth: the queue never asks git to rewrite history. */
export function assertNoForce(args: readonly string[]): void {
  for (const arg of args) {
    if (FORBIDDEN_GIT_FLAGS[arg] === true) {
      throw new IntegrationError("force_refused", `refusing to run git with "${arg}"`);
    }
  }
}

export class Git {
  constructor(private readonly runner: GitRunner) {}

  async run(args: readonly string[], cwd: string): Promise<GitResult> {
    assertNoForce(args);
    return this.runner(args, cwd);
  }

  /** Resolve a ref/commit, or null when it does not exist (never throws). */
  async resolve(cwd: string, ref: string): Promise<string | null> {
    const result = await this.run(["rev-parse", "--verify", `${ref}^{commit}`], cwd);
    return result.ok ? result.stdout.trim() : null;
  }

  async resolveBranch(cwd: string, branch: string): Promise<string | null> {
    const direct = await this.resolve(cwd, branch);
    if (direct !== null) return direct;
    return this.resolve(cwd, `refs/heads/${branch}`);
  }

  async head(cwd: string): Promise<string | null> {
    const result = await this.run(["rev-parse", "--verify", "HEAD"], cwd);
    return result.ok ? result.stdout.trim() : null;
  }

  async branchName(cwd: string): Promise<string | null> {
    const result = await this.run(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    if (!result.ok) return null;
    const name = result.stdout.trim();
    return name === "" || name === "HEAD" ? null : name;
  }

  async status(cwd: string): Promise<{ clean: boolean; paths: string[] }> {
    const result = await this.run(
      ["status", "--porcelain=v1", "--untracked-files=normal"],
      cwd,
    );
    if (!result.ok) {
      throw new IntegrationError(
        "git_status_failed",
        `git status failed in "${cwd}"`,
        result.stderr.trim(),
      );
    }
    const paths = result.stdout
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter((line) => line.length > 0);
    return { clean: paths.length === 0, paths };
  }

  async listWorktrees(
    cwd: string,
  ): Promise<Array<{ path: string; branch: string | null; head: string | null }>> {
    const result = await this.run(["worktree", "list", "--porcelain"], cwd);
    if (!result.ok) {
      throw new IntegrationError(
        "git_worktree_list_failed",
        `cannot list worktrees in "${cwd}"`,
        result.stderr.trim(),
      );
    }
    const entries: Array<{ path: string; branch: string | null; head: string | null }> = [];
    let current: { path: string; branch: string | null; head: string | null } | null = null;
    const flush = (): void => {
      if (current !== null) entries.push(current);
      current = null;
    };
    for (const line of result.stdout.split("\n")) {
      if (line.length === 0) {
        flush();
        continue;
      }
      const separator = line.indexOf(" ");
      const key = separator === -1 ? line : line.slice(0, separator);
      const value = separator === -1 ? "" : line.slice(separator + 1);
      if (key === "worktree") {
        flush();
        current = { path: value, branch: null, head: null };
      } else if (key === "branch" && current !== null) {
        current.branch = value.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : value;
      } else if (key === "HEAD" && current !== null) {
        current.head = value;
      }
    }
    flush();
    return entries;
  }

  async parentCount(cwd: string, commit: string): Promise<number> {
    const result = await this.run(["rev-list", "--parents", "-n", "1", commit], cwd);
    if (!result.ok) return 0;
    return Math.max(0, result.stdout.trim().split(/\s+/).length - 1);
  }

  /** Atomically move a ref only when it still points at `expected`. */
  async compareAndSwap(cwd: string, ref: string, next: string, expected: string): Promise<GitResult> {
    return this.run(["update-ref", ref, next, expected], cwd);
  }

  async remoteBranch(cwd: string, remote: string, branch: string): Promise<string | null> {
    const result = await this.run(["ls-remote", "--heads", remote, `refs/heads/${branch}`], cwd);
    if (!result.ok) {
      throw new IntegrationError(
        "git_remote_failed",
        `cannot read "${remote}"`,
        result.stderr.trim(),
      );
    }
    const line = result.stdout.trim().split("\n")[0] ?? "";
    const sha = line.split(/\s+/)[0] ?? "";
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  }

  async push(cwd: string, remote: string, branch: string): Promise<GitResult> {
    return this.run(
      ["push", "--porcelain", remote, `refs/heads/${branch}:refs/heads/${branch}`],
      cwd,
    );
  }
}

/** Move an occupied path aside; uncommitted/conflicted work is never deleted. */
export function quarantinePath(path: string, attemptDir: string): string | null {
  if (!existsSync(path)) return null;
  let index = 1;
  let target = join(attemptDir, `wt.quarantine-${index}`);
  while (existsSync(target)) {
    index += 1;
    target = join(attemptDir, `wt.quarantine-${index}`);
  }
  renameSync(path, target);
  writeFileSync(
    join(attemptDir, `wt.quarantine-${index}.json`),
    `${JSON.stringify({ reason: "integration path was occupied", original: path }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return target;
}

export interface ConflictMarkerHunk extends IntegrationConflictHunk {}

/** Line ranges of git conflict markers. Exact, 1-based, never guessed. */
export function parseConflictMarkers(text: string): ConflictMarkerHunk[] {
  const hunks: ConflictMarkerHunk[] = [];
  const lines = text.split("\n");
  let current: { startLine: number; oursLabel: string } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.startsWith("<<<<<<<")) {
      current = { startLine: index + 1, oursLabel: line.slice(7).trim() };
      continue;
    }
    if (current !== null && line.startsWith(">>>>>>>")) {
      hunks.push({
        startLine: current.startLine,
        endLine: index + 1,
        oursLabel: current.oursLabel,
        theirsLabel: line.slice(7).trim(),
      });
      current = null;
    }
  }
  return hunks;
}

function safeRead(worktree: string, path: string): string | null {
  if (path.length === 0 || isAbsolute(path)) return null;
  const root = resolve(worktree);
  const target = resolve(root, path);
  if (!target.startsWith(`${root}${sep}`)) return null;
  try {
    const bytes = readFileSync(target);
    // Binary files have no conflict markers; the unmerged stages are enough.
    if (bytes.includes(0)) return null;
    return bytes.toString("utf8");
  } catch {
    return null;
  }
}

interface UnmergedStage {
  path: string;
  stages: Set<"base" | "ours" | "theirs">;
}

/**
 * Exact conflicted files and hunks from the integration worktree. The file
 * list comes from git's unmerged index, not from parsing merge output.
 */
export async function readConflictFiles(
  git: Git,
  worktree: string,
): Promise<IntegrationConflictFile[]> {
  const unmerged = await git.run(["diff", "--name-only", "--diff-filter=U", "-z"], worktree);
  if (!unmerged.ok) {
    throw new IntegrationError(
      "git_conflict_read_failed",
      `cannot list conflicted files in "${worktree}"`,
      unmerged.stderr.trim(),
    );
  }
  const paths = unmerged.stdout
    .split("\0")
    .map((path) => path.trim())
    .filter((path) => path.length > 0);

  const stages = new Map<string, UnmergedStage>();
  const ls = await git.run(["ls-files", "-u", "-z"], worktree);
  if (ls.ok) {
    for (const entry of ls.stdout.split("\0")) {
      if (entry.length === 0) continue;
      const [meta, ...rest] = entry.split("\t");
      const path = rest.join("\t");
      if (path.length === 0 || meta === undefined) continue;
      const parts = meta.split(/\s+/);
      const stageNumber = Number(parts[2]);
      const stage =
        stageNumber === 1 ? "base" : stageNumber === 2 ? "ours" : stageNumber === 3 ? "theirs" : null;
      if (stage === null) continue;
      const existing = stages.get(path) ?? { path, stages: new Set() };
      existing.stages.add(stage);
      stages.set(path, existing);
    }
  }

  return paths.sort().map((path) => {
    const text = safeRead(worktree, path);
    return {
      path,
      stages: [...(stages.get(path)?.stages ?? [])].sort(),
      hunks: text === null ? [] : parseConflictMarkers(text),
    };
  });
}
