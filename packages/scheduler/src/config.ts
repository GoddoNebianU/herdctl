/**
 * Scheduler configuration. Every width is a finite positive integer: there is
 * deliberately no "unbounded" value, because an unbounded width is not
 * admission control (RFC §4.6).
 */
export interface SchedulerConfig {
  /** Global concurrent leases. */
  maxAgents: number;
  /** Concurrent leases per project; never exceeds maxAgents in effect. */
  maxAgentsPerProject: number;
  /** Maximum proposed + queued tasks; submissions past this are refused. */
  maxQueue: number;
  /** One writer per declared worktree unless concurrency is explicitly allowed. */
  oneWriterPerWorktree: boolean;
  /** Allow parallel writers in one worktree only when write scopes are disjoint. */
  allowConcurrentWorktrees: boolean;
  /** Heartbeat interval for leases owned by the running supervisor. */
  heartbeatMs: number;
  /** A lease expires this long after its last heartbeat. */
  leaseTtlMs: number;
  /** Safety timer period (RFC §4.6: 1 s). */
  tickMs: number;
  /** Grace period for running attempts during a graceful stop. */
  drainMs: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  maxAgents: 4,
  maxAgentsPerProject: 4,
  maxQueue: 1024,
  oneWriterPerWorktree: true,
  allowConcurrentWorktrees: false,
  heartbeatMs: 5000,
  leaseTtlMs: 30000,
  tickMs: 1000,
  drainMs: 10000,
};

export class SchedulerConfigError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(`invalid scheduler config ${field}: ${message}`);
    this.name = "SchedulerConfigError";
  }
}

function readInt(
  field: keyof SchedulerConfig,
  value: unknown,
  fallback: number,
  min: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new SchedulerConfigError(field, "must be a finite integer");
  }
  if (value < min) throw new SchedulerConfigError(field, `must be >= ${min}`);
  return value;
}

function readBool(
  field: keyof SchedulerConfig,
  value: unknown,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new SchedulerConfigError(field, "must be a boolean");
  return value;
}

/**
 * Resolve a partial config against the defaults. Invalid widths are refused,
 * never clamped: silently repairing `--max-parallel 0` to 1 hides a caller bug.
 */
export function resolveSchedulerConfig(input: Partial<SchedulerConfig> = {}): SchedulerConfig {
  const maxAgents = readInt("maxAgents", input.maxAgents, DEFAULT_SCHEDULER_CONFIG.maxAgents, 1);
  const maxAgentsPerProject = readInt(
    "maxAgentsPerProject",
    input.maxAgentsPerProject,
    Math.min(DEFAULT_SCHEDULER_CONFIG.maxAgentsPerProject, maxAgents),
    1,
  );
  const maxQueue = readInt("maxQueue", input.maxQueue, DEFAULT_SCHEDULER_CONFIG.maxQueue, 1);
  const heartbeatMs = readInt("heartbeatMs", input.heartbeatMs, DEFAULT_SCHEDULER_CONFIG.heartbeatMs, 1);
  const leaseTtlMs = readInt("leaseTtlMs", input.leaseTtlMs, DEFAULT_SCHEDULER_CONFIG.leaseTtlMs, 1);
  if (leaseTtlMs < heartbeatMs) {
    throw new SchedulerConfigError("leaseTtlMs", "must be >= heartbeatMs");
  }
  return {
    maxAgents,
    maxAgentsPerProject,
    maxQueue,
    oneWriterPerWorktree: readBool(
      "oneWriterPerWorktree",
      input.oneWriterPerWorktree,
      DEFAULT_SCHEDULER_CONFIG.oneWriterPerWorktree,
    ),
    allowConcurrentWorktrees: readBool(
      "allowConcurrentWorktrees",
      input.allowConcurrentWorktrees,
      DEFAULT_SCHEDULER_CONFIG.allowConcurrentWorktrees,
    ),
    heartbeatMs,
    leaseTtlMs,
    tickMs: readInt("tickMs", input.tickMs, DEFAULT_SCHEDULER_CONFIG.tickMs, 1),
    drainMs: readInt("drainMs", input.drainMs, DEFAULT_SCHEDULER_CONFIG.drainMs, 0),
  };
}

/** Parse env values (strings) with the same validation rules. */
export function schedulerConfigFromEnv(
  env: NodeJS.ProcessEnv,
  base: Partial<SchedulerConfig> = {},
): SchedulerConfig {
  const parse = (name: string, field: keyof SchedulerConfig): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim().length === 0) return undefined;
    if (!/^\d+$/.test(raw.trim())) {
      throw new SchedulerConfigError(field, `$${name} must be a positive integer, got "${raw}"`);
    }
    return Number(raw.trim());
  };
  const maxAgents = parse("HERD_MAX_AGENTS", "maxAgents");
  const maxAgentsPerProject = parse("HERD_MAX_AGENTS_PER_PROJECT", "maxAgentsPerProject");
  const maxQueue = parse("HERD_MAX_QUEUE", "maxQueue");
  return resolveSchedulerConfig({
    ...base,
    ...(maxAgents === undefined ? {} : { maxAgents }),
    ...(maxAgentsPerProject === undefined ? {} : { maxAgentsPerProject }),
    ...(maxQueue === undefined ? {} : { maxQueue }),
  });
}
