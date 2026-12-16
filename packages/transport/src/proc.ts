/**
 * Process-group ownership for managed agents.
 *
 * A managed child is started with `setsid` (`detached: true`), so its pid is
 * its process-group id. Every signal targets the group; no kill-by-name and no
 * broad patterns. `/proc/<pid>/stat` start time defeats pid reuse.
 */
import { readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";

export interface ProcStat {
  pid: number;
  state: string;
  pgrp: number;
  startTime: number;
}

const NUMERIC = /^\d+$/;

/** Reads `/proc/<pid>/stat`, returning null when the pid is gone or unparsable. */
export function readProcStat(pid: number): ProcStat | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const close = text.lastIndexOf(")");
  if (close < 0 || text[close + 1] !== " ") return null;
  const fields = text.slice(close + 2).trim().split(/\s+/);
  // fields[0] is state (field 3), [1] ppid, [2] pgrp, [19] starttime (field 22).
  const state = fields[0];
  const pgrp = Number(fields[2]);
  const startTime = Number(fields[19]);
  if (state === undefined) return null;
  if (!Number.isSafeInteger(pgrp) || pgrp <= 0) return null;
  if (!Number.isSafeInteger(startTime) || startTime <= 0) return null;
  return { pid, state, pgrp, startTime };
}

export function pidStartTime(pid: number): number | null {
  return readProcStat(pid)?.startTime ?? null;
}

export function processStartTicks(pid: number): string | null {
  const start = pidStartTime(pid);
  return start === null ? null : String(start);
}

/** True only when the pid is alive and, when recorded, its start time matches. */
export function pidMatches(pid: number | null, pidStart: string | null): boolean {
  if (pid === null || !isPidAlive(pid)) return false;
  if (pidStart === null) return true;
  return processStartTicks(pid) === pidStart;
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

/** True when the pid exists (EPERM still means a live process). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/** True when `pid` is alive and its `/proc` start time matches `expected`. */
export function isSameProcess(pid: number, expected: number | null): boolean {
  if (!isPidAlive(pid)) return false;
  if (expected === null) return true;
  const actual = pidStartTime(pid);
  return actual !== null && actual === expected;
}

/** Sends a signal to a process group. Returns false when the group is gone. */
export function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  if (pgid === process.pid) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Lists live pids whose process group is `pgid` and whose start time is not
 * older than `notBefore`. The lower bound avoids touching a recycled pgid
 * whose occupants started after the agent was spawned.
 */
export function scanGroup(pgid: number, notBefore = 0): number[] {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return [];
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return pids;
  }
  for (const entry of entries) {
    if (!NUMERIC.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    const stat = readProcStat(pid);
    if (stat === null) continue;
    if (stat.pgrp !== pgid) continue;
    if (stat.startTime < notBefore) continue;
    pids.push(pid);
  }
  return pids;
}

/** SIGKILLs every remaining member of the group that belongs to this attempt. */
export function sweepGroup(pgid: number, notBefore = 0): number[] {
  const killed: number[] = [];
  for (const pid of scanGroup(pgid, notBefore)) {
    try {
      process.kill(pid, "SIGKILL");
      killed.push(pid);
    } catch {
      // already gone
    }
  }
  return killed;
}

export function signalName(value: NodeJS.Signals | number | null): string | null {
  if (value === null) return null;
  return String(value);
}
