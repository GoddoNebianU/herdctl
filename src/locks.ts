import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { normalizeScope } from "./scope";

export const DEFAULT_LOCK_TTL_MS = 4 * 60 * 60 * 1000;

export interface LockInfo {
  pid: number;
  host: string;
  time: string;
  node: string;
  worktree: string;
}

export interface LockHandle {
  path: string;
  info: LockInfo;
  /** Set when an abandoned lock was reclaimed before this acquisition. */
  reclaimed: boolean;
}

export interface AcquireOptions {
  pid?: number;
  host?: string;
  now?: number;
  ttlMs?: number;
  isAlive?: (pid: number) => boolean;
  warn?: (message: string) => void;
}

export function normalizeWorktree(worktree: string): string {
  return normalizeScope(worktree);
}

export function lockPathFor(root: string, worktree: string): string {
  const normalized = normalizeWorktree(worktree);
  const readable = normalized
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return join(root, "locks", `${readable || "worktree"}-${digest}.lock`);
}

function defaultAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function readLock(path: string): LockInfo | null {
  try {
    const raw = JSON.parse(readFileSync(join(path, "lock.json"), "utf8")) as Partial<LockInfo>;
    if (typeof raw.pid !== "number") return null;
    return {
      pid: raw.pid,
      host: typeof raw.host === "string" ? raw.host : "",
      time: typeof raw.time === "string" ? raw.time : "",
      node: typeof raw.node === "string" ? raw.node : "",
      worktree: typeof raw.worktree === "string" ? raw.worktree : "",
    };
  } catch {
    return null;
  }
}

function writeLockInfo(path: string, info: LockInfo): void {
  writeFileSync(join(path, "lock.json"), `${JSON.stringify(info, null, 2)}\n`);
}

function isStale(
  path: string,
  info: LockInfo | null,
  now: number,
  ttlMs: number,
  host: string,
  isAlive: (pid: number) => boolean,
): boolean {
  if (!info) return true;
  const started = Date.parse(info.time);
  const age = Number.isFinite(started) ? now - started : Number.POSITIVE_INFINITY;
  if (age > ttlMs) return true;
  if (info.host === host && !isAlive(info.pid)) return true;
  return false;
}

/**
 * Acquire a per-worktree lock with an atomic mkdir. A stale lock (dead pid on
 * this host, or older than the TTL) is reclaimed with a warning.
 */
export function acquireLock(
  root: string,
  worktree: string,
  node: string,
  options: AcquireOptions = {},
): LockHandle | null {
  const pid = options.pid ?? process.pid;
  const host = options.host ?? hostname();
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const isAlive = options.isAlive ?? defaultAlive;
  const warn = options.warn ?? ((message: string) => console.error(message));

  const path = lockPathFor(root, worktree);
  mkdirSync(join(root, "locks"), { recursive: true });

  let reclaimed = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readLock(path);
      if (!isStale(path, existing, now, ttlMs, host, isAlive)) return null;
      warn(
        `warning: reclaiming stale lock ${path}` +
          (existing ? ` (pid ${existing.pid} on ${existing.host || "unknown"}, time ${existing.time || "unknown"})` : ""),
      );
      rmSync(path, { recursive: true, force: true });
      reclaimed = true;
      continue;
    }
    const info: LockInfo = { pid, host, time: new Date(now).toISOString(), node, worktree };
    writeLockInfo(path, info);
    return { path, info, reclaimed };
  }
  return null;
}

export function releaseLock(handle: LockHandle | null): void {
  if (!handle) return;
  rmSync(handle.path, { recursive: true, force: true });
}

export interface LockEntry {
  path: string;
  info: LockInfo | null;
}

export function listLocks(root: string): LockEntry[] {
  const dir = join(root, "locks");
  if (!existsSync(dir)) return [];
  const entries: LockEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".lock")) continue;
    const path = join(dir, name);
    entries.push({ path, info: readLock(path) });
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}
