import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exportEventStream,
  openStore,
  replayRange,
  subscribeEvents,
  type EventStore,
} from "../packages/store/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const ACTOR = { kind: "daemon", id: "test" } as const;

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-stream-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seed(store: EventStore, project = "demo", nodeId = "a"): string {
  const taskId = `${project}/${nodeId}`;
  const base = { project, taskId, actor: ACTOR, reason: "stream", ts: TS };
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
    payload: { owner: "stream", epoch: 1 },
  });
  store.appendEvent({
    ...base,
    type: "task.started",
    leaseEpoch: 1,
    idempotencyKey: `${taskId}:4`,
    payload: {},
  });
  return taskId;
}

describe("event stream cursors", () => {
  test("after is exclusive and through is inclusive", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seed(store);
        const page = replayRange(store, { after: 0, through: 2 });
        expect(page.events.map((entry) => entry.offset)).toEqual([1, 2]);
        expect(page.cursor).toBe(2);
        expect(page.head).toBe(4);

        const next = replayRange(store, { after: page.cursor, through: 4 });
        expect(next.events.map((entry) => entry.offset)).toEqual([3, 4]);

        const none = replayRange(store, { after: 5, through: 4 });
        expect(none.events).toEqual([]);
        expect(none.cursor).toBe(5);
      } finally {
        store.close();
      }
    });
  });

  test("a limit cuts the page and the cursor resumes without a gap", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seed(store);
        const first = replayRange(store, { after: 0, limit: 2 });
        expect(first.events.map((entry) => entry.offset)).toEqual([1, 2]);
        expect(first.hasMore).toBe(true);
        expect(first.cursor).toBe(2);

        const second = replayRange(store, { after: first.cursor, limit: 2 });
        expect(second.events.map((entry) => entry.offset)).toEqual([3, 4]);
        expect(second.hasMore).toBe(false);
        expect(second.cursor).toBe(4);
      } finally {
        store.close();
      }
    });
  });

  test("through past the head is clamped and filters stay deterministic", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seed(store);
        seed(store, "other", "b");
        const all = replayRange(store, { after: 0, through: 999 });
        expect(all.events).toHaveLength(8);
        expect(all.cursor).toBe(8);

        const created = replayRange(store, { types: ["task.created"] });
        expect(created.events.map((entry) => entry.offset)).toEqual([1, 5]);
        expect(created.events[0]?.event.type).toBe("task.created");

        const task = replayRange(store, { taskId: "demo/a", after: 2 });
        expect(task.events.map((entry) => entry.offset)).toEqual([3, 4]);
      } finally {
        store.close();
      }
    });
  });
});

describe("event subscription", () => {
  test("delivers every event once, in order, with no gaps", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seed(store);
        const seen: number[] = [];
        const subscription = subscribeEvents(store, {
          after: 0,
          onEvent: (_event, offset) => {
            seen.push(offset);
          },
        });
        expect(subscription.poll()).toBe(4);
        expect(seen).toEqual([1, 2, 3, 4]);
        expect(subscription.cursor).toBe(4);
        expect(subscription.poll()).toBe(0);
        expect(seen).toEqual([1, 2, 3, 4]);
        subscription.close();
      } finally {
        store.close();
      }
    });
  });

  test("resumes after a disconnect from the retained cursor", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seed(store);
        const first: number[] = [];
        const before = subscribeEvents(store, {
          after: 2,
          onEvent: (_event, offset) => {
            first.push(offset);
          },
        });
        expect(before.poll()).toBe(2);
        expect(first).toEqual([3, 4]);
        const cursor = before.cursor;
        before.close();
        expect(before.closed).toBe(true);

        store.appendEvent({
          type: "task.failed",
          project: "demo",
          taskId: "demo/a",
          attempt: 1,
          leaseEpoch: 1,
          actor: ACTOR,
          reason: "after disconnect",
          ts: TS,
          idempotencyKey: "demo/a:5",
          payload: { code: "boom", message: "injected", retryable: false },
        });

        const resumed: number[] = [];
        const after = subscribeEvents(store, {
          after: cursor,
          onEvent: (_event, offset) => {
            resumed.push(offset);
          },
        });
        expect(after.poll()).toBe(1);
        expect(resumed).toEqual([5]);
        after.close();
      } finally {
        store.close();
      }
    });
  });

  test("a callback failure stops the subscription before advancing the cursor", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seed(store);
        const seen: number[] = [];
        const subscription = subscribeEvents(store, {
          after: 0,
          onEvent: (_event, offset) => {
            seen.push(offset);
            if (offset === 2) throw new Error("handler exploded");
          },
        });
        expect(() => subscription.poll()).toThrow("handler exploded");
        expect(seen).toEqual([1, 2]);
        expect(subscription.cursor).toBe(1);
        expect(subscription.error?.message).toBe("handler exploded");
        expect(subscription.closed).toBe(true);
      } finally {
        store.close();
      }
    });
  });
});

describe("event stream export", () => {
  test("is byte-identical for two stores with the same events", () => {
    withTemp((dir) => {
      const first = openStore(join(dir, "a.db"));
      const second = openStore(join(dir, "b.db"));
      try {
        seed(first, "demo", "a");
        seed(first, "other", "b");
        seed(second, "demo", "a");
        seed(second, "other", "b");

        const left = exportEventStream(first);
        const right = exportEventStream(second);
        expect(left.text).toBe(right.text);
        expect(left.sha256).toBe(right.sha256);
        expect(left.count).toBe(8);
        expect(left.headOffset).toBe(8);
        for (const line of left.text.trimEnd().split("\n")) {
          const parsed = JSON.parse(line) as { offset: number; event: { type: string } };
          expect(parsed.offset).toBeGreaterThan(0);
          expect(parsed.event.type).toContain("task.");
        }

        const filtered = exportEventStream(first, { project: "other" });
        expect(filtered.count).toBe(4);
        expect(filtered.sha256).not.toBe(left.sha256);
        const again = exportEventStream(second, { project: "other" });
        expect(filtered.text).toBe(again.text);
      } finally {
        first.close();
        second.close();
      }
    });
  });
});
