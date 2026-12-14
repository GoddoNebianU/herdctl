import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptContext, AttemptResult } from "../packages/scheduler/src/index";
import type { AgentStartSpec, AgentTransport, ManagedAgent } from "../packages/transport/src/index";
import { EMPTY_USAGE, OmpRpcTransport, type AttemptOutcome } from "../packages/transport/src/index";
import { OmpAttemptExecutor } from "../src/executor";
import { makePlan } from "./support/scheduler-fixture";
import { FIXTURE, memorySink } from "./transport-helpers";

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const action of cleanup.splice(0).reverse()) action();
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-auto-approve-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class CapturingTransport implements AgentTransport {
  readonly kind = "capture";
  spec: AgentStartSpec | null = null;

  async start(spec: AgentStartSpec): Promise<ManagedAgent> {
    this.spec = spec;
    const outcome: AttemptOutcome = {
      ref: spec.ref,
      status: "verifying",
      claim: "verifying",
      failure: null,
      budget: null,
      usage: EMPTY_USAGE,
      exit: null,
      pid: process.pid,
      pgid: process.pid,
      durationMs: 1,
      retryable: false,
      reason: "captured",
      recordError: null,
    };
    return {
      ref: spec.ref,
      pid: process.pid,
      pgid: process.pid,
      async prompt() {
        return { id: "1", status: "completed" as const, error: null, sessionSettled: true };
      },
      async steer() {},
      async abort() {},
      async getState() {
        return {
          sessionId: "capture",
          streaming: false,
          settled: true,
          pendingAsyncWork: false,
          messageCount: 1,
          contextTokens: null,
        };
      },
      async usage() {
        return EMPTY_USAGE;
      },
      transportEvents() {
        return [];
      },
      async settle() {
        return outcome;
      },
      async stop() {},
      outcome() {
        return outcome;
      },
    };
  }
}

function context(dir: string): AttemptContext {
  const plan = makePlan("auto", [{ id: "node", checks: [] }]);
  const node = plan.nodes[0]!;
  return {
    taskId: "auto/node",
    project: "auto",
    nodeId: "node",
    attempt: 1,
    leaseEpoch: 1,
    owner: "test",
    node,
    worktree: { path: dir, branch: null, baseSha: null, attemptDir: null, quarantined: null },
    signal: new AbortController().signal,
  };
}

function fakeOmp(scenario: string): string {
  const dir = temp();
  const script = join(dir, `omp-${scenario}`);
  writeFileSync(script, `#!/bin/sh\nexec ${process.execPath} ${FIXTURE} ${scenario}\n`);
  chmodSync(script, 0o755);
  return script;
}

describe("managed auto-approve defaults", () => {
  test("default attempt policy is fail closed", async () => {
    const dir = temp();
    const transport = new CapturingTransport();
    const executor = new OmpAttemptExecutor({ stateDir: dir, transport, verify: false });
    const result = await executor.start(context(dir)).then((launch) => launch.done);
    expect(result).toMatchObject({ kind: "settled" });
    expect(transport.spec?.policy?.autoApprove).toBe(false);
  });

  test("explicit opt-in passes --auto-approve to omp", async () => {
    const dir = temp();
    const transport = new CapturingTransport();
    const executor = new OmpAttemptExecutor({
      stateDir: dir,
      transport,
      verify: false,
      autoApprove: true,
    });
    await executor.start(context(dir)).then((launch) => launch.done);
    expect(transport.spec?.policy?.autoApprove).toBe(true);

    const sink = memorySink();
    const rpc = new OmpRpcTransport({
      ompBin: fakeOmp("normal"),
      stdinCloseGraceMs: 200,
      killGraceMs: 500,
    });
    const agent = await rpc.start({
      ref: { project: "auto", taskId: "auto/node", attempt: 1, leaseEpoch: 1 },
      cwd: dir,
      policy: { autoApprove: true },
      sink,
      startTimeoutMs: 5000,
    });
    try {
      await agent.prompt("Reply with exactly: pong.");
      await agent.settle();
    } finally {
      await agent.stop("test_cleanup").catch(() => {});
    }
    expect(sink.starts[0]?.command).toContain("--auto-approve");

    const defaultSink = memorySink();
    const defaultRpc = new OmpRpcTransport({
      ompBin: fakeOmp("normal"),
      stdinCloseGraceMs: 200,
      killGraceMs: 500,
    });
    const defaultAgent = await defaultRpc.start({
      ref: { project: "auto", taskId: "auto/node", attempt: 1, leaseEpoch: 1 },
      cwd: dir,
      policy: {},
      sink: defaultSink,
      startTimeoutMs: 5000,
    });
    try {
      await defaultAgent.prompt("Reply with exactly: pong.");
      await defaultAgent.settle();
    } finally {
      await defaultAgent.stop("test_cleanup").catch(() => {});
    }
    expect(defaultSink.starts[0]?.command).not.toContain("--auto-approve");
  }, 20_000);

  test("a permission request fails closed without an explicit opt-in", async () => {
    const dir = temp();
    const transport = new OmpRpcTransport({
      ompBin: fakeOmp("permission"),
      stdinCloseGraceMs: 500,
      killGraceMs: 500,
      heartbeatTimeoutMs: 10_000,
    });
    const executor = new OmpAttemptExecutor({ stateDir: dir, transport, verify: false });
    const result: AttemptResult = await executor.start(context(dir)).then((launch) => launch.done);
    expect(result).toMatchObject({ kind: "failed", code: "permission_denied" });
  }, 20_000);
});
