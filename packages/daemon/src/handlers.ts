/**
 * Request handlers shared by the daemon and the embedded foreground host.
 *
 * WP-3 serves the event store and read commands. WP-5 adds the scheduler,
 * fenced leases and task reports; WP-6 adds `task.verify`, which runs checks,
 * seals an evidence manifest and records the gate verdict. `schedule.start`
 * refuses without a configured executor, so no scheduler run is faked here.
 */
import { dirname, join, resolve } from "node:path";
import {
  ACTOR_KINDS,
  AUDIT_EVENT_TYPES,
  AUDIT_QUERY_MAX_LIMIT,
  capabilityDecision,
  capabilitySummary,
  compileCapabilityManifest,
  canonicalJson,
  canTransition,
  isAuditEventType,
  isCapabilityName,
  isTerminalState,
  parseAgentReport,
  nodeToJson,
  sandboxSummary,
  taskIdFor,
  validatePlan,
  CoreError,
  type CapabilityManifest,
  type EventActor,
  type PlanGate,
  type AnyEvent,
  type PlanNode,
  type SandboxAssessment,
  type SandboxMode,
  type TaskEvent,
  type TaskProjection,
  type TaskState,
} from "../../core/src/index";
import {
  ArtifactStore,
  VerificationError,
  recordVerification,
  runVerification,
  type CheckSpec,
  type VerificationIdentity,
} from "../../verify/src/index";
import {
  StoreError,
  sha256,
  type EventStore,
  type LegacyNodeRow,
} from "../../store/src/index";
import { PolicyService } from "./policy";
import {
  IntegrationError,
  IntegrationManager,
  PolicyApprovalHook,
  integrationApprovalScope,
  integrationApprovalTaskId,
  isIntegrationSubjectNodeId,
  type CandidateInput,
  type IntegrationItem,
  type IntegrationScope,
  type IntegrationItemStatus,
} from "../../integration/src/index";
import { probeSandbox } from "./sandbox";
import {
  Scheduler,
  nodeSpecHash,
  type AttemptExecutor,
  type RegisteredPlan as SchedulerRegisteredPlan,
  type SchedulerConfig,
  type SchedulerStatus,
  type TickResult,
} from "../../scheduler/src/index";
import {
  DAEMON_API_VERSION,
  RPC_ERROR_CODES,
  RpcFailure,
} from "./protocol";

export const DAEMON_NAME = "herdcored";

export interface RegisteredPlan {
  planId: string;
  hash: string;
  project: string;
  path: string | null;
  registeredAt: string;
  nodes: PlanNode[];
}

export interface LegacyCheckView {
  name: string | null;
  run: string;
  exitCode: number;
  startedAt: string;
  durationMs: number;
  log: string | null;
}

export interface LegacyTaskView {
  status: string;
  attempts: number;
  startedAt: string | null;
  endedAt: string | null;
  evidenceDir: string | null;
  lastError: string | null;
  worktree: string | null;
  branch: string | null;
  commit: string | null;
  session: string | null;
  checks: LegacyCheckView[];
}

export interface IntegrationApprovalOffer {
  taskId: string;
  action: "merge" | "push";
  attempt: number;
  scope: string[];
}

export interface IntegrationItemView extends IntegrationItem {
  schema: "herd.v2.integration";
  /** Tokens that would authorize the item's next actions; null when unavailable. */
  approval: {
    merge: IntegrationApprovalOffer | null;
    revert: IntegrationApprovalOffer | null;
    push: IntegrationApprovalOffer | null;
  };
}

export interface TaskView {
  schema: "herd.v2.task";
  taskId: string;
  project: string;
  nodeId: string;
  state: TaskState;
  attempt: number;
  leaseEpoch: number;
  seq: number;
  version: number;
  specHash: string;
  priority: number;
  workerId: string | null;
  evidence: TaskProjection["evidence"];
  approval: TaskProjection["approval"];
  failure: TaskProjection["failure"];
  updatedAt: string;
  /** Last sandbox assessment for the task, or null when none was recorded. */
  sandbox: SandboxMode | null;
  /** Present only when a v1 import recorded a task with the same id. */
  legacy?: LegacyTaskView;
}

export interface DaemonCoreOptions {
  store: EventStore;
  dbPath: string;
  socketPath: string | null;
  lockPath: string | null;
  version: string;
  pid: number;
  startedAt: string;
  now?: () => string;
  /** Probe result; omitted means probe the host once at construction. */
  sandbox?: SandboxAssessment;
  /** Called after a successful `daemon.shutdown` response is queued. */
  onShutdown?: () => void;
  /** Transport/check-runner implementation; absent until WP-4/WP-6 wire one. */
  executor?: AttemptExecutor;
  schedulerConfig?: Partial<SchedulerConfig>;
  /** Root for attempt worktrees; defaults to the database's directory. */
  stateDir?: string;
  repoRoot?: string;
  /** Start ticking immediately when the daemon opens. */
  autoStartScheduler?: boolean;
  /** Reconcile leases left by a previous supervisor (default true). */
  reconcileOnOpen?: boolean;
  /** false disables git attempt worktrees (tests without a repository). */
  worktrees?: boolean;
}

export interface HandlerContext {
  connectionId: string;
}

export type Handler = (params: unknown, ctx: HandlerContext) => unknown | Promise<unknown>;

export interface DaemonStatus {
  name: string;
  version: string;
  apiVersion: number;
  pid: number;
  startedAt: string;
  uptimeMs: number;
  socket: string | null;
  dbPath: string;
  lock: { path: string; pid: number } | null;
  tasks: { total: number; byState: Record<string, number> };
  agents: unknown[];
  queue: { pending: number; running: number; terminal: number };
  scheduler: {
    running: boolean;
    executor: string | null;
    maxAgents: number;
    active: number;
    pendingRefusals: number;
  };
  budgets: { wallMs: number; costUsd: number; tokens: number };
  sandbox: { mode: SandboxMode; available: boolean };
  store: {
    schemaVersion: number;
    events: number;
    tasks: number;
    bytes: number;
    headOffset: number;
    headHash: string;
  };
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new RpcFailure(RPC_ERROR_CODES.invalidParams, `${label} must be an object`);
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
  optional = false,
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) {
    if (optional) return undefined;
    throw new RpcFailure(RPC_ERROR_CODES.invalidParams, `${label}.${key} is required`);
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      `${label}.${key} must be a non-empty string`,
    );
  }
  return value;
}

function readIntField(
  record: Record<string, unknown>,
  key: string,
  label: string,
  fallback?: number,
): number {
  const value = record[key];
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw new RpcFailure(RPC_ERROR_CODES.invalidParams, `${label}.${key} is required`);
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new RpcFailure(RPC_ERROR_CODES.invalidParams, `${label}.${key} must be an integer`);
  }
  return value;
}

function readStringArrayField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string[] | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new RpcFailure(RPC_ERROR_CODES.invalidParams, `${label}.${key} must be an array of strings`);
  }
  return value as string[];
}

function readActor(record: Record<string, unknown>, label: string, fallback: EventActor): EventActor {
  const raw = record.actor;
  if (raw === undefined) return fallback;
  const actor = readRecord(raw, `${label}.actor`);
  const kind = readStringField(actor, "kind", `${label}.actor`);
  if (kind === undefined || !(ACTOR_KINDS as readonly string[]).includes(kind)) {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      `${label}.actor.kind must be one of ${ACTOR_KINDS.join(", ")}`,
    );
  }
  const id = readStringField(actor, "id", `${label}.actor`);
  if (id === undefined) {
    throw new RpcFailure(RPC_ERROR_CODES.invalidParams, `${label}.actor.id is required`);
  }
  return { kind: kind as EventActor["kind"], id };
}

function readGate(record: Record<string, unknown>): PlanGate {
  const value = record.gate;
  if (value === undefined) {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      "params.gate is required when the plan node is not registered",
    );
  }
  if (value !== "auto" && value !== "reviewer" && value !== "human_approve") {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      'params.gate must be "auto", "reviewer" or "human_approve"',
    );
  }
  return value;
}

function readStringList(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      `params.${key} must be an array of strings`,
    );
  }
  return value;
}

function readExplicitChecks(record: Record<string, unknown>): CheckSpec[] {
  const value = record.checks;
  if (!Array.isArray(value)) {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      "params.checks is required when the plan node is not registered",
    );
  }
  return value.map((entry, index) => {
    const check = readRecord(entry, `params.checks[${index}]`);
    const run = readStringField(check, "run", `params.checks[${index}]`);
    if (run === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        `params.checks[${index}].run is required`,
      );
    }
    const timeoutMs = readOptionalPositiveInt(check, "timeoutMs");
    const env = readStringMap(check, "env");
    return {
      name: readStringField(check, "name", `params.checks[${index}]`, true) ?? null,
      command: run,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(env === undefined ? {} : { env }),
    };
  });
}

function readStringMap(
  record: Record<string, unknown>,
  key: string,
): Record<string, string> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  const raw = readRecord(value, `params.${key}`);
  const result: Record<string, string> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (typeof entry !== "string") {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        `params.${key}.${name} must be a string`,
      );
    }
    result[name] = entry;
  }
  return result;
}

function readOptionalPositiveInt(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      `params.${key} must be a positive integer`,
    );
  }
  return value;
}

function readVerifier(record: Record<string, unknown>): VerificationIdentity | undefined {
  const value = record.verifier;
  if (value === undefined) return undefined;
  const raw = readRecord(value, "params.verifier");
  const kind = readStringField(raw, "kind", "params.verifier");
  const id = readStringField(raw, "id", "params.verifier");
  if (kind !== "agent" && kind !== "human") {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      'params.verifier.kind must be "agent" or "human"',
    );
  }
  if (id === undefined) {
    throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.verifier.id is required");
  }
  return { kind, id };
}

function readExpectedArtifacts(
  record: Record<string, unknown>,
): Record<string, string> | undefined {
  return readStringMap(record, "expectedArtifacts");
}

function isIntegrationItemStatus(value: string): value is IntegrationItemStatus {
  return ["queued", "prepared", "blocked", "integrated", "reverted"].includes(value);
}

function readCandidateParam(value: unknown): string | CandidateInput {
  if (typeof value === "string" && value.trim().length > 0) return value;
  const record = readRecord(value, "params.candidate");
  const branch = readStringField(record, "branch", "params.candidate", true);
  const sha = readStringField(record, "sha", "params.candidate", true);
  const worktree = readStringField(record, "worktree", "params.candidate", true);
  const attempt =
    record.attempt === undefined
      ? undefined
      : readIntField(record, "attempt", "params.candidate");
  const tasks = readStringArrayField(record, "tasks", "params.candidate");
  if (branch === undefined && sha === undefined && worktree === undefined) {
    throw new RpcFailure(
      RPC_ERROR_CODES.invalidParams,
      "params.candidate needs a branch, a sha, a worktree or a ref string",
    );
  }
  return {
    ...(branch === undefined ? {} : { branch }),
    ...(sha === undefined ? {} : { sha }),
    ...(worktree === undefined ? {} : { worktree }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(tasks === undefined ? {} : { tasks }),
  };
}

function toCheckSpec(check: { name: string | null; run: string }): CheckSpec {
  return { name: check.name, command: check.run };
}

function parseLegacyChecks(raw: string): LegacyCheckView[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const checks: LegacyCheckView[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const run = typeof record.run === "string" ? record.run : null;
    const exitCode = typeof record.exitCode === "number" ? record.exitCode : null;
    if (run === null || exitCode === null) continue;
    checks.push({
      name: typeof record.name === "string" ? record.name : null,
      run,
      exitCode,
      startedAt: typeof record.startedAt === "string" ? record.startedAt : "",
      durationMs: typeof record.durationMs === "number" ? record.durationMs : 0,
      log: typeof record.log === "string" ? record.log : null,
    });
  }
  return checks;
}

function legacyView(row: LegacyNodeRow): LegacyTaskView {
  return {
    status: row.status,
    attempts: row.attempts,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    evidenceDir: row.evidence_dir,
    lastError: row.last_error,
    worktree: row.worktree,
    branch: row.branch,
    commit: row.commit_sha,
    session: row.session,
    checks: parseLegacyChecks(row.checks),
  };
}

export class DaemonCore {
  private readonly handlers = new Map<string, Handler>();
  private readonly plans = new Map<string, RegisteredPlan>();
  private readonly now: () => string;
  private readonly repoRoot: string;
  private readonly integration: IntegrationManager;
  readonly scheduler: Scheduler;
  private readonly policy: PolicyService;
  private sandbox: SandboxAssessment;

  constructor(private readonly options: DaemonCoreOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.sandbox = options.sandbox ?? probeSandbox({ now: this.now });
    this.repoRoot = options.repoRoot ?? process.cwd();
    this.integration = new IntegrationManager({
      store: options.store,
      stateDir: options.stateDir ?? dirname(options.dbPath),
      repoRoot: this.repoRoot,
      actor: { kind: "daemon", id: "integration" },
    });
    this.policy = new PolicyService({
      store: options.store,
      now: this.now,
      sandbox: this.sandbox,
      subjects: (taskId) => {
        const item = this.integration.subjectForTaskId(taskId);
        return item === null
          ? null
          : { taskId, project: item.project, attempt: item.attempt, leaseEpoch: 0 };
      },
    });
    this.scheduler = new Scheduler({
      store: options.store,
      stateDir: options.stateDir ?? dirname(options.dbPath),
      repoRoot: options.repoRoot ?? process.cwd(),
      config: options.schedulerConfig,
      ...(options.executor === undefined ? {} : { executor: options.executor }),
      now: () => Date.parse(this.now()),
      reconcileOnOpen: options.reconcileOnOpen,
      ...(options.worktrees === undefined ? {} : { worktrees: options.worktrees }),
    });
    this.registerMethods();
    if (options.autoStartScheduler === true && options.executor !== undefined) {
      void this.scheduler.start().catch(() => {
        // The daemon stays readable; scheduler.status reports executor_unavailable.
      });
    }
  }

  get store(): EventStore {
    return this.options.store;
  }

  async stopScheduler(drainMs?: number): Promise<void> {
    await this.scheduler.stop(drainMs === undefined ? {} : { drainMs });
  }

  methodNames(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async call(method: string, params: unknown, ctx: HandlerContext = { connectionId: "embedded" }): Promise<unknown> {
    const handler = this.handlers.get(method);
    if (handler === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.methodNotFound, `unknown method "${method}"`);
    }
    try {
      return await handler(params ?? {}, ctx);
    } catch (error) {
      throw this.mapError(error);
    }
  }

  private mapError(error: unknown): RpcFailure {
    if (error instanceof RpcFailure) return error;
    if (error instanceof CoreError) {
      const code =
        error.code === "illegal_transition" || error.code === "terminal_state"
          ? RPC_ERROR_CODES.invalidState
          : RPC_ERROR_CODES.domain;
      return new RpcFailure(code, error.message, { code: error.code });
    }
    if (error instanceof StoreError) {
      return new RpcFailure(RPC_ERROR_CODES.domain, error.message, { code: error.code });
    }
    if (error instanceof IntegrationError) {
      const invalid =
        error.code === "invalid_input" ||
        error.code === "invalid_candidate" ||
        error.code === "candidate_not_found" ||
        error.code === "target_not_found" ||
        error.code === "base_not_found" ||
        error.code === "not_prepared" ||
        error.code === "checks_failed" ||
        error.code === "not_conflicted" ||
        error.code === "not_integrated" ||
        error.code === "conflict_unresolved" ||
        error.code === "unknown_item" ||
        error.code === "ambiguous_item";
      return new RpcFailure(
        invalid ? RPC_ERROR_CODES.invalidParams : RPC_ERROR_CODES.domain,
        error.message,
        { code: error.code, ...(error.detail === undefined ? {} : { detail: error.detail }) },
      );
    }
    if (error instanceof VerificationError) {
      const invalidConfig =
        error.code === "empty_checks" ||
        error.code === "verifier_required" ||
        error.code === "self_verification" ||
        error.code === "invalid_verifier" ||
        error.code === "invalid_worktree";
      return new RpcFailure(
        invalidConfig ? RPC_ERROR_CODES.invalidParams : RPC_ERROR_CODES.domain,
        error.message,
        { code: error.code },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return new RpcFailure(RPC_ERROR_CODES.internalError, message);
  }

  private registerMethods(): void {
    this.handlers.set("daemon.ping", () => this.ping());
    this.handlers.set("daemon.status", () => this.status());
    this.handlers.set("daemon.shutdown", () => this.shutdown());
    this.handlers.set("plan.register", (params) => this.registerPlan(params));
    this.handlers.set("plan.validate", (params) => this.validatePlanParams(params));
    this.handlers.set("task.list", (params) => this.listTasks(params));
    this.handlers.set("task.get", (params) => this.getTask(params));
    this.handlers.set("task.submit", (params) => this.submitTask(params));
    this.handlers.set("task.cancel", (params) => this.cancelTask(params));
    this.handlers.set("task.retry", (params) => this.retryTask(params));
    this.handlers.set("task.verify", (params) => this.verifyTask(params));
    this.handlers.set("task.report", (params) => this.taskReport(params));
    this.handlers.set("scheduler.status", () => this.scheduler.status());
    this.handlers.set("schedule.start", () => this.scheduleStart());
    this.handlers.set("schedule.stop", (params) => this.scheduleStop(params));
    this.handlers.set("schedule.tick", () => this.scheduleTick());
    this.handlers.set("event.replay", (params) => this.replayEvents(params));
    this.handlers.set("doctor.run", () => this.doctor());
    this.handlers.set("stats.query", () => this.stats());
    this.handlers.set("policy.manifest", (params) => this.policyManifest(params));
    this.handlers.set("policy.check", (params) => this.policyCheck(params));
    this.handlers.set("policy.grant", (params) => this.policyGrant(params));
    this.handlers.set("policy.authorize", (params) => this.policyAuthorize(params));
    this.handlers.set("integration.enqueue", (params) => this.integrationEnqueue(params));
    this.handlers.set("integration.prepare", (params) => this.integrationPrepare(params));
    this.handlers.set("integration.apply", (params) => this.integrationApply(params));
    this.handlers.set("integration.revert", (params) => this.integrationRevert(params));
    this.handlers.set("integration.push", (params) => this.integrationPush(params));
    this.handlers.set("integration.resolve", (params) => this.integrationResolve(params));
    this.handlers.set("integration.status", (params) => this.integrationStatus(params));
    this.handlers.set("integration.list", (params) => this.integrationList(params));
    this.handlers.set("approval.request", (params) => this.approvalRequest(params));
    this.handlers.set("approval.decide", (params) => this.approvalDecide(params));
    this.handlers.set("approval.use", (params) => this.approvalUse(params));
    this.handlers.set("approval.list", (params) => this.approvalList(params));
    this.handlers.set("approval.expire", (params) => this.approvalExpire(params));
    this.handlers.set("guard.check", (params) => this.guardCheck(params));
    this.handlers.set("secret.access", (params) => this.secretAccess(params));
    this.handlers.set("audit.query", (params) => this.auditQuery(params));
    this.handlers.set("sandbox.status", (params) => this.sandboxStatus(params));
    this.handlers.set("sandbox.assess", (params) => this.sandboxAssess(params));
  }

  private async scheduleStart(): Promise<SchedulerStatus> {
    if (this.scheduler.executorName === null) {
      throw new RpcFailure(
        RPC_ERROR_CODES.unavailable,
        "no attempt executor is configured; schedule.start needs the WP-4 transport or the WP-6 check runner",
        { code: "executor_unavailable" },
      );
    }
    await this.scheduler.start();
    return this.scheduler.status();
  }

  private async scheduleStop(params: unknown): Promise<SchedulerStatus> {
    const record = readRecord(params, "params");
    const drainMs = readIntField(record, "drainMs", "params", 0);
    if (drainMs < 0) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.drainMs must be >= 0");
    }
    await this.scheduler.stop({ drainMs });
    return this.scheduler.status();
  }

  private scheduleTick(): Promise<TickResult> {
    return this.scheduler.tick();
  }

  private taskReport(params: unknown): unknown {
    const record = readRecord(params, "params");
    const raw = record.report ?? record;
    const report = parseAgentReport(raw);
    const agentId = readStringField(record, "agentId", "params", true);
    return this.scheduler.applyReport(report, agentId);
  }

  private ping(): unknown {
    return {
      name: DAEMON_NAME,
      version: this.options.version,
      apiVersion: DAEMON_API_VERSION,
      pid: this.options.pid,
      startedAt: this.options.startedAt,
      socket: this.options.socketPath,
      db: this.options.dbPath,
      lock:
        this.options.lockPath === null
          ? null
          : { path: this.options.lockPath, pid: this.options.pid },
    };
  }

  private status(): DaemonStatus {
    const entries = this.options.store
      .listProjectionEntries()
      .filter((entry) => !isIntegrationSubjectNodeId(entry.projection.nodeId));
    const byState: Record<string, number> = {};
    let pending = 0;
    let running = 0;
    let terminal = 0;
    for (const entry of entries) {
      const state = entry.projection.state;
      byState[state] = (byState[state] ?? 0) + 1;
      if (state === "running" || state === "awaiting_input" || state === "verifying" || state === "awaiting_approval") {
        running += 1;
      } else if (isTerminalState(state)) {
        terminal += 1;
      } else {
        pending += 1;
      }
    }
    const storeStats = this.options.store.stats();
    const scheduler = this.scheduler.status();
    return {
      name: DAEMON_NAME,
      version: this.options.version,
      apiVersion: DAEMON_API_VERSION,
      pid: this.options.pid,
      startedAt: this.options.startedAt,
      uptimeMs: Math.max(0, Date.parse(this.now()) - Date.parse(this.options.startedAt)),
      socket: this.options.socketPath,
      dbPath: this.options.dbPath,
      lock:
        this.options.lockPath === null
          ? null
          : { path: this.options.lockPath, pid: this.options.pid },
      tasks: { total: entries.length, byState },
      agents: [],
      queue: { pending, running, terminal },
      scheduler: {
        running: scheduler.running,
        executor: scheduler.executor,
        maxAgents: scheduler.config.maxAgents,
        active: scheduler.active.length,
        pendingRefusals: scheduler.refusals.length,
      },
      budgets: { wallMs: 0, costUsd: 0, tokens: 0 },
      sandbox: { mode: this.sandbox.mode, available: this.sandbox.available },
      store: {
        schemaVersion: storeStats.schemaVersion,
        events: storeStats.events,
        tasks: storeStats.tasks,
        bytes: storeStats.bytes,
        headOffset: storeStats.headOffset,
        headHash: storeStats.headHash,
      },
    };
  }

  private shutdown(): unknown {
    if (this.options.onShutdown === undefined) {
      return { stopping: false, embedded: true };
    }
    this.options.onShutdown();
    return { stopping: true, embedded: false };
  }

  private validatePlanParams(params: unknown): unknown {
    const record = readRecord(params, "params");
    const planRaw = record.plan;
    if (planRaw === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.plan is required");
    }
    const validation = validatePlan(planRaw);
    if (validation.errors.length > 0 || validation.plan === null) {
      return { ok: false, errors: validation.errors, warnings: validation.warnings };
    }
    return {
      ok: true,
      project: validation.plan.project,
      nodes: validation.plan.nodes.map((node) => node.id),
      warnings: validation.warnings,
    };
  }

  private registerPlan(params: unknown): unknown {
    const record = readRecord(params, "params");
    const planRaw = record.plan;
    if (planRaw === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.plan is required");
    }
    const validation = validatePlan(planRaw);
    if (validation.plan === null || validation.errors.length > 0) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        `plan is invalid: ${validation.errors.map((issue) => issue.message).join("; ")}`,
        { errors: validation.errors },
      );
    }
    const plan = validation.plan;
    const path = readStringField(record, "path", "params", true) ?? null;
    const stored = this.scheduler.registerPlan(plan, path);
    const registered: RegisteredPlan = {
      planId: stored.planId,
      hash: stored.hash,
      project: stored.project,
      path: stored.path,
      registeredAt: stored.registeredAt,
      nodes: stored.nodes,
    };
    this.plans.set(plan.project, registered);
    return {
      planId: registered.planId,
      hash: registered.hash,
      project: registered.project,
      nodes: registered.nodes.map((node) => node.id),
      registeredAt: registered.registeredAt,
      warnings: validation.warnings,
    };
  }

  private registeredView(plan: SchedulerRegisteredPlan): RegisteredPlan {
    return {
      planId: plan.planId,
      hash: plan.hash,
      project: plan.project,
      path: plan.path,
      registeredAt: plan.registeredAt,
      nodes: plan.nodes,
    };
  }

  private taskView(
    projection: TaskProjection,
    updatedAt: string,
    legacy: LegacyNodeRow | null,
    sandbox: SandboxMode | null,
  ): TaskView {
    const view: TaskView = {
      schema: "herd.v2.task",
      taskId: projection.taskId,
      project: projection.project,
      nodeId: projection.nodeId,
      state: projection.state,
      attempt: projection.attempt,
      leaseEpoch: projection.leaseEpoch,
      seq: projection.seq,
      version: projection.version,
      specHash: projection.specHash,
      priority: projection.priority,
      workerId: projection.workerId,
      evidence: projection.evidence,
      approval: projection.approval,
      failure: projection.failure,
      updatedAt,
      sandbox,
    };
    if (legacy !== null) view.legacy = legacyView(legacy);
    return view;
  }

  private listTasks(params: unknown): TaskView[] {
    const record = readRecord(params, "params");
    const project = readStringField(record, "project", "params", true);
    const entries = this.options.store
      .listProjectionEntries()
      .filter((entry) => !isIntegrationSubjectNodeId(entry.projection.nodeId));
    const legacy = new Map<string, LegacyNodeRow>();
    const projects =
      project === undefined
        ? new Set(entries.map((entry) => entry.projection.project))
        : new Set([project]);
    for (const name of projects) {
      for (const row of this.options.store.listLegacyNodes(name)) {
        legacy.set(row.task_id, row);
      }
    }
    const sandbox = new Map<string, SandboxMode>();
    for (const stored of this.options.store.readStoredEvents({ types: ["sandbox.assessed"] })) {
      if (stored.event.type === "sandbox.assessed") {
        sandbox.set(stored.event.taskId, stored.event.payload.mode);
      }
    }
    return entries
      .filter((entry) => project === undefined || entry.projection.project === project)
      .map((entry) =>
        this.taskView(
          entry.projection,
          entry.updatedAt,
          legacy.get(entry.projection.taskId) ?? null,
          sandbox.get(entry.projection.taskId) ?? null,
        ),
      );
  }

  private getTask(params: unknown): TaskView {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    if (taskId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.taskId is required");
    }
    const entry = this.options.store.getProjectionEntry(taskId);
    if (entry === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown task "${taskId}"`, { taskId });
    }
    const legacy = this.options.store
      .listLegacyNodes(entry.projection.project)
      .find((row) => row.task_id === taskId) ?? null;
    let sandbox: SandboxMode | null = null;
    for (const stored of this.options.store.readStoredEvents({
      taskId,
      types: ["sandbox.assessed"],
    })) {
      if (stored.event.type === "sandbox.assessed") sandbox = stored.event.payload.mode;
    }
    return this.taskView(entry.projection, entry.updatedAt, legacy, sandbox);
  }

  private submitTask(params: unknown): unknown {
    const record = readRecord(params, "params");
    const actor = readActor(record, "params", { kind: "human", id: "daemon" });
    const planId = readStringField(record, "planId", "params", true);
    const nodeIdParam = readStringField(record, "nodeId", "params", true);
    const projectParam = readStringField(record, "project", "params", true);

    let plan: RegisteredPlan | null = null;
    if (planId !== undefined) {
      plan = [...this.plans.values()].find((candidate) => candidate.planId === planId) ?? null;
      if (plan === null) {
        const stored = this.scheduler
          .listPlans()
          .find((candidate) => candidate.planId === planId);
        plan = stored === undefined ? null : this.registeredView(stored);
      }
      if (plan === null) {
        throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown plan "${planId}"`, { planId });
      }
    } else if (projectParam !== undefined) {
      plan = this.plans.get(projectParam) ?? null;
      if (plan === null) {
        const stored = this.scheduler.getPlan(projectParam);
        plan = stored === null ? null : this.registeredView(stored);
      }
    }

    const node =
      plan === null || nodeIdParam === undefined
        ? null
        : plan.nodes.find((candidate) => candidate.id === nodeIdParam) ?? null;
    if (nodeIdParam !== undefined && plan !== null && node === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown node "${nodeIdParam}"`, {
        project: plan.project,
      });
    }

    if (plan !== null && projectParam !== undefined && projectParam !== plan.project) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        `params.project "${projectParam}" does not match registered plan "${plan.project}"`,
      );
    }
    const project = projectParam ?? plan?.project;
    const nodeId = nodeIdParam ?? node?.id;
    if (project === undefined || nodeId === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "task.submit needs a registered planId or project + nodeId",
      );
    }
    const taskId = taskIdFor(project, nodeId);
    const specHash =
      readStringField(record, "specHash", "params", true) ??
      (node === null ? undefined : nodeSpecHash(node));
    if (specHash === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "task.submit needs specHash when the plan is not registered in this daemon",
      );
    }
    const priority = readIntField(record, "priority", "params", 0);

    const submitKey = this.idempotencyKey(record, `submit:${taskId}`);
    const existing = this.options.store.getProjection(taskId);
    if (existing === null) {
      const queued = this.options.store.countTasksInStates(["proposed", "queued"]);
      if (queued >= this.scheduler.config.maxQueue) {
        throw new RpcFailure(
          RPC_ERROR_CODES.unavailable,
          `queue is full: ${queued} tasks waiting, cap ${this.scheduler.config.maxQueue}`,
          { code: "queue_full", queued, maxQueue: this.scheduler.config.maxQueue },
        );
      }
    }
    if (existing !== null) {
      if (existing.state === "proposed") {
        this.options.store.appendEvent({
          type: "task.admitted",
          project,
          taskId,
          actor,
          idempotencyKey: `${submitKey}:admitted`,
          payload: {},
        });
      }
      const updated = this.options.store.getProjection(taskId);
      return {
        taskId,
        state: updated?.state ?? existing.state,
        attempt: updated?.attempt ?? existing.attempt,
        duplicate: true,
      };
    }

    this.options.store.appendEvent({
      type: "task.created",
      project,
      taskId,
      actor,
      idempotencyKey: `${submitKey}:created`,
      payload: { nodeId, specHash, priority },
    });
    this.options.store.appendEvent({
      type: "task.admitted",
      project,
      taskId,
      actor,
      idempotencyKey: `${submitKey}:admitted`,
      payload: {},
    });
    const projection = this.options.store.getProjection(taskId);
    return {
      taskId,
      state: projection?.state ?? "queued",
      attempt: projection?.attempt ?? 0,
      duplicate: false,
    };
  }

  private idempotencyKey(record: Record<string, unknown>, fallback: string): string {
    const explicit = readStringField(record, "idempotencyKey", "params", true);
    return explicit ?? fallback;
  }

  private requireProjection(taskId: string): TaskProjection {
    const projection = this.options.store.getProjection(taskId);
    if (projection === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown task "${taskId}"`, { taskId });
    }
    return projection;
  }

  private async cancelTask(params: unknown): Promise<unknown> {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    if (taskId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.taskId is required");
    }
    const actor = readActor(record, "params", { kind: "human", id: "daemon" });
    const reason = readStringField(record, "reason", "params", true) ?? "canceled by client";
    const projection = this.requireProjection(taskId);
    if (projection.state === "canceled") {
      return { taskId, state: projection.state, duplicate: true };
    }
    if (!isTerminalState(projection.state) && !canTransition(projection.state, "canceled")) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidState,
        `task ${taskId} is ${projection.state} and cannot be canceled`,
        { state: projection.state },
      );
    }
    if (isTerminalState(projection.state)) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidState,
        `task ${taskId} is already ${projection.state}`,
        { state: projection.state },
      );
    }
    this.store.appendEvent({
      type: "task.canceled",
      project: projection.project,
      taskId,
      attempt: projection.attempt,
      leaseEpoch: projection.leaseEpoch,
      actor,
      reason,
      idempotencyKey: this.idempotencyKey(record, `cancel:${taskId}:${projection.attempt}`),
      payload: { reason },
    });
    await this.scheduler.onCanceled(taskId);
    return { taskId, state: this.store.getProjection(taskId)?.state ?? "canceled", duplicate: false };
  }

  private retryTask(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    if (taskId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.taskId is required");
    }
    const actor = readActor(record, "params", { kind: "human", id: "daemon" });
    const reason = readStringField(record, "reason", "params", true) ?? "retry requested";
    const projection = this.requireProjection(taskId);
    const last = this.store.lastEventOf(taskId);
    if (
      projection.state === "queued" &&
      last?.type === "task.reopened" &&
      last.attempt === projection.attempt
    ) {
      return { taskId, state: projection.state, attempt: projection.attempt, duplicate: true };
    }
    if (!isTerminalState(projection.state)) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidState,
        `task ${taskId} is ${projection.state}; only terminal tasks can be retried`,
        { state: projection.state },
      );
    }
    const attempt = projection.attempt + 1;
    this.store.appendEvent({
      type: "task.reopened",
      project: projection.project,
      taskId,
      attempt,
      leaseEpoch: projection.leaseEpoch,
      actor,
      reason,
      idempotencyKey: this.idempotencyKey(record, `retry:${taskId}:${attempt}`),
      payload: { reason },
    });
    return { taskId, state: "queued", attempt, duplicate: false };
  }

  private async verifyTask(params: unknown): Promise<unknown> {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    if (taskId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.taskId is required");
    }
    const worktree = readStringField(record, "worktree", "params");
    if (worktree === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.worktree is required");
    }
    const projection = this.requireProjection(taskId);
    if (projection.state !== "verifying") {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidState,
        `task ${taskId} is ${projection.state}; only verifying tasks can be verified`,
        { state: projection.state },
      );
    }

    const node =
      this.plans
        .get(projection.project)
        ?.nodes.find((candidate) => candidate.id === projection.nodeId) ?? null;
    const gate = node?.gate ?? readGate(record);
    const checks = node === null ? readExplicitChecks(record) : node.checks.map(toCheckSpec);
    const artifacts = node === null ? readStringList(record, "artifacts") : node.artifacts;
    const writeScope = node === null ? readStringList(record, "writeScope") : node.writeScope;
    const verifier = readVerifier(record);
    const expectedArtifacts = readExpectedArtifacts(record);
    const checkTimeoutMs = readOptionalPositiveInt(record, "checkTimeoutMs");
    const evidenceDir =
      readStringField(record, "evidenceDir", "params", true) ??
      this.defaultEvidenceDir(projection);
    const artifactRoot =
      readStringField(record, "artifactRoot", "params", true) ??
      join(dirname(this.options.dbPath), "artifacts");

    const run = await runVerification({
      project: projection.project,
      taskId: projection.taskId,
      attempt: projection.attempt,
      leaseEpoch: projection.leaseEpoch,
      worktree,
      writeScope,
      gate,
      checks,
      artifacts,
      evidenceDir,
      artifactStore: new ArtifactStore(artifactRoot),
      producer:
        projection.workerId === null
          ? null
          : { kind: "agent", id: projection.workerId },
      ...(verifier === undefined ? {} : { verifier }),
      ...(expectedArtifacts === undefined ? {} : { expectedArtifacts }),
      ...(checkTimeoutMs === undefined ? {} : { checkTimeoutMs }),
      now: this.now,
    });
    recordVerification(
      this.store,
      {
        project: projection.project,
        taskId: projection.taskId,
        attempt: projection.attempt,
        leaseEpoch: projection.leaseEpoch,
      },
      run,
      { actor: { kind: "daemon", id: DAEMON_NAME }, reason: "daemon verification" },
    );
    return {
      schema: "herd.v2.verification",
      status: run.status,
      failure: run.failure,
      manifest: run.manifest,
    };
  }

  private defaultEvidenceDir(projection: TaskProjection): string {
    const safe = (value: string): string => value.replace(/[^A-Za-z0-9._-]+/g, "_");
    return join(
      dirname(this.options.dbPath),
      "evidence",
      safe(projection.project),
      safe(projection.nodeId),
      String(projection.attempt),
    );
  }

  private replayEvents(params: unknown): unknown {
    const record = readRecord(params, "params");
    const afterOffset = readIntField(record, "afterOffset", "params", 0);
    if (afterOffset < 0) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.afterOffset must be >= 0");
    }
    const limit = readIntField(record, "limit", "params", 1000);
    if (limit < 0 || limit > 10000) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.limit must be between 0 and 10000");
    }
    const taskId = readStringField(record, "taskId", "params", true);
    const project = readStringField(record, "project", "params", true);
    const events: AnyEvent[] = this.store.readEvents({
      afterOffset,
      limit,
      ...(taskId === undefined ? {} : { taskId }),
      ...(project === undefined ? {} : { project }),
    });
    return { from: afterOffset, count: events.length, events };
  }

  private doctor(): unknown {
    const chain = this.options.store.verifyChain();
    const projection = this.options.store.verifyProjection();
    const stats = this.options.store.stats();
    return {
      ok: chain.ok && projection.length === 0,
      checks: [
        { name: "chain", ok: chain.ok, eventCount: chain.eventCount, diagnosis: chain.diagnosis },
        { name: "projection", ok: projection.length === 0, diagnosis: projection },
      ],
      stats,
    };
  }

  private stats(): unknown {
    const stats = this.options.store.stats();
    const tasks = this.options.store
      .listProjectionEntries()
      .filter((entry) => !isIntegrationSubjectNodeId(entry.projection.nodeId));
    const attempts = tasks.reduce((total, entry) => total + entry.projection.attempt, 0);
    return {
      events: stats.events,
      tasks: tasks.length,
      attempts,
      cost: 0,
      tokens: 0,
      wallMs: Math.max(0, Date.parse(this.now()) - Date.parse(this.options.startedAt)),
      budgetsEnforced: false,
    };
  }

  private planContextFor(taskId: string): {
    projection: TaskProjection;
    node: PlanNode;
    baseDir: string;
  } {
    const projection = this.requireProjection(taskId);
    const plan = this.plans.get(projection.project);
    const node = plan?.nodes.find((candidate) => candidate.id === projection.nodeId) ?? null;
    if (plan === undefined || node === null) {
      throw new RpcFailure(
        RPC_ERROR_CODES.notFound,
        `plan/node for task "${taskId}" is not registered; register the plan before compiling capabilities`,
        { taskId },
      );
    }
    return {
      projection,
      node,
      baseDir: plan.path === null ? process.cwd() : dirname(plan.path),
    };
  }

  private capabilityManifestFor(taskId: string, attempt: number): CapabilityManifest {
    const { projection, node, baseDir } = this.planContextFor(taskId);
    if (projection.attempt !== attempt) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidState,
        `task ${taskId} is on attempt ${projection.attempt}, not ${attempt}`,
        { state: projection.state, attempt: projection.attempt },
      );
    }
    return compileCapabilityManifest({
      subject: node.role,
      taskId,
      attempt,
      baseDir,
      worktree: node.worktree,
      readScope: node.readScope,
      writeScope: node.writeScope,
      sandbox: this.sandbox.mode,
    });
  }

  private subjectOrProjection(
    taskId: string,
  ): { project: string; attempt: number; leaseEpoch: number } | null {
    const item = this.integration.subjectForTaskId(taskId);
    if (item !== null) return { project: item.project, attempt: item.attempt, leaseEpoch: 0 };
    const projection = this.options.store.getProjection(taskId);
    return projection === null
      ? null
      : {
          project: projection.project,
          attempt: projection.attempt,
          leaseEpoch: projection.leaseEpoch,
        };
  }

  /**
   * WP-7 approval events are task events, so an integration subject needs a
   * projection before its first approval row. It is audit-only: the scheduler
   * never sees it and task.list/status hide it.
   */
  private ensureIntegrationSubject(taskId: string): void {
    if (this.options.store.getProjection(taskId) !== null) return;
    const item = this.integration.subjectForTaskId(taskId);
    if (item === null) return;
    this.options.store.appendEvent({
      type: "task.created",
      project: item.project,
      taskId,
      attempt: item.attempt,
      leaseEpoch: 0,
      actor: { kind: "daemon", id: "integration" },
      reason: `integration subject ${item.itemId}`,
      idempotencyKey: `integration:${item.project}:${item.itemId}:subject`,
      payload: { nodeId: `integration:${item.itemId}`, specHash: sha256(taskId), priority: 0 },
    });
  }

  private integrationView(item: IntegrationItem): IntegrationItemView {
    const taskId = integrationApprovalTaskId(item.project, item.itemId);
    const offer = (
      action: "merge" | "push",
      candidateCommit: string,
      expectedTargetSha: string,
    ): IntegrationApprovalOffer => {
      const scope: IntegrationScope = {
        action,
        project: item.project,
        target: item.target,
        itemId: item.itemId,
        baseSha: expectedTargetSha,
        expectedTargetSha,
        candidateSha: item.candidate.sha,
        candidateCommit,
        attempt: item.attempt,
        reason: item.reason,
      };
      return { taskId, action, attempt: item.attempt, scope: integrationApprovalScope(scope) };
    };
    return {
      ...structuredClone(item),
      schema: "herd.v2.integration",
      approval: {
        merge:
          item.integrated === null &&
          item.prepared !== null &&
          item.checkResult?.passed === true &&
          item.status !== "reverted"
            ? offer("merge", item.prepared.candidateCommit, item.prepared.baseSha)
            : null,
        revert:
          item.integrated !== null && item.reverted === null
            ? offer("merge", item.integrated.integratedSha, item.integrated.baseSha)
            : null,
        push:
          item.integrated !== null
            ? offer(
                "push",
                item.reverted?.newTargetSha ?? item.integrated.integratedSha,
                item.reverted?.newTargetSha ?? item.integrated.integratedSha,
              )
            : null,
      },
    };
  }

  private approvalHook(
    item: IntegrationItem,
    token: string,
    identity: string | undefined,
  ): PolicyApprovalHook {
    return new PolicyApprovalHook({
      policy: this.policy,
      taskId: integrationApprovalTaskId(item.project, item.itemId),
      attempt: item.attempt,
      baseDir: this.repoRoot,
      token,
      ...(identity === undefined ? {} : { identity }),
    });
  }

  private async integrationEnqueue(params: unknown): Promise<IntegrationItemView> {
    const record = readRecord(params, "params");
    const project = readStringField(record, "project", "params");
    const target = readStringField(record, "target", "params");
    const raw = record.candidate;
    if (project === undefined || target === undefined || raw === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.project, params.target and params.candidate are required",
      );
    }
    const tasks = readStringArrayField(record, "tasks", "params");
    const itemId = readStringField(record, "itemId", "params", true);
    const base = readStringField(record, "base", "params", true);
    const reason = readStringField(record, "reason", "params", true);
    const checks = record.checks === undefined ? undefined : readExplicitChecks(record);
    const item = await this.integration.enqueue({
      project,
      target,
      candidate: readCandidateParam(raw),
      ...(checks === undefined ? {} : { checks }),
      ...(tasks === undefined ? {} : { tasks }),
      ...(record.attempt === undefined
        ? {}
        : { attempt: readIntField(record, "attempt", "params") }),
      ...(itemId === undefined ? {} : { itemId }),
      ...(base === undefined ? {} : { base }),
      ...(reason === undefined ? {} : { reason }),
    });
    return this.integrationView(item);
  }

  private async integrationPrepare(params: unknown): Promise<IntegrationItemView> {
    const record = readRecord(params, "params");
    const itemId = readStringField(record, "itemId", "params");
    if (itemId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.itemId is required");
    }
    const project = readStringField(record, "project", "params", true);
    const item = await this.integration.integrate(itemId, {
      ...(project === undefined ? {} : { project }),
      prepareOnly: true,
    });
    return this.integrationView(item);
  }

  private async integrationApply(params: unknown): Promise<IntegrationItemView> {
    const record = readRecord(params, "params");
    const itemId = readStringField(record, "itemId", "params");
    const token = readStringField(record, "token", "params");
    if (itemId === undefined || token === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.itemId and params.token are required",
      );
    }
    const project = readStringField(record, "project", "params", true);
    const identity = readStringField(record, "identity", "params", true);
    const item = this.integration.get(itemId, project);
    if (item === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown integration item "${itemId}"`, {
        itemId,
      });
    }
    const taskId = integrationApprovalTaskId(item.project, item.itemId);
    this.ensureIntegrationSubject(taskId);
    const applied = await this.integration.apply(itemId, {
      ...(project === undefined ? {} : { project }),
      approval: this.approvalHook(item, token, identity),
    });
    return this.integrationView(applied);
  }

  private async integrationRevert(params: unknown): Promise<IntegrationItemView> {
    const record = readRecord(params, "params");
    const itemId = readStringField(record, "itemId", "params");
    const token = readStringField(record, "token", "params");
    const reason = readStringField(record, "reason", "params");
    if (itemId === undefined || token === undefined || reason === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.itemId, params.token and params.reason are required",
      );
    }
    const project = readStringField(record, "project", "params", true);
    const identity = readStringField(record, "identity", "params", true);
    const item = this.integration.get(itemId, project);
    if (item === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown integration item "${itemId}"`, {
        itemId,
      });
    }
    this.ensureIntegrationSubject(integrationApprovalTaskId(item.project, item.itemId));
    const reverted = await this.integration.revert(itemId, {
      ...(project === undefined ? {} : { project }),
      reason,
      approval: this.approvalHook(item, token, identity),
    });
    return this.integrationView(reverted);
  }

  private async integrationPush(params: unknown): Promise<IntegrationItemView> {
    const record = readRecord(params, "params");
    const itemId = readStringField(record, "itemId", "params");
    const token = readStringField(record, "token", "params");
    const remote = readStringField(record, "remote", "params");
    if (itemId === undefined || token === undefined || remote === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.itemId, params.token and params.remote are required",
      );
    }
    const project = readStringField(record, "project", "params", true);
    const identity = readStringField(record, "identity", "params", true);
    const reason = readStringField(record, "reason", "params", true);
    const item = this.integration.get(itemId, project);
    if (item === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown integration item "${itemId}"`, {
        itemId,
      });
    }
    this.ensureIntegrationSubject(integrationApprovalTaskId(item.project, item.itemId));
    const pushed = await this.integration.push(itemId, {
      ...(project === undefined ? {} : { project }),
      remote,
      ...(reason === undefined ? {} : { reason }),
      approval: this.approvalHook(item, token, identity),
    });
    return this.integrationView(pushed);
  }

  private async integrationResolve(params: unknown): Promise<IntegrationItemView> {
    const record = readRecord(params, "params");
    const itemId = readStringField(record, "itemId", "params");
    const reason = readStringField(record, "reason", "params");
    const raw = record.candidate;
    if (itemId === undefined || reason === undefined || raw === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.itemId, params.candidate and params.reason are required",
      );
    }
    const project = readStringField(record, "project", "params", true);
    const checks = record.checks === undefined ? undefined : readExplicitChecks(record);
    const item = await this.integration.resolve(itemId, {
      candidate: readCandidateParam(raw),
      reason,
      ...(project === undefined ? {} : { project }),
      ...(checks === undefined ? {} : { checks }),
      ...(record.attempt === undefined
        ? {}
        : { attempt: readIntField(record, "attempt", "params") }),
    });
    return this.integrationView(item);
  }

  private integrationStatus(params: unknown): IntegrationItemView {
    const record = readRecord(params, "params");
    const itemId = readStringField(record, "itemId", "params");
    if (itemId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.itemId is required");
    }
    const project = readStringField(record, "project", "params", true);
    const item = this.integration.get(itemId, project);
    if (item === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown integration item "${itemId}"`, {
        itemId,
      });
    }
    return this.integrationView(item);
  }

  private integrationList(params: unknown): { schema: string; items: IntegrationItemView[] } {
    const record = readRecord(params, "params");
    const project = readStringField(record, "project", "params", true);
    const target = readStringField(record, "target", "params", true);
    const status = readStringField(record, "status", "params", true);
    if (status !== undefined && !isIntegrationItemStatus(status)) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.status must be queued, prepared, blocked, integrated or reverted",
      );
    }
    const items = this.integration
      .list({
        ...(project === undefined ? {} : { project }),
        ...(target === undefined ? {} : { target }),
        ...(status === undefined ? {} : { status }),
      })
      .map((item) => this.integrationView(item));
    return { schema: "herd.v2.integration.list", items };
  }

  private policyManifest(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    if (taskId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.taskId is required");
    }
    const projection = this.requireProjection(taskId);
    const attempt = readIntField(record, "attempt", "params", projection.attempt);
    const manifest = this.capabilityManifestFor(taskId, attempt);
    return {
      schema: "herd.v2.capabilities",
      taskId,
      attempt,
      manifestHash: sha256(canonicalJson(manifest)),
      manifest,
    };
  }

  private policyCheck(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    const capability = readStringField(record, "capability", "params");
    if (taskId === undefined || capability === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.taskId and params.capability are required",
      );
    }
    const projection = this.requireProjection(taskId);
    const attempt = readIntField(record, "attempt", "params", projection.attempt);
    const actor = readActor(record, "params", { kind: "agent", id: "policy-check" });
    const manifest = this.capabilityManifestFor(taskId, attempt);
    const path = readStringField(record, "path", "params", true);
    const secret = readStringField(record, "secret", "params", true);
    const tool = readStringField(record, "tool", "params", true);
    const decision = capabilityDecision(manifest, {
      capability,
      taskId,
      attempt,
      ...(path === undefined ? {} : { path }),
      ...(secret === undefined ? {} : { secret }),
      ...(tool === undefined ? {} : { tool }),
    });
    if (!decision.allowed) {
      this.policy.recordCapability({
        actor,
        manifest,
        capability,
        decision: "denied",
        detail: decision.reason,
        reason: decision.reason,
      });
      if (
        (capability === "repo.read" || capability === "worktree.write") &&
        path !== undefined
      ) {
        this.policy.recordScopeViolation({
          actor,
          taskId,
          attempt,
          path,
          roots:
            capability === "repo.read"
              ? manifest.filesystem.read
              : manifest.filesystem.write,
          capability,
          detail: decision.reason,
        });
      }
    } else if (record.record === true) {
      this.policy.recordCapability({
        actor,
        manifest,
        capability,
        decision: "granted",
        detail: decision.reason,
      });
    }
    return {
      schema: "herd.v2.capability",
      capability,
      decision: decision.decision,
      allowed: decision.allowed,
      requiresApproval: decision.requiresApproval,
      reason: decision.reason,
      manifestHash: sha256(canonicalJson(manifest)),
    };
  }

  private policyGrant(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    if (taskId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.taskId is required");
    }
    const projection = this.requireProjection(taskId);
    const attempt = readIntField(record, "attempt", "params", projection.attempt);
    const actor = readActor(record, "params", { kind: "daemon", id: "policy" });
    const manifest = this.capabilityManifestFor(taskId, attempt);
    this.policy.recordCapability({
      actor,
      manifest,
      capability: "manifest",
      decision: "granted",
      detail: capabilitySummary(manifest),
      scope: manifest.grants,
    });
    return {
      schema: "herd.v2.capabilities",
      taskId,
      attempt,
      manifestHash: sha256(canonicalJson(manifest)),
      manifest,
    };
  }

  private policyAuthorize(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    const capability = readStringField(record, "capability", "params");
    if (taskId === undefined || capability === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.taskId and params.capability are required",
      );
    }
    const projection = this.requireProjection(taskId);
    const attempt = readIntField(record, "attempt", "params", projection.attempt);
    const actor = readActor(record, "params", { kind: "agent", id: "policy-check" });
    const manifest = this.capabilityManifestFor(taskId, attempt);
    const path = readStringField(record, "path", "params", true);
    const secret = readStringField(record, "secret", "params", true);
    const tool = readStringField(record, "tool", "params", true);
    const approvalToken = readStringField(record, "approvalToken", "params", true);
    const identity = readStringField(record, "identity", "params", true);
    const scope = readStringArrayField(record, "scope", "params");
    return this.policy.authorize({
      actor,
      manifest,
      request: {
        capability,
        taskId,
        attempt,
        ...(path === undefined ? {} : { path }),
        ...(secret === undefined ? {} : { secret }),
        ...(tool === undefined ? {} : { tool }),
      },
      ...(approvalToken === undefined ? {} : { approvalToken }),
      ...(identity === undefined ? {} : { identity }),
      ...(scope === undefined ? {} : { scope }),
      record: record.record === true,
    });
  }

  private approvalRequest(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    const action = readStringField(record, "action", "params");
    const identity = readStringField(record, "identity", "params");
    if (taskId === undefined || action === undefined || identity === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.taskId, params.action and params.identity are required",
      );
    }
    this.ensureIntegrationSubject(taskId);
    const subject = this.subjectOrProjection(taskId);
    if (subject === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown task "${taskId}"`, { taskId });
    }
    const attempt = readIntField(record, "attempt", "params", subject.attempt);
    const ttlSeconds = readIntField(record, "ttlSeconds", "params", 0);
    if (ttlSeconds < 0) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.ttlSeconds must be >= 0");
    }
    const actor = readActor(record, "params", { kind: "agent", id: "client" });
    const scope = readStringArrayField(record, "scope", "params");
    const reason = readStringField(record, "reason", "params", true);
    return this.policy.requestApproval({
      actor,
      taskId,
      attempt,
      action,
      identity,
      ...(scope === undefined ? {} : { scope }),
      ...(reason === undefined ? {} : { reason }),
      ...(ttlSeconds === 0 ? {} : { ttlMs: ttlSeconds * 1000 }),
    });
  }

  private approvalDecide(params: unknown): unknown {
    const record = readRecord(params, "params");
    const approvalId = readStringField(record, "approvalId", "params");
    const decision = readStringField(record, "decision", "params");
    if (approvalId === undefined || decision === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.approvalId and params.decision are required",
      );
    }
    if (decision !== "approved" && decision !== "rejected") {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        'params.decision must be "approved" or "rejected"',
      );
    }
    const taskId = readStringField(record, "taskId", "params", true);
    const reason = readStringField(record, "reason", "params", true);
    const actor = readActor(record, "params", { kind: "human", id: "cli" });
    return this.policy.decideApproval({
      actor,
      approvalId,
      decision,
      ...(taskId === undefined ? {} : { taskId }),
      ...(reason === undefined ? {} : { reason }),
    });
  }

  private approvalUse(params: unknown): unknown {
    const record = readRecord(params, "params");
    const token = readStringField(record, "token", "params");
    const taskId = readStringField(record, "taskId", "params");
    const action = readStringField(record, "action", "params");
    const identity = readStringField(record, "identity", "params");
    if (token === undefined || taskId === undefined || action === undefined || identity === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.token, params.taskId, params.action and params.identity are required",
      );
    }
    const subject = this.subjectOrProjection(taskId);
    if (subject === null) {
      throw new RpcFailure(RPC_ERROR_CODES.notFound, `unknown task "${taskId}"`, { taskId });
    }
    const attempt = readIntField(record, "attempt", "params", subject.attempt);
    const scope = readStringArrayField(record, "scope", "params");
    const actor = readActor(record, "params", { kind: "agent", id: "client" });
    return this.policy.useApproval({
      actor,
      token,
      taskId,
      attempt,
      action,
      identity,
      ...(scope === undefined ? {} : { scope }),
    });
  }

  private approvalList(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params", true);
    return this.policy.listApprovals(taskId);
  }

  private approvalExpire(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params", true);
    return this.policy.expireApprovals(taskId);
  }

  private guardCheck(params: unknown): unknown {
    const record = readRecord(params, "params");
    const command = readStringField(record, "command", "params");
    if (command === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.command is required");
    }
    const taskId = readStringField(record, "taskId", "params", true);
    const identity = readStringField(record, "identity", "params", true);
    const approvalToken = readStringField(record, "approvalToken", "params", true);
    const actor = readActor(record, "params", { kind: "agent", id: "guard" });
    const requestedAttempt =
      record.attempt === undefined || record.attempt === null
        ? undefined
        : readIntField(record, "attempt", "params");
    let cwd = readStringField(record, "cwd", "params", true);
    let writableRoots = readStringArrayField(record, "writableRoots", "params");
    let attempt = requestedAttempt;

    if (taskId !== undefined) {
      // A task-scoped guard must derive the worktree and write roots from the
      // registered plan, never from the caller: otherwise an agent could widen
      // its own roots and make every containment check meaningless.
      const { projection, node, baseDir } = this.planContextFor(taskId);
      attempt = requestedAttempt ?? projection.attempt;
      const manifest = this.capabilityManifestFor(taskId, attempt);
      cwd = resolve(baseDir, node.worktree);
      writableRoots = manifest.filesystem.write;
    }
    cwd = cwd ?? process.cwd();
    return this.policy.guardCheck({
      actor,
      command,
      cwd,
      ...(writableRoots === undefined ? {} : { writableRoots }),
      homeDir: process.env.HOME ?? "/root",
      ...(taskId === undefined ? {} : { taskId }),
      ...(attempt === undefined ? {} : { attempt }),
      ...(identity === undefined ? {} : { identity }),
      ...(approvalToken === undefined ? {} : { approvalToken }),
    });
  }

  private secretAccess(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    const name = readStringField(record, "name", "params");
    const identity = readStringField(record, "identity", "params");
    const token = readStringField(record, "token", "params");
    if (taskId === undefined || name === undefined || identity === undefined || token === undefined) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        "params.taskId, params.name, params.identity and params.token are required",
      );
    }
    const projection = this.requireProjection(taskId);
    const attempt = readIntField(record, "attempt", "params", projection.attempt);
    const actor = readActor(record, "params", { kind: "agent", id: "client" });
    const used = this.policy.useApproval({
      actor,
      token,
      taskId,
      attempt,
      action: "secret",
      scope: [name],
      identity,
    });
    this.policy.recordSecretAccess({
      actor,
      taskId,
      attempt,
      name,
      approvalId: used.approvalId,
      detail: `secret "${name}" accessed under approval ${used.approvalId}`,
    });
    return {
      schema: "herd.v2.secret",
      name,
      approvalId: used.approvalId,
      usedAt: used.usedAt,
    };
  }

  private auditQuery(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params", true);
    const project = readStringField(record, "project", "params", true);
    const types = readStringArrayField(record, "types", "params");
    if (types !== undefined) {
      for (const type of types) {
        if (!isAuditEventType(type)) {
          throw new RpcFailure(
            RPC_ERROR_CODES.invalidParams,
            `params.types contains unknown audit type "${type}"`,
          );
        }
      }
    }
    const afterOffset = readIntField(record, "afterOffset", "params", 0);
    const throughOffset = readIntField(record, "throughOffset", "params", 0);
    const limit = readIntField(record, "limit", "params", 1000);
    if (limit < 0 || limit > AUDIT_QUERY_MAX_LIMIT) {
      throw new RpcFailure(
        RPC_ERROR_CODES.invalidParams,
        `params.limit must be between 0 and ${AUDIT_QUERY_MAX_LIMIT}`,
      );
    }
    const events = this.policy.audit({
      ...(taskId === undefined ? {} : { taskId }),
      ...(project === undefined ? {} : { project }),
      ...(types === undefined ? {} : { types }),
      afterOffset,
      ...(throughOffset === 0 ? {} : { throughOffset }),
      limit,
    });
    return {
      schema: "herd.v2.audit",
      count: events.length,
      types: AUDIT_EVENT_TYPES,
      events: events.map((stored) => ({ offset: stored.offset, event: stored.event })),
    };
  }

  private sandboxStatus(params: unknown): unknown {
    readRecord(params, "params");
    return { schema: "herd.v2.sandbox", assessment: this.sandbox };
  }

  private sandboxAssess(params: unknown): unknown {
    const record = readRecord(params, "params");
    const taskId = readStringField(record, "taskId", "params");
    if (taskId === undefined) {
      throw new RpcFailure(RPC_ERROR_CODES.invalidParams, "params.taskId is required");
    }
    const projection = this.requireProjection(taskId);
    const attempt = readIntField(record, "attempt", "params", projection.attempt);
    const actor = readActor(record, "params", { kind: "daemon", id: "sandbox" });
    const result = this.policy.assessSandbox({ actor, taskId, attempt });
    return {
      schema: "herd.v2.sandbox",
      assessment: result.assessment,
      seq: result.seq,
    };
  }
}

