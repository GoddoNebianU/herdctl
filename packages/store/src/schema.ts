import type { Database } from "bun:sqlite";
import {
  canonicalJson,
  encodeTaskEvent,
  parseTaskEvent,
  type TaskEvent,
} from "../../core/src/index";
import { eventHash } from "./hash";
import { StoreMigrationError } from "./errors";

/** Current store schema version. Bump only with a forward migration. */
export const SCHEMA_VERSION = 3;

/** Frozen v1 schema. Do not edit: migration tests build databases from it. */
export const V1_SCHEMA_SQL = `
CREATE TABLE schema_migrations (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL,
  description TEXT NOT NULL
);
CREATE TABLE events (
  offset          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id         TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  ts              TEXT NOT NULL,
  type            TEXT NOT NULL,
  project         TEXT NOT NULL,
  attempt         INTEGER NOT NULL,
  lease_epoch     INTEGER NOT NULL,
  actor_kind      TEXT NOT NULL,
  actor_id        TEXT NOT NULL,
  reason          TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload         TEXT NOT NULL,
  prev_hash       TEXT,
  hash            TEXT NOT NULL,
  UNIQUE (task_id, seq)
);
CREATE INDEX events_type ON events (type);
CREATE TABLE tasks (
  task_id     TEXT PRIMARY KEY,
  project     TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  state       TEXT NOT NULL,
  attempt     INTEGER NOT NULL,
  lease_epoch INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  version     INTEGER NOT NULL,
  spec_hash   TEXT NOT NULL,
  priority    INTEGER NOT NULL,
  worker_id   TEXT,
  evidence    TEXT,
  approval    TEXT,
  failure     TEXT,
  last_report TEXT,
  updated_at  TEXT NOT NULL
);
CREATE INDEX tasks_project_state ON tasks (project, state);
CREATE TABLE store_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO store_meta (key, value) VALUES ('chain_head_offset', '0');
INSERT INTO store_meta (key, value) VALUES ('chain_head_hash', '');
INSERT INTO store_meta (key, value) VALUES ('event_count', '0');
`;

export interface V1EventRow {
  offset: number;
  task_id: string;
  seq: number;
  ts: string;
  type: string;
  project: string;
  attempt: number;
  lease_epoch: number;
  actor_kind: string;
  actor_id: string;
  reason: string;
  idempotency_key: string;
  payload: string;
  prev_hash: string | null;
  hash: string;
}

/**
 * v1 hashed the envelope without `causedBy`. Migration 2 materialises the full
 * canonical record (which includes `causedBy: null`) and rewrites the chain,
 * but first proves the old chain so a pre-migration tamper is never blessed.
 */
export function v1EventRecord(row: V1EventRow): string {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch (error) {
    throw new StoreMigrationError(
      2,
      `event at offset ${row.offset} has an unreadable payload: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return canonicalJson({
    v: 1,
    seq: row.seq,
    ts: row.ts,
    type: row.type,
    project: row.project,
    taskId: row.task_id,
    attempt: row.attempt,
    leaseEpoch: row.lease_epoch,
    actor: { kind: row.actor_kind, id: row.actor_id },
    reason: row.reason,
    idempotencyKey: row.idempotency_key,
    payload,
  });
}

export function v1EventHash(prevHash: string | null, row: V1EventRow): string {
  return eventHash(prevHash, v1EventRecord(row));
}

const V2_IMPORT_TABLES_SQL = `
CREATE TABLE imports (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  project         TEXT NOT NULL,
  source_path     TEXT,
  source_hash     TEXT NOT NULL,
  plan_file       TEXT,
  plan_hash       TEXT,
  created_at      TEXT,
  imported_at     TEXT NOT NULL,
  node_count      INTEGER NOT NULL,
  diagnostic_count INTEGER NOT NULL
);
CREATE TABLE legacy_nodes (
  task_id     TEXT PRIMARY KEY,
  project     TEXT NOT NULL,
  status      TEXT NOT NULL,
  attempts    INTEGER NOT NULL,
  started_at  TEXT,
  ended_at    TEXT,
  evidence_dir TEXT,
  last_error  TEXT,
  worktree    TEXT,
  branch      TEXT,
  commit_sha  TEXT,
  session     TEXT,
  checks      TEXT NOT NULL,
  node_json   TEXT NOT NULL,
  imported_at TEXT NOT NULL
);
CREATE TABLE diagnostics (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project    TEXT,
  node_id    TEXT,
  task_id    TEXT,
  code       TEXT NOT NULL,
  message    TEXT NOT NULL,
  detail     TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX diagnostics_project ON diagnostics (project);
CREATE UNIQUE INDEX diagnostics_unique ON diagnostics (
  COALESCE(project, ''), COALESCE(task_id, ''), code, message
);
`;

/**
 * WP-5 scheduling tables: registered plans (the DAG must survive a daemon
 * restart), fenced leases (one live lease per task) and attempt history
 * (worktrees, branches, SHAs, terminal outcome). They are projections of
 * scheduling decisions, never a second source of task truth: every scheduling
 * transition still appends an event in the same transaction.
 */
const V3_SCHEDULER_SQL = `
CREATE TABLE plans (
  plan_id       TEXT PRIMARY KEY,
  project       TEXT NOT NULL UNIQUE,
  hash          TEXT NOT NULL,
  path          TEXT,
  registered_at TEXT NOT NULL,
  document      TEXT NOT NULL
) STRICT;
CREATE TABLE leases (
  task_id      TEXT PRIMARY KEY REFERENCES tasks(task_id),
  epoch        INTEGER NOT NULL,
  owner        TEXT NOT NULL,
  attempt      INTEGER NOT NULL,
  pid          INTEGER,
  pgid         INTEGER,
  pid_start    TEXT,
  host         TEXT NOT NULL,
  boot_id      TEXT,
  started_at   TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL
) STRICT;
CREATE INDEX leases_owner ON leases (owner);
CREATE TABLE attempts (
  task_id     TEXT NOT NULL REFERENCES tasks(task_id),
  attempt     INTEGER NOT NULL,
  state       TEXT NOT NULL,
  worktree    TEXT,
  branch      TEXT,
  repo        TEXT,
  base_sha    TEXT,
  head_sha    TEXT,
  started_at  TEXT,
  ended_at    TEXT,
  failure     TEXT,
  quarantined TEXT,
  PRIMARY KEY (task_id, attempt)
) STRICT;
CREATE INDEX attempts_state ON attempts (state);
`;

export interface Migration {
  version: number;
  description: string;
  up(db: Database): void;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "baseline event log, task projection and store metadata",
    up(db) {
      db.run(V1_SCHEMA_SQL);
    },
  },
  {
    version: 2,
    description: "canonical event records, import metadata and diagnostics",
    up(db) {
      db.run("ALTER TABLE events ADD COLUMN record TEXT");
      db.run("ALTER TABLE events ADD COLUMN caused_by INTEGER");
      db.run(V2_IMPORT_TABLES_SQL);
      backfillRecords(db);
    },
  },
  {
    version: 3,
    description: "scheduler plans, fenced leases and attempt worktrees",
    up(db) {
      db.run(V3_SCHEDULER_SQL);
    },
  },
];

function backfillRecords(db: Database): void {
  const rows = db.query("SELECT * FROM events ORDER BY offset").all() as V1EventRow[];
  const update = db.query(
    "UPDATE events SET record = ?, payload = ?, caused_by = NULL, prev_hash = ?, hash = ? " +
      "WHERE offset = ?",
  );
  let prevV1Hash: string | null = null;
  let prevV2Hash: string | null = null;
  let lastOffset = 0;
  for (const row of rows) {
    if ((row.prev_hash ?? null) !== prevV1Hash) {
      throw new StoreMigrationError(
        2,
        `event at offset ${row.offset} does not link to the previous event (prev_hash mismatch)`,
      );
    }
    if (row.hash !== v1EventHash(prevV1Hash, row)) {
      throw new StoreMigrationError(
        2,
        `event at offset ${row.offset} fails v1 hash verification`,
      );
    }
    let event: TaskEvent;
    try {
      event = parseTaskEvent({
        v: 1,
        seq: row.seq,
        ts: row.ts,
        type: row.type,
        project: row.project,
        taskId: row.task_id,
        attempt: row.attempt,
        leaseEpoch: row.lease_epoch,
        actor: { kind: row.actor_kind, id: row.actor_id },
        reason: row.reason,
        idempotencyKey: row.idempotency_key,
        causedBy: null,
        payload: JSON.parse(row.payload),
      });
    } catch (error) {
      throw new StoreMigrationError(
        2,
        `event at offset ${row.offset} is not a valid v1 event: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const record = encodeTaskEvent(event);
    const hash = eventHash(prevV2Hash, record);
    update.run(record, canonicalJson(event.payload), prevV2Hash, hash, row.offset);
    prevV1Hash = row.hash;
    prevV2Hash = hash;
    lastOffset = row.offset;
  }
  db.query("UPDATE store_meta SET value = ? WHERE key = 'chain_head_offset'").run(lastOffset);
  db.query("UPDATE store_meta SET value = ? WHERE key = 'chain_head_hash'").run(prevV2Hash ?? "");
  db.query("UPDATE store_meta SET value = ? WHERE key = 'event_count'").run(rows.length);
}

export function hasTable(db: Database, name: string): boolean {
  const row = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | null;
  return row !== null;
}

export function listUserTables(db: Database): string[] {
  const rows = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  return rows.map((row) => row.name);
}

export function readSchemaVersion(db: Database): number {
  if (!hasTable(db, "schema_migrations")) return 0;
  const row = db
    .query("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as { version: number | null } | null;
  return row?.version ?? 0;
}

export function applyMigrations(db: Database, fromVersion: number, now: string): void {
  for (const migration of MIGRATIONS) {
    if (migration.version <= fromVersion) continue;
    try {
      db.transaction(() => {
        migration.up(db);
        db.query(
          "INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)",
        ).run(migration.version, now, migration.description);
      }).immediate();
    } catch (error) {
      if (error instanceof StoreMigrationError) throw error;
      throw new StoreMigrationError(
        migration.version,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
