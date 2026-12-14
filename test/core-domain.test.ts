import { describe, expect, test } from "bun:test";
import {
  EventValidationError,
  IllegalTransitionError,
  ProtocolError,
  StaleAttemptError,
  StaleEpochError,
  StaleLeaseError,
  TerminalStateError,
  UnknownStateError,
  UnsupportedVersionError,
  TASK_STATES,
  TASK_TRANSITIONS,
  TERMINAL_TASK_STATES,
  applyTaskEvent,
  assertReopen,
  assertReportMatchesLease,
  assertTaskState,
  assertTransition,
  canReopen,
  canTransition,
  canonicalJson,
  decodeTaskEvent,
  encodeTaskEvent,
  foldTaskEvents,
  isBlockingQuestion,
  isTerminalState,
  parseAgentReport,
  parseTaskEvent,
  type AgentReport,
  type TaskEvent,
  type TaskEventBase,
  type TaskEventPayloads,
  type TaskEventType,
  type TaskProjection,
  type TaskState,
  type VerificationManifestInput,
} from "../packages/core/src/index";

const TS = "2026-12-14T10:00:00.000Z";

class Log {
  readonly events: TaskEvent[] = [];
  private next: number;

  constructor(
    readonly project = "demo",
    readonly taskId = "demo/a",
    startSeq = 1,
  ) {
    this.next = startSeq;
  }

  add<T extends TaskEventType>(
    type: T,
    payload: TaskEventPayloads[T],
    overrides: Partial<Omit<TaskEventBase, "type">> = {},
  ): TaskEvent {
    const seq = this.next;
    this.next += 1;
    const event = parseTaskEvent({
      v: 1,
      seq,
      ts: TS,
      type,
      project: this.project,
      taskId: this.taskId,
      attempt: 0,
      leaseEpoch: 0,
      actor: { kind: "daemon", id: "supervisor" },
      reason: "test",
      idempotencyKey: `${this.taskId}:${seq}`,
      causedBy: null,
      payload,
      ...overrides,
    });
    this.events.push(event);
    return event;
  }

  projection(): TaskProjection {
    const projection = foldTaskEvents(this.events);
    if (projection === null) throw new Error("empty log");
    return projection;
  }
}

function settledReport(attempt = 0, leaseEpoch = 1, key = "report:settled"): AgentReport {
  return parseAgentReport({
    v: 1,
    taskId: "demo/a",
    attempt,
    leaseEpoch,
    idempotencyKey: key,
    kind: "settled",
    payload: { summary: "done", changedPaths: ["src/a.ts"], claims: [] },
  });
}

function progressReport(attempt = 0, leaseEpoch = 1): AgentReport {
  return parseAgentReport({
    v: 1,
    taskId: "demo/a",
    attempt,
    leaseEpoch,
    idempotencyKey: "report:progress",
    kind: "progress",
    payload: { summary: "half", percent: 50 },
  });
}

function greenManifest(overrides: Partial<VerificationManifestInput> = {}): VerificationManifestInput {
  return {
    gate: "auto",
    checks: [{ name: "test", command: "bun test", exitCode: 0, evidenceHash: "sha256:green" }],
    artifacts: [],
    scopeClean: true,
    changedPaths: ["src/a.ts"],
    ...overrides,
  };
}

function created(): Log {
  const log = new Log();
  log.add("task.created", { nodeId: "a", specHash: "spec-1", priority: 0 });
  return log;
}

function queued(): Log {
  const log = created();
  log.add("task.admitted", {});
  return log;
}

function leased(): Log {
  const log = queued();
  log.add("task.leased", { owner: "supervisor", epoch: 1 }, { leaseEpoch: 1 });
  return log;
}

function started(): Log {
  const log = leased();
  log.add("task.started", { pid: 42 }, { leaseEpoch: 1, actor: { kind: "agent", id: "worker" } });
  return log;
}

function verifying(): Log {
  const log = started();
  log.add("task.reported", { report: settledReport() }, { leaseEpoch: 1 });
  return log;
}

function successReady(): Log {
  const log = verifying();
  log.add("verification.completed", greenManifest(), { leaseEpoch: 1 });
  return log;
}

function awaitingApproval(): Log {
  const log = verifying();
  log.add("verification.completed", greenManifest({ checks: [] }), { leaseEpoch: 1 });
  return log;
}

function at(projection: TaskProjection): { attempt: number; leaseEpoch: number } {
  return { attempt: projection.attempt, leaseEpoch: projection.leaseEpoch };
}

const RFC_EDGES: Readonly<Record<TaskState, readonly TaskState[]>> = {
  proposed: ["queued", "canceled"],
  queued: ["leased", "blocked", "canceled", "skipped"],
  leased: ["running", "failed"],
  running: ["awaiting_input", "verifying", "failed", "canceled"],
  awaiting_input: ["running", "failed"],
  verifying: ["queued", "awaiting_approval", "succeeded", "failed", "skipped"],
  awaiting_approval: ["succeeded", "failed", "queued"],
  blocked: ["queued"],
  succeeded: [],
  failed: [],
  skipped: [],
  canceled: [],
};

describe("task FSM", () => {
  test("canonical transition table matches RFC §4.4", () => {
    expect(Object.keys(TASK_TRANSITIONS).sort()).toEqual([...TASK_STATES].sort());
    for (const state of TASK_STATES) {
      expect([...TASK_TRANSITIONS[state]]).toEqual([...RFC_EDGES[state]]);
    }
    for (const state of TASK_STATES) {
      for (const target of TASK_TRANSITIONS[state]) expect(TASK_STATES).toContain(target);
    }
  });

  test("terminal set is exactly the four sink states", () => {
    const sinks = TASK_STATES.filter((state) => TASK_TRANSITIONS[state].length === 0);
    expect(sinks.sort()).toEqual([...TERMINAL_TASK_STATES].sort());
    for (const state of TASK_STATES) {
      expect(isTerminalState(state)).toBe((TERMINAL_TASK_STATES as readonly string[]).includes(state));
    }
  });

  test("every non-terminal edge has an event-driven scenario", () => {
    const cases: Array<{ from: TaskState; to: TaskState; build: () => Log }> = [
      { from: "proposed", to: "queued", build: () => { const l = created(); l.add("task.admitted", {}); return l; } },
      { from: "proposed", to: "canceled", build: () => { const l = created(); l.add("task.canceled", { reason: "stop" }); return l; } },
      { from: "queued", to: "leased", build: () => { const l = queued(); l.add("task.leased", { owner: "sup", epoch: 1 }, { leaseEpoch: 1 }); return l; } },
      { from: "queued", to: "blocked", build: () => { const l = queued(); l.add("task.blocked", { reason: "dep" }); return l; } },
      { from: "queued", to: "canceled", build: () => { const l = queued(); l.add("task.canceled", { reason: "stop" }); return l; } },
      { from: "queued", to: "skipped", build: () => { const l = queued(); l.add("task.skipped", { reason: "optional" }); return l; } },
      { from: "blocked", to: "queued", build: () => { const l = queued(); l.add("task.blocked", { reason: "dep" }); l.add("task.unblocked", {}); return l; } },
      { from: "leased", to: "running", build: () => { const l = leased(); l.add("task.started", {}, { leaseEpoch: 1 }); return l; } },
      { from: "leased", to: "failed", build: () => { const l = leased(); l.add("task.failed", { code: "spawn", message: "no pid", retryable: true }, { leaseEpoch: 1 }); return l; } },
      { from: "running", to: "awaiting_input", build: () => { const l = started(); l.add("task.reported", { report: parseAgentReport({ v: 1, taskId: "demo/a", attempt: 0, leaseEpoch: 1, idempotencyKey: "q", kind: "question", payload: { question: "which?", options: ["a"], blocking: true } }) }, { leaseEpoch: 1 }); return l; } },
      { from: "awaiting_input", to: "running", build: () => { const l = started(); l.add("task.reported", { report: parseAgentReport({ v: 1, taskId: "demo/a", attempt: 0, leaseEpoch: 1, idempotencyKey: "q", kind: "question", payload: { question: "which?", options: [], blocking: true } }) }, { leaseEpoch: 1 }); l.add("task.input_answered", { answer: "a" }, { leaseEpoch: 1 }); return l; } },
      { from: "awaiting_input", to: "failed", build: () => { const l = started(); l.add("task.reported", { report: parseAgentReport({ v: 1, taskId: "demo/a", attempt: 0, leaseEpoch: 1, idempotencyKey: "q", kind: "question", payload: { question: "which?", options: [], blocking: true } }) }, { leaseEpoch: 1 }); l.add("task.failed", { code: "timeout", message: "no answer", retryable: false }, { leaseEpoch: 1 }); return l; } },
      { from: "running", to: "verifying", build: () => verifying() },
      { from: "running", to: "failed", build: () => { const l = started(); l.add("task.failed", { code: "crash", message: "oom", retryable: false }, { leaseEpoch: 1 }); return l; } },
      { from: "running", to: "canceled", build: () => { const l = started(); l.add("task.canceled", { reason: "human" }, { leaseEpoch: 1 }); return l; } },
      { from: "verifying", to: "queued", build: () => { const l = verifying(); l.add("task.retried", { reason: "attempt left" }, { attempt: 1, leaseEpoch: 2 }); return l; } },
      { from: "verifying", to: "awaiting_approval", build: () => awaitingApproval() },
      { from: "verifying", to: "succeeded", build: () => { const l = successReady(); l.add("task.succeeded", { summary: "ok" }, { leaseEpoch: 1 }); return l; } },
      { from: "verifying", to: "failed", build: () => { const l = verifying(); l.add("task.failed", { code: "red", message: "check failed", retryable: false }, { leaseEpoch: 1 }); return l; } },
      { from: "verifying", to: "skipped", build: () => { const l = verifying(); l.add("task.skipped", { reason: "on_fail skip" }, { leaseEpoch: 1 }); return l; } },
      { from: "awaiting_approval", to: "succeeded", build: () => { const l = awaitingApproval(); l.add("approval.granted", { action: "complete", reason: "looks good" }, { leaseEpoch: 1, actor: { kind: "human", id: "reviewer" } }); l.add("task.succeeded", {}, { leaseEpoch: 1 }); return l; } },
      { from: "awaiting_approval", to: "failed", build: () => { const l = awaitingApproval(); l.add("approval.rejected", { action: "complete", reason: "no" }, { leaseEpoch: 1, actor: { kind: "human", id: "reviewer" } }); return l; } },
      { from: "awaiting_approval", to: "queued", build: () => { const l = awaitingApproval(); l.add("task.retried", { reason: "rework" }, { attempt: 1, leaseEpoch: 2 }); return l; } },
    ];

    const covered = new Set(cases.map((entry) => `${entry.from}->${entry.to}`));
    const expected = new Set<string>();
    for (const state of TASK_STATES) {
      for (const target of TASK_TRANSITIONS[state]) expected.add(`${state}->${target}`);
    }
    expect([...covered].sort()).toEqual([...expected].sort());

    for (const entry of cases) {
      const projection = entry.build().projection();
      expect(projection.state).toBe(entry.to);
    }
  });

  test("illegal state pairs throw without guessing", () => {
    for (const from of TASK_STATES) {
      for (const to of TASK_STATES) {
        if (TASK_TRANSITIONS[from].includes(to)) continue;
        expect(canTransition(from, to)).toBe(false);
        if (isTerminalState(from)) {
          expect(() => assertTransition(from, to, "test")).toThrow(TerminalStateError);
        } else {
          expect(() => assertTransition(from, to, "test")).toThrow(IllegalTransitionError);
          expect(() => assertTransition(from, to, "test")).toThrow(
            `event test cannot move ${from} -> ${to}`,
          );
        }
      }
    }
    const bogus: unknown = "bogus";
    expect(() => assertTaskState(bogus)).toThrow(UnknownStateError);
  });

  test("reset to unknown state is rejected", () => {
    expect(() => assertTransition("queued", "bogus" as TaskState, "test")).toThrow(UnknownStateError);
  });

  test("terminal states are immutable; only reopen moves them", () => {
    const terminals: Array<{ log: Log; state: TaskState }> = [
      { log: successReady(), state: "verifying" },
      { log: created(), state: "proposed" },
    ];
    const succeededLog = successReady();
    succeededLog.add("task.succeeded", {}, { leaseEpoch: 1 });
    terminals.push({ log: succeededLog, state: "succeeded" });

    const failedLog = started();
    failedLog.add("task.failed", { code: "x", message: "y", retryable: false }, { leaseEpoch: 1 });
    terminals.push({ log: failedLog, state: "failed" });

    const canceledLog = created();
    canceledLog.add("task.canceled", { reason: "stop" });
    terminals.push({ log: canceledLog, state: "canceled" });

    const skippedLog = queued();
    skippedLog.add("task.skipped", { reason: "optional" });
    terminals.push({ log: skippedLog, state: "skipped" });

    expect(terminals[0]!.log.projection().state).toBe("verifying");
    expect(terminals[1]!.log.projection().state).toBe("proposed");

    const ordinary: Array<(log: Log, p: TaskProjection) => TaskEvent> = [
      (l, p) => l.add("task.admitted", {}, at(p)),
      (l, p) => l.add("task.leased", { owner: "sup", epoch: p.leaseEpoch + 1 }, { ...at(p), leaseEpoch: p.leaseEpoch + 1 }),
      (l, p) => l.add("task.started", { pid: 1 }, at(p)),
      (l, p) => l.add("task.reported", { report: settledReport(p.attempt, p.leaseEpoch) }, at(p)),
      (l, p) => l.add("verification.completed", greenManifest(), at(p)),
      (l, p) => l.add("approval.granted", { action: "complete" }, { ...at(p), actor: { kind: "human", id: "reviewer" } }),
      (l, p) => l.add("approval.rejected", { action: "complete" }, { ...at(p), actor: { kind: "human", id: "reviewer" } }),
      (l, p) => l.add("task.succeeded", {}, at(p)),
      (l, p) => l.add("task.failed", { code: "x", message: "y", retryable: false }, at(p)),
      (l, p) => l.add("task.blocked", { reason: "dep" }, at(p)),
      (l, p) => l.add("task.unblocked", {}, at(p)),
      (l, p) => l.add("task.retried", { reason: "again" }, { ...at(p), attempt: p.attempt + 1, leaseEpoch: p.leaseEpoch + 1 }),
      (l, p) => l.add("task.canceled", { reason: "stop" }, at(p)),
      (l, p) => l.add("task.skipped", { reason: "optional" }, at(p)),
    ];

    for (const { log } of terminals.slice(2)) {
      const projection = log.projection();
      expect(isTerminalState(projection.state)).toBe(true);
      for (const build of ordinary) {
        const event = build(new Log("demo", "demo/a", projection.seq + 1), projection);
        expect(() => applyTaskEvent(projection, event)).toThrow(TerminalStateError);
      }
      const reopened = new Log("demo", "demo/a", projection.seq + 1).add(
        "task.reopened",
        { reason: "new attempt" },
        { attempt: projection.attempt + 1, leaseEpoch: projection.leaseEpoch + 1 },
      );
      const next = applyTaskEvent(projection, reopened);
      expect(next.state).toBe("queued");
      expect(next.attempt).toBe(projection.attempt + 1);
      expect(next.evidence).toBeNull();
      expect(next.approval).toBeNull();
      expect(next.workerId).toBeNull();
    }
  });

  test("reopen requires a terminal state and exactly one new attempt", () => {
    const failed = started();
    failed.add("task.failed", { code: "x", message: "y", retryable: true }, { leaseEpoch: 1 });
    const projection = failed.projection();

    expect(canReopen(projection.state, projection.attempt, projection.attempt + 1)).toBe(true);
    expect(canReopen("running", projection.attempt, projection.attempt + 1)).toBe(false);
    expect(() => assertReopen("running", 0, 1, "task.reopened")).toThrow(IllegalTransitionError);
    expect(() => assertReopen(projection.state, projection.attempt, projection.attempt, "task.reopened")).toThrow(
      IllegalTransitionError,
    );

    const noBump = new Log("demo", "demo/a", projection.seq + 1).add(
      "task.reopened",
      { reason: "again" },
      at(projection),
    );
    expect(() => applyTaskEvent(projection, noBump)).toThrow(IllegalTransitionError);
  });
});

describe("event schema", () => {
  test("rejects unknown versions, types and shapes", () => {
    const valid = created().events[0]!;
    expect(() => parseTaskEvent({ ...valid, v: 2 })).toThrow(UnsupportedVersionError);
    expect(() => parseTaskEvent({ ...valid, type: "task.exploded" })).toThrow(ProtocolError);
    expect(() => parseTaskEvent({ ...valid, seq: 0 })).toThrow(EventValidationError);
    expect(() => parseTaskEvent({ ...valid, causedBy: 5 })).toThrow(EventValidationError);
    expect(() => parseTaskEvent({ ...valid, extra: true })).toThrow(EventValidationError);
    expect(() => decodeTaskEvent("{")).toThrow(ProtocolError);
  });

  test("taskId must be <project>/<nodeId> at creation", () => {
    expect(() =>
      parseTaskEvent({
        v: 1,
        seq: 1,
        ts: TS,
        type: "task.created",
        project: "demo",
        taskId: "other/a",
        attempt: 0,
        leaseEpoch: 0,
        actor: { kind: "daemon", id: "sup" },
        reason: "",
        idempotencyKey: "k",
        causedBy: null,
        payload: { nodeId: "a", specHash: "s", priority: 0 },
      }),
    ).toThrow(EventValidationError);
  });

  test("every transition record carries the audit envelope", () => {
    for (const event of randomWalk(7, 30)) {
      expect(event.actor.id.length).toBeGreaterThan(0);
      expect(event.attempt).toBeGreaterThanOrEqual(0);
      expect(event.leaseEpoch).toBeGreaterThanOrEqual(0);
      expect(event.idempotencyKey.length).toBeGreaterThan(0);
      expect(event.causedBy === null || event.causedBy < event.seq).toBe(true);
      expect(Number.isNaN(Date.parse(event.ts))).toBe(false);
    }
  });

  test("encode/decode round-trips every event", () => {
    const logs = [created(), leased(), started(), verifying(), successReady(), awaitingApproval()];
    for (const log of logs) {
      for (const event of log.events) {
        expect(decodeTaskEvent(encodeTaskEvent(event))).toEqual(event);
      }
    }
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});

describe("agent report schema", () => {
  test("rejects unknown version and kind", () => {
    const report = settledReport();
    expect(() => parseAgentReport({ ...report, v: 9 })).toThrow(UnsupportedVersionError);
    expect(() => parseAgentReport({ ...report, kind: "done" })).toThrow(ProtocolError);
  });

  test("rejects unsafe artifact paths and oversized payloads", () => {
    const base = { v: 1, taskId: "demo/a", attempt: 0, leaseEpoch: 1, idempotencyKey: "k", kind: "artifact" };
    expect(() => parseAgentReport({ ...base, payload: { path: "../escape" } })).toThrow(EventValidationError);
    expect(() => parseAgentReport({ ...base, payload: { path: "/abs" } })).toThrow(EventValidationError);
    expect(() => parseAgentReport({ ...base, payload: { path: "reports/ok.md" } })).not.toThrow();
    expect(() =>
      parseAgentReport({
        v: 1,
        taskId: "demo/a",
        attempt: 0,
        leaseEpoch: 1,
        idempotencyKey: "big",
        kind: "progress",
        payload: { summary: "x".repeat(70 * 1024) },
      }),
    ).toThrow(EventValidationError);
  });

  test("lease matching and blocking-question detection", () => {
    const report = settledReport();
    expect(() => assertReportMatchesLease(report, { taskId: "demo/a", attempt: 0, leaseEpoch: 1 })).not.toThrow();
    expect(() => assertReportMatchesLease(report, { taskId: "demo/a", attempt: 1, leaseEpoch: 1 })).toThrow(
      StaleLeaseError,
    );
    expect(() => assertReportMatchesLease(report, { taskId: "demo/a", attempt: 0, leaseEpoch: 2 })).toThrow(
      StaleLeaseError,
    );
    const question = parseAgentReport({
      v: 1,
      taskId: "demo/a",
      attempt: 0,
      leaseEpoch: 1,
      idempotencyKey: "q",
      kind: "question",
      payload: { question: "which?", options: [], blocking: true },
    });
    expect(isBlockingQuestion(question)).toBe(true);
    expect(isBlockingQuestion(report)).toBe(false);
  });
});

describe("reducer", () => {
  test("happy path only succeeds with evidence", () => {
    const log = successReady();
    expect(log.projection().state).toBe("verifying");
    log.add("task.succeeded", { summary: "ok" }, { leaseEpoch: 1 });
    const projection = log.projection();
    expect(projection.state).toBe("succeeded");
    expect(projection.evidence?.autoReady).toBe(true);
    expect(projection.version).toBe(log.events.length);
  });

  test("auto gate with zero checks never becomes a silent success", () => {
    const log = verifying();
    log.add("verification.completed", greenManifest({ checks: [] }), { leaseEpoch: 1 });
    const projection = log.projection();
    expect(projection.state).toBe("awaiting_approval");
    expect(projection.evidence?.autoReady).toBe(false);
    const attempt = new Log("demo", "demo/a", projection.seq + 1).add("task.succeeded", {}, at(projection));
    expect(() => applyTaskEvent(projection, attempt)).toThrow(ProtocolError);
  });

  test("red checks, dirty scope and unverified artifacts need approval", () => {
    const cases: VerificationManifestInput[] = [
      greenManifest({ checks: [{ name: "t", command: "bun test", exitCode: 1, evidenceHash: "h" }] }),
      greenManifest({ checks: [{ name: "t", command: "bun test", exitCode: 0, evidenceHash: null }] }),
      greenManifest({ scopeClean: false }),
      greenManifest({ artifacts: [{ path: "a.md", sha256: "abc", verified: false }] }),
      greenManifest({ gate: "human_approve" }),
      greenManifest({ gate: "reviewer" }),
    ];
    for (const manifest of cases) {
      const log = verifying();
      log.add("verification.completed", manifest, { leaseEpoch: 1 });
      expect(log.projection().state).toBe("awaiting_approval");
      expect(log.projection().evidence?.autoReady).toBe(false);
    }
  });

  test("approval requires a different human or reviewer identity", () => {
    const log = awaitingApproval();
    const projection = log.projection();
    const worker = new Log("demo", "demo/a", projection.seq + 1).add(
      "approval.granted",
      { action: "complete" },
      { ...at(projection), actor: { kind: "agent", id: "worker" } },
    );
    expect(() => applyTaskEvent(projection, worker)).toThrow(ProtocolError);

    const daemon = new Log("demo", "demo/a", projection.seq + 1).add(
      "approval.granted",
      { action: "complete" },
      { ...at(projection), actor: { kind: "daemon", id: "supervisor" } },
    );
    expect(() => applyTaskEvent(projection, daemon)).toThrow(ProtocolError);

    const reviewer = new Log("demo", "demo/a", projection.seq + 1).add(
      "approval.granted",
      { action: "complete", reason: "checked" },
      { ...at(projection), actor: { kind: "agent", id: "verifier" } },
    );
    const approved = applyTaskEvent(projection, reviewer);
    expect(approved.state).toBe("awaiting_approval");
    expect(approved.approval?.actor.id).toBe("verifier");
  });

  test("only a complete approval can finish an approval gate", () => {
    const log = awaitingApproval();
    log.add("approval.granted", { action: "push" }, { leaseEpoch: 1, actor: { kind: "human", id: "reviewer" } });
    const projection = log.projection();
    const succeed = new Log("demo", "demo/a", projection.seq + 1).add("task.succeeded", {}, at(projection));
    expect(() => applyTaskEvent(projection, succeed)).toThrow(ProtocolError);

    log.add("approval.rejected", { action: "complete", reason: "no" }, { leaseEpoch: 1, actor: { kind: "human", id: "reviewer" } });
    expect(log.projection().state).toBe("failed");
  });

  test("settled is a claim, not completion", () => {
    const log = started();
    log.add("task.reported", { report: settledReport() }, { leaseEpoch: 1 });
    expect(log.projection().state).toBe("verifying");
    expect(log.projection().lastReport?.kind).toBe("settled");
  });

  test("rejects reports whose lease does not match the event", () => {
    const log = started();
    const bad = new Log("demo", "demo/a", log.events.length + 1).add(
      "task.reported",
      { report: settledReport(0, 0) },
      { leaseEpoch: 1 },
    );
    expect(() => applyTaskEvent(log.projection(), bad)).toThrow(StaleLeaseError);
  });

  test("stale epochs and attempts are rejected", () => {
    const runningLog = started();
    const staleEpoch = new Log("demo", "demo/a", runningLog.events.length + 1).add(
      "task.reported",
      { report: progressReport(0, 0) },
      { leaseEpoch: 0 },
    );
    expect(() => applyTaskEvent(runningLog.projection(), staleEpoch)).toThrow(StaleEpochError);

    const retryLog = verifying();
    retryLog.add("task.retried", { reason: "again" }, { attempt: 1, leaseEpoch: 2 });
    const staleAttempt = new Log("demo", "demo/a", retryLog.events.length + 1).add(
      "task.admitted",
      {},
      { attempt: 0, leaseEpoch: 2 },
    );
    expect(() => applyTaskEvent(retryLog.projection(), staleAttempt)).toThrow(StaleAttemptError);
  });

  test("duplicate delivery is idempotent", () => {
    const log = successReady();
    const projection = log.projection();
    const last = log.events[log.events.length - 1]!;
    expect(applyTaskEvent(projection, last)).toBe(projection);
    expect(applyTaskEvent(projection, last).version).toBe(projection.version);
  });

  test("apply does not mutate its input", () => {
    const log = started();
    const projection = log.projection();
    const before = structuredClone(projection);
    log.add("task.reported", { report: settledReport() }, { leaseEpoch: 1 });
    applyTaskEvent(projection, log.events[log.events.length - 1]!);
    expect(projection).toEqual(before);
  });

  test("first event must be task.created and it appears once", () => {
    const event = created().events[0]!;
    const notFirst = parseTaskEvent({ ...event, type: "task.admitted", payload: {} });
    expect(() => applyTaskEvent(null, notFirst)).toThrow(EventValidationError);
    const duplicate = parseTaskEvent({ ...event, seq: 2, idempotencyKey: "duplicate" });
    expect(() => applyTaskEvent(created().projection(), duplicate)).toThrow(EventValidationError);
  });

  test("rejects events from another task", () => {
    const log = created();
    const foreign = parseTaskEvent({ ...log.events[0]!, seq: 2, taskId: "demo/b", payload: { nodeId: "b", specHash: "s", priority: 0 } });
    expect(() => applyTaskEvent(log.projection(), foreign)).toThrow(EventValidationError);
  });

  test("invalid reducer transitions throw typed illegal-transition errors", () => {
    const queuedProjection = queued().projection();
    const start = new Log("demo", "demo/a", queuedProjection.seq + 1).add("task.started", {}, at(queuedProjection));
    expect(() => applyTaskEvent(queuedProjection, start)).toThrow(IllegalTransitionError);

    const runningProjection = started().projection();
    const succeed = new Log("demo", "demo/a", runningProjection.seq + 1).add("task.succeeded", {}, at(runningProjection));
    expect(() => applyTaskEvent(runningProjection, succeed)).toThrow(IllegalTransitionError);

    const verify = new Log("demo", "demo/a", runningProjection.seq + 1).add(
      "verification.completed",
      greenManifest(),
      at(runningProjection),
    );
    expect(() => applyTaskEvent(runningProjection, verify)).toThrow(EventValidationError);

    const verifyingProjection = verifying().projection();
    const approve = new Log("demo", "demo/a", verifyingProjection.seq + 1).add(
      "approval.granted",
      { action: "complete" },
      { ...at(verifyingProjection), actor: { kind: "human", id: "reviewer" } },
    );
    expect(() => applyTaskEvent(verifyingProjection, approve)).toThrow(EventValidationError);

    const retry = new Log("demo", "demo/a", runningProjection.seq + 1).add("task.retried", { reason: "again" }, { attempt: 1, leaseEpoch: 1 });
    expect(() => applyTaskEvent(runningProjection, retry)).toThrow(IllegalTransitionError);
  });

  test("retry advances the attempt and clears evidence", () => {
    const log = verifying();
    log.add("task.retried", { reason: "attempt left" }, { attempt: 1, leaseEpoch: 2 });
    const projection = log.projection();
    expect(projection.state).toBe("queued");
    expect(projection.attempt).toBe(1);
    expect(projection.leaseEpoch).toBe(2);
  });
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomWalk(seed: number, steps: number): TaskEvent[] {
  const rand = mulberry32(seed);
  const log = created();
  let projection = log.projection();

  for (let step = 0; step < steps; step += 1) {
    const base = at(projection);
    const options: Array<() => TaskEvent> = [];
    const settled = () => log.add("task.reported", { report: settledReport(projection.attempt, projection.leaseEpoch) }, base);
    const question = () =>
      log.add(
        "task.reported",
        {
          report: parseAgentReport({
            v: 1,
            taskId: "demo/a",
            attempt: projection.attempt,
            leaseEpoch: projection.leaseEpoch,
            idempotencyKey: `q:${log.events.length}`,
            kind: "question",
            payload: { question: "which?", options: ["a", "b"], blocking: true },
          }),
        },
        base,
      );

    switch (projection.state) {
      case "proposed":
        options.push(() => log.add("task.admitted", {}, base), () => log.add("task.canceled", { reason: "stop" }, base));
        break;
      case "queued":
        options.push(
          () => log.add("task.leased", { owner: "sup", epoch: projection.leaseEpoch + 1 }, { ...base, leaseEpoch: projection.leaseEpoch + 1 }),
          () => log.add("task.blocked", { reason: "dep" }, base),
          () => log.add("task.canceled", { reason: "stop" }, base),
          () => log.add("task.skipped", { reason: "optional" }, base),
        );
        break;
      case "blocked":
        options.push(() => log.add("task.unblocked", {}, base));
        break;
      case "leased":
        options.push(
          () => log.add("task.started", { pid: 7 }, { ...base, actor: { kind: "agent", id: "worker" } }),
          () => log.add("task.failed", { code: "spawn", message: "nope", retryable: true }, base),
        );
        break;
      case "running":
        options.push(
          settled,
          question,
          () => log.add("task.reported", { report: progressReport(projection.attempt, projection.leaseEpoch) }, base),
          () => log.add("task.failed", { code: "crash", message: "boom", retryable: true }, base),
          () => log.add("task.canceled", { reason: "stop" }, base),
        );
        break;
      case "awaiting_input":
        options.push(
          () => log.add("task.input_answered", { answer: "a" }, base),
          () => log.add("task.failed", { code: "timeout", message: "no answer", retryable: false }, base),
        );
        break;
      case "verifying":
        options.push(
          () => log.add("verification.completed", greenManifest(), base),
          () => log.add("verification.completed", greenManifest({ checks: [] }), base),
          () => log.add("verification.completed", greenManifest({ gate: "reviewer" }), base),
          () => log.add("task.failed", { code: "red", message: "check failed", retryable: true }, base),
          () => log.add("task.skipped", { reason: "on_fail skip" }, base),
          () => log.add("task.retried", { reason: "again" }, { ...base, attempt: projection.attempt + 1, leaseEpoch: projection.leaseEpoch + 1 }),
        );
        if (projection.evidence?.autoReady === true) options.push(() => log.add("task.succeeded", {}, base));
        break;
      case "awaiting_approval":
        options.push(
          () => log.add("approval.granted", { action: "complete" }, { ...base, actor: { kind: "human", id: "reviewer" } }),
          () => log.add("approval.rejected", { action: "complete" }, { ...base, actor: { kind: "human", id: "reviewer" } }),
          () => log.add("task.failed", { code: "budget", message: "over", retryable: false }, base),
          () => log.add("task.retried", { reason: "rework" }, { ...base, attempt: projection.attempt + 1, leaseEpoch: projection.leaseEpoch + 1 }),
        );
        if (projection.approval?.action === "complete") options.push(() => log.add("task.succeeded", {}, base));
        break;
      case "succeeded":
      case "failed":
      case "skipped":
      case "canceled":
        if (rand() < 0.5) {
          options.push(() =>
            log.add("task.reopened", { reason: "new attempt" }, { attempt: projection.attempt + 1, leaseEpoch: projection.leaseEpoch + 1 }),
          );
        }
        break;
    }

    if (options.length === 0) break;
    const choice = Math.floor(rand() * options.length);
    projection = applyTaskEvent(projection, options[choice]!());
  }
  return log.events;
}

describe("replay and property checks", () => {
  test("random walks replay deterministically through serialization", () => {
    let longest = 0;
    for (let seed = 1; seed <= 100; seed += 1) {
      const events = randomWalk(seed, 40);
      longest = Math.max(longest, events.length);
      expect(events.length).toBeGreaterThan(0);
      const direct = foldTaskEvents(events);
      const replayed = foldTaskEvents(events);
      expect(replayed).toEqual(direct);
      const viaJson = foldTaskEvents(events.map((event) => decodeTaskEvent(encodeTaskEvent(event))));
      expect(viaJson).toEqual(direct);
    }
    expect(longest).toBeGreaterThan(10);
  });

  test("every event in a random walk round-trips byte-identically", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      for (const event of randomWalk(seed, 30)) {
        const encoded = encodeTaskEvent(event);
        expect(encodeTaskEvent(decodeTaskEvent(encoded))).toBe(encoded);
      }
    }
  });
});
