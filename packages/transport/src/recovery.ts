/**
 * Transport recovery after a daemon crash or restart (RFC §7.2).
 *
 * An RPC child cannot be reattached: its supervisor owned stdin and the event
 * loop. Recovery therefore refuses to pretend the attempt is still running,
 * kills only process groups that provably belong to the attempt (pid plus
 * `/proc` start time), and records evidence before failing the task.
 */
import type { EventActor } from "../../core/src/index";
import type { EventStore } from "../../store/src/index";
import { isPidAlive, pidStartTime, signalGroup, sweepGroup } from "./proc";
import type { AttemptRef } from "./types";

export interface ReconcileOptions {
  store: EventStore;
  /** Kill orphaned process groups. Default true. */
  kill?: boolean;
  /** SIGTERM-to-SIGKILL grace period. */
  graceMs?: number;
  actor?: EventActor;
}

export type RecoveredAction =
  | "killed"
  | "already_dead"
  | "pid_reused"
  | "no_process"
  | "left_running";

export interface RecoveredAttempt {
  taskId: string;
  attempt: number;
  state: string;
  pid: number | null;
  pgid: number | null;
  pidStart: number | null;
  action: RecoveredAction;
  reason: string;
}

const DEFAULT_ACTOR: EventActor = { kind: "daemon", id: "recovery" };
const ACTIVE_STATES: Readonly<Record<string, true>> = {
  leased: true,
  running: true,
  awaiting_input: true,
  verifying: true,
};

function isAliveWithStart(pid: number, expected: number | null): boolean {
  if (!isPidAlive(pid)) return false;
  if (expected === null) return true;
  return pidStartTime(pid) === expected;
}

async function waitGone(pid: number, expected: number | null, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAliveWithStart(pid, expected)) return true;
    await Bun.sleep(20);
  }
  return !isAliveWithStart(pid, expected);
}

export async function reconcileStaleAttempts(
  options: ReconcileOptions,
): Promise<RecoveredAttempt[]> {
  const actor = options.actor ?? DEFAULT_ACTOR;
  const kill = options.kill !== false;
  const graceMs = options.graceMs ?? 500;
  const recovered: RecoveredAttempt[] = [];

  for (const entry of options.store.listProjectionEntries()) {
    const projection = entry.projection;
    if (ACTIVE_STATES[projection.state] !== true) continue;
    const ref: AttemptRef = {
      project: projection.project,
      taskId: projection.taskId,
      attempt: projection.attempt,
      leaseEpoch: projection.leaseEpoch,
    };
    const events = options.store.readEvents({ taskId: ref.taskId });
    let pid: number | null = null;
    let pgid: number | null = null;
    let pidStart: number | null = null;
    for (const event of events) {
      if (event.type !== "task.started") continue;
      if (event.attempt !== ref.attempt) continue;
      pid = event.payload.pid ?? null;
      pgid = event.payload.pgid ?? null;
      pidStart = event.payload.pidStart ?? null;
    }

    const recordTransport = (summary: string): void => {
      if (projection.state === "verifying" && pid === null) return;
      try {
        options.store.appendEvent({
          type: "agent.transport",
          project: ref.project,
          taskId: ref.taskId,
          attempt: ref.attempt,
          leaseEpoch: ref.leaseEpoch,
          actor,
          reason: summary,
          idempotencyKey: `recovery:${ref.taskId}:${ref.attempt}:transport`,
          payload: {
            kind: "state",
            summary,
            ...(pid === null ? {} : { pid }),
          },
        });
      } catch {
        // an append failure must not stop the kill path
      }
    };

    const fail = (message: string): void => {
      try {
        options.store.appendEvent({
          type: "task.failed",
          project: ref.project,
          taskId: ref.taskId,
          attempt: ref.attempt,
          leaseEpoch: ref.leaseEpoch,
          actor,
          reason: message,
          idempotencyKey: `recovery:${ref.taskId}:${ref.attempt}:failed`,
          payload: { code: "lost_lease", message, retryable: false },
        });
      } catch {
        // projection may already be terminal; evidence stays in the transport row
      }
    };

    if (pid === null) {
      const reason = "attempt has no recorded usable process; supervisor state was lost";
      recordTransport(`recovery: ${reason}`);
      if (projection.state !== "verifying") fail(reason);
      recovered.push({
        taskId: ref.taskId,
        attempt: ref.attempt,
        state: projection.state,
        pid,
        pgid,
        pidStart,
        action: "no_process",
        reason,
      });
      continue;
    }

    const alive = isPidAlive(pid);
    if (!alive) {
      const reason = `recorded process ${pid} is gone; the attempt cannot be reattached`;
      recordTransport(`recovery: ${reason}`);
      if (projection.state !== "verifying") fail(reason);
      recovered.push({
        taskId: ref.taskId,
        attempt: ref.attempt,
        state: projection.state,
        pid,
        pgid,
        pidStart,
        action: "already_dead",
        reason,
      });
      continue;
    }

    const currentStart = pidStartTime(pid);
    if (pidStart !== null && currentStart !== null && currentStart !== pidStart) {
      const reason =
        `recorded pid ${pid} now belongs to a different process ` +
        `(start ${currentStart} != ${pidStart}); refused to signal it`;
      recordTransport(`recovery: ${reason}`);
      if (projection.state !== "verifying") fail(reason);
      recovered.push({
        taskId: ref.taskId,
        attempt: ref.attempt,
        state: projection.state,
        pid,
        pgid,
        pidStart,
        action: "pid_reused",
        reason,
      });
      continue;
    }

    if (!kill) {
      recovered.push({
        taskId: ref.taskId,
        attempt: ref.attempt,
        state: projection.state,
        pid,
        pgid,
        pidStart,
        action: "left_running",
        reason: "kill disabled by option",
      });
      continue;
    }

    const group = pgid ?? pid;
    const notBefore = Math.max(0, Math.floor(pidStart ?? 0));
    recordTransport(
      `recovery: killing orphaned process group ${group} (pid ${pid}, start ${String(pidStart)})`,
    );
    signalGroup(group, "SIGTERM");
    if (!(await waitGone(pid, pidStart, graceMs))) {
      signalGroup(group, "SIGKILL");
      if (!(await waitGone(pid, pidStart, 1000))) {
        // The leader may be gone while members remain; sweep by group.
        sweepGroup(group, notBefore);
        await waitGone(pid, pidStart, 500);
      }
    }
    sweepGroup(group, notBefore);
    const stillAlive = isAliveWithStart(pid, pidStart);
    const reason = stillAlive
      ? `recovery signalled process group ${group} but pid ${pid} survived`
      : `recovered orphaned process group ${group}`;
    if (projection.state !== "verifying") fail(reason);
    recovered.push({
      taskId: ref.taskId,
      attempt: ref.attempt,
      state: projection.state,
      pid,
      pgid,
      pidStart,
      action: "killed",
      reason,
    });
  }

  return recovered;
}
