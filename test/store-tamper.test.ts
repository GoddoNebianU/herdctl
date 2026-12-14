import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StoreIntegrityError,
  StoreMigrationError,
  StoreVersionError,
  BASELINE_SCHEMA_SQL,
  openStore,
  baselineEventHash,
  type BaselineEventRow,
} from "../packages/store/src/index";
import { canonicalJson } from "../packages/core/src/index";

const TS = "2026-12-14T10:00:00.000Z";
const ACTOR = { kind: "daemon", id: "test" } as const;

function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-store-"));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** Four events for one task; enough to delete, reorder and truncate. */
function seededStore(dir: string): string {
  const path = join(dir, "events.db");
  const store = openStore(path);
  try {
    const taskId = "demo/a";
    const base = { project: "demo", taskId, actor: ACTOR, reason: "seed", ts: TS };
    store.appendEvent({
      ...base,
      type: "task.created",
      idempotencyKey: `${taskId}:1`,
      payload: { nodeId: "a", specHash: "spec", priority: 0 },
    });
    store.appendEvent({ ...base, type: "task.admitted", idempotencyKey: `${taskId}:2`, payload: {} });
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
  } finally {
    store.close();
  }
  return path;
}

function tamper(path: string, sql: string): void {
  const db = new Database(path);
  try {
    db.run(sql);
  } finally {
    db.close();
  }
}

function integrityFailure(path: string): StoreIntegrityError {
  try {
    openStore(path).close();
  } catch (error) {
    expect(error).toBeInstanceOf(StoreIntegrityError);
    return error as StoreIntegrityError;
  }
  throw new Error("expected openStore to reject the tampered store");
}

function codes(error: StoreIntegrityError): string[] {
  return error.diagnosis.map((entry) => entry.code);
}

describe("crash safety", () => {
  test("SIGKILL inside the append transaction leaves no partial event", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "events.db");
      const scriptPath = join(dir, "crash-child.ts");
      const indexPath = join(import.meta.dir, "..", "packages", "store", "src", "index.ts");
      writeFileSync(
        scriptPath,
        `import { openStore } from ${JSON.stringify(indexPath)};
const dbPath = process.argv[2];
let calls = 0;
const store = openStore(dbPath, {
  faults: {
    beforeCommit: () => {
      calls += 1;
      if (calls === 6) process.kill(process.pid, "SIGKILL");
    },
  },
});
const ts = ${JSON.stringify(TS)};
const actor = { kind: "daemon", id: "crash-child" };
for (let index = 0; index < 3; index += 1) {
  const nodeId = "t" + index;
  const taskId = "crash/" + nodeId;
  const base = { project: "crash", taskId, actor, reason: "crash", ts };
  store.appendEvent({
    ...base,
    type: "task.created",
    idempotencyKey: taskId + ":1",
    payload: { nodeId, specHash: "spec", priority: 0 },
  });
  store.appendEvent({ ...base, type: "task.admitted", idempotencyKey: taskId + ":2", payload: {} });
}
store.close();
`,
      );
      const child = Bun.spawn({
        cmd: [process.execPath, scriptPath, dbPath],
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await child.exited;
      const stderr = await new Response(child.stderr).text();
      const killed = child.signalCode === "SIGKILL" || exitCode === 137;
      if (!killed) {
        throw new Error(`child was not SIGKILLed: exitCode=${exitCode} stderr=${stderr}`);
      }

      const store = openStore(dbPath);
      try {
        expect(store.eventCount()).toBe(5);
        expect(store.verifyChain().ok).toBe(true);
        expect(store.verifyProjection()).toEqual([]);
        expect(store.getProjection("crash/t0")?.state).toBe("queued");
        expect(store.getProjection("crash/t1")?.state).toBe("queued");
        expect(store.getProjection("crash/t2")?.state).toBe("proposed");
        const before = store.projectionDump();
        store.rebuildProjection();
        expect(store.projectionDump()).toBe(before);
      } finally {
        store.close();
      }
    });
  }, 60_000);
});

describe("tamper detection", () => {
  test("mutating a payload column fails the chain with a column diagnosis", async () => {
    await withTempDir((dir) => {
      const path = seededStore(dir);
      tamper(path, "UPDATE events SET payload = '{\"forged\":true}' WHERE offset = 1");
      const error = integrityFailure(path);
      expect(codes(error)).toContain("column_mismatch");
      expect(error.diagnosis.some((entry) => entry.detail.includes('column "payload"'))).toBe(true);
    });
  });

  test("deleting an event row reports a sequence gap and keeps the file", async () => {
    await withTempDir((dir) => {
      const path = seededStore(dir);
      tamper(path, "DELETE FROM events WHERE offset = 2");
      const error = integrityFailure(path);
      expect(codes(error)).toContain("seq_gap");
      expect(codes(error)).toContain("prev_hash_mismatch");

      const unverified = openStore(path, { verifyChain: false, verifyProjection: false });
      try {
        expect(unverified.eventCount()).toBe(3);
      } finally {
        unverified.close();
      }
    });
  });

  test("reordering event rows is detected", async () => {
    await withTempDir((dir) => {
      const path = seededStore(dir);
      tamper(
        path,
        "UPDATE events SET offset = -1 WHERE offset = 2;" +
          "UPDATE events SET offset = 2 WHERE offset = 3;" +
          "UPDATE events SET offset = 3 WHERE offset = -1",
      );
      const error = integrityFailure(path);
      expect(codes(error).some((code) => code === "seq_out_of_order" || code === "prev_hash_mismatch")).toBe(
        true,
      );
    });
  });

  test("truncating the tail is detected by the head pointer", async () => {
    await withTempDir((dir) => {
      const path = seededStore(dir);
      tamper(path, "DELETE FROM events WHERE offset = 4");
      const error = integrityFailure(path);
      expect(codes(error)).toContain("event_count_mismatch");
      expect(codes(error)).toContain("head_mismatch");
    });
  });

  test("mutating a stored hash is detected", async () => {
    await withTempDir((dir) => {
      const path = seededStore(dir);
      tamper(path, "UPDATE events SET hash = 'deadbeef' WHERE offset = 2");
      const error = integrityFailure(path);
      expect(codes(error)).toContain("hash_mismatch");
    });
  });
});

function insertBaselineEvent(db: Database, input: Omit<BaselineEventRow, "hash">): string {
  const row: BaselineEventRow = { ...input, hash: "" };
  const hash = baselineEventHash(input.prev_hash, row);
  db.query(
    "INSERT INTO events (task_id, seq, ts, type, project, attempt, lease_epoch, actor_kind, " +
      "actor_id, reason, idempotency_key, payload, prev_hash, hash) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    input.task_id,
    input.seq,
    input.ts,
    input.type,
    input.project,
    input.attempt,
    input.lease_epoch,
    input.actor_kind,
    input.actor_id,
    input.reason,
    input.idempotency_key,
    input.payload,
    input.prev_hash,
    hash,
  );
  return hash;
}

function emptyBaselineStore(dir: string): { path: string; db: Database } {
  const path = join(dir, "baseline.db");
  const db = new Database(path, { create: true });
  db.run(BASELINE_SCHEMA_SQL);
  db.query("INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)").run(
    1,
    TS,
    "baseline",
  );
  db.run("PRAGMA user_version = 1");
  return { path, db };
}

describe("schema migrations", () => {
  test("a baseline store migrates forward and rebuilds its projection", async () => {
    await withTempDir((dir) => {
      const { path, db } = emptyBaselineStore(dir);
      try {
        const created: Omit<BaselineEventRow, "hash"> = {
          offset: 0,
          task_id: "m/a",
          seq: 1,
          ts: TS,
          type: "task.created",
          project: "m",
          attempt: 0,
          lease_epoch: 0,
          actor_kind: "daemon",
          actor_id: "fixture",
          reason: "seed",
          idempotency_key: "seed:1",
          payload: canonicalJson({ nodeId: "a", specHash: "seed-spec", priority: 0 }),
          prev_hash: null,
        };
        const createdHash = insertBaselineEvent(db, created);
        insertBaselineEvent(db, {
          offset: 0,
          task_id: "m/a",
          seq: 2,
          ts: TS,
          type: "task.admitted",
          project: "m",
          attempt: 0,
          lease_epoch: 0,
          actor_kind: "daemon",
          actor_id: "fixture",
          reason: "seed",
          idempotency_key: "seed:2",
          payload: "{}",
          prev_hash: createdHash,
        });
      } finally {
        db.close();
      }

      const store = openStore(path);
      try {
        expect(store.stats().schemaVersion).toBe(4);
        expect(store.eventCount()).toBe(2);
        expect(store.verifyChain().ok).toBe(true);
        expect(store.verifyProjection()).toEqual([]);
        const projection = store.getProjection("m/a");
        expect(projection?.state).toBe("queued");
        expect(projection?.version).toBe(2);
        expect(store.readEvents()[1]?.causedBy).toBeNull();
      } finally {
        store.close();
      }

      const raw = new Database(path, { readonly: true });
      try {
        const versions = raw.query("SELECT version FROM schema_migrations ORDER BY version").all() as {
          version: number;
        }[];
        expect(versions.map((row) => row.version)).toEqual([1, 2, 3, 4]);
        const userVersion = raw.query("PRAGMA user_version").get() as { user_version: number };
        expect(userVersion.user_version).toBe(4);
      } finally {
        raw.close();
      }
    });
  });

  test("a baseline store with a broken hash chain is not blessed", async () => {
    await withTempDir((dir) => {
      const { path, db } = emptyBaselineStore(dir);
      try {
        insertBaselineEvent(db, {
          offset: 0,
          task_id: "m/a",
          seq: 1,
          ts: TS,
          type: "task.created",
          project: "m",
          attempt: 0,
          lease_epoch: 0,
          actor_kind: "daemon",
          actor_id: "fixture",
          reason: "seed",
          idempotency_key: "seed:1",
          payload: canonicalJson({ nodeId: "a", specHash: "seed-spec", priority: 0 }),
          prev_hash: null,
        });
        db.run("UPDATE events SET hash = 'ff' WHERE offset = 1");
      } finally {
        db.close();
      }
      let failure: unknown = null;
      try {
        openStore(path).close();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(StoreMigrationError);
      expect((failure as StoreMigrationError).code).toBe("store_migration_failed");
    });
  });

  test("an unknown future schema version is refused without touching the file", async () => {
    await withTempDir((dir) => {
      const path = join(dir, "future.db");
      const db = new Database(path, { create: true });
      try {
        db.run(
          "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, description TEXT NOT NULL)",
        );
        db.query("INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)").run(
          99,
          TS,
          "from the future",
        );
        db.run("PRAGMA user_version = 99");
      } finally {
        db.close();
      }
      const hashOf = () => createHash("sha256").update(readFileSync(path)).digest("hex");
      const before = hashOf();
      let failure: unknown = null;
      try {
        openStore(path).close();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(StoreVersionError);
      expect((failure as StoreVersionError).code).toBe("store_version_unsupported");
      expect((failure as StoreVersionError).found).toBe(99);
      expect(hashOf()).toBe(before);
    });
  });
});

