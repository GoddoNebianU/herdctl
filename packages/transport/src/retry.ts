/**
 * Retry decision for a supervised attempt. The scheduler owns creating the
 * next attempt; this module only answers whether the terminated attempt is
 * eligible, so a budget breach is never retried silently (RFC §4.8).
 */
import type { AttemptOutcome } from "./types";

export interface RetryPolicy {
  /** Total attempts allowed, including the one that just ran. */
  maxAttempts: number;
}

export interface RetryDecision {
  retry: boolean;
  /** Attempt number for the next run, or null when the run is terminal. */
  nextAttempt: number | null;
  reason: string;
}

export function retryDecision(outcome: AttemptOutcome, policy: RetryPolicy): RetryDecision {
  if (outcome.claim === "verifying") {
    return { retry: false, nextAttempt: null, reason: "attempt settled; run verification" };
  }
  if (outcome.ref.attempt >= policy.maxAttempts) {
    return {
      retry: false,
      nextAttempt: null,
      reason: `attempt ${outcome.ref.attempt} of ${policy.maxAttempts} used`,
    };
  }
  if (outcome.budget !== null) {
    return {
      retry: false,
      nextAttempt: null,
      reason: `${outcome.budget.budget} budget breach requires a fresh budget and explicit retry`,
    };
  }
  if (!outcome.retryable) {
    return { retry: false, nextAttempt: null, reason: outcome.reason };
  }
  return {
    retry: true,
    nextAttempt: outcome.ref.attempt + 1,
    reason: `retryable failure: ${outcome.reason}`,
  };
}
