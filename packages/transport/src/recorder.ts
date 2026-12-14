/**
 * Event-store sink for supervised attempts. Every transport observation and
 * every terminal decision is appended to the one durable truth (RFC §4.5):
 * there is no second transport journal.
 */
import type { EventActor } from "../../core/src/index";
import type { EventStore } from "../../store/src/index";
import type {
  AttemptFailure,
  AttemptRef,
  SettleEvidence,
  StartEvidence,
  SupervisionSink,
  TransportEvent,
} from "./types";

export interface StoreSinkOptions {
  actor?: EventActor;
}

const DEFAULT_ACTOR: EventActor = { kind: "daemon", id: "supervisor" };

export function attemptKeySuffix(ref: AttemptRef): string {
  return `${ref.taskId}:${ref.attempt}:${ref.leaseEpoch}`;
}

/** Keys are deterministic so a retried append is a no-op, not a duplicate event. */
export function supervisorKey(ref: AttemptRef, suffix: string): string {
  return `supervisor:${attemptKeySuffix(ref)}:${suffix}`;
}

export function createStoreSink(
  store: EventStore,
  ref: AttemptRef,
  options: StoreSinkOptions = {},
): SupervisionSink {
  const actor = options.actor ?? DEFAULT_ACTOR;
  let transportSeq = 0;
  const base = {
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: ref.leaseEpoch,
    actor,
  };

  return {
    started(evidence: StartEvidence): void {
      store.appendEvent({
        ...base,
        type: "task.started",
        reason: "supervisor spawned the managed agent",
        idempotencyKey: supervisorKey(ref, "started"),
        payload: {
          pid: evidence.pid,
          pgid: evidence.pgid,
          ...(evidence.pidStart === null ? {} : { pidStart: evidence.pidStart }),
        },
      });
    },
    transport(event: TransportEvent): void {
      transportSeq += 1;
      store.appendEvent({
        ...base,
        type: "agent.transport",
        reason: event.summary,
        idempotencyKey: supervisorKey(ref, `transport:${transportSeq}:${event.kind}`),
        payload: {
          kind: event.kind,
          summary: event.summary,
          ...(event.pid === null ? {} : { pid: event.pid }),
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
          ...(event.signal === undefined ? {} : { signal: event.signal }),
          ...(event.costUsd === undefined ? {} : { costUsd: event.costUsd }),
          ...(event.tokens === undefined ? {} : { tokens: event.tokens }),
          ...(event.turns === undefined ? {} : { turns: event.turns }),
        },
      });
    },
    settled(evidence: SettleEvidence): void {
      store.appendEvent({
        ...base,
        type: "task.reported",
        reason: "managed agent settled; verification is still required",
        idempotencyKey: supervisorKey(ref, "settled"),
        payload: {
          report: {
            v: 1,
            taskId: ref.taskId,
            attempt: ref.attempt,
            leaseEpoch: ref.leaseEpoch,
            idempotencyKey: supervisorKey(ref, "settled"),
            kind: "settled",
            payload: {
              summary: evidence.summary,
              changedPaths: [],
              claims: [],
            },
          },
        },
      });
    },
    failed(failure: AttemptFailure): void {
      store.appendEvent({
        ...base,
        type: "task.failed",
        reason: failure.message,
        idempotencyKey: supervisorKey(ref, "failed"),
        payload: {
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
        },
      });
    },
  };
}
