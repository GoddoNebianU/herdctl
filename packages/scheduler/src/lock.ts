/**
 * One supervisor per state root. The daemon socket already excludes a second
 * daemon on the same socket, but an embedded host has no socket; this lock
 * covers both and is reclaimed only when the recorded owner is provably dead
 * (pid + start time), never on a bare timeout.
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { pidMatches, processStartTicks } from "../../transport/src/proc";

export class SupervisorLockError extends Error {
  constructor(
    public readonly path: string,
    public readonly holder: SupervisorLockInfo | null,
    message: string,
  ) {
    super(message);
    this.name = "SupervisorLockError";
  }
}

export interface SupervisorLockInfo {
  v: 1;
  pid: number;
  pidStart: string | null;
  host: string;
  bootId: string | null;
  startedAt: string;
}

export interface AcquireLockInput {
  path: string;
  host: string;
  bootId: string | null;
  startedAt: string;
  pid?: number;
}

export interface SupervisorLock {
  path: string;
  info: SupervisorLockInfo;
  release(): void;
}

function readLock(path: string): SupervisorLockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SupervisorLockInfo>;
    if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "string") return null;
    return {
      v: 1,
      pid: parsed.pid,
      pidStart: typeof parsed.pidStart === "string" ? parsed.pidStart : null,
      host: typeof parsed.host === "string" ? parsed.host : "",
      bootId: typeof parsed.bootId === "string" ? parsed.bootId : null,
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

function holderAlive(info: SupervisorLockInfo, host: string, bootId: string | null): boolean {
  if (info.host !== host) return false;
  if (info.bootId !== null && bootId !== null && info.bootId !== bootId) return false;
  return pidMatches(info.pid, info.pidStart);
}

/**
 * Acquire the supervisor lock. A live holder is refused; a stale file left by
 * a SIGKILLed process is reclaimed. The holder info is written atomically-ish
 * under `wx` so two starters cannot both win.
 */
export function acquireSupervisorLock(input: AcquireLockInput): SupervisorLock {
  const pid = input.pid ?? process.pid;
  const info: SupervisorLockInfo = {
    v: 1,
    pid,
    pidStart: processStartTicks(pid),
    host: input.host,
    bootId: input.bootId,
    startedAt: input.startedAt,
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(input.path, `${JSON.stringify(info)}\n`, { flag: "wx", mode: 0o600 });
      return {
        path: input.path,
        info,
        release: () => releaseSupervisorLock(input.path, pid, info.pidStart),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = readLock(input.path);
      if (holder !== null && holderAlive(holder, input.host, input.bootId)) {
        throw new SupervisorLockError(
          input.path,
          holder,
          `state root is already owned by a live supervisor (pid ${holder.pid}, since ${holder.startedAt})`,
        );
      }
      // Stale lock: remove only the file we just inspected. A live owner that
      // raced us re-creates it and the next read refuses.
      try {
        if (existsSync(input.path)) unlinkSync(input.path);
      } catch {
        // another starter may have already removed it
      }
    }
  }
  throw new SupervisorLockError(input.path, readLock(input.path), "could not acquire the supervisor lock");
}

export function releaseSupervisorLock(path: string, pid: number, pidStart: string | null): void {
  const holder = readLock(path);
  if (holder === null) return;
  if (holder.pid !== pid) return;
  if (pidStart !== null && holder.pidStart !== null && holder.pidStart !== pidStart) return;
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}
