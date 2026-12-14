import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonConflictError,
  DaemonUnavailableError,
  EmbeddedHost,
  RpcClient,
  startDaemon,
  type Daemon,
} from "../packages/daemon/src/index";

const NOW = "2026-12-14T00:00:00.000Z";
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-lifecycle-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(
  dir: string,
  name = "daemon.sock",
): Promise<{ daemon: Daemon; socketPath: string; dbPath: string }> {
  const socketPath = join(dir, name);
  const dbPath = join(dir, "events.db");
  const daemon = await startDaemon({
    socketPath,
    dbPath,
    now: () => NOW,
    startedAt: NOW,
  });
  cleanup.push(() => daemon.stop());
  return { daemon, socketPath, dbPath };
}

async function submit(client: RpcClient, nodeId: string): Promise<string> {
  const result = await client.call<{ taskId: string }>("task.submit", {
    project: "restart",
    nodeId,
    specHash: `spec-${nodeId}`,
  });
  return result.taskId;
}

describe("daemon lifecycle", () => {
  test("restart preserves tasks and serves them to a new client", async () => {
    const dir = tempDir();
    const first = await start(dir);
    const client = await RpcClient.dial(first.socketPath);
    try {
      expect(await submit(client, "alpha")).toBe("restart/alpha");
    } finally {
      client.close();
    }
    await first.daemon.stop();
    expect(existsSync(first.socketPath)).toBe(false);

    const second = await start(dir);
    const reopened = await RpcClient.dial(second.socketPath);
    try {
      const view = await reopened.call<Record<string, unknown>>("task.get", {
        taskId: "restart/alpha",
      });
      expect(view.state).toBe("queued");
      expect(view.taskId).toBe("restart/alpha");
      const status = await reopened.call<{ store: { events: number } }>("daemon.status");
      expect(status.store.events).toBe(2);
    } finally {
      reopened.close();
    }
    await second.daemon.stop();
  });

  test("a stale socket file is recovered and tasks survive", async () => {
    const dir = tempDir();
    const first = await start(dir);
    const client = await RpcClient.dial(first.socketPath);
    try {
      await submit(client, "beta");
    } finally {
      client.close();
    }
    // Simulates SIGKILL: the listener and store are gone, the socket remains.
    await first.daemon.stop({ keepSocket: true });
    expect(existsSync(first.socketPath)).toBe(true);
    expect(existsSync(`${first.socketPath}.lock`)).toBe(true);

    const second = await start(dir);
    const reopened = await RpcClient.dial(second.socketPath);
    try {
      const view = await reopened.call<Record<string, unknown>>("task.get", {
        taskId: "restart/beta",
      });
      expect(view.state).toBe("queued");
    } finally {
      reopened.close();
    }
    await second.daemon.stop();
    expect(existsSync(first.socketPath)).toBe(false);
  });

  test("a second daemon on the same socket is refused", async () => {
    const dir = tempDir();
    const first = await start(dir);
    let conflict: unknown = null;
    try {
      await startDaemon({
        socketPath: first.socketPath,
        dbPath: join(dir, "other.db"),
        now: () => NOW,
        startedAt: NOW,
      });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(DaemonConflictError);

    const client = await RpcClient.dial(first.socketPath);
    try {
      const ping = await client.call<Record<string, unknown>>("daemon.ping");
      expect(ping.apiVersion).toBe(1);
    } finally {
      client.close();
    }
    await first.daemon.stop();
  });

  test("daemon.shutdown drains and removes the socket", async () => {
    const dir = tempDir();
    const { daemon, socketPath } = await start(dir);
    const client = await RpcClient.dial(socketPath);
    const response = await client.call<{ stopping: boolean; embedded: boolean }>("daemon.shutdown");
    expect(response).toEqual({ stopping: true, embedded: false });
    await daemon.waitStopped();
    expect(existsSync(socketPath)).toBe(false);
    const after = await client.call("daemon.ping").catch((error: unknown) => error);
    expect(after).toBeInstanceOf(DaemonUnavailableError);
    client.close();
  });

  test("in-flight responses arrive before stop closes the connection", async () => {
    const dir = tempDir();
    const { daemon, socketPath } = await start(dir);
    const client = await RpcClient.dial(socketPath);
    const burst = Promise.all(
      Array.from({ length: 24 }, () => client.call<Record<string, unknown>>("daemon.ping")),
    );
    const results = await burst;
    expect(results).toHaveLength(24);
    expect(results.every((entry) => entry.apiVersion === 1)).toBe(true);
    await daemon.stop();
    client.close();
    expect(existsSync(socketPath)).toBe(false);
  });
});

describe("embedded host and daemon share handlers", () => {
  test("plan registration and task views are byte-identical", async () => {
    const dir = tempDir();
    const embedded = EmbeddedHost.open({
      dbPath: join(dir, "embedded.db"),
      now: () => NOW,
      startedAt: NOW,
    });
    cleanup.push(() => embedded.close());
    const { daemon, socketPath } = await start(dir);
    const client = await RpcClient.dial(socketPath);
    const plan = {
      version: 1,
      project: "parity",
      defaults: { role: "implement" },
      nodes: [
        { id: "one", title: "First" },
        { id: "two", title: "Second" },
      ],
    };

    const embeddedRegistration = await embedded.call("plan.register", { plan, path: "/p.json" });
    const socketRegistration = await client.call("plan.register", { plan, path: "/p.json" });
    expect(socketRegistration).toEqual(embeddedRegistration);

    await embedded.call("task.submit", { project: "parity", nodeId: "one" });
    await client.call("task.submit", { project: "parity", nodeId: "one" });

    const embeddedView = await embedded.call("task.get", { taskId: "parity/one" });
    const socketView = await client.call("task.get", { taskId: "parity/one" });
    expect(socketView).toEqual(embeddedView);

    const embeddedList = await embedded.call("task.list", { project: "parity" });
    const socketList = await client.call("task.list", { project: "parity" });
    expect(socketList).toEqual(embeddedList);

    const embeddedShutdown = await embedded.call("daemon.shutdown");
    expect(embeddedShutdown).toEqual({ stopping: false, embedded: true });

    client.close();
    await daemon.stop();
  });
});
