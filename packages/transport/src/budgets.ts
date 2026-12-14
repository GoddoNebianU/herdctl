/**
 * Hard budget enforcement (RFC §4.8). Limits are checked by the supervisor
 * and, where omp supports it, also passed to the child (`--max-cost`,
 * `--max-time`) so a wedged supervisor is not the only defense.
 */
import type { BudgetBreach, BudgetKind, BudgetLimits, UsageSnapshot } from "./types";

function positive(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive number`);
  }
  return value;
}

export function validateBudget(limits: BudgetLimits | undefined): BudgetLimits {
  if (limits === undefined) return {};
  return {
    ...(positive(limits.maxWallMs, "budget.maxWallMs") === undefined
      ? {}
      : { maxWallMs: limits.maxWallMs }),
    ...(positive(limits.maxCostUsd, "budget.maxCostUsd") === undefined
      ? {}
      : { maxCostUsd: limits.maxCostUsd }),
    ...(positive(limits.maxTokens, "budget.maxTokens") === undefined
      ? {}
      : { maxTokens: limits.maxTokens }),
    ...(positive(limits.maxTurns, "budget.maxTurns") === undefined
      ? {}
      : { maxTurns: limits.maxTurns }),
    ...(positive(limits.checkTimeoutMs, "budget.checkTimeoutMs") === undefined
      ? {}
      : { checkTimeoutMs: limits.checkTimeoutMs }),
  };
}

function breach(
  budget: BudgetKind,
  limit: number,
  observed: number | null,
  message: string,
): BudgetBreach {
  return { budget, limit, observed, message };
}

/** Tracks measured usage against the attempt's limits. */
export class BudgetTracker {
  private turnCount = 0;

  constructor(readonly limits: BudgetLimits) {}

  get turns(): number {
    return this.turnCount;
  }

  /** Counts one completed model turn; returns a breach when the cap is passed. */
  observeTurn(): BudgetBreach | null {
    this.turnCount += 1;
    const limit = this.limits.maxTurns;
    if (limit !== undefined && this.turnCount > limit) {
      return breach(
        "turns",
        limit,
        this.turnCount,
        `turn budget exceeded: ${this.turnCount} > ${limit}`,
      );
    }
    return null;
  }

  /** Evaluates cumulative usage; unknown values never breach here. */
  checkUsage(usage: UsageSnapshot): BudgetBreach | null {
    const costLimit = this.limits.maxCostUsd;
    if (costLimit !== undefined && usage.costUsd !== null && usage.costUsd > costLimit) {
      return breach(
        "cost",
        costLimit,
        usage.costUsd,
        `cost budget exceeded: $${usage.costUsd.toFixed(4)} > $${costLimit.toFixed(4)}`,
      );
    }
    const tokenLimit = this.limits.maxTokens;
    if (tokenLimit !== undefined && usage.tokens !== null && usage.tokens > tokenLimit) {
      return breach(
        "tokens",
        tokenLimit,
        usage.tokens,
        `token budget exceeded: ${usage.tokens} > ${tokenLimit}`,
      );
    }
    return null;
  }

  checkWall(nowMs: number, startedAtMs: number): BudgetBreach | null {
    const limit = this.limits.maxWallMs;
    if (limit === undefined) return null;
    const elapsed = nowMs - startedAtMs;
    if (elapsed > limit) {
      return breach("wall", limit, elapsed, `wall-clock budget exceeded: ${elapsed}ms > ${limit}ms`);
    }
    return null;
  }

  /**
   * At settle, a cap that depends on usage the provider never reported is a
   * hard failure: unknown is not zero (RFC §4.8, §7).
   */
  settleUnknownBreach(usage: UsageSnapshot): BudgetBreach | null {
    if (!usage.unknown) return null;
    if (this.limits.maxCostUsd !== undefined && usage.costUsd === null) {
      return breach(
        "cost",
        this.limits.maxCostUsd,
        null,
        "provider reported no cost for this attempt; refusing to treat unknown spend as within budget",
      );
    }
    if (this.limits.maxTokens !== undefined && usage.tokens === null) {
      return breach(
        "tokens",
        this.limits.maxTokens,
        null,
        "provider reported no token counts for this attempt; refusing to treat unknown usage as within budget",
      );
    }
    return null;
  }
}

export class DeadlineExceededError extends Error {
  constructor(
    readonly budget: "check_time",
    readonly timeoutMs: number,
  ) {
    super(`check time budget exceeded after ${timeoutMs}ms`);
    this.name = "DeadlineExceededError";
  }
}

/**
 * Runs one check under a hard wall-clock deadline. The caller owns process
 * termination (WP-6); this helper guarantees the result is a typed timeout
 * instead of an unbounded await.
 */
export async function withCheckDeadline<T>(
  timeoutMs: number | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = positive(timeoutMs, "checkTimeoutMs");
  const controller = new AbortController();
  if (limit === undefined) return run(controller.signal);
  const timedOut = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort();
    timedOut.reject(new DeadlineExceededError("check_time", limit));
  }, limit);
  try {
    return await Promise.race([run(controller.signal), timedOut.promise]);
  } finally {
    clearTimeout(timer);
  }
}
