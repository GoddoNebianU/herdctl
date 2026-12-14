import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IllegalTransitionError } from "../packages/core/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const ACTOR = { kind: "daemon", id: "test" } as const;

function openTemp(): { store: EventStore; path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-store-"));
  const path = join(dir, "events.db");
  return { store: openStore(path), path, dir };
}

function appendLifecycle(store: EventStore, project: string, nodeId: string): string {
  const taskId = `${project}/${nodeId}`;
  const base = { project, taskId, actor: ACTOR, reason: "test", ts: TS };
  store.appendEvent({
    ...base,
    type: "task.created",
    idempotencyKey: `${taskId}:1`,
    payload: { nodeId, specHash: `spec-${nodeId}`, priority: 0 },
  });
  store.appendEvent({
    ...base,
    type: "task.admitted",
    idempotencyKey: `${taskId}:2`,
    payload: {},
  });
  store.appendEvent({
    ...base,
    type: "task.leased",
    leaseEpoch: 1,
    idempotencyKey: `${taskId}:3`,
    payload: { owner: "test", epoch: 1 },
  });
  return taskId;
}

describe("event store", () => {
  test("appends a lifecycle, projects it, and survives a reopen", () => {
    const { store, path, dir } = openTemp();
    try {
      const taskId = appendLifecycle(store, "demo", "a");
      store.appendEvent({
        type: "task.started",
        project: "demo",
        taskId,
        actor: { kind: "agent", id: "worker-1" },
        reason: "spawned",
        leaseEpoch: 1,
        idempotencyKey: `${taskId}:4`,
        ts: TS,
        payload: {},
      });
      const projection = store.getProjection(taskId);
      expect(projection?.state).toBe("running");
      expect(projection?.workerId).toBe("worker-1");
      expect(projection?.leaseEpoch).toBe(1);
      expect(store.eventCount()).toBe(4);
      expect(store.stats().tasks).toBe(1);
      const dump = store.projectionDump();

      store.close();
      const reopened = openStore(path);
      try {
        expect(reopened.verifyChain().ok).toBe(true);
        expect(reopened.projectionDump()).toBe(dump);
        expect(reopened.getProjection(taskId)?.state).toBe("running");
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("duplicate idempotency keys are no-ops that return the stored event", () => {
    const { store, dir } = openTemp();
    try {
      const taskId = "demo/a";
      store.appendEvent({
        type: "task.created",
        project: "demo",
        taskId,
        actor: ACTOR,
        reason: "test",
        ts: TS,
        idempotencyKey: `${taskId}:1`,
        payload: { nodeId: "a", specHash: "spec", priority: 0 },
      });
      store.appendEvent({
        type: "task.admitted",
        project: "demo",
        taskId,
        actor: ACTOR,
        reason: "test",
        ts: TS,
        idempotencyKey: `${taskId}:2`,
        payload: {},
      });
      const before = store.projectionDump();
      const again = store.appendEvent({
        type: "task.admitted",
        project: "demo",
        taskId,
        actor: ACTOR,
        reason: "different reason, same command",
        ts: "2026-12-14T11:00:00.000Z",
        idempotencyKey: `${taskId}:2`,
        payload: {},
      });
      expect(again.duplicate).toBe(true);
      expect(again.event.seq).toBe(2);
      expect(store.eventCount()).toBe(2);
      expect(store.projectionDump()).toBe(before);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an illegal transition writes no event and leaves the projection intact", () => {
    const { store, dir } = openTemp();
    try {
      const taskId = "demo/a";
      store.appendEvent({
        type: "task.created",
        project: "demo",
        taskId,
        actor: ACTOR,
        reason: "test",
        ts: TS,
        idempotencyKey: `${taskId}:1`,
        payload: { nodeId: "a", specHash: "spec", priority: 0 },
      });
      const before = store.projectionDump();
      expect(() =>
        store.appendEvent({
          type: "task.started",
          project: "demo",
          taskId,
          actor: ACTOR,
          reason: "skip the lease",
          ts: TS,
          idempotencyKey: `${taskId}:2`,
          payload: {},
        }),
      ).toThrow(IllegalTransitionError);
      expect(store.eventCount()).toBe(1);
      expect(store.projectionDump()).toBe(before);
      expect(store.verifyChain().ok).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("10,000 events append then rebuild from zero is byte-identical", () => {
    const { store, dir } = openTemp();
    try {
      const tasks = 2000;
      const appendStart = performance.now();
      for (let index = 0; index < tasks; index += 1) {
        const nodeId = `n${index}`;
        const project = "bench";
        const taskId = `${project}/${nodeId}`;
        const base = { project, taskId, actor: ACTOR, reason: "bench", ts: TS };
        store.appendEvent({
          ...base,
          type: "task.created",
          idempotencyKey: `${taskId}:1`,
          payload: { nodeId, specHash: `spec-${index}`, priority: 0 },
        });
        store.appendEvent({
          ...base,
          type: "task.admitted",
          idempotencyKey: `${taskId}:2`,
          payload: {},
        });
        store.appendEvent({
          ...base,
          type: "task.leased",
          leaseEpoch: 1,
          idempotencyKey: `${taskId}:3`,
          payload: { owner: "bench", epoch: 1 },
        });
        store.appendEvent({
          ...base,
          type: "task.started",
          leaseEpoch: 1,
          idempotencyKey: `${taskId}:4`,
          payload: {},
        });
        store.appendEvent({
          ...base,
          type: "task.failed",
          leaseEpoch: 1,
          idempotencyKey: `${taskId}:5`,
          payload: { code: "bench", message: "measured", retryable: false },
        });
      }
      const appendMs = performance.now() - appendStart;

      const before = store.projectionDump();
      const rebuildStart = performance.now();
      const rebuilt = store.rebuildProjection();
      const rebuildMs = performance.now() - rebuildStart;

      expect(rebuilt).toBe(tasks);
      expect(store.eventCount()).toBe(tasks * 5);
      expect(store.projectionDump()).toBe(before);
      expect(store.verifyProjection()).toEqual([]);
      expect(store.verifyChain().ok).toBe(true);
      const stored = store.stats();
      console.log(
        `[store] 10000 events: append ${appendMs.toFixed(0)}ms ` +
          `(${(10000 / (appendMs / 1000)).toFixed(0)}/s), rebuild ${rebuildMs.toFixed(0)}ms, ` +
          `${(stored.bytes / 1024 / 1024).toFixed(1)} MiB`,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  test("projection drift is refused, never silently repaired", () => {
    const { store, path, dir } = openTemp();
    try {
      appendLifecycle(store, "demo", "a");
    } finally {
      store.close();
    }
    try {
      const raw = new Database(path);
      try {
        raw.run("UPDATE tasks SET state = 'succeeded' WHERE task_id = 'demo/a'");
      } finally {
        raw.close();
      }
      let failure: unknown = null;
      try {
        openStore(path).close();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error & { code: string }).code).toBe("store_projection_invalid");
      expect((failure as Error).message).toContain("projection_mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
