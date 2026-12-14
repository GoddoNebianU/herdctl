/**
 * Fail-closed store invariants. `herdctl doctor --invariants` reports every
 * check; a single failure makes the whole report fail with a precise
 * diagnosis, never a silent repair.
 */
import { existsSync, statSync } from "node:fs";
import type { StoreDiagnosis } from "./errors";
import { StoreError } from "./errors";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema";
import type { EventStore, Head, SchemaInfo } from "./store";
import { openStore } from "./store";
import { replayVerify, type ReplayVerification } from "./verify";

export interface DoctorInvariantResult {
  name: string;
  ok: boolean;
  detail: string;
  diagnosis: StoreDiagnosis[];
}

export interface DoctorInvariantsReport {
  ok: boolean;
  schemaVersion: number;
  head: Head;
  invariants: DoctorInvariantResult[];
  replay: ReplayVerification;
}

export interface StoreOpenError {
  code: string;
  message: string;
}

export interface StoreInspection extends DoctorInvariantsReport {
  path: string;
  openError: StoreOpenError | null;
}

const CHAIN_CODES: Readonly<Record<string, true>> = {
  prev_hash_mismatch: true,
  hash_mismatch: true,
  unreadable_record: true,
  column_mismatch: true,
};
const SEQUENCE_CODES: Readonly<Record<string, true>> = {
  seq_gap: true,
  seq_out_of_order: true,
  head_mismatch: true,
  event_count_mismatch: true,
};

function emptyReplay(head: Head): ReplayVerification {
  return {
    ok: false,
    events: 0,
    tasks: 0,
    head,
    firstDivergence: null,
    divergences: [],
  };
}

function invariant(
  name: string,
  diagnosis: StoreDiagnosis[],
  okDetail: string,
  failDetail: string,
): DoctorInvariantResult {
  if (diagnosis.length === 0) {
    return { name, ok: true, detail: okDetail, diagnosis: [] };
  }
  return {
    name,
    ok: false,
    detail: `${failDetail}: ${diagnosis
      .map((entry) => {
        const where: string[] = [];
        if (entry.offset !== undefined) where.push(`offset=${entry.offset}`);
        if (entry.taskId !== undefined) where.push(`task=${entry.taskId}`);
        if (entry.seq !== undefined) where.push(`seq=${entry.seq}`);
        return `${entry.code}${where.length > 0 ? `[${where.join(" ")}]` : ""} ${entry.detail}`;
      })
      .join("; ")}`,
    diagnosis,
  };
}

function schemaDiagnosis(info: SchemaInfo): StoreDiagnosis[] {
  const diagnosis: StoreDiagnosis[] = [];
  const expected = MIGRATIONS.map((migration) => migration.version);
  const seen = new Set<number>();
  for (const row of info.migrations) {
    if (seen.has(row.version)) {
      diagnosis.push({
        code: "schema_duplicate_migration",
        detail: `migration ${row.version} is recorded more than once`,
      });
      continue;
    }
    seen.add(row.version);
    if (!expected.includes(row.version)) {
      diagnosis.push({
        code: "schema_unknown_migration",
        detail: `migration ${row.version} is not known to this build`,
      });
    }
  }
  for (const version of expected) {
    if (!seen.has(version)) {
      diagnosis.push({
        code: "schema_missing_migration",
        detail: `migration ${version} is not recorded`,
      });
    }
  }
  if (info.userVersion !== SCHEMA_VERSION) {
    diagnosis.push({
      code: "schema_user_version_mismatch",
      detail: `PRAGMA user_version is ${info.userVersion}, expected ${SCHEMA_VERSION}`,
    });
  }
  return diagnosis;
}

export function checkStoreInvariants(store: EventStore): DoctorInvariantsReport {
  const chain = store.verifyChain();
  const chainDiagnosis = chain.diagnosis.filter((entry) => CHAIN_CODES[entry.code] === true);
  const sequenceDiagnosis = chain.diagnosis.filter(
    (entry) => SEQUENCE_CODES[entry.code] === true || CHAIN_CODES[entry.code] !== true,
  );

  const schemaInfo = store.schemaInfo();
  const schema = schemaDiagnosis(schemaInfo);
  const sqlite = store.integrityCheck().map((detail) => ({ code: "sqlite_integrity", detail }));

  const replay = replayVerify(store);
  const projection: StoreDiagnosis[] = replay.ok
    ? []
    : replay.divergences.slice(0, 100).map((entry) => ({
        code: entry.code,
        detail: entry.detail,
        ...(entry.offset === null ? {} : { offset: entry.offset }),
        ...(entry.seq === null ? {} : { seq: entry.seq }),
        taskId: entry.taskId,
      }));
  if (replay.divergences.length > projection.length) {
    projection.push({
      code: "projection_more",
      detail: `${replay.divergences.length - projection.length} further divergence(s) omitted`,
    });
  }

  const idempotency: StoreDiagnosis[] = [];
  if (!store.hasIdempotencyUniqueIndex()) {
    idempotency.push({
      code: "idempotency_index_missing",
      detail: "events(idempotency_key) is no longer uniquely indexed",
    });
  }
  for (const duplicate of store.duplicateIdempotencyKeys()) {
    idempotency.push({
      code: "idempotency_duplicate",
      detail:
        `key "${duplicate.key}" appears ${duplicate.count} times ` +
        `(offsets ${duplicate.firstOffset}..${duplicate.lastOffset})`,
      offset: duplicate.firstOffset,
    });
  }
  const emptyKeys = store.emptyIdempotencyKeys();
  if (emptyKeys > 0) {
    idempotency.push({
      code: "idempotency_empty_key",
      detail: `${emptyKeys} event(s) have an empty idempotency key`,
    });
  }

  const references = store.referenceIssues().map((issue) => ({
    code: issue.code,
    detail: issue.detail,
    taskId: issue.taskId,
    ...(issue.id > 0 ? { offset: issue.id } : {}),
  }));

  const invariants: DoctorInvariantResult[] = [
    invariant(
      "schema",
      schema,
      `schema v${schemaInfo.schemaVersion}, ${schemaInfo.migrations.length} migration(s), user_version ${schemaInfo.userVersion}`,
      "schema version does not match this build",
    ),
    invariant(
      "sqlite",
      sqlite,
      "integrity_check ok",
      "SQLite integrity_check failed",
    ),
    invariant(
      "chain",
      chainDiagnosis,
      `${chain.eventCount} event(s), head ${chain.head.hash.slice(0, 12) || "-"}`,
      "hash chain is broken",
    ),
    invariant(
      "head_sequence",
      sequenceDiagnosis,
      `head offset ${chain.head.offset}, per-task sequences gapless`,
      "head or per-task sequence disagrees with the log",
    ),
    invariant(
      "projection",
      projection,
      `replay of ${replay.events} event(s) matches ${replay.tasks} projection(s)`,
      "stored projection differs from replay",
    ),
    invariant(
      "idempotency",
      idempotency,
      "unique keys, no duplicates",
      "idempotency keys are not unique",
    ),
    invariant(
      "references",
      references,
      "no orphaned attempts, leases or projections",
      "orphaned references found",
    ),
  ];

  return {
    ok: invariants.every((entry) => entry.ok),
    schemaVersion: SCHEMA_VERSION,
    head: chain.head,
    invariants,
    replay,
  };
}

function failedInspection(
  path: string,
  head: Head,
  detail: string,
  openError: StoreOpenError | null,
): StoreInspection {
  return {
    ok: false,
    path,
    openError,
    schemaVersion: 0,
    head,
    invariants: [
      {
        name: "store_layout",
        ok: false,
        detail,
        diagnosis: [{ code: openError?.code ?? "store_missing", detail }],
      },
    ],
    replay: emptyReplay(head),
  };
}

/**
 * Inspect a store path without letting a broken store throw past the report.
 * Opening disables chain/projection verification so doctor can describe the
 * fault instead of refusing to see it.
 */
export function inspectStore(path: string): StoreInspection {
  let size = -1;
  try {
    const stat = statSync(path);
    size = stat.isFile() ? stat.size : -1;
  } catch {
    size = -1;
  }
  if (!existsSync(path) || size < 0) {
    return failedInspection(
      path,
      { offset: 0, hash: "" },
      `no event store file at ${path}`,
      { code: "store_missing", message: "no event store file" },
    );
  }
  if (size === 0) {
    return failedInspection(
      path,
      { offset: 0, hash: "" },
      `${path} is empty; doctor does not create a store`,
      { code: "store_empty", message: "empty file, not an event store" },
    );
  }
  try {
    const store = openStore(path, { verifyChain: false, verifyProjection: false });
    try {
      return {
        ...checkStoreInvariants(store),
        path,
        openError: null,
      };
    } finally {
      store.close();
    }
  } catch (error) {
    const code = error instanceof StoreError ? error.code : "store_open_failed";
    const message = error instanceof Error ? error.message : String(error);
    return failedInspection(path, { offset: 0, hash: "" }, message, { code, message });
  }
}
