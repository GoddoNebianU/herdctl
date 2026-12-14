/**
 * Merge-queue domain types (WP-8, RFC §4.11).
 *
 * An integration item is a serialized candidate for one target branch. It is
 * deliberately not a task: the task projection, its FSM and its approvals stay
 * untouched. The item's audit trail lives in the same hash-chained event log
 * under `integrationTaskId(project, itemId)`.
 */
import type {
  EventActor,
  IntegrationCandidate,
  IntegrationCheckSpec,
  IntegrationConflictFile,
  IntegrationEventType,
  VerificationCheck,
} from "../../core/src/index";
import type { CheckSpec } from "../../verify/src/index";
import type {
  AppendIntegrationEventInput,
  AppendIntegrationResult,
  IntegrationEventFilter,
  StoredIntegrationEvent,
} from "../../store/src/index";

export type IntegrationItemStatus =
  | "queued"
  | "prepared"
  | "blocked"
  | "integrated"
  | "reverted";

/** A candidate can be named by branch, commit or a source attempt worktree. */
export interface CandidateInput {
  branch?: string;
  sha?: string;
  /** Attempt worktree of the completed task; HEAD and branch are read from it. */
  worktree?: string;
  /** Attempt number of the source task, recorded for provenance. */
  attempt?: number;
  /** Task ids whose work the candidate carries; used in conflict manifests. */
  tasks?: string[];
}

export interface PreparedCandidate {
  baseSha: string;
  candidateCommit: string;
  integrationBranch: string;
  worktree: string;
  resolution: "merge" | "worktree";
}

export interface ConflictManifest {
  reason: string;
  baseSha: string;
  candidateSha: string;
  files: IntegrationConflictFile[];
  tasks: string[];
}

export interface CheckResult {
  passed: boolean;
  checks: VerificationCheck[];
  evidenceDir: string;
  candidateCommit: string;
}

export interface IntegratedCandidate {
  baseSha: string;
  previousTargetSha: string;
  candidateCommit: string;
  integratedSha: string;
  authorizedBy: string;
}

export interface RevertedCandidate {
  revertedSha: string;
  previousTargetSha: string;
  newTargetSha: string;
  reason: string;
  authorizedBy: string;
}

export interface PushedCandidate {
  remote: string;
  sha: string;
  authorizedBy: string;
}

export interface IntegrationItem {
  itemId: string;
  project: string;
  target: string;
  baseRef: string;
  /** Base recorded when the item was enqueued. */
  baseSha: string;
  candidate: IntegrationCandidate;
  checks: IntegrationCheckSpec[];
  status: IntegrationItemStatus;
  attempt: number;
  prepared: PreparedCandidate | null;
  integrated: IntegratedCandidate | null;
  reverted: RevertedCandidate | null;
  conflict: ConflictManifest | null;
  checkResult: CheckResult | null;
  pushed: PushedCandidate | null;
  blockReason: string | null;
  reason: string;
}

export interface EnqueueInput {
  project: string;
  target: string;
  candidate: string | CandidateInput;
  checks?: readonly CheckSpec[];
  tasks?: string[];
  attempt?: number;
  itemId?: string;
  /** Base ref/sha to record; defaults to the current target tip. */
  base?: string;
  reason?: string;
}

export interface ResolveInput {
  /** Disambiguates the same item id in another project. */
  project?: string;
  /** A new candidate branch/commit; conflict resolution is never automatic. */
  candidate: string | CandidateInput;
  reason: string;
  checks?: readonly CheckSpec[];
  attempt?: number;
}

export interface IntegrateOptions {
  /** Disambiguates the same item id in another project. */
  project?: string;
  /** Overrides the manager's hook for this call. Default: deny. */
  approval?: ApprovalHook;
  /** Prepare the merge and run checks, but do not ask for approval or move the ref. */
  prepareOnly?: boolean;
}

export interface RevertOptions extends IntegrateOptions {
  reason: string;
}

export interface PushOptions extends IntegrateOptions {
  remote: string;
  reason?: string;
}

/** The exact values an approval hook is asked to authorize. */
export interface IntegrationScope {
  action: "merge" | "push";
  project: string;
  target: string;
  itemId: string;
  baseSha: string;
  /** Target tip at decision time; moved before the update means stale. */
  expectedTargetSha: string;
  candidateSha: string;
  /** Candidate commit (merge) or the SHA about to be pushed. */
  candidateCommit: string;
  attempt: number;
  reason: string;
}

/**
 * WP-7 owns policy. WP-8 only consumes this narrow gate. An absent hook and a
 * hook that returns false are the same answer: no.
 */
export interface ApprovalHook {
  readonly id?: string;
  authorize(
    action: "merge" | "push",
    scope: IntegrationScope,
  ): boolean | Promise<boolean>;
}

export interface GitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: readonly string[], cwd: string) => GitResult | Promise<GitResult>;

/** Structural seam over `EventStore.appendIntegrationEvent`. */
export interface IntegrationEventSink {
  appendIntegrationEvent<T extends IntegrationEventType>(
    input: AppendIntegrationEventInput<T>,
  ): AppendIntegrationResult;
  readIntegrationEvents(filter?: IntegrationEventFilter): StoredIntegrationEvent[];
}

export interface IntegrationManagerOptions {
  store: IntegrationEventSink;
  /** Integration worktrees and check evidence live under this root. */
  stateDir: string;
  repoRoot: string;
  git?: GitRunner;
  approval?: ApprovalHook;
  actor?: EventActor;
  /** Fallback checks when an item declares none (target branch checks). */
  checks?: readonly CheckSpec[];
  now?: () => string;
}
