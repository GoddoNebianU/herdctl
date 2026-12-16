import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { AnyEvent, EventActor } from "../packages/core/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";
import {
  OmpRpcTransport,
  type AttemptOutcome,
  type AttemptRef,
  type ManagedAgent,
  type SupervisionSink,
} from "../packages/transport/src/index";
import { cleanupDirs, fakeSpec, tempDir } from "./transport-helpers";

const ACTOR: EventActor = { kind: "daemon", id: "test" };
const agentActors: ManagedAgent[] = [];
const stores: EventStore[] = [];

afterEach(async () => {
  await Promise.allSettled(agentActors.splice(0).map((agent) => agent.stop("cleanup")));
  for (const store of stores.splice(0)) store.close();
  cleanupDirs();
});

function makeStore(): EventStore {
  const store = openStore(join(tempDir(), "events.db"));
  stores.push(store);
  return store;
}

function refFor(attempt = 1, leaseEpoch = 1): AttemptRef {
  return { project: "events", taskId: "events/node", attempt, leaseEpoch };
}

function createTask(store: EventStore, ref: AttemptRef): void {
  const nodeId = ref.taskId.split("/")[1] ?? "node";
  store.appendEvent({
    type: "task.created",
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: 0,
    actor: ACTOR,
    idempotencyKey: `test:${ref.taskId}:created`,
    payload: { nodeId, specHash: "spec-1", priority: 0 },
  });
  store.appendEvent({
    type: "task.admitted",
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: 0,
    actor: ACTOR,
    idempotencyKey: `test:${ref.taskId}:admitted`,
    payload: {},
  });
  store.appendEvent({
    type: "task.leased",
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: ref.leaseEpoch,
    actor: ACTOR,
    idempotencyKey: `test:${ref.taskId}:leased`,
    payload: { owner: "test", epoch: ref.leaseEpoch },
  });
}

function storeSink(store: EventStore, ref: AttemptRef): SupervisionSink {
  const base = {
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: ref.leaseEpoch,
    actor: { kind: "agent" as const, id: "omp-test" },
  };
  let transportSeq = 0;
  return {
    started(evidence) {
      store.appendEvent({
        ...base,
        type: "task.started",
        reason: "supervisor spawned the managed agent",
        idempotencyKey: `sink:${ref.taskId}:${ref.attempt}:started`,
        payload: {
          pid: evidence.pid,
          pgid: evidence.pgid,
          ...(evidence.pidStart === null ? {} : { pidStart: evidence.pidStart }),
        },
      });
    },
    transport(event) {
      transportSeq += 1;
      store.appendEvent({
        ...base,
        type: "agent.transport",
        reason: event.summary,
        idempotencyKey: `sink:${ref.taskId}:${ref.attempt}:transport:${transportSeq}`,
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
    settled(evidence) {
      store.appendEvent({
        ...base,
        type: "task.settled",
        reason: "managed agent settled; verification is still required",
        idempotencyKey: `sink:${ref.taskId}:${ref.attempt}:settled`,
        payload: { summary: evidence.summary },
      });
    },
    failed(failure) {
      store.appendEvent({
        ...base,
        type: "task.failed",
        reason: failure.message,
        idempotencyKey: `sink:${ref.taskId}:${ref.attempt}:failed`,
        payload: {
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
        },
      });
    },
  };
}

async function runAgent(
  store: EventStore,
  ref: AttemptRef,
  scenario: string,
  options: {
    budget?: { maxWallMs?: number; maxCostUsd?: number; maxTokens?: number; maxTurns?: number };
    env?: Record<string, string>;
    transport?: ConstructorParameters<typeof OmpRpcTransport>[0];
  } = {},
): Promise<AttemptOutcome> {
  const spec = fakeSpec(tempDir(), {
    scenario,
    ref,
    budget: options.budget,
    env: options.env,
  });
  spec.sink = storeSink(store, ref);
  const transport = new OmpRpcTransport({
    stdinCloseGraceMs: 150,
    killGraceMs: 300,
    ...options.transport,
  });
  const agent = await transport.start(spec);
  agentActors.push(agent);
  const prompt = agent.prompt("work");
  prompt.catch(() => {});
  return agent.settle();
}

function types(events: readonly AnyEvent[]): string[] {
  return events.map((event) => event.type);
}

describe("transport events in the store", () => {
  test("native settle records started, transport evidence and a verifying claim", async () => {
    const store = makeStore();
    const ref = refFor();
    createTask(store, ref);
    const outcome = await runAgent(store, ref, "normal");
    expect(outcome.status).toBe("verifying");
    const events = store.readEvents({ taskId: ref.taskId });
    expect(types(events)).toEqual(
      expect.arrayContaining(["task.started", "agent.transport", "task.settled"]),
    );
    expect(types(events)).not.toContain("task.reported");
    expect(types(events)).not.toContain("task.succeeded");
    expect(events.some((event) => event.type === "agent.transport" && event.payload.kind === "exit")).toBe(
      true,
    );
    const projection = store.getProjection(ref.taskId);
    expect(projection?.state).toBe("verifying");
    expect(store.verifyChain().ok).toBe(true);
  });

  test("a budget breach writes one precise terminal failure and stops recording", async () => {
    const store = makeStore();
    const ref = refFor();
    createTask(store, ref);
    const outcome = await runAgent(store, ref, "hang", { budget: { maxWallMs: 120 } });
    expect(outcome.status).toBe("budget_exceeded");
    const events = store.readEvents({ taskId: ref.taskId });
    const failedIndex = events.findIndex((event) => event.type === "task.failed");
    expect(failedIndex).toBeGreaterThan(0);
    const failed = events[failedIndex];
    if (failed?.type !== "task.failed") throw new Error("expected task.failed");
    expect(failed.payload.code).toBe("budget_wall");
    expect(failed.payload.retryable).toBe(false);
    expect(events.slice(failedIndex + 1)).toEqual([]);
    expect(
      events.some(
        (event) => event.type === "agent.transport" && event.payload.kind === "budget",
      ),
    ).toBe(true);
    const projection = store.getProjection(ref.taskId);
    expect(projection?.state).toBe("failed");
    expect(projection?.failure?.code).toBe("budget_wall");
    expect(store.verifyChain().ok).toBe(true);
  });

  test("a fresh attempt settles once and never duplicates completion", async () => {
    const store = makeStore();
    const first = refFor(1, 1);
    createTask(store, first);
    const firstOutcome = await runAgent(store, first, "hang", {
      transport: { heartbeatMs: 40, heartbeatTimeoutMs: 150 },
    });
    expect(firstOutcome.failure?.code).toBe("agent_hung");
    expect(firstOutcome.retryable).toBe(true);

    store.appendEvent({
      type: "task.reopened",
      project: first.project,
      taskId: first.taskId,
      attempt: 2,
      leaseEpoch: 2,
      actor: ACTOR,
      reason: "agent_hung retry",
      idempotencyKey: `test:${first.taskId}:reopened`,
      payload: { reason: "agent_hung retry" },
    });
    const second = refFor(2, 3);
    store.appendEvent({
      type: "task.leased",
      project: second.project,
      taskId: second.taskId,
      attempt: 2,
      leaseEpoch: 3,
      actor: ACTOR,
      idempotencyKey: `test:${second.taskId}:leased:2`,
      payload: { owner: "test", epoch: 3 },
    });

    const secondOutcome = await runAgent(store, second, "normal");
    expect(secondOutcome.status).toBe("verifying");
    const events = store.readEvents({ taskId: first.taskId });
    expect(events.filter((event) => event.type === "task.failed")).toHaveLength(1);
    expect(events.filter((event) => event.type === "task.settled")).toHaveLength(1);
    expect(events.filter((event) => event.type === "task.started")).toHaveLength(2);
    expect(store.getProjection(first.taskId)?.state).toBe("verifying");
    expect(store.getProjection(first.taskId)?.attempt).toBe(2);
    expect(store.verifyChain().ok).toBe(true);
  });
});
