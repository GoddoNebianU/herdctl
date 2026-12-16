import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startDaemon, type Daemon } from "../packages/daemon/src/index";
import {
  AgentRegistry,
  DeadlineExceededError,
  OmpRpcTransport,
  withCheckDeadline,
} from "../packages/transport/src/index";
import { cleanupDirs, fakeSpec, tempDir, waitUntilDead } from "./transport-helpers";

const daemons: Daemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  cleanupDirs();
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
});
