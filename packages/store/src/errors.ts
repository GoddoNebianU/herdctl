/**
 * Typed store errors. The store never silently repairs data: a broken hash
 * chain, an unknown schema version or a failed migration throws one of these
 * with a precise diagnosis and leaves the database file untouched.
 */

export interface StoreDiagnosis {
  code: string;
  detail: string;
  offset?: number;
  taskId?: string;
  seq?: number;
}

export class StoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class StoreVersionError extends StoreError {
  constructor(
    public readonly found: number,
    public readonly supported: number,
  ) {
    super(
      "store_version_unsupported",
      `store schema version ${found} is newer than this build supports (${supported}); ` +
        "refusing to open or downgrade it — export with a matching build, or restore a backup",
    );
  }
}

export class StoreLayoutError extends StoreError {
  constructor(detail: string) {
    super("store_layout_invalid", `not a herdctl store: ${detail}`);
  }
}

export class StoreIntegrityError extends StoreError {
  constructor(
    public readonly diagnosis: readonly StoreDiagnosis[],
    area: "chain" | "projection",
    message: string,
  ) {
    super(
      area === "chain" ? "store_chain_invalid" : "store_projection_invalid",
      `${message}: ${diagnosis.map((entry) => describe(entry)).join("; ")}`,
    );
  }
}

export class StoreMigrationError extends StoreError {
  constructor(
    public readonly version: number,
    public readonly reason: string,
  ) {
    super(
      "store_migration_failed",
      `migration to schema version ${version} failed: ${reason}; the database was left unchanged`,
    );
  }
}

export class StoreClosedError extends StoreError {
  constructor() {
    super("store_closed", "the event store is closed");
  }
}

export class LegacyStateError extends StoreError {
  constructor(
    code: string,
    message: string,
  ) {
    super(code, message);
  }
}

function describe(entry: StoreDiagnosis): string {
  const where: string[] = [];
  if (entry.offset !== undefined) where.push(`offset=${entry.offset}`);
  if (entry.taskId !== undefined) where.push(`task=${entry.taskId}`);
  if (entry.seq !== undefined) where.push(`seq=${entry.seq}`);
  const prefix = where.length > 0 ? `${where.join(" ")} ` : "";
  return `${entry.code} (${prefix}${entry.detail})`;
}
