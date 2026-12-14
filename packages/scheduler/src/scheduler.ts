/**
 * Event-driven scheduler, admission control, fenced leases and crash recovery
 * (RFC §4.6, §4.7, §7).
 *
 * The only writer is the supervisor that holds the state-root lock. Every
 * scheduling decision is a store transaction: a lease event, a lease row and
 * an attempt row commit together, so a SIGKILL leaves either the whole
 * decision or none of it. Agent processes are started only through the
 * `AttemptExecutor` seam; this module never spawns an agent or runs a check.
 */
import {
  canonicalJson,
  isTerminalState,
  nodeToJson,
  scopesOverlap,
  validatePlan,
  type AgentReport,
  type EventActor,
  type Plan,
  type PlanNode,
  type TaskProjection,
  type VerificationManifestInput,
} from "../../core/src/index";
import {
  sha256,
  type EventStore,
  type LeaseRecord,
  type StoredPlanRecord,
} from "../../store/src/index";
import {
  resolveSchedulerConfig,
  SchedulerConfigError,
  type SchedulerConfig,
} from "./config";
import {
  criticalPathDepth,
  evaluatePlanTasks,
  sortAdmissionCandidates,
  type AdmissionCandidate,
} from "./evaluate";
import {
  bootId as readBootId,
  currentHost,
  currentPidStart,
  killProcessTree,
  pidMatches,
  processStartTicks,
} from "./proc";
import type {
  AttemptContext,
  AttemptExecutor,
  AttemptLaunch,
  AttemptResult,
  AttemptWorktree,
} from "./types";
import { WorktreeManager, type PreparedWorktree } from "./worktrees";

export { SchedulerConfigError };
export type { AttemptContext, AttemptExecutor, AttemptResult, AttemptWorktree };

export class SchedulerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SchedulerError";
  }
}

export interface RegisteredPlan {
  planId: string;
  project: string;
  hash: string;
  path: string | null;
  registeredAt: string;
  plan: Plan;
  nodes: PlanNode[];
}

export interface SchedulerOptions {
  store: EventStore;
  /** Root for runs/<project>/<node>/<attempt>. Derived from the db path by callers. */
  stateDir: string;
  repoRoot?: string;
  config?: Partial<SchedulerConfig>;
  executor?: AttemptExecutor;
  owner?: string;
  host?: string;
  bootId?: string | null;
  pid?: number;
  now?: () => number;
  /** false disables git worktrees (unit tests that have no repository). */
  worktrees?: boolean | WorktreeManager;
  /** Reconcile on construction; a supervisor must do this before scheduling. */
  reconcileOnOpen?: boolean;
  /** Start the safety timer on start(); tests call tick() directly. */
  autoTick?: boolean;
  logger?: (message: string) => void;
}

export type RefusalKind =
  | "capacity"
  | "project_capacity"
  | "writer_conflict"
  | "spec_changed"
  | "queue_full"
  | "lease_held"
  | "executor_unavailable";

export interface AdmissionRefusal {
  kind: RefusalKind;
  taskId: string | null;
  project: string | null;
  reason: string;
  at: string;
}

export interface ActiveAttemptView {
  taskId: string;
  project: string;
  nodeId: string;
  attempt: number;
  leaseEpoch: number;
  pid: number | null;
  pgid: number | null;
  startedAt: string;
  ageMs: number;
  executor: string;
}

export interface RecoverySummary {
  at: string;
  leasesReattached: number;
  leasesExpired: number;
  attemptsLost: number;
  tasksRequeued: number;
  tasksFailed: number;
  worktreesQuarantined: number;
}

export interface SchedulerStatus {
  running: boolean;
  draining: boolean;
  owner: string;
  executor: string | null;
  config: SchedulerConfig;
  plans: Array<{ planId: string; project: string; nodes: number; registeredAt: string }>;
  queue: {
    proposed: number;
    queued: number;
    leased: number;
    running: number;
    awaiting: number;
    terminal: number;
    total: number;
  };
  active: ActiveAttemptView[];
  leases: LeaseRecord[];
  refusals: AdmissionRefusal[];
  recovery: RecoverySummary | null;
}

export interface TickResult {
  started: boolean;
  reason: string | null;
  seeded: number;
  admitted: Array<{ taskId: string; attempt: number; epoch: number }>;
  refused: AdmissionRefusal[];
  expired: string[];
}

export interface ReportResult {
  accepted: boolean;
  reason: string | null;
  seq: number | null;
  state: string | null;
  duplicate: boolean;
}

interface ActiveAttempt {
  context: AttemptContext;
  controller: AbortController;
  node: PlanNode;
  attempt: number;
  leaseEpoch: number;
  handle: AttemptLaunch | null;
  startedAt: number;
  startPromise: Promise<void>;
}

const REFUSAL_LIMIT = 50;

function actor(kind: EventActor["kind"], id: string): EventActor {
  return { kind, id };
}

export function nodeSpecHash(node: PlanNode): string {
  return sha256(canonicalJson(nodeToJson(node)));
}

export function registeredPlanHash(plan: Plan): string {
  return sha256(
    canonicalJson({
      version: plan.version,
      project: plan.project,
      nodes: plan.nodes.map((node) => nodeToJson(node)),
    }),
  );
}

/** Serialised plan document that `validatePlan` can read back losslessly. */
export function planDocument(plan: Plan): Record<string, unknown> {
  return {
    version: plan.version,
    project: plan.project,
    nodes: plan.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      role: node.role,
      needs: [...node.needs],
      write_scope: [...node.writeScope],
      read_scope: [...node.readScope],
      worktree: node.worktree,
      ...(node.branch === null ? {} : { branch: node.branch }),
      artifacts: [...node.artifacts],
      checks: node.checks.map((check) =>
        check.name === null ? { run: check.run } : { name: check.name, run: check.run },
      ),
      budget: {
        ...(node.budget.maxTurns === undefined ? {} : { max_turns: node.budget.maxTurns }),
        ...(node.budget.maxMinutes === undefined ? {} : { max_minutes: node.budget.maxMinutes }),
        ...(node.budget.maxTokens === undefined ? {} : { max_tokens: node.budget.maxTokens }),
        ...(node.budget.stopAfter === undefined ? {} : { stop_after: node.budget.stopAfter }),
      },
      gate: node.gate,
      ...(node.parallelGroup === null ? {} : { parallel_group: node.parallelGroup }),
      on_fail: node.onFail,
      status: node.status,
    })),
  };
}

let instanceSeq = 0;

export class Scheduler {
  readonly config: SchedulerConfig;
  readonly owner: string;
  readonly host: string;
  readonly bootId: string | null;
  readonly pid: number;
  readonly worktrees: WorktreeManager | null;

  private readonly store: EventStore;
  private readonly executor: AttemptExecutor | null;
  private readonly now: () => number;
  private readonly logger: (message: string) => void;
  private readonly repoRoot: string;
  private readonly autoTick: boolean;
  private readonly plansByProject = new Map<string, RegisteredPlan>();
  private readonly active = new Map<string, ActiveAttempt>();
  private readonly refusals: AdmissionRefusal[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private draining = false;
  private reconciled = false;
  private inFlight: Promise<TickResult> | null = null;
  private recovery: RecoverySummary | null = null;

  constructor(private readonly options: SchedulerOptions) {
    this.config = resolveSchedulerConfig(options.config);
    this.store = options.store;
    this.host = options.host ?? currentHost();
    this.bootId = options.bootId === undefined ? readBootId() : options.bootId;
    this.pid = options.pid ?? process.pid;
    this.owner =
      options.owner ??
      `${this.host}:${this.pid}:${currentPidStart() ?? "nostart"}:${++instanceSeq}`;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? (() => {});
    this.repoRoot = options.repoRoot ?? process.cwd();
    this.executor = options.executor ?? null;
    this.autoTick = options.autoTick ?? true;
    this.worktrees =
      options.worktrees === false
        ? null
        : options.worktrees instanceof WorktreeManager
          ? options.worktrees
          : new WorktreeManager({ stateDir: options.stateDir, repoRoot: this.repoRoot, now: this.now });
    this.loadPlans();
    if (options.reconcileOnOpen !== false) this.reconcile();
  }

  get isRunning(): boolean {
    return this.running && !this.draining;
  }

  get executorName(): string | null {
    return this.executor?.name ?? null;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private pushRefusal(
    kind: RefusalKind,
    taskId: string | null,
    project: string | null,
    reason: string,
  ): AdmissionRefusal {
    const refusal: AdmissionRefusal = { kind, taskId, project, reason, at: this.nowIso() };
    this.refusals.push(refusal);
    if (this.refusals.length > REFUSAL_LIMIT) this.refusals.splice(0, this.refusals.length - REFUSAL_LIMIT);
    return refusal;
  }

  private loadPlans(): void {
    for (const record of this.store.listPlans()) {
      try {
        const validation = validatePlan(JSON.parse(record.document));
        if (validation.plan === null) {
          this.logger(
            `scheduler: ignoring stored plan "${record.project}": ${validation.errors
              .map((issue) => issue.message)
              .join("; ")}`,
          );
          continue;
        }
        this.plansByProject.set(record.project, {
          planId: record.planId,
          project: record.project,
          hash: record.hash,
          path: record.path,
          registeredAt: record.registeredAt,
          plan: validation.plan,
          nodes: validation.plan.nodes,
        });
      } catch (error) {
        this.logger(
          `scheduler: stored plan "${record.project}" is unreadable: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  getPlan(project: string): RegisteredPlan | null {
    return this.plansByProject.get(project) ?? null;
  }

  listPlans(): RegisteredPlan[] {
    return [...this.plansByProject.values()].sort((left, right) =>
      left.project < right.project ? -1 : left.project > right.project ? 1 : 0,
    );
  }

  /** Persist and cache a validated plan; idempotent for the same hash. */
  registerPlan(plan: Plan, path: string | null, registeredAt?: string): RegisteredPlan {
    const hash = registeredPlanHash(plan);
    const existing = this.plansByProject.get(plan.project);
    if (existing !== undefined && existing.hash === hash && registeredAt === undefined) {
      return existing;
    }
    let stamp = registeredAt;
    if (stamp === undefined) {
      stamp = existing !== undefined && existing.hash === hash ? existing.registeredAt : this.nowIso();
    }
    const registered: RegisteredPlan = {
      planId: hash,
      project: plan.project,
      hash,
      path,
      registeredAt: stamp,
      plan,
      nodes: plan.nodes,
    };
    const document = JSON.stringify(planDocument(plan));
    this.store.savePlan({
      planId: registered.planId,
      project: registered.project,
      hash: registered.hash,
      path: registered.path,
      registeredAt: registered.registeredAt,
      document,
    });
    this.plansByProject.set(plan.project, registered);
    if (this.isRunning) this.ensureTasks(registered);
    return registered;
  }

  status(): SchedulerStatus {
    const entries = this.store.listProjectionEntries();
    const queue = { proposed: 0, queued: 0, leased: 0, running: 0, awaiting: 0, terminal: 0, total: 0 };
    for (const entry of entries) {
      queue.total += 1;
      switch (entry.projection.state) {
        case "proposed":
          queue.proposed += 1;
          break;
        case "queued":
          queue.queued += 1;
          break;
        case "leased":
          queue.leased += 1;
          break;
        case "running":
        case "awaiting_input":
        case "verifying":
          queue.running += 1;
          break;
        case "awaiting_approval":
          queue.awaiting += 1;
          break;
        default:
          queue.terminal += 1;
      }
    }
    const now = this.now();
    return {
      running: this.running,
      draining: this.draining,
      owner: this.owner,
      executor: this.executorName,
      config: { ...this.config },
      plans: this.listPlans().map((plan) => ({
        planId: plan.planId,
        project: plan.project,
        nodes: plan.nodes.length,
        registeredAt: plan.registeredAt,
      })),
      queue,
      active: [...this.active.values()].map((entry) => ({
        taskId: entry.context.taskId,
        project: entry.context.project,
        nodeId: entry.context.nodeId,
        attempt: entry.attempt,
        leaseEpoch: entry.leaseEpoch,
        pid: entry.handle?.pid ?? null,
        pgid: entry.handle?.pgid ?? null,
        startedAt: new Date(entry.startedAt).toISOString(),
        ageMs: Math.max(0, now - entry.startedAt),
        executor: this.executor?.name ?? "none",
      })),
      leases: this.store.listLeases(),
      refusals: [...this.refusals],
      recovery: this.recovery,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (this.executor === null) {
      throw new SchedulerError(
        "executor_unavailable",
        "no attempt executor is configured; scheduling needs a transport (WP-4) or check runner (WP-6)",
      );
    }
    this.reconcile();
    for (const plan of this.listPlans()) this.ensureTasks(plan);
    this.running = true;
    this.draining = false;
    if (this.autoTick && this.timer === null) {
      this.timer = setInterval(() => {
        void this.tick().catch((error: unknown) => {
          this.logger(
            `scheduler: tick failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }, this.config.tickMs);
      this.timer.unref?.();
    }
    await this.tick();
  }

  async stop(options: { drainMs?: number } = {}): Promise<void> {
    if (!this.running) return;
    this.draining = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) {
      await this.inFlight.catch(() => undefined);
    }
    const drainMs = options.drainMs ?? 0;
    if (drainMs > 0 && this.active.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.active.values()].map((entry) => entry.startPromise.then(() => entry.handle?.done))),
        Bun.sleep(drainMs),
      ]);
    }
    for (const entry of [...this.active.values()]) {
      entry.controller.abort();
      void this.executor?.kill(this.leaseOf(entry));
      this.failActive(
        entry,
        "scheduler_stopped",
        "supervisor stopped before the attempt finished",
        this.retryForInfrastructure(entry.node, entry.attempt),
      );
    }
    for (const lease of this.store.listLeases()) {
      if (lease.owner === this.owner) {
        const node = this.nodeFor(lease.project, lease.nodeId);
        void this.executor?.kill(lease);
        this.failLease(
          lease,
          "lease_expired",
          "supervisor stopped while the lease was live",
          this.retryForInfrastructure(node, lease.attempt),
        );
      }
    }
    this.running = false;
  }

  /**
   * Reconcile leases, attempts and worktrees left by a previous supervisor.
   * Runs before scheduling and is idempotent.
   */
  reconcile(): RecoverySummary {
    if (this.reconciled) return this.recovery ?? emptyRecovery(this.nowIso());
    this.reconciled = true;
    const summary = emptyRecovery(this.nowIso());
    const live = new Set<string>();
    for (const lease of this.store.listLeases()) {
      live.add(lease.taskId);
      const node = this.nodeFor(lease.project, lease.nodeId);
      const reapable = lease.host !== this.host || lease.bootId !== null && this.bootId !== null && lease.bootId !== this.bootId;
      let reattached = false;
      if (!reapable && this.executor?.reattach !== undefined) {
        try {
          reattached = this.executor.reattach(lease) === true;
        } catch {
          reattached = false;
        }
      }
      if (reattached) {
        if (this.store.claimLease(lease.taskId, lease.epoch, this.owner)) summary.leasesReattached += 1;
        continue;
      }
      if (!reapable) killProcessTree(lease.pid, lease.pgid);
      void this.executor?.kill(lease);
      const result = this.failLease(
        lease,
        "lost_lease",
        `lease ${lease.epoch} owner is gone; the attempt cannot be reattached`,
        this.retryForInfrastructure(node, lease.attempt),
      );
      if (result.failed) {
        summary.leasesExpired += 1;
        if (result.requeued) summary.tasksRequeued += 1;
        else summary.tasksFailed += 1;
      }
    }

    for (const attempt of this.store.listAttempts()) {
      if (["leased", "running"].includes(attempt.state) && !live.has(attempt.taskId)) {
        this.store.updateAttempt(attempt.taskId, attempt.attempt, {
          state: "lost",
          endedAt: this.nowIso(),
          failure: JSON.stringify({ code: "lost_lease", message: "attempt had no live lease" }),
        });
        summary.attemptsLost += 1;
      }
      if (attempt.worktree !== null && ["failed", "lost", "canceled"].includes(attempt.state)) {
        this.quarantineIfDirty(attempt.taskId, attempt.attempt, attempt.worktree, summary);
      }
    }

    for (const entry of this.store.listProjectionEntries()) {
      const projection = entry.projection;
      if (!["leased", "running", "awaiting_input", "verifying"].includes(projection.state)) continue;
      if (live.has(projection.taskId)) continue;
      const node = this.nodeFor(projection.project, projection.nodeId);
      const result = this.store.failAttempt({
        taskId: projection.taskId,
        epoch: null,
        actor: actor("daemon", this.owner),
        code: "lost_lease",
        message: `${projection.state} task had no live lease after restart`,
        retryable: true,
        reason: "recovery: task was running without a lease",
        now: this.nowIso(),
        idempotencyKey: `${projection.taskId}:${projection.attempt}:recovery:no-lease`,
        retry: this.retryForInfrastructure(node, projection.attempt)
          ? {
              idempotencyKey: `${projection.taskId}:${projection.attempt + 1}:recovery:retry`,
              reason: "recovery: retry after lost lease",
            }
          : null,
      });
      if (result.failed) {
        summary.attemptsLost += 1;
        if (result.projection !== null && result.projection.state === "queued") summary.tasksRequeued += 1;
        else summary.tasksFailed += 1;
      }
    }

    this.recovery = summary;
    return summary;
  }

  private quarantineIfDirty(
    taskId: string,
    attempt: number,
    worktree: string,
    summary: RecoverySummary,
  ): void {
    if (this.worktrees === null) return;
    const inspection = this.worktrees.inspect(worktree);
    if (inspection.exists && inspection.clean && !inspection.broken) return;
    if (!inspection.exists) {
      this.store.updateAttempt(taskId, attempt, {
        quarantined: `missing:${worktree}`,
      });
      return;
    }
    try {
      const moved = this.worktrees.quarantine(
        worktree.replace(/[\\/]wt$/, ""),
        inspection.broken ? "attempt worktree is corrupt" : "attempt ended with uncommitted changes",
      );
      if (moved !== null) {
        this.store.updateAttempt(taskId, attempt, { quarantined: moved });
        summary.worktreesQuarantined += 1;
      }
    } catch (error) {
      this.logger(
        `scheduler: could not quarantine ${worktree}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private nodeFor(project: string, nodeId: string): PlanNode | undefined {
    return this.plansByProject.get(project)?.nodes.find((node) => node.id === nodeId);
  }

  private retryForInfrastructure(node: PlanNode | undefined, attempt: number): boolean {
    const stopAfter = node?.budget.stopAfter ?? 1;
    return attempt + 1 < stopAfter;
  }

  private retryForFailure(node: PlanNode | undefined, attempt: number): boolean {
    if (node === undefined || node.onFail !== "retry") return false;
    return this.retryForInfrastructure(node, attempt);
  }

  private failLease(
    lease: LeaseRecord,
    code: string,
    message: string,
    retry: boolean,
  ): { failed: boolean; requeued: boolean } {
    const result = this.store.failAttempt({
      taskId: lease.taskId,
      epoch: lease.epoch,
      actor: actor("daemon", this.owner),
      code,
      message,
      retryable: true,
      reason: message,
      now: this.nowIso(),
      idempotencyKey: `${lease.taskId}:${lease.attempt}:failed:${code}:${lease.epoch}`,
      retry: retry
        ? {
            idempotencyKey: `${lease.taskId}:${lease.attempt + 1}:reopened:${code}:${lease.epoch}`,
            reason: `retry after ${code}`,
          }
        : null,
    });
    if (result.failed && result.projection?.state === "queued") {
      return { failed: true, requeued: true };
    }
    return { failed: result.failed, requeued: false };
  }

  private failActive(entry: ActiveAttempt, code: string, message: string, retry: boolean): void {
    this.active.delete(entry.context.taskId);
    const result = this.store.failAttempt({
      taskId: entry.context.taskId,
      epoch: entry.leaseEpoch,
      actor: actor("daemon", this.owner),
      code,
      message,
      retryable: true,
      reason: message,
      now: this.nowIso(),
      idempotencyKey: `${entry.context.taskId}:${entry.attempt}:failed:${code}:${entry.leaseEpoch}`,
      retry: retry
        ? {
            idempotencyKey: `${entry.context.taskId}:${entry.attempt + 1}:reopened:${code}:${entry.leaseEpoch}`,
            reason: `retry after ${code}`,
          }
        : null,
    });
    if (!result.failed && result.reason !== "already_terminal") {
      // The projection moved on (canceled or completed elsewhere); the lease is
      // still dropped so a stale row can never fence a newer attempt.
      this.store.releaseLease(entry.context.taskId, entry.leaseEpoch);
    }
  }

  /**
   * Enqueue every pending node of a registered plan that has no task yet,
   * respecting the queue cap. A refused node stays in the plan and is retried
   * on the next tick; nothing is silently dropped.
   */
  private ensureTasks(plan: RegisteredPlan): number {
    let created = 0;
    let queued = this.store.countTasksInStates(["proposed", "queued"]);
    for (const node of plan.plan.nodes) {
      if (node.status !== "pending") continue;
      const taskId = `${plan.project}/${node.id}`;
      if (this.store.getProjection(taskId) !== null) continue;
      if (queued >= this.config.maxQueue) {
        this.pushRefusal(
          "queue_full",
          taskId,
          plan.project,
          `queue holds ${queued} tasks; the cap is ${this.config.maxQueue}`,
        );
        break;
      }
      const specHash = nodeSpecHash(node);
      const actorId = `scheduler:${this.owner}`;
      const base = `${taskId}:seed:${specHash.slice(0, 12)}`;
      this.store.appendEvent({
        type: "task.created",
        project: plan.project,
        taskId,
        actor: actor("daemon", actorId),
        reason: "scheduler enqueued the plan node",
        idempotencyKey: `${base}:created`,
        ts: this.nowIso(),
        payload: { nodeId: node.id, specHash, priority: 0 },
      });
      this.store.appendEvent({
        type: "task.admitted",
        project: plan.project,
        taskId,
        actor: actor("daemon", actorId),
        reason: "scheduler admitted the plan node",
        idempotencyKey: `${base}:admitted`,
        ts: this.nowIso(),
        payload: {},
      });
      queued += 1;
      created += 1;
    }
    return created;
  }

  tick(): Promise<TickResult> {
    if (this.inFlight !== null) return this.inFlight;
    const run = this.tickOnce().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async tickOnce(): Promise<TickResult> {
    const result: TickResult = {
      started: false,
      reason: null,
      seeded: 0,
      admitted: [],
      refused: [],
      expired: [],
    };
    if (!this.isRunning || this.executor === null) {
      result.reason = !this.isRunning ? (this.draining ? "draining" : "not_running") : "executor_unavailable";
      return result;
    }
    result.started = true;
    result.expired = this.expireStaleLeases();
    this.heartbeatActive();
    for (const plan of this.listPlans()) result.seeded += this.ensureTasks(plan);

    const projections = new Map<string, TaskProjection>();
    for (const entry of this.store.listProjectionEntries()) projections.set(entry.projection.taskId, entry.projection);
    const createdOrder = this.store.taskCreatedOrder();
    const leases = this.store.listLeases();
    const activeByTask = new Map(leases.map((lease) => [lease.taskId, lease]));
    const activeByProject = new Map<string, number>();
    let activeTotal = leases.length;
    for (const lease of leases) {
      activeByProject.set(lease.project, (activeByProject.get(lease.project) ?? 0) + 1);
    }

    const candidates: AdmissionCandidate[] = [];
    const candidateNodes = new Map<string, PlanNode>();
    for (const registered of this.listPlans()) {
      const specHashes = new Map(
        registered.nodes.map((node) => [node.id, nodeSpecHash(node)]),
      );
      const evaluation = evaluatePlanTasks(registered.plan, projections, specHashes);
      const depth = criticalPathDepth(registered.plan);
      for (const entry of evaluation.ready) {
        const taskId = entry.taskId;
        candidateNodes.set(taskId, entry.node);
        candidates.push({
          taskId,
          project: registered.project,
          node: entry.node,
          priority: projections.get(taskId)?.priority ?? 0,
          depth: depth.get(entry.node.id) ?? 0,
          createdOrder: createdOrder.get(taskId) ?? -1,
        });
      }
      for (const entry of evaluation.nodes.values()) {
        if (entry.state === "waiting" && entry.reason?.startsWith("spec_changed")) {
          const refusal = this.pushRefusal("spec_changed", entry.taskId, registered.project, entry.reason);
          result.refused.push(refusal);
        }
      }
    }

    for (const candidate of sortAdmissionCandidates(candidates)) {
      if (this.draining) break;
      const node = candidateNodes.get(candidate.taskId) ?? candidate.node;
      if (activeTotal >= this.config.maxAgents) {
        const refusal = this.pushRefusal(
          "capacity",
          candidate.taskId,
          candidate.project,
          `global width ${this.config.maxAgents} is full (${activeTotal} leases)`,
        );
        result.refused.push(refusal);
        continue;
      }
      const projectActive = activeByProject.get(candidate.project) ?? 0;
      if (projectActive >= this.config.maxAgentsPerProject) {
        const refusal = this.pushRefusal(
          "project_capacity",
          candidate.taskId,
          candidate.project,
          `project "${candidate.project}" has ${projectActive} leases; the cap is ${this.config.maxAgentsPerProject}`,
        );
        result.refused.push(refusal);
        continue;
      }
      const conflict = this.writerConflict(node, candidate.project, leases);
      if (conflict !== null) {
        const refusal = this.pushRefusal("writer_conflict", candidate.taskId, candidate.project, conflict);
        result.refused.push(refusal);
        continue;
      }
      const held = activeByTask.get(candidate.taskId);
      if (held !== undefined) {
        const refusal = this.pushRefusal(
          "lease_held",
          candidate.taskId,
          candidate.project,
          `task already has lease epoch ${held.epoch}`,
        );
        result.refused.push(refusal);
        continue;
      }

      const projection = this.store.getProjection(candidate.taskId);
      if (projection === null) continue;
      if (projection.state === "proposed") {
        const admitted = this.store.appendEvent({
          type: "task.admitted",
          project: projection.project,
          taskId: projection.taskId,
          actor: actor("daemon", `scheduler:${this.owner}`),
          reason: "admission permitted",
          idempotencyKey: `${candidate.taskId}:${projection.attempt}:admitted:${projection.seq}`,
          ts: this.nowIso(),
          payload: {},
        });
        if (admitted.duplicate) continue;
      }
      const acquired = this.store.acquireLease({
        taskId: candidate.taskId,
        owner: this.owner,
        now: this.nowIso(),
        ttlMs: this.config.leaseTtlMs,
        host: this.host,
        bootId: this.bootId,
        idempotencyKey: `${candidate.taskId}:${projection.attempt}:lease:${projection.leaseEpoch + 1}`,
      });
      if (!acquired.acquired || acquired.lease === null) {
        if (acquired.reason !== null) {
          const refusal = this.pushRefusal(
            "lease_held",
            candidate.taskId,
            candidate.project,
            `lease refused: ${acquired.reason}`,
          );
          result.refused.push(refusal);
        }
        continue;
      }
      activeTotal += 1;
      activeByProject.set(candidate.project, projectActive + 1);
      leases.push(acquired.lease);
      activeByTask.set(candidate.taskId, acquired.lease);
      result.admitted.push({
        taskId: candidate.taskId,
        attempt: acquired.lease.attempt,
        epoch: acquired.lease.epoch,
      });
      this.launch(acquired.lease, node);
    }
    return result;
  }

  private writerConflict(node: PlanNode, project: string, leases: LeaseRecord[]): string | null {
    if (node.writeScope.length === 0) return null;
    for (const lease of leases) {
      if (lease.project !== project) continue;
      const other = this.nodeFor(lease.project, lease.nodeId);
      if (other === undefined) {
        return `one writer per worktree: task ${lease.taskId} is active but its plan node is unknown`;
      }
      if (other.worktree !== node.worktree || other.writeScope.length === 0) continue;
      if (this.config.allowConcurrentWorktrees) {
        const overlap = node.writeScope.some((left) =>
          other.writeScope.some((right) => scopesOverlap(left, right)),
        );
        if (overlap) {
          return `write scope overlaps the active task ${lease.taskId} in worktree "${node.worktree}"`;
        }
        continue;
      }
      if (this.config.oneWriterPerWorktree) {
        return `one writer per worktree "${node.worktree}": task ${lease.taskId} is active`;
      }
    }
    return null;
  }

  /** Lease expiry is recovery, not duplication: the attempt is failed once. */
  private expireStaleLeases(): string[] {
    const now = this.now();
    const expired: string[] = [];
    for (const lease of this.store.listLeases()) {
      if (Date.parse(lease.expiresAt) > now) continue;
      if (lease.owner === this.owner && this.active.has(lease.taskId)) {
        this.store.heartbeatLease(lease.taskId, lease.epoch, this.nowIso(), this.config.leaseTtlMs);
        continue;
      }
      const node = this.nodeFor(lease.project, lease.nodeId);
      void this.executor?.kill(lease);
      const result = this.failLease(
        lease,
        "lease_expired",
        `lease epoch ${lease.epoch} expired at ${lease.expiresAt} without a heartbeat`,
        this.retryForInfrastructure(node, lease.attempt),
      );
      this.active.delete(lease.taskId);
      if (result.failed) expired.push(lease.taskId);
    }
    return expired;
  }

  private heartbeatActive(): void {
    if (!this.running) return;
    for (const entry of this.active.values()) {
      this.store.heartbeatLease(
        entry.context.taskId,
        entry.leaseEpoch,
        this.nowIso(),
        this.config.leaseTtlMs,
      );
    }
  }

  private launch(lease: LeaseRecord, node: PlanNode): void {
    const controller = new AbortController();
    let worktree: AttemptWorktree = {
      path: this.worktrees === null ? this.repoRoot : "",
      branch: null,
      baseSha: null,
      attemptDir: null,
      quarantined: null,
    };
    if (this.worktrees !== null) {
      try {
        const prepared = this.worktrees.prepare({
          project: lease.project,
          node,
          attempt: lease.attempt,
        });
        worktree = worktreeView(prepared);
        this.store.updateAttempt(lease.taskId, lease.attempt, {
          state: "leased",
          worktree: prepared.path,
          branch: prepared.branch,
          repo: prepared.repo,
          baseSha: prepared.baseSha,
          headSha: prepared.headSha,
          startedAt: this.nowIso(),
          ...(prepared.quarantined === null ? {} : { quarantined: prepared.quarantined }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.failLease(
          lease,
          "worktree_error",
          `attempt worktree could not be prepared: ${message}`,
          this.retryForInfrastructure(node, lease.attempt),
        );
        return;
      }
    }
    const context: AttemptContext = {
      taskId: lease.taskId,
      project: lease.project,
      nodeId: lease.nodeId,
      attempt: lease.attempt,
      leaseEpoch: lease.epoch,
      owner: this.owner,
      node,
      worktree,
      signal: controller.signal,
    };
    const entry: ActiveAttempt = {
      context,
      controller,
      node,
      attempt: lease.attempt,
      leaseEpoch: lease.epoch,
      handle: null,
      startedAt: this.now(),
      startPromise: Promise.resolve(),
    };
    this.active.set(lease.taskId, entry);
    entry.startPromise = this.startAttempt(entry);
  }

  private async startAttempt(entry: ActiveAttempt): Promise<void> {
    const executor = this.executor;
    if (executor === null) return;
    let handle: AttemptLaunch;
    try {
      handle = await executor.start(entry.context);
    } catch (error) {
      if (this.active.get(entry.context.taskId) !== entry) return;
      const message = error instanceof Error ? error.message : String(error);
      this.failActive(
        entry,
        "spawn_failed",
        `executor could not start the attempt: ${message}`,
        this.retryForFailure(entry.node, entry.attempt),
      );
      return;
    }
    if (this.active.get(entry.context.taskId) !== entry) {
      void executor.kill(this.leaseOf(entry));
      return;
    }
    entry.handle = handle;
    const pid = handle.pid ?? null;
    const pgid = handle.pgid ?? null;
    this.store.setLeaseProcess(entry.context.taskId, entry.leaseEpoch, {
      pid,
      pgid,
      pidStart: pid === null ? null : processStartTicks(pid),
    });
    this.store.updateAttempt(entry.context.taskId, entry.attempt, {
      state: "running",
      startedAt: this.nowIso(),
    });
    const current = this.store.getProjection(entry.context.taskId);
    if (current?.state === "leased") {
      try {
        this.store.appendEvent({
          type: "task.started",
          project: entry.context.project,
          taskId: entry.context.taskId,
          attempt: entry.attempt,
          leaseEpoch: entry.leaseEpoch,
          actor: actor("daemon", this.owner),
          reason: `attempt ${entry.attempt} started`,
          idempotencyKey: `${entry.context.taskId}:${entry.attempt}:started:${entry.leaseEpoch}`,
          ts: this.nowIso(),
          payload: pid === null ? {} : { pid },
        });
      } catch (error) {
        this.logger(
          `scheduler: could not record task.started for ${entry.context.taskId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    handle.done.then(
      (result) => {
        void this.complete(entry, result);
      },
      (error: unknown) => {
        void this.complete(entry, {
          kind: "failed",
          code: "executor_error",
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        });
      },
    );
  }

  private leaseOf(entry: ActiveAttempt): LeaseRecord {
    return {
      taskId: entry.context.taskId,
      project: entry.context.project,
      nodeId: entry.context.nodeId,
      epoch: entry.leaseEpoch,
      owner: this.owner,
      attempt: entry.attempt,
      pid: entry.handle?.pid ?? null,
      pgid: entry.handle?.pgid ?? null,
      pidStart: null,
      host: this.host,
      bootId: this.bootId,
      startedAt: new Date(entry.startedAt).toISOString(),
      heartbeatAt: "",
      expiresAt: "",
    };
  }

  private async complete(entry: ActiveAttempt, result: AttemptResult): Promise<void> {
    if (this.active.get(entry.context.taskId) !== entry) return;
    this.active.delete(entry.context.taskId);
    const lease = this.store.getLease(entry.context.taskId);
    if (lease === null || lease.epoch !== entry.leaseEpoch) {
      // Fenced: a newer owner owns the task. Drop the result, kill our child.
      void this.executor?.kill(this.leaseOf(entry));
      return;
    }
    if (result.kind === "failed") {
      const failed = this.store.failAttempt({
        taskId: entry.context.taskId,
        epoch: entry.leaseEpoch,
        actor: actor("agent", `agent:${entry.context.taskId}`),
        code: result.code,
        message: result.message,
        retryable: result.retryable,
        reason: `attempt failed: ${result.code}`,
        now: this.nowIso(),
        idempotencyKey: `${entry.context.taskId}:${entry.attempt}:failed:${result.code}:${entry.leaseEpoch}`,
        retry: result.retryable && this.retryForFailure(entry.node, entry.attempt)
          ? {
              idempotencyKey: `${entry.context.taskId}:${entry.attempt + 1}:reopened:${entry.leaseEpoch}`,
              reason: "retry after failed attempt",
            }
          : null,
      });
      if (!failed.failed) {
        const attempt = this.store.getAttempt(entry.context.taskId, entry.attempt);
        if (attempt !== null && ["leased", "running"].includes(attempt.state)) {
          this.store.updateAttempt(entry.context.taskId, entry.attempt, {
            state: "failed",
            endedAt: this.nowIso(),
            failure: JSON.stringify({ code: result.code, message: result.message }),
          });
        }
        this.store.releaseLease(entry.context.taskId, entry.leaseEpoch);
      }
      return;
    }

    let projection = this.store.getProjection(entry.context.taskId);
    if (projection === null) return;
    if (projection.state !== "running" && projection.state !== "verifying") {
      this.store.failAttempt({
        taskId: entry.context.taskId,
        epoch: entry.leaseEpoch,
        actor: actor("agent", `agent:${entry.context.taskId}`),
        code: "invalid_settle",
        message: `settled while the task was ${projection.state}`,
        retryable: true,
        reason: "attempt settled outside the running/verifying phase",
        now: this.nowIso(),
        idempotencyKey: `${entry.context.taskId}:${entry.attempt}:failed:invalid_settle:${entry.leaseEpoch}`,
        retry: this.retryForFailure(entry.node, entry.attempt)
          ? {
              idempotencyKey: `${entry.context.taskId}:${entry.attempt + 1}:reopened:invalid_settle`,
              reason: "retry after an invalid settle",
            }
          : null,
      });
      return;
    }
    if (projection.state === "running") {
      const report: AgentReport = {
        v: 1,
        taskId: entry.context.taskId,
        attempt: entry.attempt,
        leaseEpoch: entry.leaseEpoch,
        idempotencyKey: `${entry.context.taskId}:${entry.attempt}:settled:${entry.leaseEpoch}`,
        kind: "settled",
        payload: { summary: result.summary, changedPaths: [], claims: [] },
      };
      try {
        this.store.appendEvent({
          type: "task.reported",
          project: entry.context.project,
          taskId: entry.context.taskId,
          attempt: entry.attempt,
          leaseEpoch: entry.leaseEpoch,
          actor: actor("agent", `agent:${entry.context.taskId}`),
          reason: "agent settled; completion is still unverified",
          idempotencyKey: report.idempotencyKey,
          ts: this.nowIso(),
          payload: { report },
        });
      } catch (error) {
        if (!isStaleProjectionError(error)) throw error;
        this.logger(
          `scheduler: ignored settle from ${entry.context.taskId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        this.store.releaseLease(entry.context.taskId, entry.leaseEpoch);
        return;
      }
      projection = this.store.getProjection(entry.context.taskId);
    }
    if (projection === null) return;

    if (result.verification !== undefined && projection.state === "verifying") {
      const manifest: VerificationManifestInput = {
        ...result.verification,
        gate: entry.node.gate,
      };
      try {
        this.store.appendEvent({
          type: "verification.completed",
          project: entry.context.project,
          taskId: entry.context.taskId,
          attempt: entry.attempt,
          leaseEpoch: entry.leaseEpoch,
          actor: actor("daemon", this.owner),
          reason: "supervisor evidence manifest",
          idempotencyKey: `${entry.context.taskId}:${entry.attempt}:verification:${entry.leaseEpoch}`,
          ts: this.nowIso(),
          payload: manifest,
        });
      } catch (error) {
        this.logger(
          `scheduler: verification for ${entry.context.taskId} was not applied: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      projection = this.store.getProjection(entry.context.taskId);
    }

    if (projection !== null && projection.state === "verifying" && projection.evidence?.autoReady === true) {
      this.store.appendEvent({
        type: "task.succeeded",
        project: entry.context.project,
        taskId: entry.context.taskId,
        attempt: entry.attempt,
        leaseEpoch: entry.leaseEpoch,
        actor: actor("daemon", this.owner),
        reason: "checks green and the auto gate is satisfied",
        idempotencyKey: `${entry.context.taskId}:${entry.attempt}:succeeded:${entry.leaseEpoch}`,
        ts: this.nowIso(),
        payload: {},
      });
      projection = this.store.getProjection(entry.context.taskId);
    }
    const finalState = projection?.state ?? "verifying";
    this.store.releaseLease(entry.context.taskId, entry.leaseEpoch);
    this.store.updateAttempt(entry.context.taskId, entry.attempt, {
      state:
        finalState === "succeeded"
          ? "succeeded"
          : finalState === "awaiting_approval"
            ? "awaiting_approval"
            : "verifying",
      endedAt: isTerminalState(finalState) || finalState === "awaiting_approval" ? this.nowIso() : null,
    });
  }

  /** Apply an agent report with lease-epoch fencing (RFC §4.7, §5.4). */
  applyReport(report: AgentReport, agentId?: string): ReportResult {
    const lease = this.store.getLease(report.taskId);
    if (lease === null) {
      this.store.recordDiagnostic({
        project: report.taskId.split("/")[0] ?? "",
        taskId: report.taskId,
        code: "stale_report",
        message: "report arrived without a live lease",
      });
      return { accepted: false, reason: "no_live_lease", seq: null, state: null, duplicate: false };
    }
    if (report.leaseEpoch !== lease.epoch || report.attempt !== lease.attempt) {
      this.store.recordDiagnostic({
        project: lease.project,
        taskId: report.taskId,
        code: "stale_report",
        message:
          `report ${report.attempt}:${report.leaseEpoch} does not match live lease ` +
          `${lease.attempt}:${lease.epoch}; rejected, never applied`,
      });
      return { accepted: false, reason: "stale_lease", seq: null, state: null, duplicate: false };
    }
    if (report.kind === "heartbeat") {
      this.store.heartbeatLease(report.taskId, lease.epoch, this.nowIso(), this.config.leaseTtlMs);
      const projection = this.store.getProjection(report.taskId);
      return {
        accepted: true,
        reason: null,
        seq: projection?.seq ?? null,
        state: projection?.state ?? null,
        duplicate: false,
      };
    }
    try {
      const result = this.store.appendEvent({
        type: "task.reported",
        project: lease.project,
        taskId: report.taskId,
        attempt: report.attempt,
        leaseEpoch: report.leaseEpoch,
        actor: actor("agent", agentId ?? `agent:${report.taskId}`),
        reason: `agent report: ${report.kind}`,
        idempotencyKey: report.idempotencyKey,
        ts: this.nowIso(),
        payload: { report },
      });
      const projection = this.store.getProjection(report.taskId);
      return {
        accepted: true,
        reason: null,
        seq: result.event.seq,
        state: projection?.state ?? null,
        duplicate: result.duplicate,
      };
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "rejected";
      return { accepted: false, reason: code, seq: null, state: null, duplicate: false };
    }
  }

  /** Stop one attempt after the caller already appended `task.canceled`. */
  async onCanceled(taskId: string): Promise<void> {
    const entry = this.active.get(taskId);
    if (entry !== undefined) {
      entry.controller.abort();
      entry.handle?.done.catch(() => {});
      void this.executor?.kill(this.leaseOf(entry));
      this.active.delete(taskId);
    }
    const lease = this.store.getLease(taskId);
    if (lease !== null) {
      await this.executor?.kill(lease);
      this.store.releaseLease(taskId, lease.epoch);
      this.store.updateAttempt(taskId, lease.attempt, {
        state: "canceled",
        endedAt: this.nowIso(),
        failure: JSON.stringify({ code: "canceled", message: "task canceled by operator" }),
      });
    }
  }

  /** Explicit worktree cleanup; never automatic (dirty work is quarantined). */
  cleanupWorktree(taskId: string, attempt: number): boolean {
    if (this.worktrees === null) return false;
    const record = this.store.getAttempt(taskId, attempt);
    if (record === null || record.worktree === null) return false;
    const lease = this.store.getLease(taskId);
    if (lease !== null && lease.attempt === attempt) {
      throw new SchedulerError("attempt_live", `attempt ${attempt} of ${taskId} still owns a lease`);
    }
    if (!["succeeded", "failed", "canceled", "lost"].includes(record.state) && record.state !== "awaiting_approval") {
      throw new SchedulerError(
        "attempt_not_terminal",
        `attempt ${attempt} of ${taskId} is ${record.state}; only a finished attempt can be cleaned`,
      );
    }
    const repo = record.repo ?? this.repoRoot;
    this.worktrees.cleanup({ path: record.worktree, repo }, { removeAttemptDir: true });
    return true;
  }
}

function emptyRecovery(at: string): RecoverySummary {
  return {
    at,
    leasesReattached: 0,
    leasesExpired: 0,
    attemptsLost: 0,
    tasksRequeued: 0,
    tasksFailed: 0,
    worktreesQuarantined: 0,
  };
}

function worktreeView(prepared: PreparedWorktree): AttemptWorktree {
  return {
    path: prepared.path,
    branch: prepared.branch,
    baseSha: prepared.baseSha,
    attemptDir: prepared.attemptDir,
    quarantined: prepared.quarantined,
  };
}

function isStaleProjectionError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return ["stale_lease", "stale_attempt", "stale_epoch", "illegal_event_for_state", "terminal_state"].includes(
    String(error.code),
  );
}
