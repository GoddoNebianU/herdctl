import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { EventActor } from "../packages/core/src/index";
import { openStore, type EventStore } from "../packages/store/src/index";
import { startDaemon, type Daemon } from "../packages/daemon/src/index";
import {
  AgentRegistry,
  DeadlineExceededError,
  OmpRpcTransport,
  isPidAlive,
  pidStartTime,
  reconcileStaleAttempts,
  retryDecision,
  signalGroup,
  withCheckDeadline,
  type AttemptOutcome,
  type AttemptRef,
} from "../packages/transport/src/index";
import {
  FIXTURE,
  cleanupDirs,
  fakeSpec,
  tempDir,
  waitUntilDead,
} from "./transport-helpers";

const ACTOR: EventActor = { kind: "daemon", id: "test" };
const stores: EventStore[] = [];
const daemons: Daemon[] = [];
const orphans: Bun.Subprocess<"pipe", "ignore", "ignore">[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  for (const store of stores.splice(0)) store.close();
  for (const proc of orphans.splice(0)) {
    signalGroup(proc.pid, "SIGKILL");
    await proc.exited.catch(() => {});
  }
  cleanupDirs();
});

function makeStore(): EventStore {
  const store = openStore(join(tempDir(), "events.db"));
  stores.push(store);
  return store;
}

function createTask(store: EventStore, ref: AttemptRef): void {
  store.appendEvent({
    type: "task.created",
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: 0,
    actor: ACTOR,
    idempotencyKey: `test:${ref.taskId}:created`,
    payload: { nodeId: "node", specHash: "spec-1", priority: 0 },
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

function startEvent(
  store: EventStore,
  ref: AttemptRef,
  pid: number,
  pidStart: number,
): void {
  store.appendEvent({
    type: "task.started",
    project: ref.project,
    taskId: ref.taskId,
    attempt: ref.attempt,
    leaseEpoch: ref.leaseEpoch,
    actor: { kind: "agent", id: "orphan-supervisor" },
    idempotencyKey: `test:${ref.taskId}:started`,
    payload: { pid, pgid: pid, pidStart },
  });
}

async function spawnOrphan(): Promise<{ proc: Bun.Subprocess<"pipe", "ignore", "ignore">; pid: number; pidStart: number }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, FIXTURE, "hang"],
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  orphans.push(proc);
  // Real child start: wait until /proc exposes its start time.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const start = pidStartTime(proc.pid);
    if (start !== null) return { proc, pid: proc.pid, pidStart: start };
    await Bun.sleep(10);
  }
  throw new Error("orphan did not start");
}

const REF: AttemptRef = { project: "recovery", taskId: "recovery/node", attempt: 1, leaseEpoch: 1 };

describe("transport recovery", () => {
  test("a stale RPC child is killed and marked failed with evidence", async () => {
    const store = makeStore();
    createTask(store, REF);
    const orphan = await spawnOrphan();
    startEvent(store, REF, orphan.pid, orphan.pidStart);

    const recovered = await reconcileStaleAttempts({ store, graceMs: 100 });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.action).toBe("killed");
    expect(await waitUntilDead(orphan.pid)).toBe(true);
    const projection = store.getProjection(REF.taskId);
    expect(projection?.state).toBe("failed");
    expect(projection?.failure?.code).toBe("lost_lease");
    const events = store.readEvents({ taskId: REF.taskId });
    expect(
      events.some(
        (event) =>
          event.type === "agent.transport" &&
          event.payload.kind === "state" &&
          event.payload.summary.includes("recovery"),
      ),
    ).toBe(true);
    expect(store.verifyChain().ok).toBe(true);
  });

  test("pid reuse is detected and the foreign process is not signalled", async () => {
    const store = makeStore();
    createTask(store, REF);
    const orphan = await spawnOrphan();
    startEvent(store, REF, orphan.pid, orphan.pidStart - 1);

    const recovered = await reconcileStaleAttempts({ store, graceMs: 50 });
    expect(recovered[0]?.action).toBe("pid_reused");
    expect(isPidAlive(orphan.pid)).toBe(true);
    const projection = store.getProjection(REF.taskId);
    expect(projection?.state).toBe("failed");
    expect(projection?.failure?.message).toContain("different process");
  });

  test("a dead process is marked failed without signalling anything", async () => {
    const store = makeStore();
    createTask(store, REF);
    const orphan = await spawnOrphan();
    signalGroup(orphan.pid, "SIGKILL");
    await waitUntilDead(orphan.pid);
    startEvent(store, REF, orphan.pid, orphan.pidStart);

    const recovered = await reconcileStaleAttempts({ store });
    expect(recovered[0]?.action).toBe("already_dead");
    expect(store.getProjection(REF.taskId)?.state).toBe("failed");
  });

  test("a verifying attempt stays verifying; the orphan is still killed", async () => {
    const store = makeStore();
    createTask(store, REF);
    const orphan = await spawnOrphan();
    startEvent(store, REF, orphan.pid, orphan.pidStart);
    store.appendEvent({
      type: "task.reported",
      project: REF.project,
      taskId: REF.taskId,
      attempt: REF.attempt,
      leaseEpoch: REF.leaseEpoch,
      actor: { kind: "agent", id: "orphan-supervisor" },
      idempotencyKey: `test:${REF.taskId}:settled`,
      payload: {
        report: {
          v: 1,
          taskId: REF.taskId,
          attempt: REF.attempt,
          leaseEpoch: REF.leaseEpoch,
          idempotencyKey: `test:${REF.taskId}:settled`,
          kind: "settled",
          payload: { summary: "settled before the crash", changedPaths: [], claims: [] },
        },
      },
    });

    const recovered = await reconcileStaleAttempts({ store, graceMs: 100 });
    expect(recovered[0]?.action).toBe("killed");
    expect(await waitUntilDead(orphan.pid)).toBe(true);
    expect(store.getProjection(REF.taskId)?.state).toBe("verifying");
    expect(
      store.readEvents({ taskId: REF.taskId }).some((event) => event.type === "task.failed"),
    ).toBe(false);
  });
});

describe("daemon shutdown owns agent process groups", () => {
  test("daemon.stop kills a live managed agent", async () => {
    const dir = tempDir();
    const registry = new AgentRegistry();
    const spec = fakeSpec(dir, { scenario: "hang" });
    const transport = new OmpRpcTransport({ registry, stdinCloseGraceMs: 100, killGraceMs: 300 });
    const agent = await transport.start(spec);
    expect(registry.size).toBe(1);

    const socketPath = join(dir, "daemon.sock");
    const daemon = await startDaemon({
      socketPath,
      dbPath: join(dir, "events.db"),
      verifyStore: false,
      onStop: async () => {
        await registry.stopAll("daemon_shutdown");
      },
    });
    daemons.push(daemon);
    await daemon.stop();
    expect(registry.size).toBe(0);
    expect(await waitUntilDead(agent.pid)).toBe(true);
  });
});

describe("budget helpers", () => {
  test("check deadline rejects with a typed budget error", async () => {
    const started = Date.now();
    await expect(
      withCheckDeadline(40, () => new Promise<void>(() => {})),
    ).rejects.toBeInstanceOf(DeadlineExceededError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("no check deadline runs the check directly", async () => {
    await expect(withCheckDeadline(undefined, async () => 7)).resolves.toBe(7);
  });

  test("retry policy is explicit about budgets and claims", () => {
    const base: AttemptOutcome = {
      ref: REF,
      status: "failed",
      claim: null,
      failure: { code: "agent_hung", message: "hung", retryable: true },
      budget: null,
      usage: {
        costUsd: 0,
        tokens: 0,
        turns: 0,
        contextTokens: null,
        unknown: false,
        premiumRequests: null,
      },
      exit: null,
      pid: null,
      pgid: null,
      durationMs: 1,
      retryable: true,
      reason: "hung",
      recordError: null,
    };
    expect(retryDecision(base, { maxAttempts: 2 })).toMatchObject({
      retry: true,
      nextAttempt: 2,
    });
    expect(retryDecision(base, { maxAttempts: 1 }).retry).toBe(false);
    expect(
      retryDecision({ ...base, claim: "verifying", status: "verifying", retryable: false }, { maxAttempts: 3 })
        .retry,
    ).toBe(false);
    expect(
      retryDecision(
        {
          ...base,
          status: "budget_exceeded",
          budget: { budget: "wall", limit: 1, observed: 2, message: "wall" },
        },
        { maxAttempts: 3 },
      ).retry,
    ).toBe(false);
  });
});
