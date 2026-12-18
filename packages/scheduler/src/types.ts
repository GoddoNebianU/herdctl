/**
 * The scheduler's executor seam. The omp transport and the check runner
 * implement it; the scheduler itself never spawns agents or runs checks.
 *
 * A handle's `done` promise is the single completion signal the scheduler
 * trusts. It carries evidence (for verification) but cannot name a state: the
 * scheduler derives `verifying`, `succeeded`, `awaiting_approval` or `failed`
 * from the projection, the gate and the lease epoch.
 */
import type {
  AttemptInput,
  PlanNode,
  VerificationManifestInput,
} from "../../core/src/index";
import type { LeaseRecord } from "../../store/src/index";

export interface AttemptWorktree {
  /** Fresh checkout root for this attempt, or the shared repo when disabled. */
  path: string;
  branch: string | null;
  baseSha: string | null;
  attemptDir: string | null;
  quarantined: string | null;
}

export interface AttemptContext {
  /** Verified artifacts from successful direct dependencies in the event log. */
  inputs?: AttemptInput[];
  taskId: string;
  project: string;
  nodeId: string;
  attempt: number;
  leaseEpoch: number;
  owner: string;
  node: PlanNode;
  worktree: AttemptWorktree;
  /** Aborted when the task is canceled, the lease expires or the host drains. */
  signal: AbortSignal;
}

export interface AttemptLaunch {
  /** Agent process identity, recorded on the lease for recovery. */
  pid?: number;
  pgid?: number;
  /** Resolves exactly once with the attempt's terminal outcome. */
  done: Promise<AttemptResult>;
}

export type AttemptResult =
  | {
      kind: "settled";
      summary: string;
      /** Supervisor-produced evidence. Absent means the task stays `verifying`. */
      verification?: VerificationManifestInput;
    }
  | {
      kind: "failed";
      code: string;
      message: string;
      retryable: boolean;
    };

export interface AttemptExecutor {
  /** Stable name for status output, e.g. "omp-rpc" or "scripted". */
  readonly name: string;
  start(context: AttemptContext): Promise<AttemptLaunch>;
  /** Best-effort stop for drain, cancel and lease expiry. */
  kill(lease: LeaseRecord): void | Promise<void>;
  /**
   * Optional: claim an existing process whose supervisor died. Only transports
   * whose child outlives the supervisor can return true; an
   * un-reattachable attempt is failed and requeued instead of duplicated.
   */
  reattach?(lease: LeaseRecord): boolean;
}
