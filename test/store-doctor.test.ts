import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkStoreInvariants,
  inspectStore,
  openStore,
  replayVerify,
  type EventStore,
} from "../packages/store/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const ACTOR = { kind: "daemon", id: "test" } as const;

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-doctor-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedTask(store: EventStore, project: string, nodeId: string, taskId: string): void {
  const base = { project, taskId, actor: ACTOR, reason: "seed", ts: TS };
  store.appendEvent({
    ...base,
    type: "task.created",
    idempotencyKey: `${taskId}:1`,
    payload: { nodeId, specHash: `spec-${nodeId}`, priority: 0 },
  });
}

function seedLifecycle(store: EventStore, project: string, nodeId: string): string {
  const taskId = `${project}/${nodeId}`;
  const base = { project, taskId, actor: ACTOR, reason: "seed", ts: TS };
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
    payload: { owner: "seed", epoch: 1 },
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

function tamper(path: string, sql: string, params: (string | number)[] = []): void {
  const db = new Database(path);
  try {
    db.query(sql).run(...params);
  } finally {
    db.close();
  }
}

function seeded(dir: string): string {
  const path = join(dir, "events.db");
  const store = openStore(path);
  try {
    seedLifecycle(store, "demo", "a");
    seedTask(store, "demo", "b", "demo/b");
  } finally {
    store.close();
  }
  return path;
}

describe("replay-verify", () => {
  test("replay from zero matches the incremental projection byte for byte", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seedLifecycle(store, "demo", "a");
        seedTask(store, "demo", "b", "demo/b");
        const before = store.projectionDump();
        const report = replayVerify(store);
        expect(report.ok).toBe(true);
        expect(report.events).toBe(5);
        expect(report.tasks).toBe(2);
        expect(store.rebuildProjection()).toBe(2);
        expect(store.projectionDump()).toBe(before);
        expect(replayVerify(store).ok).toBe(true);
      } finally {
        store.close();
      }
    });
  });

  test("a tampered projection is reported at the exact last event", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "UPDATE tasks SET state = 'failed' WHERE task_id = 'demo/a'");
      const store = openStore(path, { verifyChain: false, verifyProjection: false });
      try {
        const report = replayVerify(store);
        expect(report.ok).toBe(false);
        const first = report.firstDivergence;
        expect(first?.code).toBe("projection_mismatch");
        expect(first?.taskId).toBe("demo/a");
        expect(first?.offset).toBe(4);
        expect(first?.seq).toBe(4);
        expect(first?.type).toBe("task.started");
        expect(first?.idempotencyKey).toBe("demo/a:4");
        expect(first?.detail).toContain("differs from replay");
      } finally {
        store.close();
      }
    });
  });

  test("a stale projection is reported at the first unapplied event", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "UPDATE tasks SET seq = 2, version = 2 WHERE task_id = 'demo/a'");
      const store = openStore(path, { verifyChain: false, verifyProjection: false });
      try {
        const first = replayVerify(store).firstDivergence;
        expect(first?.code).toBe("projection_mismatch");
        expect(first?.offset).toBe(2);
        expect(first?.seq).toBe(2);
        expect(first?.type).toBe("task.admitted");
      } finally {
        store.close();
      }
    });
  });

  test("a missing projection row points at the task's first event", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "DELETE FROM tasks WHERE task_id = 'demo/b'");
      const store = openStore(path, { verifyChain: false, verifyProjection: false });
      try {
        const first = replayVerify(store).firstDivergence;
        expect(first?.code).toBe("projection_missing");
        expect(first?.taskId).toBe("demo/b");
        expect(first?.offset).toBe(5);
        expect(first?.idempotencyKey).toBe("demo/b:1");
      } finally {
        store.close();
      }
    });
  });

  test("an unreadable record is reported at its offset", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "UPDATE events SET record = '{\"broken\":true}' WHERE offset = 2");
      const store = openStore(path, { verifyChain: false, verifyProjection: false });
      try {
        const first = replayVerify(store).firstDivergence;
        expect(first?.code).toBe("invalid_event");
        expect(first?.offset).toBe(2);
        expect(first?.taskId).toBe("demo/a");
      } finally {
        store.close();
      }
    });
  });
});

describe("doctor invariants", () => {
  test("a healthy store passes every invariant", () => {
    withTemp((dir) => {
      const store = openStore(join(dir, "events.db"));
      try {
        seedLifecycle(store, "demo", "a");
        const report = checkStoreInvariants(store);
        expect(report.ok).toBe(true);
        expect(report.invariants.map((entry) => entry.name)).toEqual([
          "schema",
          "sqlite",
          "chain",
          "head_sequence",
          "projection",
          "idempotency",
          "references",
        ]);
        for (const entry of report.invariants) {
          expect(entry.ok).toBe(true);
          expect(entry.diagnosis).toEqual([]);
        }
        expect(report.replay.ok).toBe(true);
      } finally {
        store.close();
      }
    });
  });

  test("a tampered hash chain fails closed with the broken offset", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "UPDATE events SET hash = 'deadbeef' WHERE offset = 2");
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      expect(report.openError).toBeNull();
      const chain = report.invariants.find((entry) => entry.name === "chain");
      expect(chain?.ok).toBe(false);
      expect(chain?.diagnosis.some((entry) => entry.code === "hash_mismatch")).toBe(true);
      expect(chain?.diagnosis.some((entry) => entry.offset === 2)).toBe(true);
    });
  });

  test("a mismatched projection fails closed at the divergent event", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "UPDATE tasks SET approval = '{\"action\":\"complete\"}' WHERE task_id = 'demo/a'");
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      const projection = report.invariants.find((entry) => entry.name === "projection");
      expect(projection?.ok).toBe(false);
      expect(projection?.diagnosis[0]?.code).toBe("projection_mismatch");
      expect(projection?.diagnosis[0]?.offset).toBe(4);
      expect(report.replay.firstDivergence?.idempotencyKey).toBe("demo/a:4");
    });
  });

  test("a sequence break fails the head/sequence invariant", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "UPDATE events SET seq = 7 WHERE offset = 2");
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      const sequence = report.invariants.find((entry) => entry.name === "head_sequence");
      expect(sequence?.ok).toBe(false);
      expect(
        sequence?.diagnosis.some(
          (entry) => entry.code === "seq_gap" || entry.code === "seq_out_of_order",
        ),
      ).toBe(true);
    });
  });

  test("a truncated tail fails head agreement even with a valid prefix", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(path, "DELETE FROM events WHERE offset = 5");
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      const sequence = report.invariants.find((entry) => entry.name === "head_sequence");
      expect(sequence?.ok).toBe(false);
      expect(
        sequence?.diagnosis.some(
          (entry) => entry.code === "head_mismatch" || entry.code === "event_count_mismatch",
        ),
      ).toBe(true);
    });
  });

  test("an orphaned diagnostic fails the reference invariant", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      tamper(
        path,
        "INSERT INTO diagnostics (project, task_id, code, message, created_at) " +
          "VALUES ('demo', 'demo/ghost', 'orphan', 'no such task', '2026-12-14T10:00:00.000Z')",
      );
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      const references = report.invariants.find((entry) => entry.name === "references");
      expect(references?.ok).toBe(false);
      expect(
        references?.diagnosis.some(
          (entry) =>
            entry.code === "diagnostic_orphan_task" && entry.taskId === "demo/ghost",
        ),
      ).toBe(true);
    });
  });

  test("an unknown schema version is diagnosed instead of crashing", () => {
    withTemp((dir) => {
      const path = join(dir, "future.db");
      const db = new Database(path, { create: true });
      try {
        db.run("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT, description TEXT)");
        db.run("INSERT INTO schema_migrations VALUES (99, '2026-12-14T00:00:00.000Z', 'future')");
        db.run("PRAGMA user_version = 99");
      } finally {
        db.close();
      }
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      expect(report.openError?.code).toBe("store_version_unsupported");
      expect(report.invariants[0]?.name).toBe("store_layout");
      expect(report.invariants[0]?.detail).toContain("newer than this build supports");
    });
  });

  test("duplicate idempotency keys are detected even without the unique index", () => {
    withTemp((dir) => {
      const path = seeded(dir);
      const db = new Database(path);
      try {
        db.run(
          "CREATE TABLE events_copy AS SELECT offset, task_id, seq, ts, type, project, attempt, " +
            "lease_epoch, actor_kind, actor_id, reason, idempotency_key, payload, prev_hash, hash, " +
            "record, caused_by FROM events",
        );
        db.run("DROP TABLE events");
        db.run(
          "CREATE TABLE events (offset INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, " +
            "seq INTEGER NOT NULL, ts TEXT NOT NULL, type TEXT NOT NULL, project TEXT NOT NULL, " +
            "attempt INTEGER NOT NULL, lease_epoch INTEGER NOT NULL, actor_kind TEXT NOT NULL, " +
            "actor_id TEXT NOT NULL, reason TEXT NOT NULL, idempotency_key TEXT NOT NULL, " +
            "payload TEXT NOT NULL, prev_hash TEXT, hash TEXT NOT NULL, record TEXT, " +
            "caused_by INTEGER)",
        );
        db.run("INSERT INTO events SELECT * FROM events_copy ORDER BY offset");
        db.run("DROP TABLE events_copy");
        db.run(
          "INSERT INTO events (task_id, seq, ts, type, project, attempt, lease_epoch, actor_kind, " +
            "actor_id, reason, idempotency_key, payload, prev_hash, hash, record, caused_by) " +
            "SELECT task_id, 99, ts, type, project, attempt, lease_epoch, actor_kind, actor_id, " +
            "reason, idempotency_key, payload, prev_hash, hash, record, caused_by " +
            "FROM events WHERE offset = 1",
        );
      } finally {
        db.close();
      }
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      const idempotency = report.invariants.find((entry) => entry.name === "idempotency");
      expect(idempotency?.ok).toBe(false);
      expect(idempotency?.diagnosis.some((entry) => entry.code === "idempotency_index_missing")).toBe(true);
      expect(
        idempotency?.diagnosis.some(
          (entry) => entry.code === "idempotency_duplicate" && entry.detail.includes("demo/a:1"),
        ),
      ).toBe(true);
    });
  });

  test("a missing store is a failure, not a freshly created file", () => {
    withTemp((dir) => {
      const path = join(dir, "absent", "events.db");
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      expect(report.invariants[0]?.name).toBe("store_layout");
      expect(report.invariants[0]?.detail).toContain("no event store file");
    });
  });

  test("an empty file is not turned into a store by doctor", () => {
    withTemp((dir) => {
      const path = join(dir, "empty.db");
      writeFileSync(path, "");
      const report = inspectStore(path);
      expect(report.ok).toBe(false);
      expect(report.openError?.code).toBe("store_empty");
      expect(statSync(path).size).toBe(0);
    });
  });
});
