/**
 * Deterministic attempt worktrees (RFC §4.7).
 *
 * Every attempt gets its own git worktree and branch under
 * `<stateDir>/runs/<project>/<node>/<attempt>/wt`. A path is never reused: if
 * something already occupies it (a crashed predecessor, a hand-created dir),
 * it is renamed to `wt.quarantine-<n>` first and the fresh attempt starts from
 * the requested base. Uncommitted work is never deleted automatically.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { PlanNode } from "../../core/src/index";

export class WorktreeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "WorktreeError";
  }
}

export interface WorktreeInspection {
  path: string;
  exists: boolean;
  broken: boolean;
  clean: boolean;
  headSha: string | null;
  changedPaths: string[];
}

export interface PrepareWorktreeInput {
  project: string;
  node: PlanNode;
  attempt: number;
  /** Override the repository that roots this plan node. */
  repo?: string;
  baseRef?: string;
}

export interface PreparedWorktree {
  path: string;
  branch: string;
  baseSha: string;
  headSha: string;
  repo: string;
  attemptDir: string;
  /** Set when a prior occupant was moved aside before this attempt. */
  quarantined: string | null;
}

export interface CleanupOptions {
  /** Remove the attempt directory too (evidence export is the caller's job). */
  removeAttemptDir?: boolean;
}

interface GitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export interface WorktreeManagerOptions {
  stateDir: string;
  repoRoot: string;
  /** Injectable for tests; defaults to `git`. */
  git?: (args: string[], cwd: string) => GitResult;
  now?: () => number;
}

function defaultGit(args: string[], cwd: string): GitResult {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    ok: result.exitCode === 0,
    code: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function digest(value: string, length = 8): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

/** Filesystem- and branch-safe segment that still distinguishes similar ids. */
export function safeSegment(value: string): string {
  const slug = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48);
  return `${slug || "item"}-${digest(value)}`;
}

export class WorktreeManager {
  private readonly git: (args: string[], cwd: string) => GitResult;
  private readonly now: () => number;

  constructor(private readonly options: WorktreeManagerOptions) {
    this.git = options.git ?? defaultGit;
    this.now = options.now ?? (() => Date.now());
  }

  attemptDir(project: string, nodeId: string, attempt: number): string {
    return join(
      this.options.stateDir,
      "runs",
      safeSegment(project),
      safeSegment(nodeId),
      String(attempt),
    );
  }

  branchFor(project: string, nodeId: string, attempt: number): string {
    return `herd/${safeSegment(project)}/${safeSegment(nodeId)}/${attempt}`;
  }

  /** Resolve the repository that roots a plan node, refusing a non-git dir. */
  repoFor(node: PlanNode, override?: string): string {
    if (override !== undefined) {
      if (!this.isGitRepo(override)) {
        throw new WorktreeError("not_a_git_repo", `attempt repo "${override}" is not a git repository`);
      }
      return resolve(override);
    }
    const candidate = resolve(this.options.repoRoot, node.worktree === "" ? "." : node.worktree);
    if (this.isGitRepo(candidate)) return candidate;
    if (this.isGitRepo(this.options.repoRoot)) return resolve(this.options.repoRoot);
    throw new WorktreeError(
      "not_a_git_repo",
      `neither "${candidate}" nor "${this.options.repoRoot}" is a git repository`,
    );
  }

  private isGitRepo(dir: string): boolean {
    if (!existsSync(dir)) return false;
    const result = this.git(["rev-parse", "--is-inside-work-tree"], dir);
    return result.ok && result.stdout.trim() === "true";
  }

  prepare(input: PrepareWorktreeInput): PreparedWorktree {
    const repo = this.repoFor(input.node, input.repo);
    const dir = this.attemptDir(input.project, input.node.id, input.attempt);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "wt");
    let quarantined: string | null = null;
    if (existsSync(path)) {
      quarantined = this.quarantine(dir, "path already occupied when the attempt started");
    }
    const baseRef = input.baseRef ?? "HEAD";
    const base = this.git(["rev-parse", "--verify", `${baseRef}^{commit}`], repo);
    if (!base.ok) {
      throw new WorktreeError(
        "base_unresolved",
        `cannot resolve ${baseRef} in ${repo}`,
        base.stderr.trim(),
      );
    }
    const baseSha = base.stdout.trim();
    const branch = this.branchFor(input.project, input.node.id, input.attempt);
    const branchRef = this.git(["rev-parse", "--verify", `refs/heads/${branch}`], repo);
    if (branchRef.ok) {
      throw new WorktreeError(
        "branch_exists",
        `branch ${branch} already exists; an explicit recovery step is required before it is reused`,
      );
    }
    const added = this.git(["worktree", "add", "-b", branch, path, baseSha], repo);
    if (!added.ok) {
      throw new WorktreeError(
        "worktree_add_failed",
        `git worktree add failed for ${path}`,
        added.stderr.trim() || `exit ${added.code}`,
      );
    }
    const head = this.git(["rev-parse", "HEAD"], path);
    return {
      path,
      branch,
      baseSha,
      headSha: head.ok ? head.stdout.trim() : baseSha,
      repo,
      attemptDir: dir,
      quarantined,
    };
  }

  inspect(path: string): WorktreeInspection {
    if (!existsSync(path)) {
      return { path, exists: false, broken: true, clean: false, headSha: null, changedPaths: [] };
    }
    const inside = this.git(["rev-parse", "--is-inside-work-tree"], path);
    if (!inside.ok) {
      return { path, exists: true, broken: true, clean: false, headSha: null, changedPaths: [] };
    }
    const status = this.git(["status", "--porcelain=v1", "--untracked-files=normal"], path);
    const head = this.git(["rev-parse", "HEAD"], path);
    const changedPaths =
      status.ok && status.stdout.trim().length > 0
        ? status.stdout
            .split("\n")
            .map((line) => line.slice(3).trim())
            .filter((line) => line.length > 0)
        : [];
    return {
      path,
      exists: true,
      broken: !status.ok,
      clean: status.ok && status.stdout.trim().length === 0,
      headSha: head.ok ? head.stdout.trim() : null,
      changedPaths,
    };
  }

  /**
   * Move a worktree aside without deleting it. Returns the quarantine path, or
   * null when there was nothing to move.
   */
  quarantine(attemptDir: string, reason: string): string | null {
    const path = join(attemptDir, "wt");
    if (!existsSync(path)) return null;
    let index = 1;
    let target = join(attemptDir, `wt.quarantine-${index}`);
    const taken = new Set(readdirSync(attemptDir));
    while (taken.has(`wt.quarantine-${index}`)) {
      index += 1;
      target = join(attemptDir, `wt.quarantine-${index}`);
    }
    renameSync(path, target);
    writeFileSync(
      join(attemptDir, `wt.quarantine-${index}.json`),
      `${JSON.stringify({ reason, at: new Date(this.now()).toISOString(), original: path }, null, 2)}\n`,
      { mode: 0o600 },
    );
    return target;
  }

  /** Cleanup is explicit; nothing calls this automatically. */
  cleanup(worktree: { path: string; repo: string }, options: CleanupOptions = {}): void {
    if (existsSync(worktree.path)) {
      const removed = this.git(["worktree", "remove", "--force", worktree.path], worktree.repo);
      if (!removed.ok && existsSync(worktree.path)) {
        rmSync(worktree.path, { recursive: true, force: true });
      }
      const prune = this.git(["worktree", "prune"], worktree.repo);
      void prune;
    }
    if (options.removeAttemptDir === true) {
      const dir = resolve(worktree.path, "..");
      if (dir.includes(`${process.platform === "win32" ? "\\" : "/"}runs${process.platform === "win32" ? "\\" : "/"}`)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  /** Read a quarantine marker for diagnostics, without trusting it. */
  readQuarantine(attemptDir: string): { reason: string; at: string; original: string } | null {
    try {
      const entries = readdirSync(attemptDir).filter((name) => /^wt\.quarantine-\d+\.json$/.test(name));
      if (entries.length === 0) return null;
      const latest = entries.sort().at(-1)!;
      const parsed = JSON.parse(readFileSync(join(attemptDir, latest), "utf8")) as {
        reason?: unknown;
        at?: unknown;
        original?: unknown;
      };
      return {
        reason: typeof parsed.reason === "string" ? parsed.reason : "",
        at: typeof parsed.at === "string" ? parsed.at : "",
        original: typeof parsed.original === "string" ? parsed.original : "",
      };
    } catch {
      return null;
    }
  }
}

/** True when a recorded attempt worktree path is obviously unsafe to remove. */
export function isManagedAttemptPath(path: string, stateDir: string): boolean {
  const root = resolve(stateDir, "runs");
  const target = resolve(path);
  if (!isAbsolute(target)) return false;
  return target.startsWith(`${root}/`) || target === root;
}
