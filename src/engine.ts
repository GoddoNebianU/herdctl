/**
 * Engine selection for the orchestration v2 migration (WP-0/WP-11).
 *
 * Two defaults exist, deliberately:
 *   - managed plan execution (`herdctl run`, `herdctl task run`) defaults to v2
 *     after the WP-11 cutover;
 *   - read commands and legacy tmux adapters keep the v1 default.
 *
 * HERD_ENGINE overrides both. `HERD_ENGINE=v1` reproduces the legacy runner for
 * one release; unknown values fall back to v1 and are reported, never silently
 * applied.
 */
export const ENGINE_VALUES = ["v1", "v2"] as const;
export type Engine = (typeof ENGINE_VALUES)[number];
/** Default for read commands and the v1 fallback path. */
export const DEFAULT_ENGINE: Engine = "v1";
/** Default for the managed plan execution path. */
export const MANAGED_DEFAULT_ENGINE: Engine = "v2";

export type EngineSource = "default" | "env";

export interface EngineSelection {
  engine: Engine;
  /** Exact HERD_ENGINE value when set, trimmed only for matching. */
  requested: string | null;
  source: EngineSource;
  /** True when HERD_ENGINE was set to an unrecognized value. */
  invalid: boolean;
}

export interface EngineReadiness {
  status: "ready" | "experimental";
  implemented: boolean;
  /** Commands that select this engine when HERD_ENGINE is unset. */
  defaultFor: string[];
  detail: string;
}

export interface EngineComparison {
  engine: Engine;
  requested: string | null;
  source: EngineSource;
  invalid: boolean;
  /** Engine used by `herdctl run` and `task run` when HERD_ENGINE is unset. */
  managed: Engine;
  engines: Record<Engine, EngineReadiness>;
}

const READINESS: Record<Engine, EngineReadiness> = {
  v1: {
    status: "ready",
    implemented: true,
    defaultFor: ["task next", "task list", "task show", "task status", "task logs", "spawn/status/wait/notify/reap"],
    detail: "legacy runner and JSON state store; one-release fallback and the live tmux adapters",
  },
  v2: {
    status: "ready",
    implemented: true,
    defaultFor: ["run", "task run"],
    detail: "daemon/embedded host, SQLite event log, scheduler, omp RPC transport, checks and merge queue",
  },
};

export function parseEngine(raw: string | null | undefined): EngineSelection {
  const requested = typeof raw === "string" && raw.length > 0 ? raw : null;
  const token = requested?.trim();
  if (!token) {
    return { engine: DEFAULT_ENGINE, requested: null, source: "default", invalid: false };
  }
  if (token === "v1" || token === "v2") {
    return { engine: token, requested, source: "env", invalid: false };
  }
  return { engine: DEFAULT_ENGINE, requested, source: "env", invalid: true };
}

export function engineFromEnv(env: NodeJS.ProcessEnv = process.env): EngineSelection {
  return parseEngine(env.HERD_ENGINE);
}

/** Managed execution defaults to v2; an explicit HERD_ENGINE still wins. */
export function engineForManagedExecution(
  env: NodeJS.ProcessEnv = process.env,
): EngineSelection {
  const selection = engineFromEnv(env);
  if (selection.source !== "default") return selection;
  return { ...selection, engine: MANAGED_DEFAULT_ENGINE };
}

export function compareEngines(selection: EngineSelection = engineFromEnv()): EngineComparison {
  return {
    ...selection,
    managed: selection.source === "default" ? MANAGED_DEFAULT_ENGINE : selection.engine,
    engines: {
      v1: { ...READINESS.v1, defaultFor: [...READINESS.v1.defaultFor] },
      v2: { ...READINESS.v2, defaultFor: [...READINESS.v2.defaultFor] },
    },
  };
}

export function engineComparisonText(comparison: EngineComparison): string {
  const origin = comparison.invalid
    ? `fallback from invalid HERD_ENGINE="${comparison.requested}"`
    : comparison.source === "env"
      ? "HERD_ENGINE"
      : "default";
  const lines = [
    `engine: ${comparison.engine} (${origin})`,
    `managed execution (run, task run): ${comparison.managed} (HERD_ENGINE overrides)`,
  ];
  for (const engine of ENGINE_VALUES) {
    const readiness = comparison.engines[engine];
    lines.push(`${engine}: ${readiness.status} - ${readiness.detail}`);
    lines.push(`  default for: ${readiness.defaultFor.join(", ") || "(none)"}`);
  }
  return lines.join("\n");
}
