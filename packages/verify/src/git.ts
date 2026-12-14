import { VerificationError } from "./errors";
import { sha256Text } from "./hash";
import type { AttemptSnapshot } from "./types";

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function git(cwd: string, args: readonly string[]): Promise<GitResult> {
  const proc = (() => {
    try {
      return Bun.spawn(["git", ...args], {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "/tmp",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      });
    } catch (error) {
      throw new VerificationError(
        `cannot execute git: ${error instanceof Error ? error.message : String(error)}`,
        "git_unavailable",
      );
    }
  })();
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { code, stdout, stderr };
}

function parseStatusPaths(status: string): string[] {
  const paths = new Set<string>();
  for (const entry of status.split("\0")) {
    if (entry.length === 0) continue;
    if (entry.startsWith("? ")) {
      paths.add(entry.slice(2));
      continue;
    }
    const kind = entry[0];
    if (kind === "1") {
      const fields = entry.split(" ");
      if (fields.length >= 9) paths.add(fields.slice(8).join(" "));
    } else if (kind === "2") {
      const fields = entry.split(" ");
      if (fields.length >= 10) paths.add(fields.slice(9).join(" "));
    } else if (kind === "u") {
      const fields = entry.split(" ");
      if (fields.length >= 11) paths.add(fields.slice(10).join(" "));
    }
  }
  return [...paths].sort();
}

/**
 * Snapshot the exact revision a verification attempt is testing. `dirtyHash`
 * covers both the porcelain status and the unstaged diff, so equal HEADs with
 * different worktree content are distinguishable (RFC §4.10 step 1).
 */
export async function snapshotAttempt(cwd: string): Promise<AttemptSnapshot> {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new VerificationError(`"${cwd}" is not a git worktree`, "not_a_repo");
  }
  const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = await git(cwd, [
    "status",
    "--porcelain=v2",
    "-z",
    "--untracked-files=all",
    "--no-renames",
  ]);
  if (status.code !== 0) {
    throw new VerificationError(
      `git status failed in "${cwd}": ${status.stderr.trim()}`,
      "evidence_error",
    );
  }
  const diff = await git(cwd, ["diff", "--no-color", "--no-ext-diff"]);
  if (diff.code !== 0) {
    throw new VerificationError(
      `git diff failed in "${cwd}": ${diff.stderr.trim()}`,
      "evidence_error",
    );
  }
  return {
    worktree: cwd,
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    headSha: head.code === 0 ? head.stdout.trim() : "UNBORN",
    dirtyHash: sha256Text(`${status.stdout}\n${diff.stdout}`),
    changedPaths: parseStatusPaths(status.stdout),
    envHash: "",
    capturedAt: "",
  };
}
