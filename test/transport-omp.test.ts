import { afterEach, describe, expect, test } from "bun:test";
import { OmpRpcTransport } from "../packages/transport/src/index";
import type { AttemptOutcome, ManagedAgent } from "../packages/transport/src/index";
import {
  cleanupDirs,
  fakeSpec,
  memorySink,
  tempDir,
  waitUntilDead,
  type MemorySink,
  type SpecOptions,
} from "./transport-helpers";

const active: ManagedAgent[] = [];

afterEach(async () => {
  await Promise.allSettled(active.splice(0).map((agent) => agent.stop("test_cleanup")));
  cleanupDirs();
});

interface RunOptions extends Omit<SpecOptions, "scenario"> {
  scenario: string;
  transport?: ConstructorParameters<typeof OmpRpcTransport>[0];
}

interface RunResult {
  agent: ManagedAgent;
  sink: MemorySink;
  outcome: AttemptOutcome;
}

async function run(options: RunOptions): Promise<RunResult> {
  const dir = tempDir();
  const spec = fakeSpec(dir, options);
  const transport = new OmpRpcTransport({
    stdinCloseGraceMs: 200,
    killGraceMs: 500,
    commandTimeoutMs: 2000,
    ...options.transport,
  });
  const agent = await transport.start(spec);
  active.push(agent);
  const prompt = agent.prompt("Reply with exactly: pong.");
  prompt.catch(() => {});
  const outcome = await agent.settle();
  return { agent, sink: spec.sink as MemorySink, outcome };
}

function kinds(sink: MemorySink): string[] {
  return sink.events.map((event) => event.kind);
}

describe("omp RPC transport: settle and protocol edges", () => {
  test("normal settle yields verifying, usage and a dead process", async () => {
    const { agent, sink, outcome } = await run({ scenario: "normal" });
    expect(outcome.status).toBe("verifying");
    expect(outcome.claim).toBe("verifying");
    expect(outcome.failure).toBeNull();
    expect(outcome.usage.costUsd).toBeCloseTo(0.01, 6);
    expect(outcome.usage.tokens).toBe(120);
    expect(outcome.usage.unknown).toBe(false);
    expect(outcome.exit?.code).toBe(0);
    expect(sink.starts).toHaveLength(1);
    expect(sink.settles).toHaveLength(1);
    expect(sink.failures).toHaveLength(0);
    expect(kinds(sink)).toEqual(
      expect.arrayContaining(["spawned", "ready", "prompt", "turn", "settle", "exit"]),
    );
    expect(await waitUntilDead(agent.pid)).toBe(true);
    await agent.stop("second_stop");
    expect(sink.settles).toHaveLength(1);
    expect(sink.failures).toHaveLength(0);
  });

  test("duplicate prompt_result and session_settled produce one completion", async () => {
    const { sink, outcome } = await run({ scenario: "duplicate-settle" });
    expect(outcome.status).toBe("verifying");
    expect(sink.settles).toHaveLength(1);
    expect(sink.failures).toHaveLength(0);
    expect(sink.events.filter((event) => event.kind === "settle")).toHaveLength(1);
  });

  test("partial lines are reassembled across reads", async () => {
    const { sink, outcome } = await run({ scenario: "partial" });
    expect(outcome.status).toBe("verifying");
    expect(kinds(sink)).not.toContain("protocol_error");
  });

  test("invalid JSON is recorded and does not kill the attempt", async () => {
    const { sink, outcome } = await run({ scenario: "invalid-json" });
    expect(outcome.status).toBe("verifying");
    expect(sink.events.some((event) => event.kind === "protocol_error")).toBe(true);
  });

  test("oversized frames split into rpc_chunk sequences are reassembled", async () => {
    const { sink, outcome } = await run({ scenario: "huge" });
    expect(outcome.status).toBe("verifying");
    expect(kinds(sink)).not.toContain("protocol_error");
  });

  test("an oversized single line is dropped and the stream recovers", async () => {
    const { sink, outcome } = await run({ scenario: "huge-line" });
    expect(outcome.status).toBe("verifying");
    expect(sink.events.some((event) => event.kind === "protocol_error")).toBe(true);
  });

  test("invalid chunk data is a typed error and the stream recovers", async () => {
    const { sink, outcome } = await run({ scenario: "bad-chunk" });
    expect(outcome.status).toBe("verifying");
    expect(sink.events.some((event) => event.kind === "protocol_error")).toBe(true);
  });

  test("unknown event types are observed once and ignored", async () => {
    const { sink, outcome } = await run({ scenario: "unknown" });
    expect(outcome.status).toBe("verifying");
    expect(
      sink.events.filter(
        (event) => event.kind === "protocol_error" && event.summary.includes("weird_future_frame"),
      ),
    ).toHaveLength(1);
  });

  test("a prompt_result with missing status fails closed", async () => {
    const { sink, outcome } = await run({ scenario: "missing" });
    expect(outcome.status).toBe("failed");
    expect(outcome.failure?.code).toBe("protocol_error");
    expect(sink.failures).toHaveLength(1);
    expect(sink.settles).toHaveLength(0);
  });

  for (const scenario of ["exit-no-result", "settle-only", "wrong-id"]) {
    test(`${scenario} cannot authorize verification`, async () => {
      const { sink, outcome } = await run({ scenario });
      expect(outcome.status).toBe("failed");
      expect(outcome.claim).toBeNull();
      expect(outcome.failure?.code).toBe(scenario === "wrong-id" ? "protocol_error" : "agent_exit");
      expect(sink.settles).toHaveLength(0);
      expect(sink.failures).toHaveLength(1);
    });
  }

  test("a non-zero exit before settling fails the attempt", async () => {
    const { sink, outcome } = await run({ scenario: "crash-after-prompt" });
    expect(outcome.status).toBe("failed");
    expect(outcome.failure?.code).toBe("agent_exit");
    expect(outcome.retryable).toBe(false);
    expect(sink.failures).toHaveLength(1);
  });

  test("a prompt result that arrives before session_settled is awaited", async () => {
    const { outcome } = await run({ scenario: "late-settle" });
    expect(outcome.status).toBe("verifying");
  });

  test("a permission request fails closed instead of hanging", async () => {
    const { sink, outcome } = await run({ scenario: "permission" });
    expect(outcome.status).toBe("failed");
    expect(outcome.failure?.code).toBe("permission_denied");
    expect(sink.failures).toHaveLength(1);
  });

  test("a second prompt cannot change the attempt contract", async () => {
    const dir = tempDir();
    const spec = fakeSpec(dir, { scenario: "late-settle" });
    const transport = new OmpRpcTransport({ stdinCloseGraceMs: 200, killGraceMs: 500 });
    const agent = await transport.start(spec);
    active.push(agent);
    const prompt = agent.prompt("first");
    await expect(agent.prompt("second")).rejects.toThrow("one prompt");
    expect((await prompt).status).toBe("completed");
    const outcome = await agent.settle();
    expect(outcome.status).toBe("verifying");
  });
});

describe("omp RPC transport: process ownership and budgets", () => {
  test("wall clock breach kills the group and emits budget_wall", async () => {
    const { agent, sink, outcome } = await run({
      scenario: "hang",
      budget: { maxWallMs: 150 },
      transport: { killGraceMs: 300 },
    });
    expect(outcome.status).toBe("budget_exceeded");
    expect(outcome.budget?.budget).toBe("wall");
    expect(outcome.failure?.code).toBe("budget_wall");
    expect(outcome.retryable).toBe(false);
    expect(sink.failures[0]?.code).toBe("budget_wall");
    expect(await waitUntilDead(agent.pid)).toBe(true);
  });

  test("a child that ignores SIGTERM is SIGKILLed with its group", async () => {
    const { agent, outcome } = await run({
      scenario: "stubborn",
      budget: { maxWallMs: 150 },
      transport: { killGraceMs: 150, stdinCloseGraceMs: 100 },
    });
    expect(outcome.status).toBe("budget_exceeded");
    expect(await waitUntilDead(agent.pid)).toBe(true);
  });

  test("cost budget stops the run", async () => {
    const { outcome } = await run({
      scenario: "normal",
      budget: { maxCostUsd: 0.5 },
      env: { FAKE_COST: "1.00" },
    });
    expect(outcome.status).toBe("budget_exceeded");
    expect(outcome.budget?.budget).toBe("cost");
    expect(outcome.failure?.code).toBe("budget_cost");
  });

  test("omp cost-cap prompt errors map to budget_cost", async () => {
    const { outcome } = await run({
      scenario: "cost-cap",
      budget: { maxCostUsd: 0.5 },
    });
    expect(outcome.status).toBe("budget_exceeded");
    expect(outcome.budget?.budget).toBe("cost");
  });

  test("token budget stops the run", async () => {
    const { outcome } = await run({ scenario: "normal", budget: { maxTokens: 50 } });
    expect(outcome.status).toBe("budget_exceeded");
    expect(outcome.budget?.budget).toBe("tokens");
    expect(outcome.failure?.code).toBe("budget_tokens");
  });

  test("turn budget stops the run", async () => {
    const { outcome } = await run({ scenario: "turns", budget: { maxTurns: 2 } });
    expect(outcome.status).toBe("budget_exceeded");
    expect(outcome.budget?.budget).toBe("turns");
    expect(outcome.failure?.code).toBe("budget_turns");
  });

  test("a provider with no usage fails closed when a cost cap exists", async () => {
    const { outcome } = await run({
      scenario: "no-cost",
      budget: { maxCostUsd: 1 },
    });
    expect(outcome.status).toBe("budget_exceeded");
    expect(outcome.failure?.code).toBe("budget_usage_unknown");
    expect(outcome.budget?.observed).toBeNull();
  });

  test("unknown usage is explicitly marked when no cap depends on it", async () => {
    const { outcome } = await run({ scenario: "no-cost" });
    expect(outcome.status).toBe("verifying");
    expect(outcome.usage.unknown).toBe(true);
    expect(outcome.usage.costUsd).toBeNull();
  });

  test("heartbeat silence kills a wedged child and is retryable", async () => {
    const { agent, outcome } = await run({
      scenario: "hang",
      transport: {
        heartbeatMs: 40,
        heartbeatTimeoutMs: 150,
        killGraceMs: 300,
      },
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.failure?.code).toBe("agent_hung");
    expect(outcome.retryable).toBe(true);
    expect(await waitUntilDead(agent.pid)).toBe(true);
  });

  test("abort kills the group and records one aborted failure", async () => {
    const dir = tempDir();
    const spec = fakeSpec(dir, { scenario: "hang" });
    const transport = new OmpRpcTransport({ killGraceMs: 300, abortGraceMs: 150 });
    const agent = await transport.start(spec);
    active.push(agent);
    const prompt = agent.prompt("work");
    prompt.catch(() => {});
    await Bun.sleep(50);
    await agent.abort("user canceled");
    const outcome = await agent.settle();
    expect(outcome.status).toBe("aborted");
    expect(outcome.failure?.code).toBe("agent_aborted");
    expect((spec.sink as MemorySink).failures).toHaveLength(1);
    expect(await waitUntilDead(agent.pid)).toBe(true);
    await agent.stop("duplicate_stop");
    expect((spec.sink as MemorySink).failures).toHaveLength(1);
  });

  test("spawn failure is recorded and surfaced", async () => {
    const dir = tempDir();
    const spec = fakeSpec(dir, { scenario: "spawn-fail", startTimeoutMs: 200 });
    const transport = new OmpRpcTransport({ stdinCloseGraceMs: 100, killGraceMs: 200 });
    await expect(transport.start(spec)).rejects.toThrow();
    const sink = spec.sink as MemorySink;
    expect(sink.failures[0]?.code).toBe("spawn_failed");
    expect(sink.starts).toHaveLength(1);
  });

  test("missing ready frame times out and kills the child", async () => {
    const dir = tempDir();
    const spec = fakeSpec(dir, { scenario: "no-ready", startTimeoutMs: 200 });
    const transport = new OmpRpcTransport({ stdinCloseGraceMs: 100, killGraceMs: 200 });
    await expect(transport.start(spec)).rejects.toThrow(/handshake/);
    expect((spec.sink as MemorySink).failures[0]?.code).toBe("protocol_error");
  });
});
