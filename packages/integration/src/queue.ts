/**
 * In-memory queue state rebuilt from the append-only integration events.
 *
 * Events are authoritative: a restarted daemon reconstructs every item by
 * replaying `integration.*` rows. Serialization per target branch is a small
 * keyed promise chain; SQLite/git locks still protect against a second
 * process, and every target update is a compare-and-swap.
 */
import type { IntegrationCandidate } from "../../core/src/index";
import type { StoredIntegrationEvent } from "../../store/src/index";
import type { IntegrationItem } from "./types";

export function itemKey(project: string, itemId: string): string {
  return `${project}\u0000${itemId}`;
}

/** Serializes work per key without blocking other keys. */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const gate = Promise.withResolvers<void>();
    const tail = previous.then(() => gate.promise);
    this.tails.set(key, tail);
    await previous;
    try {
      return await task();
    } finally {
      gate.resolve();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

function emptyItem(event: StoredIntegrationEvent): IntegrationItem | null {
  if (event.event.type !== "integration.queued") return null;
  const payload = event.event.payload;
  return {
    itemId: payload.itemId,
    project: event.event.project,
    target: payload.target,
    baseRef: payload.baseRef,
    baseSha: payload.baseSha,
    candidate: payload.candidate,
    checks: payload.checks,
    status: "queued",
    attempt: event.event.attempt,
    prepared: null,
    integrated: null,
    reverted: null,
    conflict: null,
    checkResult: null,
    pushed: null,
    blockReason: null,
    reason: payload.reason ?? "",
  };
}

function candidateOf(payload: { candidate: IntegrationCandidate }): IntegrationCandidate {
  return { ...payload.candidate, tasks: [...payload.candidate.tasks] };
}

/**
 * Fold integration events into queue items. Unknown/out-of-order events are
 * skipped; the store's replay verifier is the place that reports tampering.
 */
export function replayQueue(
  events: readonly StoredIntegrationEvent[],
): Map<string, IntegrationItem> {
  const items = new Map<string, IntegrationItem>();
  for (const stored of events) {
    const event = stored.event;
    const payload = event.payload;
    const key = itemKey(event.project, payload.itemId);
    const current = items.get(key) ?? null;

    if (event.type === "integration.queued") {
      const item = emptyItem(stored);
      if (item === null) continue;
      // A resolution re-queues the same item with a new candidate.
      if (current !== null) {
        current.status = "queued";
        current.baseRef = item.baseRef;
        current.baseSha = item.baseSha;
        current.candidate = item.candidate;
        current.checks = item.checks;
        current.reason = item.reason;
        current.attempt = event.attempt;
        current.prepared = null;
        current.conflict = null;
        current.checkResult = null;
        current.blockReason = null;
        items.set(key, current);
      } else {
        items.set(key, item);
      }
      continue;
    }
    if (current === null) continue;

    switch (event.type) {
      case "integration.prepared": {
        const payload = event.payload;
        current.status = "prepared";
        current.attempt = event.attempt;
        current.baseSha = payload.baseSha;
        current.prepared = {
          baseSha: payload.baseSha,
          candidateCommit: payload.candidateCommit,
          integrationBranch: payload.integrationBranch,
          worktree: payload.worktree,
          resolution: payload.resolution,
        };
        current.candidate = candidateOf(payload);
        current.conflict = null;
        current.blockReason = null;
        break;
      }
      case "integration.conflict": {
        const payload = event.payload;
        current.status = "blocked";
        current.attempt = event.attempt;
        current.baseSha = payload.baseSha;
        current.conflict = {
          reason: payload.reason,
          baseSha: payload.baseSha,
          candidateSha: payload.candidateSha,
          files: payload.files,
          tasks: payload.tasks,
        };
        current.blockReason = payload.reason;
        break;
      }
      case "integration.checks": {
        const payload = event.payload;
        current.attempt = event.attempt;
        current.checkResult = {
          passed: payload.passed,
          checks: payload.checks,
          evidenceDir: payload.evidenceDir,
          candidateCommit: payload.candidateCommit,
        };
        if (!payload.passed) {
          current.status = "blocked";
          current.blockReason = "post_merge_checks_failed";
        }
        break;
      }
      case "integration.integrated": {
        const payload = event.payload;
        current.status = "integrated";
        current.attempt = event.attempt;
        current.baseSha = payload.baseSha;
        current.integrated = {
          baseSha: payload.baseSha,
          previousTargetSha: payload.previousTargetSha,
          candidateCommit: payload.candidateCommit,
          integratedSha: payload.integratedSha,
          authorizedBy: payload.authorizedBy,
        };
        current.candidate = candidateOf(payload);
        current.conflict = null;
        current.blockReason = null;
        break;
      }
      case "integration.blocked": {
        const payload = event.payload;
        current.status = "blocked";
        current.attempt = event.attempt;
        current.blockReason = payload.reason;
        break;
      }
      case "integration.reverted": {
        const payload = event.payload;
        current.status = "reverted";
        current.attempt = event.attempt;
        current.reverted = {
          revertedSha: payload.revertedSha,
          previousTargetSha: payload.previousTargetSha,
          newTargetSha: payload.newTargetSha,
          reason: payload.reason,
          authorizedBy: payload.authorizedBy,
        };
        current.blockReason = null;
        break;
      }
      case "integration.pushed": {
        const payload = event.payload;
        current.pushed = {
          remote: payload.remote,
          sha: payload.sha,
          authorizedBy: payload.authorizedBy,
        };
        break;
      }
      default:
        break;
    }
    items.set(key, current);
  }
  return items;
}
