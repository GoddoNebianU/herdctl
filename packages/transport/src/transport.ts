/**
 * omp RPC managed-agent transport and supervisor (RFC §4.3, §4.8, §5.2, §7).
 *
 * One instance owns one child process group and one attempt budget. The
 * scheduler consumes {@link AgentTransport}; nothing here parses a tmux pane,
 * and settling produces a `verifying` claim, never a success.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BudgetTracker, validateBudget } from "./budgets";
import { LineSplitter, parseFrame, RpcChunkAssembler } from "./codec";
import { isPidAlive, pidStartTime, signalGroup, sweepGroup } from "./proc";
import { AgentRegistry } from "./registry";
import type {
  AgentStartSpec,
  AgentStateSnapshot,
  AgentTransport,
  AttemptFailure,
  AttemptOutcome,
  AttemptRef,
  BudgetBreach,
  BudgetLimits,
  ManagedAgent,
  ProcessExit,
  PromptResult,
  SupervisionSink,
  TransportEvent,
  UsageSnapshot,
} from "./types";
import {
  EMPTY_USAGE,
  NOOP_SINK,
  TransportError,
  budgetFailureCode,
} from "./types";

export interface OmpRpcTransportOptions {
  ompBin?: string;
  registry?: AgentRegistry;
  /** Idle poll interval for `get_state` when no frame has arrived. */
  heartbeatMs?: number;
  /** No-frame deadline that marks the child wedged and kills the group. */
  heartbeatTimeoutMs?: number;
  statsTimeoutMs?: number;
  commandTimeoutMs?: number;
  /** SIGTERM-to-SIGKILL grace period. */
  killGraceMs?: number;
  /** Time the child gets to exit after stdin EOF on a normal settle. */
  stdinCloseGraceMs?: number;
  abortGraceMs?: number;
  maxLineBytes?: number;
  maxReassembledBytes?: number;
  maxProtocolErrors?: number;
  maxCapturedEvents?: number;
  logCapBytes?: number;
  now?: () => number;
  clock?: () => string;
}

interface ResolvedOptions {
  ompBin: string;
  registry: AgentRegistry | null;
  heartbeatMs: number;
  heartbeatTimeoutMs: number;
  statsTimeoutMs: number;
  commandTimeoutMs: number;
  killGraceMs: number;
  stdinCloseGraceMs: number;
  abortGraceMs: number;
  maxLineBytes: number;
  maxReassembledBytes: number;
  maxProtocolErrors: number;
  maxCapturedEvents: number;
  logCapBytes: number;
  now: () => number;
  clock: () => string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

type Decision =
  | { status: "verifying"; reason: string }
  | { status: "aborted"; reason: string }
  | { status: "failed"; failure: AttemptFailure; budget?: BudgetBreach }
  | { status: "budget_exceeded"; budget: BudgetBreach; failure: AttemptFailure };

type StopMode = "graceful" | "terminate";

function deferred<T>(): Deferred<T> {
  return Promise.withResolvers<T>();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function numberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function intField(record: Record<string, unknown>, key: string): number | null {
  const value = numberField(record, key);
  return value !== null && Number.isSafeInteger(value) ? value : null;
}

function boolField(record: Record<string, unknown>, key: string): boolean | null {
  const value = record[key];
  return typeof value === "boolean" ? value : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function commandId(sequence: number): string {
  return `herd-${sequence}`;
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

async function waitFor<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ ok: true; value: T } | { ok: false }> {
  const settle = deferred<{ ok: true; value: T } | { ok: false }>();
  const timer = setTimeout(() => settle.resolve({ ok: false }), timeoutMs);
  void promise.then(
    (value) => settle.resolve({ ok: true, value }),
    () => settle.resolve({ ok: false }),
  );
  try {
    return await settle.promise;
  } finally {
    clearTimeout(timer);
  }
}

/** Bounded attempt log: raw protocol transcript is evidence, not event payloads. */
class BoundedLog {
  private sink: Bun.FileSink | null = null;
  private capped = false;
  private bytes = 0;

  constructor(
    path: string,
    private readonly capBytes: number,
  ) {
    try {
      this.sink = Bun.file(path).writer();
    } catch {
      this.sink = null;
    }
  }

  write(text: string): void {
    const sink = this.sink;
    if (sink === null || this.capped) return;
    const bytes = Buffer.byteLength(text);
    if (this.bytes + bytes > this.capBytes) {
      this.capped = true;
      try {
        sink.write(`\n[herdctl: log capped at ${this.capBytes} bytes]\n`);
        void sink.end();
      } catch {
        // best effort
      }
      this.sink = null;
      return;
    }
    this.bytes += bytes;
    try {
      sink.write(text);
      const flushed = sink.flush();
      if (flushed instanceof Promise) void flushed.catch(() => {});
    } catch {
      this.sink = null;
    }
  }

  close(): void {
    const sink = this.sink;
    this.sink = null;
    if (sink === null) return;
    try {
      void sink.end();
    } catch {
      // already closed
    }
  }
}

function resolveOptions(options: OmpRpcTransportOptions): ResolvedOptions {
  return {
    ompBin: options.ompBin ?? process.env.HERD_OMP_BIN ?? "omp",
    registry: options.registry ?? null,
    heartbeatMs: Math.max(10, options.heartbeatMs ?? 5000),
    heartbeatTimeoutMs: Math.max(10, options.heartbeatTimeoutMs ?? 30_000),
    statsTimeoutMs: options.statsTimeoutMs ?? 5000,
    commandTimeoutMs: options.commandTimeoutMs ?? 30_000,
    killGraceMs: options.killGraceMs ?? 10_000,
    stdinCloseGraceMs: options.stdinCloseGraceMs ?? 500,
    abortGraceMs: options.abortGraceMs ?? 1000,
    maxLineBytes: options.maxLineBytes ?? 1_100_000,
    maxReassembledBytes: options.maxReassembledBytes ?? 64 * 1024 * 1024,
    maxProtocolErrors: options.maxProtocolErrors ?? 10,
    maxCapturedEvents: options.maxCapturedEvents ?? 1000,
    logCapBytes: options.logCapBytes ?? 10 * 1024 * 1024,
    now: options.now ?? (() => performance.now()),
    clock: options.clock ?? (() => new Date().toISOString()),
  };
}

function buildCommand(spec: AgentStartSpec, options: ResolvedOptions): string[] {
  if (spec.command !== undefined) return [...spec.command];
  const command = [options.ompBin, "--mode", "rpc", "--no-ui"];
  const policy = spec.policy ?? {};
  if (policy.autoApprove === true) command.push("--auto-approve");
  else if (policy.approvalMode !== undefined) command.push(`--approval-mode=${policy.approvalMode}`);
  if (policy.model !== undefined) command.push(`--model=${policy.model}`);
  if (policy.noTools === true) command.push("--no-tools");
  if (policy.extraArgs !== undefined) command.push(...policy.extraArgs);
  const budget = spec.budget ?? {};
  if (budget.maxCostUsd !== undefined) command.push(`--max-cost=${budget.maxCostUsd}`);
  if (budget.maxWallMs !== undefined) {
    command.push(`--max-time=${Math.max(1, Math.ceil(budget.maxWallMs / 1000))}s`);
  }
  return command;
}

function childEnvironment(spec: AgentStartSpec): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (spec.env !== undefined) Object.assign(env, spec.env);
  return env;
}

export class OmpRpcTransport implements AgentTransport {
  readonly kind = "omp-rpc";
  private readonly options: ResolvedOptions;

  constructor(options: OmpRpcTransportOptions = {}) {
    this.options = resolveOptions(options);
  }

  get registry(): AgentRegistry | null {
    return this.options.registry;
  }

  async start(spec: AgentStartSpec): Promise<ManagedAgent> {
    const budget = validateBudget(spec.budget);
    const command = buildCommand(spec, this.options);
    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    try {
      proc = Bun.spawn({
        cmd: command,
        cwd: spec.cwd,
        env: childEnvironment(spec),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
    } catch (error) {
      const message = `failed to spawn ${command[0] ?? "agent"}: ${errorMessage(error)}`;
      try {
        spec.sink.failed({ code: "spawn_failed", message, retryable: false });
      } catch {
        // the task event may not be legal from the current state
      }
      throw new TransportError(message, "spawn_failed");
    }

    const agent = new SupervisedAgent({
      proc,
      command,
      spec,
      budget,
      options: this.options,
    });
    try {
      await agent.begin();
    } catch (error) {
      await agent.stop("start_failed").catch(() => {});
      throw error;
    }
    return agent;
  }
}

interface SupervisedAgentInit {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  command: string[];
  spec: AgentStartSpec;
  budget: BudgetLimits;
  options: ResolvedOptions;
}

class SupervisedAgent implements ManagedAgent {
  readonly ref: AttemptRef;
  readonly pid: number;
  readonly pgid: number;
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly command: string[];
  private readonly sink: SupervisionSink;
  private readonly options: ResolvedOptions;
  private readonly tracker: BudgetTracker;
  private readonly budget: BudgetLimits;
  private readonly startedAtMs: number;
  private readonly stdoutLog: BoundedLog | null;
  private readonly stderrLog: BoundedLog | null;
  private readonly stdin: Bun.FileSink;
  private readonly splitter: LineSplitter;
  private readonly chunks: RpcChunkAssembler;
  private readonly exitDeferred = deferred<ProcessExit>();
  private readonly readyDeferred = deferred<void>();
  private readonly outcomeDeferred = deferred<AttemptOutcome>();
  private readonly pending = new Map<string, Deferred<unknown>>();
  private readonly promptWaiters = new Map<string, Deferred<PromptResult>>();
  private readonly events: TransportEvent[] = [];
  private readonly unknownTypes = new Set<string>();
  private readonly pidStartValue: number | null;
  private readonly startTimeoutMs: number;
  private unregister: (() => void) | null = null;

  private commandSeq = 0;
  private protocolErrors = 0;
  private transportSeq = 0;
  private exitInfo: ProcessExit | null = null;
  private lastFrameMs: number;
  private lastUsage: UsageSnapshot = EMPTY_USAGE;
  private lastAssistantText: string | null = null;
  private promptIssued = false;
  private settleClaimed = false;
  private settleFrameSeen = false;
  private ready = false;
  private abortRequested: string | null = null;
  private terminalRecorded = false;
  private exitRecorded = false;
  private recordError: string | null = null;
  private completion: Promise<AttemptOutcome> | null = null;
  private stopInFlight: Promise<ProcessExit> | null = null;
  private wallTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(init: SupervisedAgentInit) {
    this.proc = init.proc;
    this.command = init.command;
    this.ref = init.spec.ref;
    this.sink = init.spec.sink ?? NOOP_SINK;
    this.options = init.options;
    this.budget = init.budget;
    this.tracker = new BudgetTracker(init.budget);
    this.pid = init.proc.pid;
    this.pgid = init.proc.pid;
    this.pidStartValue = pidStartTime(this.pid);
    this.startedAtMs = this.options.now();
    this.lastFrameMs = this.startedAtMs;
    this.startTimeoutMs = init.spec.startTimeoutMs ?? 10_000;
    this.stdin = init.proc.stdin;
    this.splitter = new LineSplitter(this.options.maxLineBytes);
    this.chunks = new RpcChunkAssembler(this.options.maxReassembledBytes);
    const logsDir = init.spec.logsDir;
    if (logsDir !== undefined) {
      try {
        mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      } catch {
        // logging is best effort
      }
      this.stdoutLog = new BoundedLog(join(logsDir, "agent.stdout.log"), this.options.logCapBytes);
      this.stderrLog = new BoundedLog(join(logsDir, "agent.stderr.log"), this.options.logCapBytes);
    } else {
      this.stdoutLog = null;
      this.stderrLog = null;
    }
  }

  async begin(): Promise<void> {
    this.startPumps();
    try {
      this.sink.started({
        pid: this.pid,
        pgid: this.pgid,
        pidStart: this.pidStartValue,
        command: this.command.join(" "),
      });
    } catch (error) {
      await this.stopProcess("terminate");
      throw new TransportError(
        `event store rejected task.started: ${errorMessage(error)}`,
        "record_failed",
      );
    }
    this.record("spawned", `spawned ${truncate(this.command.join(" "), 200)}`);
    if (this.options.registry !== null) {
      this.unregister = this.options.registry.register({
        pid: this.pid,
        pgid: this.pgid,
        pidStart: this.pidStartValue,
        ref: this.ref,
        stop: (reason) => this.stop(reason),
      });
    }
    if (this.budget.maxWallMs !== undefined) {
      this.wallTimer = setTimeout(() => {
        const breach = this.tracker.checkWall(this.options.now(), this.startedAtMs);
        if (breach !== null) this.triggerBudget(breach);
      }, this.budget.maxWallMs);
    }
    this.heartbeatTimer = setInterval(
      () => this.heartbeatTick(),
      Math.min(this.options.heartbeatMs, this.options.heartbeatTimeoutMs),
    );

    const readyTimeout = this.startTimeoutMs;
    const ready = await waitFor(this.readyDeferred.promise, readyTimeout);
    if (!ready.ok && this.completion === null) {
      const outcome = await this.complete({
        status: "failed",
        failure: {
          code: "protocol_error",
          message: `agent did not complete the RPC handshake within ${readyTimeout}ms`,
          retryable: false,
        },
      });
      throw new TransportError(outcome.reason, "ready_timeout");
    }
    if (!ready.ok) {
      const completion = this.completion;
      if (completion === null) throw new TransportError("agent failed to start", "ready_failed");
      const outcome = await completion;
      throw new TransportError(outcome.reason, "ready_failed");
    }
  }

  async prompt(message: string): Promise<PromptResult> {
    if (this.completion !== null) throw new TransportError("agent attempt already finished", "closed");
    const id = this.nextId();
    const waiter = deferred<PromptResult>();
    this.promptWaiters.set(id, waiter);
    this.promptIssued = true;
    this.record("prompt", `prompt sent (${Buffer.byteLength(message)} bytes)`);
    let ack: Promise<unknown>;
    try {
      ack = this.sendWithId({ type: "prompt", message }, id, this.options.commandTimeoutMs);
    } catch (error) {
      this.promptWaiters.delete(id);
      throw error;
    }
    void ack.catch((error: unknown) => {
      const pending = this.promptWaiters.get(id);
      if (pending !== undefined) {
        this.promptWaiters.delete(id);
        pending.reject(error);
      }
    });
    return waiter.promise;
  }

  async steer(message: string): Promise<void> {
    if (this.completion !== null) throw new TransportError("agent attempt already finished", "closed");
    this.record("steer", `steer sent (${Buffer.byteLength(message)} bytes)`);
    await this.send({ type: "steer", message }, this.options.commandTimeoutMs);
  }

  async abort(reason: string): Promise<void> {
    if (this.completion !== null) return;
    this.abortRequested = reason;
    this.record("abort", `abort requested: ${truncate(reason, 200)}`);
    void this.send({ type: "abort" }, this.options.commandTimeoutMs).catch(() => {
      // The process may already be gone; completion still kills the group.
    });
    const settled = await waitFor(this.outcomeDeferred.promise, this.options.abortGraceMs);
    if (!settled.ok && this.completion === null) {
      await this.complete({ status: "aborted", reason });
    }
  }

  async getState(): Promise<AgentStateSnapshot> {
    const data = await this.send({ type: "get_state" }, this.options.commandTimeoutMs);
    if (!isRecord(data)) throw new TransportError("get_state returned no object", "bad_response");
    const contextUsage = isRecord(data.contextUsage) ? data.contextUsage : null;
    return {
      sessionId: stringField(data, "sessionId"),
      streaming: boolField(data, "isStreaming") ?? false,
      settled: boolField(data, "isSettled") ?? false,
      pendingAsyncWork: boolField(data, "hasPendingAsyncWork") ?? false,
      messageCount: intField(data, "messageCount") ?? 0,
      contextTokens: contextUsage === null ? null : numberField(contextUsage, "tokens"),
    };
  }

  async usage(): Promise<UsageSnapshot> {
    if (!this.ready || this.exitInfo !== null) {
      return { ...this.lastUsage, turns: this.tracker.turns, unknown: true };
    }
    try {
      const data = await this.send({ type: "get_session_stats" }, this.options.statsTimeoutMs);
      if (!isRecord(data)) throw new Error("session stats is not an object");
      const tokens = isRecord(data.tokens) ? data.tokens : null;
      const missingCalls = intField(data, "tokensMissingCalls") ?? 0;
      const rawCost = numberField(data, "cost");
      const rawTokens = tokens === null ? null : numberField(tokens, "total");
      const contextUsage = isRecord(data.contextUsage) ? data.contextUsage : null;
      const unknown = missingCalls > 0 || rawCost === null || rawTokens === null;
      const usage: UsageSnapshot = {
        costUsd: unknown ? null : rawCost,
        tokens: unknown ? null : rawTokens,
        turns: this.tracker.turns,
        contextTokens: contextUsage === null ? null : numberField(contextUsage, "tokens"),
        unknown,
        premiumRequests: numberField(data, "premiumRequests"),
      };
      this.lastUsage = usage;
      return usage;
    } catch {
      return { ...this.lastUsage, turns: this.tracker.turns, unknown: true };
    }
  }

  transportEvents(): readonly TransportEvent[] {
    return [...this.events];
  }

  settle(): Promise<AttemptOutcome> {
    return this.outcomeDeferred.promise;
  }

  outcome(): AttemptOutcome | null {
    if (this.completion === null) return null;
    // The promise resolves with the final value; a synchronous mirror is kept
    // through `settledOutcome` once completion finishes.
    return this.settledOutcome;
  }

  private settledOutcome: AttemptOutcome | null = null;

  async stop(reason: string): Promise<void> {
    if (this.completion !== null) {
      await this.completion;
      return;
    }
    await this.complete({ status: "aborted", reason });
  }

  // --- process and stream pumps -------------------------------------------------

  private startPumps(): void {
    void this.consumeStdout();
    void this.consumeStderr();
    void this.proc.exited.then(
      (code) => {
        const signal = this.proc.signalCode;
        const exit: ProcessExit = {
          code,
          signal: signal === null || signal === undefined ? null : String(signal),
          at: this.options.clock(),
        };
        this.exitInfo = exit;
        this.exitDeferred.resolve(exit);
        this.recordExit(exit);
        this.onProcessExit();
      },
      (error: unknown) => {
        const exit: ProcessExit = {
          code: null,
          signal: null,
          at: this.options.clock(),
        };
        this.exitInfo = exit;
        this.exitDeferred.resolve(exit);
        this.recordExit(exit);
        this.recordError = this.recordError ?? `process wait failed: ${errorMessage(error)}`;
        this.onProcessExit();
      },
    );
  }

  private async consumeStdout(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        this.lastFrameMs = this.options.now();
        const result = this.splitter.push(value);
        for (const line of result.lines) {
          this.stdoutLog?.write(`${line}\n`);
          this.handleLine(line);
        }
        for (let count = 0; count < result.overflows; count += 1) {
          this.protocolError(`frame exceeded ${this.options.maxLineBytes} bytes`);
        }
      }
      const tail = this.splitter.end();
      for (const line of tail.lines) {
        this.stdoutLog?.write(`${line}\n`);
        this.handleLine(line);
      }
      for (let count = 0; count < tail.overflows; count += 1) {
        this.protocolError(`trailing frame exceeded ${this.options.maxLineBytes} bytes`);
      }
    } catch (error) {
      this.protocolError(`stdout read failed: ${errorMessage(error)}`);
    } finally {
      this.stdoutLog?.close();
    }
  }

  private async consumeStderr(): Promise<void> {
    const reader = this.proc.stderr.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value !== undefined) this.stderrLog?.write(new TextDecoder().decode(value));
      }
    } catch {
      // stderr is diagnostic only
    } finally {
      this.stderrLog?.close();
    }
  }

  private handleLine(line: string): void {
    if (line.trim().length === 0) return;
    const parsed = parseFrame(line);
    if (parsed.error !== null) {
      this.protocolError(`invalid JSON frame: ${parsed.error}`);
      return;
    }
    const chunked = this.chunks.push(parsed.frame);
    if (chunked.error !== undefined) {
      this.protocolError(chunked.error);
      return;
    }
    if (chunked.pending === true) return;
    if (chunked.frame === undefined) return;
    this.handleFrame(chunked.frame);
  }

  private handleFrame(value: unknown): void {
    if (!isRecord(value)) {
      this.protocolError("frame is not an object");
      return;
    }
    const type = stringField(value, "type");
    if (type === null) {
      this.protocolError("frame has no string type");
      return;
    }
    switch (type) {
      case "ready": {
        if (this.ready) {
          this.protocolError("duplicate ready frame");
          return;
        }
        const version = intField(value, "protocolVersion");
        if (version !== 1 && version !== 2) {
          this.fatalProtocol(`unsupported RPC protocol version ${String(value.protocolVersion)}`);
          return;
        }
        this.ready = true;
        this.readyDeferred.resolve();
        this.record("ready", `rpc ready (protocol ${version})`);
        return;
      }
      case "response":
        this.handleResponse(value);
        return;
      case "prompt_result":
        this.handlePromptResult(value);
        return;
      case "session_settled":
        this.handleSessionSettled();
        return;
      case "turn_end": {
        const breach = this.tracker.observeTurn();
        this.record("turn", `turn ${this.tracker.turns} ended`);
        if (breach !== null) this.triggerBudget(breach);
        void this.refreshUsage();
        return;
      }
      case "message_end":
        this.rememberAssistantText(value);
        return;
      case "rpc_frame_error": {
        const message = stringField(value, "error") ?? "unspecified frame error";
        this.protocolError(`rpc_frame_error: ${message}`);
        return;
      }
      case "extension_ui_request": {
        this.record("protocol_error", "permission/UI request received; approval routing is not in WP-4");
        void this.complete({
          status: "failed",
          failure: {
            code: "permission_denied",
            message: "agent requested a permission the supervisor cannot grant",
            retryable: false,
          },
        });
        return;
      }
      case "extension_error": {
        const message = stringField(value, "error") ?? "extension error";
        this.protocolError(`extension_error: ${message}`);
        return;
      }
      case "agent_start":
      case "agent_end":
      case "turn_start":
      case "message_start":
      case "message_update":
      case "available_commands_update":
      case "advisor_cost_changed":
      case "config_update":
      case "session_info_update":
      case "queue_update":
      case "subagent_lifecycle":
      case "subagent_progress":
      case "subagent_event":
      case "live_phase":
      case "live_levels":
      case "live_transcript":
      case "live_end":
      case "dictation_state":
      case "dictation_transcript":
      case "dictation_end":
      case "btw_delta":
      case "btw_record":
      case "command_output":
        return;
      default: {
        if (this.unknownTypes.has(type)) return;
        this.unknownTypes.add(type);
        this.record("protocol_error", `unknown frame type "${truncate(type, 80)}"`);
        return;
      }
    }
  }

  private handleResponse(frame: Record<string, unknown>): void {
    const id = stringField(frame, "id");
    const pending = id === null ? undefined : this.pending.get(id);
    if (id === null || pending === undefined) {
      this.protocolError(`response for unknown command id "${String(frame.id)}"`);
      return;
    }
    this.pending.delete(id);
    const timer = this.commandTimers.get(id);
    clearTimeout(timer);
    this.commandTimers.delete(id);
    if (frame.success === true) {
      pending.resolve(frame.data);
      return;
    }
    pending.reject(
      new TransportError(
        typeof frame.error === "string" ? frame.error : "command failed",
        typeof frame.code === "string" ? frame.code : "command_failed",
      ),
    );
  }

  private handlePromptResult(frame: Record<string, unknown>): void {
    const id = stringField(frame, "id");
    const status = stringField(frame, "status");
    if (status !== "completed" && status !== "aborted" && status !== "error") {
      this.fatalProtocol(`prompt_result has invalid status "${String(frame.status)}"`);
      return;
    }
    const rawSettled = frame.sessionSettled;
    if (rawSettled !== undefined && typeof rawSettled !== "boolean") {
      this.fatalProtocol("prompt_result.sessionSettled is not a boolean");
      return;
    }
    const sessionSettled = rawSettled === true;
    const errorRecord = isRecord(frame.error) ? frame.error : null;
    const error =
      errorRecord === null
        ? null
        : {
            message: stringField(errorRecord, "message") ?? "prompt failed",
            retryable: boolField(errorRecord, "retryable") ?? false,
            code: stringField(errorRecord, "code"),
          };
    const result: PromptResult = { id, status, error, sessionSettled };
    const waiter =
      id === null ? this.takeFirstPromptWaiter() : this.takePromptWaiter(id);
    if (waiter !== null) waiter.resolve(result);
    else if (id !== null) this.protocolError(`prompt_result for unknown prompt id "${id}"`);

    if (status === "error") {
      const code = error?.code ?? null;
      if (code === "cost_cap") {
        const limit = this.budget.maxCostUsd ?? 0;
        const breach: BudgetBreach = {
          budget: "cost",
          limit,
          observed: this.lastUsage.costUsd,
          message: error?.message ?? "omp refused the next request at the session cost cap",
        };
        void this.complete({
          status: "budget_exceeded",
          budget: breach,
          failure: {
            code: "budget_cost",
            message: breach.message,
            retryable: false,
          },
        });
        return;
      }
      void this.complete({
        status: "failed",
        failure: {
          code: "agent_error",
          message: error?.message ?? "agent prompt failed",
          retryable: error?.retryable ?? false,
        },
      });
      return;
    }
    if (status === "aborted") {
      void this.complete(
        this.abortRequested === null
          ? {
              status: "failed",
              failure: {
                code: "agent_aborted",
                message: "agent aborted the prompt outside a supervisor abort",
                retryable: false,
              },
            }
          : { status: "aborted", reason: this.abortRequested },
      );
      return;
    }
    if (sessionSettled) {
      this.markSessionSettled();
      void this.complete(this.settleDecision());
    }
  }

  private handleSessionSettled(): void {
    if (this.settleFrameSeen) {
      this.protocolError("duplicate session_settled frame");
      return;
    }
    this.settleFrameSeen = true;
    this.markSessionSettled();
    if (!this.promptIssued) return;
    void this.complete(this.settleDecision());
  }

  /**
   * `prompt_result.sessionSettled` and the later `session_settled` frame
   * describe the same quiet session; only a second explicit frame is a
   * duplicate, not the expected frame after the result.
   */
  private markSessionSettled(): void {
    if (this.settleClaimed) return;
    this.settleClaimed = true;
    this.record("settle", "session_settled: agent stopped");
  }

  private settleDecision(): Decision {
    if (this.abortRequested !== null) return { status: "aborted", reason: this.abortRequested };
    return {
      status: "verifying",
      reason:
        this.lastAssistantText === null
          ? "agent stopped; no textual summary was captured"
          : truncate(this.lastAssistantText, 500),
    };
  }

  private rememberAssistantText(frame: Record<string, unknown>): void {
    const message = isRecord(frame.message) ? frame.message : null;
    if (message === null || message.role !== "assistant") return;
    const content = message.content;
    if (!Array.isArray(content)) return;
    const texts: string[] = [];
    for (const block of content) {
      if (!isRecord(block) || block.type !== "text") continue;
      const text = block.text;
      if (typeof text === "string") texts.push(text);
    }
    if (texts.length > 0) this.lastAssistantText = texts.join("\n");
  }

  private onProcessExit(): void {
    if (this.completion !== null) return;
    if (this.abortRequested !== null) {
      void this.complete({ status: "aborted", reason: this.abortRequested });
      return;
    }
    const exit = this.exitInfo;
    const code = exit?.code ?? null;
    const signal = exit?.signal ?? null;
    if (!this.ready) {
      void this.complete({
        status: "failed",
        failure: {
          code: "spawn_failed",
          message: `agent exited before the RPC handshake (code=${String(code)} signal=${String(signal)})`,
          retryable: false,
        },
      });
      return;
    }
    if (code === 3 && this.budget.maxCostUsd !== undefined) {
      const breach: BudgetBreach = {
        budget: "cost",
        limit: this.budget.maxCostUsd,
        observed: this.lastUsage.costUsd,
        message: "omp exited with code 3 at the session cost cap",
      };
      void this.complete({
        status: "budget_exceeded",
        budget: breach,
        failure: { code: "budget_cost", message: breach.message, retryable: false },
      });
      return;
    }
    if (this.promptIssued && code === 0 && signal === null) {
      void this.complete({
        status: "verifying",
        reason: "agent exited without session_settled; only partial evidence exists",
      });
      return;
    }
    void this.complete({
      status: "failed",
      failure: {
        code: "agent_exit",
        message: `agent exited before settling (code=${String(code)} signal=${String(signal)})`,
        retryable: false,
      },
    });
  }

  private heartbeatTick(): void {
    if (this.completion !== null) return;
    const now = this.options.now();
    if (!isPidAlive(this.pid) && this.exitInfo === null) {
      // The exit watcher will fire; give it one tick before declaring a hang.
      return;
    }
    const silence = now - this.lastFrameMs;
    if (silence >= this.options.heartbeatTimeoutMs) {
      this.record("heartbeat", `no frame for ${formatDuration(silence)}; child considered wedged`);
      void this.complete({
        status: "failed",
        failure: {
          code: "agent_hung",
          message: `agent produced no frame for ${formatDuration(silence)}`,
          retryable: true,
        },
      });
      return;
    }
    if (silence >= this.options.heartbeatMs) {
      void this.send({ type: "get_state" }, this.options.statsTimeoutMs).catch(() => {});
    }
  }

  private async refreshUsage(): Promise<void> {
    const usage = await this.usage();
    if (this.completion !== null) return;
    const breach = this.tracker.checkUsage(usage);
    if (breach !== null) this.triggerBudget(breach);
  }

  private triggerBudget(breach: BudgetBreach): void {
    if (this.completion !== null) return;
    const failure: AttemptFailure = {
      code: budgetFailureCode(breach.budget),
      message: breach.message,
      retryable: false,
    };
    void this.complete({ status: "budget_exceeded", budget: breach, failure });
  }

  private protocolError(summary: string): void {
    this.protocolErrors += 1;
    this.record("protocol_error", summary);
    if (this.protocolErrors > this.options.maxProtocolErrors && this.completion === null) {
      void this.complete({
        status: "failed",
        failure: {
          code: "protocol_error",
          message: `too many protocol errors (${this.protocolErrors}); last: ${summary}`,
          retryable: false,
        },
      });
    }
  }

  private fatalProtocol(summary: string): void {
    this.record("protocol_error", summary);
    if (this.completion !== null) return;
    void this.complete({
      status: "failed",
      failure: { code: "protocol_error", message: summary, retryable: false },
    });
  }

  // --- commands ----------------------------------------------------------------

  private nextId(): string {
    this.commandSeq += 1;
    return commandId(this.commandSeq);
  }

  private readonly commandTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private send(command: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return this.sendWithId(command, this.nextId(), timeoutMs);
  }

  private sendWithId(
    command: Record<string, unknown>,
    id: string,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.exitInfo !== null || !this.ready) {
      return Promise.reject(new TransportError("agent is not accepting commands", "closed"));
    }
    const settle = deferred<unknown>();
    this.pending.set(id, settle);
    const timer = setTimeout(() => {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      this.commandTimers.delete(id);
      pending.reject(new TransportError(`command "${String(command.type)}" timed out`, "command_timeout"));
    }, timeoutMs);
    this.commandTimers.set(id, timer);
    try {
      this.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
      const flushed = this.stdin.flush();
      if (flushed instanceof Promise) void flushed.catch(() => {});
    } catch (error) {
      clearTimeout(timer);
      this.pending.delete(id);
      this.commandTimers.delete(id);
      settle.reject(new TransportError(`failed to write command: ${errorMessage(error)}`, "write_failed"));
    }
    return settle.promise;
  }

  private takePromptWaiter(id: string): Deferred<PromptResult> | null {
    const waiter = this.promptWaiters.get(id);
    if (waiter === undefined) return null;
    this.promptWaiters.delete(id);
    return waiter;
  }

  private takeFirstPromptWaiter(): Deferred<PromptResult> | null {
    const first = this.promptWaiters.entries().next();
    if (first.done === true) return null;
    const [id, waiter] = first.value;
    this.promptWaiters.delete(id);
    return waiter;
  }

  /** Resolves a pending prompt with an explicit error instead of hanging. */
  private rejectPromptWaiters(message: string): void {
    const error = new TransportError(message, "closed");
    for (const waiter of this.promptWaiters.values()) waiter.reject(error);
    this.promptWaiters.clear();
  }

  private rejectPendingCommands(message: string): void {
    const error = new TransportError(message, "closed");
    for (const [id, pending] of this.pending) {
      clearTimeout(this.commandTimers.get(id));
      this.commandTimers.delete(id);
      pending.reject(error);
    }
    this.pending.clear();
  }

  // --- completion ---------------------------------------------------------------

  private complete(decision: Decision): Promise<AttemptOutcome> {
    if (this.completion !== null) return this.completion;
    this.completion = this.runCompletion(decision);
    return this.completion;
  }

  private async runCompletion(input: Decision): Promise<AttemptOutcome> {
    this.clearTimers();
    let decision = input;
    let usage: UsageSnapshot = { ...this.lastUsage, turns: this.tracker.turns };

    if (decision.status === "verifying") {
      usage = await this.usage();
      this.lastUsage = usage;
      const unknown = this.tracker.settleUnknownBreach(usage);
      if (unknown !== null) {
        decision = {
          status: "budget_exceeded",
          budget: unknown,
          failure: {
            code: "budget_usage_unknown",
            message: unknown.message,
            retryable: false,
          },
        };
      } else {
        const over = this.tracker.checkUsage(usage);
        if (over !== null) {
          decision = {
            status: "budget_exceeded",
            budget: over,
            failure: {
              code: budgetFailureCode(over.budget),
              message: over.message,
              retryable: false,
            },
          };
        }
      }
    }

    this.recordUsage(usage);
    if (decision.status === "budget_exceeded") {
      const observed = decision.budget.observed;
      this.record(
        "budget",
        decision.budget.message,
        observed === null
          ? {}
          : decision.budget.budget === "cost"
            ? { costUsd: observed }
            : decision.budget.budget === "tokens"
              ? { tokens: Math.round(observed) }
              : decision.budget.budget === "turns"
                ? { turns: Math.round(observed) }
                : {},
      );
    }

    const exit = await this.stopProcess(decision.status === "verifying" ? "graceful" : "terminate");
    this.recordExit(exit);
    const failure: AttemptFailure | null =
      decision.status === "verifying"
        ? null
        : decision.status === "aborted"
          ? {
              code: "agent_aborted",
              message: `aborted: ${decision.reason}`,
              retryable: false,
            }
          : decision.failure;
    try {
      if (decision.status === "verifying") {
        this.sink.settled({ summary: decision.reason, usage });
      } else if (failure !== null) {
        this.sink.failed(failure);
      }
    } catch (error) {
      this.recordError = this.recordError ?? `event store rejected the terminal event: ${errorMessage(error)}`;
    }
    this.terminalRecorded = true;
    this.rejectPromptWaiters("agent stopped before producing a prompt result");
    this.rejectPendingCommands("agent stopped before answering the command");
    this.unregister?.();
    this.unregister = null;
    if (this.options.registry !== null) this.options.registry.unregister(this.pid);

    const outcome: AttemptOutcome = {
      ref: this.ref,
      status:
        decision.status === "verifying"
          ? "verifying"
          : decision.status === "budget_exceeded"
            ? "budget_exceeded"
            : decision.status === "aborted"
              ? "aborted"
              : "failed",
      claim: decision.status === "verifying" ? "verifying" : null,
      failure,
      budget: decision.status === "budget_exceeded" ? decision.budget : null,
      usage,
      exit,
      pid: this.pid,
      pgid: this.pgid,
      durationMs: Math.max(0, this.options.now() - this.startedAtMs),
      retryable: failure?.retryable ?? false,
      reason:
        decision.status === "verifying"
          ? decision.reason
          : (failure?.message ?? "attempt terminated without a failure message"),
      recordError: this.recordError,
    };
    this.settledOutcome = outcome;
    this.outcomeDeferred.resolve(outcome);
    return outcome;
  }

  private recordUsage(usage: UsageSnapshot): void {
    const parts = [
      usage.costUsd === null ? "cost=unknown" : `cost=$${usage.costUsd.toFixed(6)}`,
      usage.tokens === null ? "tokens=unknown" : `tokens=${usage.tokens}`,
      `turns=${usage.turns}`,
    ];
    this.record("state", `usage at termination: ${parts.join(" ")}`, {
      ...(usage.costUsd === null ? {} : { costUsd: usage.costUsd }),
      ...(usage.tokens === null ? {} : { tokens: usage.tokens }),
      turns: usage.turns,
    });
  }

  private recordExit(exit: ProcessExit): void {
    if (this.exitRecorded) return;
    this.exitRecorded = true;
    const parts = [
      `agent exited (code=${exit.code === null ? "null" : String(exit.code)}`,
      `signal=${exit.signal === null ? "null" : exit.signal})`,
    ];
    this.record(
      "exit",
      parts.join(" "),
      {
        ...(exit.code === null ? {} : { exitCode: exit.code }),
        ...(exit.signal === null ? {} : { signal: exit.signal }),
      },
    );
  }

  private async stopProcess(mode: StopMode): Promise<ProcessExit> {
    if (this.exitInfo !== null) return this.exitInfo;
    if (this.stopInFlight !== null) return this.stopInFlight;
    this.stopInFlight = this.runStop(mode);
    return this.stopInFlight;
  }

  private async runStop(mode: StopMode): Promise<ProcessExit> {
    this.closeStdin();
    if (mode === "graceful") {
      const exited = await waitFor(this.exitDeferred.promise, this.options.stdinCloseGraceMs);
      if (exited.ok) return exited.value;
    }
    if (this.exitInfo === null) {
      signalGroup(this.pgid, "SIGTERM");
      const exited = await waitFor(this.exitDeferred.promise, this.options.killGraceMs);
      if (exited.ok) return exited.value;
    }
    if (this.exitInfo === null) {
      signalGroup(this.pgid, "SIGKILL");
      const exited = await waitFor(this.exitDeferred.promise, 2000);
      if (exited.ok) return exited.value;
    }
    // Sweep members that outlived the leader, bounded by the spawn start time.
    sweepGroup(this.pgid, Math.max(0, Math.floor(this.pidStartValue ?? 0)));
    await Bun.sleep(20);
    sweepGroup(this.pgid, Math.max(0, Math.floor(this.pidStartValue ?? 0)));
    const exited = await waitFor(this.exitDeferred.promise, 1000);
    if (exited.ok) return exited.value;
    return {
      code: this.proc.exitCode,
      signal: this.proc.signalCode === null ? "unreaped" : String(this.proc.signalCode),
      at: this.options.clock(),
    };
  }

  private closeStdin(): void {
    try {
      void this.stdin.end();
    } catch {
      // already closed
    }
  }

  private clearTimers(): void {
    if (this.wallTimer !== null) {
      clearTimeout(this.wallTimer);
      this.wallTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private record(
    kind: TransportEvent["kind"],
    summary: string,
    extra: Partial<Pick<TransportEvent, "exitCode" | "signal" | "costUsd" | "tokens" | "turns">> = {},
  ): void {
    if (this.terminalRecorded) return;
    this.transportSeq += 1;
    const event: TransportEvent = {
      kind,
      ref: this.ref,
      at: this.options.clock(),
      summary: truncate(summary, 500),
      pid: this.pid,
      ...extra,
    };
    this.events.push(event);
    if (this.events.length > this.options.maxCapturedEvents) this.events.shift();
    try {
      this.sink.transport(event);
    } catch (error) {
      this.recordError = this.recordError ?? `event store rejected a transport event: ${errorMessage(error)}`;
    }
  }
}

/** Convenience for tests and one-shot command paths. */
export async function superviseOnce(
  transport: AgentTransport,
  spec: AgentStartSpec,
  message: string,
): Promise<AttemptOutcome> {
  const agent = await transport.start(spec);
  await agent.prompt(message);
  return agent.settle();
}
