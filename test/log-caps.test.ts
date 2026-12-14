import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectStoreStats,
  inspectStore,
  openStore,
  type EventStore,
} from "../packages/store/src/index";
import {
  enforceLogCaps,
  inspectLogDirs,
  type LogCapReport,
} from "../src/observability";
import { collectStats, formatStatsReport } from "../src/stats";

const TS = "2026-12-14T10:00:00.000Z";
const ACTOR = { kind: "daemon", id: "cap" } as const;

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-cap-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seed(store: EventStore): void {
  store.appendEvent({
    type: "task.created",
    project: "demo",
    taskId: "demo/a",
    actor: ACTOR,
    reason: "cap",
    ts: TS,
    idempotencyKey: "demo/a:1",
    payload: { nodeId: "a", specHash: "spec", priority: 0 },
  });
  store.appendEvent({
    type: "task.admitted",
    project: "demo",
    taskId: "demo/a",
    actor: ACTOR,
    reason: "cap",
    ts: TS,
    idempotencyKey: "demo/a:2",
    payload: {},
  });
}

function payload(lines: number): string {
  let text = "";
  for (let index = 0; index < lines; index += 1) {
    text += `log line ${String(index).padStart(6, "0")} ${"x".repeat(40)}\n`;
  }
  return `${text}TAIL-MARKER-END\n`;
}

function countFiles(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(dir, entry.name));
    else if (entry.isFile()) count += 1;
  }
  return count;
}

describe("log caps", () => {
  test("oversized logs are capped, events survive, stats reflect reality", () => {
    withTemp((root) => {
      const logs = join(root, "logs");
      const evidence = join(root, "evidence");
      mkdirSync(logs, { recursive: true });
      mkdirSync(join(evidence, "nested"), { recursive: true });

      const storePath = join(root, "events.db");
      const store = openStore(storePath);
      try {
        seed(store);
      } finally {
        store.close();
      }

      const big = join(logs, "attempt-1.log");
      const small = join(logs, "attempt-2.log");
      const nested = join(evidence, "nested", "check.log");
      const protectedDb = join(logs, "copy.db");
      writeFileSync(big, payload(5000));
      writeFileSync(small, "small log\n");
      writeFileSync(nested, payload(4000));
      writeFileSync(protectedDb, payload(2000));

      const bigBefore = statSync(big).size;
      const nestedBefore = statSync(nested).size;
      const protectedBefore = statSync(protectedDb).size;
      const fileCount = countFiles(root);

      const report: LogCapReport = enforceLogCaps({ dirs: [logs, evidence], maxBytes: 1024 });
      expect(report.capped).toHaveLength(2);
      expect(report.scanned).toBe(4);
      expect(report.bytesAfter).toBeLessThan(report.bytesBefore);
      expect(statSync(big).size).toBeLessThanOrEqual(1024);
      expect(statSync(nested).size).toBeLessThanOrEqual(1024);
      expect(statSync(big).size).toBeLessThan(bigBefore);
      expect(statSync(nested).size).toBeLessThan(nestedBefore);
      expect(readFileSync(small, "utf8")).toBe("small log\n");
      expect(statSync(protectedDb).size).toBe(protectedBefore);

      const bigText = readFileSync(big, "utf8");
      expect(bigText.startsWith("\n[herdctl log cap:")).toBe(true);
      expect(bigText).toContain(`limit 1024`);
      expect(bigText).toContain("TAIL-MARKER-END");
      expect(bigText.endsWith("TAIL-MARKER-END\n")).toBe(true);
      expect(readFileSync(nested, "utf8")).toContain("TAIL-MARKER-END");

      expect(countFiles(root)).toBe(fileCount);
      expect(countFiles(logs)).toBe(3);

      const second = enforceLogCaps({ dirs: [logs, evidence], maxBytes: 1024 });
      expect(second.capped).toEqual([]);
      expect(second.bytesBefore).toBe(second.bytesAfter);

      const reopened = openStore(storePath);
      try {
        expect(reopened.eventCount()).toBe(2);
        expect(inspectStore(storePath).ok).toBe(true);
      } finally {
        reopened.close();
      }

      const sizes = inspectLogDirs([logs, evidence], 1024);
      expect(sizes[0]?.exists).toBe(true);
      expect(sizes[0]?.files).toBe(3);
      expect(sizes[0]?.overCapFiles).toBe(0);
      expect(sizes[1]?.overCapFiles).toBe(0);
      const actualBytes =
        statSync(big).size +
        statSync(small).size +
        statSync(protectedDb).size;
      expect(sizes[0]?.bytes).toBe(actualBytes);

      const statsStore = openStore(storePath);
      let text = "";
      try {
        const reportWithLogs = collectStats({
          store: statsStore,
          path: storePath,
          logDirs: [logs, evidence],
          maxLogBytes: 1024,
          capReport: report,
        });
        expect(reportWithLogs.data.events).toBe(2);
        expect(reportWithLogs.logs[0]?.bytes).toBe(actualBytes);
        expect(reportWithLogs.data.events).toBe(collectStoreStats(statsStore).events);
        text = formatStatsReport(reportWithLogs);
      } finally {
        statsStore.close();
      }
      expect(text).toContain("cap applied: 2 file(s) capped");
      expect(text).toContain("events: 2");
    });
  });

  test("the cap refuses a limit too small for its deterministic marker", () => {
    withTemp((root) => {
      mkdirSync(join(root, "logs"), { recursive: true });
      writeFileSync(join(root, "logs", "a.log"), payload(100));
      expect(() => enforceLogCaps({ dirs: [join(root, "logs")], maxBytes: 100 })).toThrow(
        "at least 128",
      );
    });
  });
});
