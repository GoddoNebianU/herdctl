/**
 * Supervisor-facing types for the managed-agent transport (RFC §4.3, §4.8).
 *
 * The scheduler (WP-5) consumes {@link AgentTransport}; it never parses a tmux
 * pane or a TUI. Budgets are hard stops, and settling is a claim that moves a
 * task to `verifying`, never to `succeeded`.
 */
import type {
  CapabilityManifest,
  SandboxAssessment,
  TransportEventKind,
} from "../../core/src/index";

export interface AttemptRef {
  project: string;
  /** `<project>/<node>`. */
  taskId: string;
  attempt: number;
  leaseEpoch: number;
}

/** Per-attempt limits. `undefined` means unlimited; zero is invalid. */
export interface BudgetLimits {
  maxWallMs?: number;
  maxCostUsd?: number;
  maxTokens?: number;
  maxTurns?: number;
  checkTimeoutMs?: number;
}

export type BudgetKind = "wall" | "cost" | "tokens" | "turns" | "check_time";

export interface BudgetBreach {
  budget: BudgetKind;
  limit: number;
  /** `null` when the provider did not report the measured quantity. */
  observed: number | null;
  message: string;
}

export interface UsageSnapshot {
  /** Cumulative attempt cost in USD, or `null` when the provider did not report it. */
  costUsd: number | null;
  /** Cumulative token count, or `null` when the provider did not report it. */
  tokens: number | null;
  turns: number;
  contextTokens: number | null;
  /** True when the provider reported missing or partial usage; caps fail closed. */
  unknown: boolean;
  premiumRequests: number | null;
}

export const EMPTY_USAGE: UsageSnapshot = {
  costUsd: null,
  tokens: null,
  turns: 0,
  contextTokens: null,
  unknown: true,
  premiumRequests: null,
};

export interface AgentPolicy {
  /** Pass `--auto-approve`. Defaults to false: an unhandled permission request fails closed. */
  autoApprove?: boolean;
  /** Passed as `--approval-mode` when auto-approve is off. */
  approvalMode?: "always-ask" | "always-ask-cached" | "write" | "yolo";
  model?: string;
  /** Pass `--no-tools` for a bounded, tool-free attempt. */
  noTools?: boolean;
  /** Extra omp flags appended verbatim (already validated by the caller). */
  extraArgs?: string[];
}

export interface AgentStartSpec {
  ref: AttemptRef;
  /** Attempt worktree or repository directory the agent runs in. */
  cwd: string;
  budget?: BudgetLimits;
  policy?: AgentPolicy;
  /** Capability manifest the supervisor compiled for this attempt. */
  capabilities?: CapabilityManifest;
  /** OS sandbox assessment; `mode: "none"` means the attempt is unsandboxed. */
  sandbox?: SandboxAssessment;
  /** Full command override; used by tests and non-omp ACP adapters. */
  command?: string[];
  env?: Record<string, string>;
  /** Directory for bounded protocol logs; omitted means no files. */
  logsDir?: string;
  /** Wait budget for the `ready` handshake. */
  startTimeoutMs?: number;
  /** Where supervision evidence is written. */
  sink: SupervisionSink;
}

export interface PromptError {
  message: string;
  retryable: boolean;
  code: string | null;
}

export interface PromptResult {
  /** Command id the outcome correlates to; `null` for defaulted frames. */
  id: string | null;
  status: "completed" | "aborted" | "error";
  error: PromptError | null;
  sessionSettled: boolean;
}

export interface AgentStateSnapshot {
  sessionId: string | null;
  streaming: boolean;
  settled: boolean;
  pendingAsyncWork: boolean;
  messageCount: number;
  contextTokens: number | null;
}

export interface ProcessExit {
  code: number | null;
  signal: string | null;
  at: string;
}

export interface TransportEvent {
  kind: TransportEventKind;
  ref: AttemptRef;
  at: string;
  summary: string;
  pid: number | null;
  exitCode?: number;
  signal?: string;
  costUsd?: number;
  tokens?: number;
  turns?: number;
}

export type AttemptFailureCode =
  | "spawn_failed"
  | "agent_error"
  | "agent_aborted"
  | "agent_exit"
  | "agent_hung"
  | "protocol_error"
  | "permission_denied"
  | "budget_wall"
  | "budget_cost"
  | "budget_tokens"
  | "budget_turns"
  | "budget_check_time"
  | "budget_usage_unknown"
  | "lost_lease";

export interface AttemptFailure {
  code: AttemptFailureCode;
  message: string;
  retryable: boolean;
}

export type AttemptStatus = "verifying" | "failed" | "aborted" | "budget_exceeded";

export interface AttemptOutcome {
  ref: AttemptRef;
  status: AttemptStatus;
  /** `verifying` is a claim; `null` means the attempt did not settle. */
  claim: "verifying" | null;
  failure: AttemptFailure | null;
  budget: BudgetBreach | null;
  usage: UsageSnapshot;
  exit: ProcessExit | null;
  pid: number | null;
  pgid: number | null;
  durationMs: number;
  retryable: boolean;
  reason: string;
  /** Non-null when writing task events failed; the process is still stopped. */
  recordError: string | null;
}

export interface StartEvidence {
  pid: number;
  pgid: number;
  pidStart: number | null;
  command: string;
}

export interface SettleEvidence {
  summary: string;
  usage: UsageSnapshot;
}

export interface SupervisionSink {
  /** Records `task.started`; must be called once, before any transport event. */
  started(evidence: StartEvidence): void;
  /** Records one `agent.transport` observation. */
  transport(event: TransportEvent): void;
  /** Records the settled claim (`task.reported`) that moves the task to `verifying`. */
  settled(evidence: SettleEvidence): void;
  /** Records the terminal failure (`task.failed`). */
  failed(failure: AttemptFailure): void;
}

export const NOOP_SINK: SupervisionSink = {
  started: () => {},
  transport: () => {},
  settled: () => {},
  failed: () => {},
};

/** A scheduler-facing handle for one supervised attempt. */
export interface ManagedAgent {
  readonly ref: AttemptRef;
  readonly pid: number;
  readonly pgid: number;
  prompt(message: string): Promise<PromptResult>;
  steer(message: string): Promise<void>;
  abort(reason: string): Promise<void>;
  getState(): Promise<AgentStateSnapshot>;
  usage(): Promise<UsageSnapshot>;
  transportEvents(): readonly TransportEvent[];
  /** Resolves on settle, exit, abort, budget breach or protocol failure. Idempotent. */
  settle(): Promise<AttemptOutcome>;
  /** Stops the process group. Idempotent; records a terminal outcome when none exists. */
  stop(reason: string): Promise<void>;
  outcome(): AttemptOutcome | null;
}

export interface AgentTransport {
  readonly kind: string;
  start(spec: AgentStartSpec): Promise<ManagedAgent>;
}

export class TransportError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "TransportError";
  }
}

export function isBudgetKind(value: string): value is BudgetKind {
  return (
    value === "wall" ||
    value === "cost" ||
    value === "tokens" ||
    value === "turns" ||
    value === "check_time"
  );
}

export function budgetFailureCode(budget: BudgetKind): AttemptFailureCode {
  switch (budget) {
    case "wall":
      return "budget_wall";
    case "cost":
      return "budget_cost";
    case "tokens":
      return "budget_tokens";
    case "turns":
      return "budget_turns";
    case "check_time":
      return "budget_check_time";
  }
}
