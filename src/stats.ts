/**
 * `herdctl stats`: event volume, append rate, database and log sizes, plus
 * per-task counts and projection drift. Everything here is derived from the
 * store and the filesystem; no wall clock is read.
 */
import type { EventStore, StoreStatsReport } from "../packages/store/src/index";
import { collectStoreStats } from "../packages/store/src/index";
import {
  DEFAULT_MAX_LOG_BYTES,
  RETENTION_POLICY,
  inspectLogDirs,
  storeDiskSize,
  type LogCapReport,
  type LogDirStats,
  type StoreDiskSize,
} from "./observability";
import { formatBytes } from "./workspace";

export interface StatsInput {
  store: EventStore;
  path: string;
  logDirs: readonly string[];
  maxLogBytes?: number;
  capReport?: LogCapReport | null;
}

export interface StatsReport {
  store: string;
  disk: StoreDiskSize;
  data: StoreStatsReport;
  logs: LogDirStats[];
  cap: { maxBytesPerFile: number; applied: LogCapReport | null };
  retention: typeof RETENTION_POLICY;
}

export function collectStats(input: StatsInput): StatsReport {
  const maxLogBytes = input.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  return {
    store: input.path,
    disk: storeDiskSize(input.path),
    data: collectStoreStats(input.store),
    logs: inspectLogDirs(input.logDirs, maxLogBytes),
    cap: { maxBytesPerFile: maxLogBytes, applied: input.capReport ?? null },
    retention: RETENTION_POLICY,
  };
}

function formatRate(report: StoreStatsReport): string {
  const rate = report.appendRate;
  if (rate.eventsPerSecond === null || rate.eventsPerMinute === null) {
    return `${rate.events} event(s); rate n/a`;
  }
  return (
    `${rate.eventsPerSecond.toFixed(2)}/s (${rate.eventsPerMinute.toFixed(2)}/min) ` +
    `over ${(rate.spanMs / 1000).toFixed(1)}s, ${rate.events} event(s)`
  );
}

export function formatStatsReport(report: StatsReport): string {
  const data = report.data;
  const lines = [
    `store: ${report.store}`,
    `schema: v${data.schemaVersion}  events: ${data.events}  head: offset ${data.headOffset}`,
    `tasks: ${data.tasks}`,
    `size: ${formatBytes(report.disk.dbBytes)} db ` +
      `(${formatBytes(report.disk.walBytes)} wal, ${formatBytes(report.disk.shmBytes)} shm, ` +
      `${formatBytes(report.disk.totalBytes)} total)`,
    `append rate: ${formatRate(data)}`,
  ];

  if (data.projection.ok) {
    lines.push(`projection: ok (${data.events} events replayed)`);
  } else {
    const first = data.projection.firstDivergence;
    lines.push(
      `projection: DRIFT${first === null
        ? ""
        : ` at ${first.code} task=${first.taskId} offset=${first.offset ?? "-"} ` +
          `seq=${first.seq ?? "-"} type=${first.type ?? "-"}: ${first.detail}`}`,
    );
  }

  lines.push("by type:");
  for (const row of data.byType) lines.push(`  ${row.type}: ${row.count}`);
  lines.push("by project:");
  for (const row of data.byProject) {
    lines.push(`  ${row.project}: ${row.events} event(s), ${row.tasks} task(s)`);
  }
  lines.push("per task:");
  const MAX_TASK_LINES = 50;
  for (const row of data.byTask.slice(0, MAX_TASK_LINES)) {
    lines.push(`  ${row.taskId}: ${row.events} event(s) (offsets ${row.firstOffset}..${row.lastOffset})`);
  }
  if (data.byTask.length > MAX_TASK_LINES) {
    lines.push(`  ... ${data.byTask.length - MAX_TASK_LINES} more task(s); use --json for all`);
  }

  lines.push(
    `log cap: ${formatBytes(report.cap.maxBytesPerFile)}/file; ` +
      `retention logs ${report.retention.logsDays}d, worktrees ${report.retention.worktreesDays}d, ` +
      `events ${report.retention.events}`,
  );
  for (const dir of report.logs) {
    if (!dir.exists) {
      lines.push(`logs ${dir.path}: absent`);
      continue;
    }
    lines.push(
      `logs ${dir.path}: ${dir.files} file(s), ${formatBytes(dir.bytes)}` +
        `${dir.overCapFiles > 0 ? `, ${dir.overCapFiles} over cap` : ""}` +
        `${dir.largest === null ? "" : `, largest ${formatBytes(dir.largest.bytes)}`}`,
    );
  }
  if (report.cap.applied !== null) {
    const applied = report.cap.applied;
    lines.push(
      `cap applied: ${applied.capped.length} file(s) capped, ` +
        `${formatBytes(applied.bytesBefore)} -> ${formatBytes(applied.bytesAfter)}`,
    );
    for (const file of applied.capped) {
      lines.push(
        `  ${file.path}: ${formatBytes(file.beforeBytes)} -> ${formatBytes(file.afterBytes)}`,
      );
    }
  }
  return lines.join("\n");
}


