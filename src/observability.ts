/**
 * Operational surface for the store: paths, bounded logs and the text form of
 * the doctor invariants report.
 *
 * Log caps only ever touch external log/evidence files. The event database and
 * its WAL/SHM files are always skipped: an event is never deleted or rewritten
 * by this module.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { StoreInspection } from "../packages/store/src/index";
import { stateRoot } from "./plan";

export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;

export const RETENTION_POLICY = {
  events: "kept forever",
  logsDays: 90,
  worktreesDays: 30,
  artifacts: "while referenced",
} as const;

/** The one store path: `HERD_DB`, else `<state root>/events.db`. */
export function storePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HERD_DB;
  if (override && override.trim().length > 0) return resolve(override);
  return join(stateRoot(env), "events.db");
}

/** Log directories live beside the store; the store itself is never capped. */
export function defaultLogDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = dirname(storePath(env));
  return [join(root, "logs"), join(root, "evidence")];
}

const SKIP_DIRS: Readonly<Record<string, true>> = {
  node_modules: true,
  ".git": true,
};

/** The store and anything SQLite owns are never capped. */
function isProtectedLog(path: string): boolean {
  const name = basename(path);
  return /\.(db|sqlite|sqlite3)(-wal|-shm)?$/i.test(name);
}

interface WalkResult {
  files: string[];
  skipped: string[];
}

function walk(dir: string): WalkResult {
  const files: string[] = [];
  const skipped: string[] = [];
  const visit = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      skipped.push(current);
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS[entry.name] === true) continue;
        visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push(full);
    }
  };
  visit(dir);
  return { files, skipped };
}

export interface LogCapOptions {
  dirs: readonly string[];
  /** Per-file limit. Default 10 MiB. */
  maxBytes?: number;
}

export interface CappedLogFile {
  path: string;
  beforeBytes: number;
  afterBytes: number;
  trimmedBytes: number;
}

export interface LogCapReport {
  maxBytesPerFile: number;
  dirs: string[];
  scanned: number;
  bytesBefore: number;
  bytesAfter: number;
  capped: CappedLogFile[];
  skipped: string[];
}

function capFile(path: string, maxBytes: number): CappedLogFile | null {
  const before = statSync(path);
  if (before.size <= maxBytes) return null;
  const marker = Buffer.from(
    `\n[herdctl log cap: ${before.size} bytes truncated, limit ${maxBytes}]\n`,
    "utf8",
  );
  if (marker.length >= maxBytes) {
    throw new RangeError(
      `--max-log-bytes ${maxBytes} is too small for the truncation marker (${marker.length} bytes)`,
    );
  }
  const keep = maxBytes - marker.length;
  const tail = Buffer.allocUnsafe(keep);
  const fd = openSync(path, "r");
  let read = 0;
  try {
    read = readSync(fd, tail, 0, keep, before.size - keep);
  } finally {
    closeSync(fd);
  }
  const output = Buffer.concat([marker, tail.subarray(0, read)]);
  writeFileSync(path, output);
  return {
    path,
    beforeBytes: before.size,
    afterBytes: output.length,
    trimmedBytes: before.size - output.length,
  };
}

/**
 * Cap every regular file in `dirs` to `maxBytes` by replacing its head with a
 * deterministic marker and keeping the tail. Returns exactly what changed.
 */
export function enforceLogCaps(options: LogCapOptions): LogCapReport {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  if (maxBytes < 128) throw new RangeError("--max-log-bytes must be at least 128");
  const report: LogCapReport = {
    maxBytesPerFile: maxBytes,
    dirs: [...options.dirs],
    scanned: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    capped: [],
    skipped: [],
  };
  for (const dir of options.dirs) {
    if (!existsSync(dir)) continue;
    const walkResult = walk(dir);
    report.skipped.push(...walkResult.skipped);
    for (const file of walkResult.files) {
      const size = statSync(file).size;
      report.scanned += 1;
      report.bytesBefore += size;
      if (isProtectedLog(file)) {
        report.bytesAfter += size;
        continue;
      }
      const capped = capFile(file, maxBytes);
      if (capped === null) {
        report.bytesAfter += size;
        continue;
      }
      report.capped.push(capped);
      report.bytesAfter += capped.afterBytes;
    }
  }
  return report;
}

export interface LogDirStats {
  path: string;
  exists: boolean;
  files: number;
  bytes: number;
  overCapFiles: number;
  largest: { path: string; bytes: number } | null;
}

export function inspectLogDirs(
  dirs: readonly string[],
  maxBytes = DEFAULT_MAX_LOG_BYTES,
): LogDirStats[] {
  return dirs.map((dir) => {
    if (!existsSync(dir)) {
      return { path: dir, exists: false, files: 0, bytes: 0, overCapFiles: 0, largest: null };
    }
    const walkResult = walk(dir);
    let bytes = 0;
    let overCap = 0;
    let largest: { path: string; bytes: number } | null = null;
    for (const file of walkResult.files) {
      const size = statSync(file).size;
      bytes += size;
      if (size > maxBytes && !isProtectedLog(file)) overCap += 1;
      if (largest === null || size > largest.bytes) largest = { path: file, bytes: size };
    }
    return {
      path: dir,
      exists: true,
      files: walkResult.files.length,
      bytes,
      overCapFiles: overCap,
      largest,
    };
  });
}

export interface StoreDiskSize {
  path: string;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  totalBytes: number;
}

export function storeDiskSize(path: string): StoreDiskSize {
  const sizeOf = (file: string): number => (existsSync(file) ? statSync(file).size : 0);
  const dbBytes = sizeOf(path);
  const walBytes = sizeOf(`${path}-wal`);
  const shmBytes = sizeOf(`${path}-shm`);
  return { path, dbBytes, walBytes, shmBytes, totalBytes: dbBytes + walBytes + shmBytes };
}

export function formatDoctorInvariants(report: StoreInspection): string {
  const lines = [
    `store: ${report.path}`,
    `invariants: ${report.ok ? "ok" : "FAILED"}`,
    `schema: v${report.schemaVersion}  head: offset ${report.head.offset}`,
  ];
  for (const entry of report.invariants) {
    lines.push(`${entry.ok ? "ok  " : "FAIL"} ${entry.name}: ${entry.detail}`);
  }
  lines.push(
    `replay: ${report.replay.ok ? "ok" : "diverged"} ` +
      `(${report.replay.events} events, ${report.replay.tasks} tasks)`,
  );
  if (report.replay.firstDivergence !== null) {
    const first = report.replay.firstDivergence;
    lines.push(
      `first divergence: ${first.code} task=${first.taskId} ` +
        `offset=${first.offset ?? "-"} seq=${first.seq ?? "-"} ` +
        `type=${first.type ?? "-"} key=${first.idempotencyKey ?? "-"}: ${first.detail}`,
    );
  }
  return lines.join("\n");
}

export function formatLogCapReport(report: LogCapReport): string {
  const lines = [
    `log cap: ${report.maxBytesPerFile} bytes/file; scanned ${report.scanned} file(s) ` +
      `(${report.bytesBefore} -> ${report.bytesAfter} bytes)`,
  ];
  for (const file of report.capped) {
    lines.push(
      `capped ${file.path}: ${file.beforeBytes} -> ${file.afterBytes} bytes ` +
        `(-${file.trimmedBytes})`,
    );
  }
  if (report.capped.length === 0) lines.push("no file exceeded the cap");
  return lines.join("\n");
}


