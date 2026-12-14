import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectStoreStats,
  openStore,
  type EventStore,
} from "../packages/store/src/index";

const ACTOR = { kind: "daemon", id: "stats" } as const;

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-stats-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function at(seconds: number): string {
  return new Date(Date.parse("2026-12-14T10:00:00.000Z") + seconds * 1000).toISOString();
}

function seed(store: EventStore): void {
  const base = { project: "demo", taskId: "demo/a", actor: ACTOR, reason: "stats" };
  store.appendEvent({
    ...base,
    type: "task.created",
    ts: at(0),
    idempotencyKey: "demo/a:1",
    payload: { nodeId: "a", specHash: "spec-a", priority: 0 },
  });
  store.appendEvent({
    ...base,
    type: "task.admitted",
    ts: at(5),
    idempotencyKey: "demo/a:2",
    payload: {},
  });
  store.appendEvent({
    ...base,
    type: "task.leased",
    ts: at(10),
    leaseEpoch: 1,
    idempotencyKey: "demo/a:3",
    payload: { owner: "stats", epoch: 1 },
  });
  store.appendEvent({
    ...base,
    type: "task.started",
    ts: at(15),
    leaseEpoch: 1,
    idempotencyKey: "demo/a:4",
    payload: {},
  });

  const other = { project: "demo", taskId: "demo/b", actor: ACTOR, reason: "stats" };
  store.appendEvent({
    ...other,
    type: "task.created",
    ts: at(20),
    idempotencyKey: "demo/b:1",
    payload: { nodeId: "b", specHash: "spec-b", priority: 0 },
  });
  store.appendEvent({
    ...other,
    type: "task.admitted",
    ts: at(25),
    idempotencyKey: "demo/b:2",
    payload: {},
  });
}

function tamper(path: string, sql: string): void {
  const db = new Database(path);
  try {
    db.run(sql);
  } finally {
    db.close();
  }
}

describe("store stats", () => {
  test("counts, rate, sizes and per-task rows are deterministic", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seed(store);
        const first = collectStoreStats(store);
        const second = collectStoreStats(store);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));

        expect(first.events).toBe(6);
        expect(first.tasks).toBe(2);
        expect(first.headOffset).toBe(6);
        expect(first.bytes).toBeGreaterThan(0);
        expect(first.projection.ok).toBe(true);

        expect(first.byType).toEqual([
          { type: "task.admitted", count: 2 },
          { type: "task.created", count: 2 },
          { type: "task.leased", count: 1 },
          { type: "task.started", count: 1 },
        ]);
        expect(first.byProject).toEqual([{ project: "demo", events: 6, tasks: 2 }]);
        expect(first.byTask).toEqual([
          {
            taskId: "demo/a",
            project: "demo",
            events: 4,
            firstOffset: 1,
            lastOffset: 4,
            firstTs: at(0),
            lastTs: at(15),
          },
          {
            taskId: "demo/b",
            project: "demo",
            events: 2,
            firstOffset: 5,
            lastOffset: 6,
            firstTs: at(20),
            lastTs: at(25),
          },
        ]);

        expect(first.appendRate.events).toBe(6);
        expect(first.appendRate.spanMs).toBe(25_000);
        expect(first.appendRate.eventsPerSecond).toBeCloseTo(0.2, 6);
        expect(first.appendRate.eventsPerMinute).toBeCloseTo(12, 6);
      } finally {
        store.close();
      }
    });
  });

  test("a single event has no rate instead of dividing by zero", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        store.appendEvent({
          type: "task.created",
          project: "demo",
          taskId: "demo/a",
          actor: ACTOR,
          reason: "one",
          ts: at(0),
          idempotencyKey: "demo/a:1",
          payload: { nodeId: "a", specHash: "spec", priority: 0 },
        });
        const stats = collectStoreStats(store);
        expect(stats.appendRate.eventsPerSecond).toBeNull();
        expect(stats.appendRate.eventsPerMinute).toBeNull();
        expect(stats.appendRate.spanMs).toBe(0);
      } finally {
        store.close();
      }
    });
  });

  test("projection drift is reported in stats", () => {
    withTemp((dir) => {
      const path = join(dir, "events.db");
      const store = openStore(path);
      try {
        seed(store);
      } finally {
        store.close();
      }
      tamper(path, "UPDATE tasks SET state = 'failed' WHERE task_id = 'demo/a'");
      const drifted = openStore(path, { verifyChain: false, verifyProjection: false });
      try {
        const stats = collectStoreStats(drifted);
        expect(stats.projection.ok).toBe(false);
        expect(stats.projection.firstDivergence?.code).toBe("projection_mismatch");
        expect(stats.projection.firstDivergence?.taskId).toBe("demo/a");
        expect(stats.projection.firstDivergence?.offset).toBe(4);
      } finally {
        drifted.close();
      }
    });
  });
});
