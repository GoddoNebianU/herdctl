import { expect, test } from "bun:test";
import { OmpRpcTransport, scanGroup } from "../packages/transport/src/index";
import { cleanupDirs, memorySink, tempDir, waitUntilDead } from "./transport-helpers";

const enabled = process.env.HERD_OMP_RPC_SMOKE === "1";

/**
 * Real omp smoke: gated so CI stays deterministic. Run with:
 *   HERD_OMP_RPC_SMOKE=1 bun test test/omp-rpc-smoke.test.ts
 */
test.skipIf(!enabled)(
  "real omp RPC: spawn, prompt, settle, usage, no orphans",
  async () => {
    const dir = tempDir();
    const sink = memorySink();
    const startedAt = Date.now();
    const transport = new OmpRpcTransport({
      stdinCloseGraceMs: 1500,
      killGraceMs: 5000,
      heartbeatTimeoutMs: 60_000,
    });
    const agent = await transport.start({
      ref: { project: "smoke", taskId: "smoke/node", attempt: 1, leaseEpoch: 1 },
      cwd: dir,
      budget: { maxWallMs: 120_000, maxCostUsd: 0.25 },
      policy: { autoApprove: true, noTools: true },
      sink,
      startTimeoutMs: 30_000,
    });
    try {
      const prompt = await agent.prompt("Reply with exactly: pong. Do not use tools.");
      expect(prompt.status).toBe("completed");
      const outcome = await agent.settle();
      const elapsed = Date.now() - startedAt;
      console.log(
        [
          "real omp smoke:",
          `pid=${agent.pid}`,
          `status=${outcome.status}`,
          `claim=${String(outcome.claim)}`,
          `costUsd=${String(outcome.usage.costUsd)}`,
          `tokens=${String(outcome.usage.tokens)}`,
          `exit=${String(outcome.exit?.code)} signal=${String(outcome.exit?.signal)}`,
          `durationMs=${elapsed}`,
        ].join(" "),
      );
      expect(outcome.status).toBe("verifying");
      expect(outcome.claim).toBe("verifying");
      expect(outcome.usage.costUsd).not.toBeNull();
      expect(outcome.usage.tokens).not.toBeNull();
      expect(outcome.exit?.code).toBe(0);
      expect(await waitUntilDead(agent.pid)).toBe(true);
      expect(scanGroup(agent.pid, 0)).toEqual([]);
      expect(sink.settles).toHaveLength(1);
      expect(sink.failures).toHaveLength(0);
    } finally {
      await agent.stop("smoke_cleanup").catch(() => {});
      cleanupDirs();
    }
  },
  180_000,
);
