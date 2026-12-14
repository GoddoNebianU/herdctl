/**
 * Process identity helpers. Liveness is pid + start time, never pid alone:
 * a reused pid must not make a dead owner look alive (RFC §4.7).
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

export function processStartTicks(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The comm field is parenthesised and may contain spaces; fields after the
    // final ")" are space-separated, starttime is field 22 (index 19 here).
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const start = fields[19];
    return start === undefined ? null : start;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True only when the pid is alive and, when recorded, its start time matches. */
export function pidMatches(pid: number | null, pidStart: string | null): boolean {
  if (pid === null || !isPidAlive(pid)) return false;
  if (pidStart === null) return true;
  const current = processStartTicks(pid);
  return current !== null && current === pidStart;
}

export function currentPidStart(): string | null {
  return processStartTicks(process.pid);
}

export function currentHost(): string {
  return hostname();
}

export function bootId(): string | null {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Kill a process group, falling back to the pid. Never kills by name. */
export function killProcessTree(pid: number | null, pgid: number | null): void {
  const group = pgid !== null && pgid > 0 ? pgid : null;
  if (group !== null) {
    try {
      process.kill(-group, "SIGKILL");
      return;
    } catch {
      // fall through to the pid
    }
  }
  if (pid !== null && pid > 0 && isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}
