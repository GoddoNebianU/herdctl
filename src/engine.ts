/**
 * Engine selection for the orchestration v2 migration (WP-0).
 *
 * HERD_ENGINE selects which execution core `herdctl task run` uses:
 *   v1 (default) - the existing runner and JSON state store, unchanged.
 *   v2           - experimental daemon/JSON-RPC host with read-only task
 *                  projections; scheduling and agents land in later WPs.
 *
 * Unknown values fall back to v1 and are reported by `doctor --compare`
 * instead of changing any existing command's behavior.
 */
export const ENGINE_VALUES = ["v1", "v2"] as const;
export type Engine = (typeof ENGINE_VALUES)[number];
export const DEFAULT_ENGINE: Engine = "v1";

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
  detail: string;
}

export interface EngineComparison {
  engine: Engine;
  requested: string | null;
  source: EngineSource;
  invalid: boolean;
  engines: Record<Engine, EngineReadiness>;
}

const READINESS: Record<Engine, EngineReadiness> = {
  v1: {
    status: "ready",
    implemented: true,
    detail: "existing runner and JSON state store; default and unchanged",
  },
  v2: {
    status: "experimental",
    implemented: false,
    detail: "daemon, JSON-RPC and read commands (WP-3); scheduler, agents and checks are not included",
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

export function compareEngines(selection: EngineSelection = engineFromEnv()): EngineComparison {
  return {
    ...selection,
    engines: {
      v1: { ...READINESS.v1 },
      v2: { ...READINESS.v2 },
    },
  };
}

export function engineComparisonText(comparison: EngineComparison): string {
  const origin = comparison.invalid
    ? `fallback from invalid HERD_ENGINE="${comparison.requested}"`
    : comparison.source === "env"
      ? "HERD_ENGINE"
      : "default";
  const lines = [`engine: ${comparison.engine} (${origin})`];
  for (const engine of ENGINE_VALUES) {
    const readiness = comparison.engines[engine];
    lines.push(`${engine}: ${readiness.status} - ${readiness.detail}`);
  }
  return lines.join("\n");
}
