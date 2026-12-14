import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pidStartTime, signalGroup, sweepGroup } from "../../transport/src/proc";
import { checkEvidenceHash } from "./evidence";
import { VerificationError } from "./errors";
import { sha256File } from "./hash";
import { BoundedLogFile, DEFAULT_MAX_LOG_BYTES } from "./log";
import type { CheckEvidence, CheckSpec } from "./types";

export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_SIGNAL_GRACE_MS = 250;

const BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "USER",
  "LOGNAME",
] as const;

export interface CheckIdentity {
  taskId: string;
  attempt: number;
  worktree: string;
}

export interface RunChecksOptions {
  /** Attempt worktree; every check runs here. */
  cwd: string;
  checks: readonly CheckSpec[];
  /** Evidence directory; logs land in `<logDir>/checks/`. */
  logDir: string;
  timeoutMs?: number;
  maxLogBytes?: number;
  graceMs?: number;
  now?: () => string;
  identity?: CheckIdentity;
  /** Base variables merged into every check before its own declarations. */
  env?: Record<string, string>;
}

/**
 * Allowlist-only check environment (RFC §4.8, §8). The daemon socket, state
 * root, provider credentials and every other inherited variable are dropped.
 */
export function checkEnvironment(
  extra: Record<string, string> = {},
  identity?: CheckIdentity,
): Record<string, string> {
  const env: Record<string, string> = { CI: "true" };
  for (const key of BASE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (identity !== undefined) {
    env.HERD_TASK_ID = identity.taskId;
    env.HERD_ATTEMPT = String(identity.attempt);
    env.HERD_WORKTREE = identity.worktree;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (key.length === 0 || key.includes("=") || value.includes("\0")) continue;
    env[key] = value;
  }
  return env;
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function slug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.length === 0 ? "check" : cleaned.slice(0, 40);
}

async function pump(
  stream: ReadableStream<Uint8Array> | undefined,
  writer: BoundedLogFile,
): Promise<void> {
  if (stream === undefined) return;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      writer.write(value);
    }
  } catch {
    // The group was killed while the reader was active; the captured prefix stands.
  } finally {
    reader.releaseLock();
  }
}

/**
 * Run every declared check sequentially in the attempt worktree. A per-check
 * hard timeout sends SIGTERM to the whole group, then SIGKILLs whatever is
 * left. The returned evidence is what the manifest and the reducer consume.
 */
export async function runChecks(options: RunChecksOptions): Promise<CheckEvidence[]> {
  if (!Number.isSafeInteger(options.checks.length)) {
    throw new VerificationError("checks must be an array", "evidence_error");
  }
  const now = options.now ?? (() => new Date().toISOString());
  const defaultTimeout = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  if (!(defaultTimeout > 0)) {
    throw new VerificationError("check timeout must be positive", "evidence_error");
  }
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const graceMs = options.graceMs ?? DEFAULT_SIGNAL_GRACE_MS;
  const checksDir = join(options.logDir, "checks");
  mkdirSync(checksDir, { recursive: true, mode: 0o700 });

  const results: CheckEvidence[] = [];
  for (const [index, spec] of options.checks.entries()) {
    const timeoutMs = spec.timeoutMs ?? defaultTimeout;
    if (!(timeoutMs > 0)) {
      throw new VerificationError(
        `check ${index} timeout must be positive`,
        "evidence_error",
      );
    }
    const stem = `${String(index).padStart(2, "0")}-${slug(spec.name ?? "check")}`;
    const stdoutRel = join("checks", `${stem}.stdout.log`);
    const stderrRel = join("checks", `${stem}.stderr.log`);
    const stdoutAbs = join(options.logDir, stdoutRel);
    const stderrAbs = join(options.logDir, stderrRel);
    const stdout = new BoundedLogFile(stdoutAbs, maxLogBytes);
    const stderr = new BoundedLogFile(stderrAbs, maxLogBytes);

    const env = checkEnvironment({ ...options.env, ...spec.env }, options.identity);
    env.HERD_CHECK = spec.name ?? String(index);
    env.HERD_CHECK_INDEX = String(index);

    const startedAt = now();
    const startedMono = performance.now();
    let exitCode = -1;
    let signal: string | null = null;
    let timedOut = false;
    let pid: number | null = null;
    const pumps: Promise<void>[] = [];

    try {
      const proc = Bun.spawn(["/bin/sh", "-c", spec.command], {
        cwd: options.cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
      pid = proc.pid;
      pumps.push(pump(proc.stdout, stdout));
      pumps.push(pump(proc.stderr, stderr));

      const exitPromise = proc.exited.then((code) => {
        exitCode = code;
        return "exit" as const;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise =
        timeoutMs > 0
          ? new Promise<"timeout">((resolve) => {
              timer = setTimeout(() => resolve("timeout"), timeoutMs);
            })
          : new Promise<"timeout">(() => {});
      const first = await Promise.race([exitPromise, timeoutPromise]);
      clearTimeout(timer);

      if (first === "timeout") {
        timedOut = true;
        const startTime = pidStartTime(proc.pid) ?? 0;
        signalGroup(proc.pid, "SIGTERM");
        const exited = await Promise.race([
          exitPromise.then(() => true),
          delay(graceMs).then(() => false),
        ]);
        if (!exited) {
          signalGroup(proc.pid, "SIGKILL");
          sweepGroup(proc.pid, startTime);
          await Promise.race([exitPromise, delay(2_000)]);
        }
      }
      signal =
        proc.signalCode === null
          ? timedOut
            ? "SIGKILL"
            : null
          : String(proc.signalCode);
    } catch (error) {
      exitCode = 127;
      stderr.write(
        Buffer.from(
          `check spawn failed: ${error instanceof Error ? error.message : String(error)}\n`,
          "utf8",
        ),
      );
      await Promise.all(pumps);
    }

    await Promise.race([
      Promise.all(pumps).then(() => true),
      delay(2_000).then(() => false),
    ]);
    stdout.close();
    stderr.close();
    if (timedOut && exitCode === 0) exitCode = 124;
    if (exitCode === -1) exitCode = 124;
    const durationMs = Math.round(performance.now() - startedMono);
    const endedAt = now();
    const stdoutSha256 = sha256File(stdoutAbs);
    const stderrSha256 = sha256File(stderrAbs);
    const evidenceHash = checkEvidenceHash({
      command: spec.command,
      exitCode,
      signal,
      timedOut,
      stdoutSha256,
      stderrSha256,
    });
    results.push({
      name: spec.name,
      command: spec.command,
      cwd: options.cwd,
      pid,
      exitCode,
      signal,
      timedOut,
      durationMs,
      startedAt,
      endedAt,
      stdoutPath: stdoutRel,
      stderrPath: stderrRel,
      stdoutBytes: stdout.bytesCaptured,
      stderrBytes: stderr.bytesCaptured,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      stdoutSha256,
      stderrSha256,
      evidenceHash,
    });
  }
  return results;
}
