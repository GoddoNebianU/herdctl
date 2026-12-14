/**
 * Retention garbage collection for attempt worktrees and evidence directories.
 *
 * Events are kept forever. Worktrees older than the worktree window are
 * removed only when the attempt is terminal, no lease is live, the path is
 * managed under `<state root>/runs`, and the git worktree is clean; dirty work
 * is skipped instead of deleted. Evidence directories older than the log
 * window are removed. Artifacts are kept while referenced.
 */
import { existsSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isManagedAttemptPath } from "../packages/scheduler/src/index";
import type { AttemptRecord, EventStore } from "../packages/store/src/index";
import { RETENTION_POLICY } from "./observability";

const TERMINAL_ATTEMPT_STATES: Readonly<Record<string, true>> = {
  succeeded: true,
  failed: true,
  canceled: true,
  lost: true,
};

const TERMINAL_TASK_STATES: Readonly<Record<string, true>> = {
  succeeded: true,
  failed: true,
  canceled: true,
  skipped: true,
};

const DAY_MS = 24 * 60 * 60 * 1000;

export interface GcOptions {
  store: EventStore;
  storePath: string;
  nowMs?: number;
  worktreeDays?: number;
  logDays?: number;
  dryRun?: boolean;
}

export interface GcAttemptResult {
  taskId: string;
  attempt: number;
  state: string;
  worktree: string | null;
  worktreeAction:
    | "none"
    | "missing"
    | "active"
    | "recent"
    | "dirty"
    | "unmanaged"
    | "removed"
    | "would_remove"
    | "failed";
  evidenceDir: string | null;
  evidenceAction: "none" | "active" | "recent" | "removed" | "would_remove" | "failed";
  detail?: string;
}

export interface GcReport {
  dryRun: boolean;
  stateRoot: string;
  now: string;
  worktreeDays: number;
  logDays: number;
  prunedRepos: string[];
  attempts: GcAttemptResult[];
  removedWorktrees: number;
  removedEvidence: number;
}

interface GitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: readonly string[]): GitResult {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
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

function parseDays(value: number | undefined, fallback: number, label: string): number {
  const days = value ?? fallback;
  if (!Number.isFinite(days) || days < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
  return days;
}

function timestampOf(attempt: AttemptRecord): number | null {
  const raw = attempt.endedAt ?? attempt.startedAt;
  if (raw === null) return null;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

export function collectGarbage(options: GcOptions): GcReport {
  const nowMs = options.nowMs ?? Date.now();
  const worktreeDays = parseDays(options.worktreeDays, RETENTION_POLICY.worktreesDays, "worktreeDays");
  const logDays = parseDays(options.logDays, RETENTION_POLICY.logsDays, "logDays");
  const worktreeCutoff = nowMs - worktreeDays * DAY_MS;
  const logCutoff = nowMs - logDays * DAY_MS;
  const stateRoot = dirname(resolve(options.storePath));
  const evidenceRoot = join(stateRoot, "evidence");
  const dryRun = options.dryRun === true;
  const activeTasks = new Set(options.store.listLeases().map((lease) => lease.taskId));
  const repos = new Set<string>();
  const attempts: GcAttemptResult[] = [];
  let removedWorktrees = 0;
  let removedEvidence = 0;

  for (const attempt of options.store.listAttempts()) {
    const projection = options.store.getProjection(attempt.taskId);
    const at = timestampOf(attempt);
    const taskTerminal =
      projection !== null && TERMINAL_TASK_STATES[projection.state] === true;
    const terminal =
      TERMINAL_ATTEMPT_STATES[attempt.state] === true ||
      (taskTerminal && attempt.state === "awaiting_approval");
    const active = activeTasks.has(attempt.taskId);
    const evidenceDir =
      projection === null
        ? null
        : join(
            evidenceRoot,
            projection.project.replace(/[^A-Za-z0-9._-]+/g, "_"),
            projection.nodeId.replace(/[^A-Za-z0-9._-]+/g, "_"),
            String(attempt.attempt),
          );

    let worktreeAction: GcAttemptResult["worktreeAction"] = "none";
    let detail: string | undefined;

    if (attempt.worktree !== null) {
      if (attempt.repo !== null && existsSync(attempt.repo)) repos.add(attempt.repo);
      if (active) {
        worktreeAction = "active";
      } else if (!terminal) {
        worktreeAction = "recent";
      } else if (at === null || at > worktreeCutoff) {
        worktreeAction = "recent";
        if (at === null) detail = "attempt has no terminal timestamp";
      } else if (!isManagedAttemptPath(attempt.worktree, stateRoot)) {
        worktreeAction = "unmanaged";
        detail = "worktree path is outside the managed runs directory";
      } else if (!existsSync(attempt.worktree)) {
        worktreeAction = "missing";
      } else {
        const status = git(attempt.worktree, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
        ]);
        if (!status.ok) {
          worktreeAction = "failed";
          detail = status.stderr.trim() || `git status exit ${status.code}`;
        } else if (status.stdout.trim().length > 0) {
          worktreeAction = "dirty";
          detail = "worktree has uncommitted or untracked changes";
        } else if (dryRun) {
          worktreeAction = "would_remove";
        } else {
          const repo = attempt.repo !== null && existsSync(attempt.repo) ? attempt.repo : attempt.worktree;
          const removed = git(repo, ["worktree", "remove", attempt.worktree]);
          if (!removed.ok) {
            worktreeAction = "failed";
            detail = removed.stderr.trim() || `git worktree remove exit ${removed.code}`;
          } else {
            worktreeAction = "removed";
            removedWorktrees += 1;
            const attemptDir = dirname(attempt.worktree);
            try {
              if (existsSync(attemptDir) && readdirSync(attemptDir).length === 0) rmdirSync(attemptDir);
            } catch {
              // A non-empty or already-removed attempt directory is fine.
            }
          }
        }
      }
    }

    let evidenceAction: GcAttemptResult["evidenceAction"] = "none";
    if (evidenceDir !== null) {
      const insideRoot =
        resolve(evidenceDir) !== resolve(evidenceRoot) &&
        resolve(evidenceDir).startsWith(`${resolve(evidenceRoot)}${sep}`);
      if (!insideRoot) {
        evidenceAction = "none";
      } else if (!existsSync(evidenceDir)) {
        evidenceAction = "none";
      } else if (active) {
        evidenceAction = "active";
      } else if (!terminal) {
        evidenceAction = "recent";
      } else if (at === null || at > logCutoff) {
        evidenceAction = "recent";
      } else if (dryRun) {
        evidenceAction = "would_remove";
      } else {
        try {
          rmSync(evidenceDir, { recursive: true, force: true });
          evidenceAction = "removed";
          removedEvidence += 1;
        } catch (error) {
          evidenceAction = "failed";
          detail = detail ?? (error instanceof Error ? error.message : String(error));
        }
      }
    }

    attempts.push({
      taskId: attempt.taskId,
      attempt: attempt.attempt,
      state: attempt.state,
      worktree: attempt.worktree,
      worktreeAction,
      evidenceDir,
      evidenceAction,
      ...(detail === undefined ? {} : { detail }),
    });
  }

  const prunedRepos: string[] = [];
  if (!dryRun) {
    for (const repo of repos) {
      const pruned = git(repo, ["worktree", "prune"]);
      if (pruned.ok) prunedRepos.push(repo);
    }
  }

  return {
    dryRun,
    stateRoot,
    now: new Date(nowMs).toISOString(),
    worktreeDays,
    logDays,
    prunedRepos,
    attempts,
    removedWorktrees,
    removedEvidence,
  };
}

export function formatGcReport(report: GcReport): string {
  const lines = [
    `gc: ${report.stateRoot} (${report.dryRun ? "dry run" : "apply"})`,
    `retention: worktrees ${report.worktreeDays}d, evidence ${report.logDays}d; events and artifacts are kept`,
    `removed: ${report.removedWorktrees} worktree(s), ${report.removedEvidence} evidence dir(s)`,
  ];
  let shown = 0;
  for (const entry of report.attempts) {
    const worktreeInteresting =
      entry.worktreeAction !== "none" && entry.worktreeAction !== "recent";
    const evidenceInteresting =
      entry.evidenceAction !== "none" && entry.evidenceAction !== "recent";
    if (!worktreeInteresting && !evidenceInteresting) continue;
    shown += 1;
    lines.push(
      `  ${entry.taskId} attempt ${entry.attempt} (${entry.state}): ` +
        `worktree=${entry.worktreeAction} evidence=${entry.evidenceAction}` +
        `${entry.detail === undefined ? "" : ` - ${entry.detail}`}`,
    );
  }
  if (shown === 0) lines.push("  nothing to clean");
  for (const repo of report.prunedRepos) lines.push(`  pruned worktree metadata: ${repo}`);
  return lines.join("\n");
}
