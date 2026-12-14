import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  Daemon,
  RpcClient,
  RPC_ERROR_CODES,
  RpcFailure,
  startDaemon,
} from "../packages/daemon/src/index";

interface Harness {
  dir: string;
  socketPath: string;
  dbPath: string;
  daemon: Daemon;
}

const active: Harness[] = [];

afterEach(async () => {
  for (const harness of active.splice(0)) {
    await harness.daemon.stop().catch(() => {});
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

async function withDaemon(
  run: (harness: Harness) => Promise<void>,
  options: { maxRequestBytes?: number } = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-rpc-"));
  const socketPath = join(dir, "daemon.sock");
  const dbPath = join(dir, "events.db");
  const daemon = await startDaemon({
    socketPath,
    dbPath,
    maxRequestBytes: options.maxRequestBytes,
    now: () => "2026-12-14T00:00:00.000Z",
    startedAt: "2026-12-14T00:00:00.000Z",
  });
  const harness = { dir, socketPath, dbPath, daemon };
  active.push(harness);
  await run(harness);
}

interface RawResult {
  frames: string[];
  closed: boolean;
}

function rawExchange(socketPath: string, payload: string, expectFrames = 1): Promise<RawResult> {
  const { promise, resolve } = Promise.withResolvers<RawResult>();
  const frames: string[] = [];
  let buffer = "";
  let closed = false;
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    resolve({ frames, closed });
  };
  const timer = setTimeout(finish, 1500);
  void Bun.connect({
    unix: socketPath,
    socket: {
      open: (socket) => {
        socket.write(payload);
      },
      data: (_socket, chunk) => {
        buffer += new TextDecoder().decode(chunk);
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          frames.push(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
        if (frames.length >= expectFrames) finish();
      },
      close: () => {
        closed = true;
        finish();
      },
      error: () => {
        closed = true;
        finish();
      },
    },
  }).catch(() => finish());
  return promise;
}

function parseFrame(frame: string): Record<string, unknown> {
  const value: unknown = JSON.parse(frame);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`not an object frame: ${frame}`);
  }
  return value as Record<string, unknown>;
}

describe("daemon JSON-RPC envelope", () => {
  test("ping reports the API version, pid and lock", async () => {
    await withDaemon(async ({ daemon, socketPath, dbPath }) => {
      const client = await RpcClient.dial(socketPath);
      try {
        const ping = await client.call<Record<string, unknown>>("daemon.ping");
        expect(ping.name).toBe("herdcored");
        expect(ping.apiVersion).toBe(1);
        expect(ping.pid).toBe(process.pid);
        expect(ping.db).toBe(dbPath);
        expect(ping.socket).toBe(socketPath);
        expect(ping.lock).toEqual({ path: `${socketPath}.lock`, pid: process.pid });
      } finally {
        client.close();
      }
      expect(daemon.core.methodNames()).toContain("task.list");
    });
  });

  test("malformed JSON gets a parse error and the connection stays usable", async () => {
    await withDaemon(async ({ socketPath }) => {
      const result = await rawExchange(
        socketPath,
        `{"jsonrpc":"2.0",\n{"jsonrpc":"2.0","id":4,"method":"daemon.ping","version":1}\n`,
        2,
      );
      expect(result.frames).toHaveLength(2);
      const parseError = parseFrame(result.frames[0]!);
      expect(parseError.id).toBeNull();
      expect((parseError.error as Record<string, unknown>).code).toBe(RPC_ERROR_CODES.parseError);
      const ok = parseFrame(result.frames[1]!);
      expect(ok.id).toBe(4);
      expect((ok.result as Record<string, unknown>).apiVersion).toBe(1);
    });
  });

  test("unknown method and bad api version return structured errors", async () => {
    await withDaemon(async ({ socketPath }) => {
      const unknown = parseFrame(
        (
          await rawExchange(
            socketPath,
            `{"jsonrpc":"2.0","id":"a","method":"task.nope","version":1}\n`,
          )
        ).frames[0]!,
      );
      expect(unknown.id).toBe("a");
      expect((unknown.error as Record<string, unknown>).code).toBe(RPC_ERROR_CODES.methodNotFound);

      const badVersion = parseFrame(
        (
          await rawExchange(
            socketPath,
            `{"jsonrpc":"2.0","id":9,"method":"daemon.ping","version":99}\n`,
          )
        ).frames[0]!,
      );
      expect(badVersion.id).toBe(9);
      expect((badVersion.error as Record<string, unknown>).code).toBe(
        RPC_ERROR_CODES.unsupportedVersion,
      );
      const data = (badVersion.error as Record<string, unknown>).data as Record<string, unknown>;
      expect(data.expected).toBe(1);
      expect(data.found).toBe(99);
    });
  });

  test("oversized requests get a structured error and do not kill the daemon", async () => {
    await withDaemon(
      async ({ socketPath }) => {
        const result = await rawExchange(socketPath, `${"x".repeat(4096)}\n`);
        expect(result.frames.length).toBeGreaterThan(0);
        const error = parseFrame(result.frames[0]!);
        expect(error.id).toBeNull();
        expect((error.error as Record<string, unknown>).code).toBe(
          RPC_ERROR_CODES.requestTooLarge,
        );

        const client = await RpcClient.dial(socketPath);
        try {
          const ping = await client.call<Record<string, unknown>>("daemon.ping");
          expect(ping.apiVersion).toBe(1);
        } finally {
          client.close();
        }
      },
      { maxRequestBytes: 1024 },
    );
  });

  test("a client that disconnects mid-request does not crash the daemon", async () => {
    await withDaemon(async ({ socketPath }) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      void Bun.connect({
        unix: socketPath,
        socket: {
          data: () => {},
          open: (socket) => {
            socket.write(`{"jsonrpc":"2.0","id":1,"method":"daemon.pi`);
            socket.end();
            resolve();
          },
          error: () => resolve(),
          close: () => resolve(),
        },
      }).catch(() => resolve());
      await promise;
      const client = await RpcClient.dial(socketPath);
      try {
        const results = await Promise.all([
          client.call<Record<string, unknown>>("daemon.ping"),
          client.call<Record<string, unknown>>("daemon.status"),
        ]);
        expect(results[0]?.apiVersion).toBe(1);
        expect(results[1]?.name).toBe("herdcored");
      } finally {
        client.close();
      }
    });
  });

  test("socket is owner-only and the directory is private", async () => {
    await withDaemon(async ({ socketPath }) => {
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
      const dirMode = statSync(dirname(socketPath)).mode & 0o777;
      expect(dirMode & 0o077).toBe(0);
    });
  });
});

describe("concurrent clients", () => {
  test("16 clients submit and read without losing or duplicating tasks", async () => {
    await withDaemon(async ({ daemon, socketPath }) => {
      const count = 16;
      const clients = await Promise.all(
        Array.from({ length: count }, () => RpcClient.dial(socketPath)),
      );
      try {
        const submissions = await Promise.all(
          clients.map((client, index) =>
            client.call<{ taskId: string; state: string; duplicate: boolean }>("task.submit", {
              project: "concurrency",
              nodeId: `node-${index}`,
              specHash: `spec-${index}`,
              priority: index,
            }),
          ),
        );
        expect(submissions).toHaveLength(count);
        expect(new Set(submissions.map((entry) => entry.taskId)).size).toBe(count);
        expect(submissions.every((entry) => entry.state === "queued")).toBe(true);

        const lists = await Promise.all(
          clients.map((client) => client.call<{ taskId: string }[]>("task.list", { project: "concurrency" })),
        );
        for (const list of lists) {
          expect(list).toHaveLength(count);
          expect(new Set(list.map((entry) => entry.taskId)).size).toBe(count);
        }

        const shared = await Promise.all(
          clients.slice(0, 8).map((client) =>
            client.call("task.submit", {
              project: "concurrency",
              nodeId: "shared",
              specHash: "shared-spec",
            }),
          ),
        );
        expect(shared.filter((entry) => (entry as { duplicate: boolean }).duplicate)).toHaveLength(7);
        expect(daemon.core.store.eventCount()).toBe(count * 2 + 2);

        // Fire many pipelined requests over one connection; ids must line up.
        const pipelined = await Promise.all(
          Array.from({ length: 40 }, (_unused, index) =>
            clients[0]!.call<{ n: number }>("task.list", { project: "concurrency", marker: index }),
          ),
        );
        expect(pipelined).toHaveLength(40);
        expect(daemon.core.store.getProjection("concurrency/shared")?.state).toBe("queued");
      } finally {
        for (const client of clients) client.close();
      }
    });
  });
});

describe("task lifecycle over RPC", () => {
  test("submit, get, cancel and retry keep one projection per task", async () => {
    await withDaemon(async ({ daemon, socketPath }) => {
      const client = await RpcClient.dial(socketPath);
      try {
        const submitted = await client.call<{ taskId: string; state: string; attempt: number; duplicate: boolean }>("task.submit", {
          project: "p",
          nodeId: "a",
          specHash: "spec-a",
        });
        expect(submitted).toEqual({ taskId: "p/a", state: "queued", attempt: 0, duplicate: false });

        const view = await client.call<Record<string, unknown>>("task.get", { taskId: "p/a" });
        expect(view.schema).toBe("herd.v2.task");
        expect(view.state).toBe("queued");

        const canceled = await client.call<{ state: string }>("task.cancel", { taskId: "p/a" });
        expect(canceled.state).toBe("canceled");
        const repeated = await client.call<{ duplicate: boolean }>("task.cancel", {
          taskId: "p/a",
        });
        expect(repeated.duplicate).toBe(true);

        const retried = await client.call<{ taskId: string; state: string; attempt: number; duplicate: boolean }>("task.retry", {
          taskId: "p/a",
        });
        expect(retried).toEqual({ taskId: "p/a", state: "queued", attempt: 1, duplicate: false });
        expect(daemon.core.store.getProjection("p/a")?.state).toBe("queued");
        expect(daemon.core.store.getProjection("p/a")?.attempt).toBe(1);

        const duplicateRetry = await client.call<{ duplicate: boolean }>("task.retry", {
          taskId: "p/a",
        });
        expect(duplicateRetry.duplicate).toBe(true);

        const events = await client.call<{ count: number; events: { type: string }[] }>(
          "event.replay",
          { limit: 100 },
        );
        expect(events.count).toBe(4);
        expect(events.events.map((event) => event.type)).toEqual([
          "task.created",
          "task.admitted",
          "task.canceled",
          "task.reopened",
        ]);
      } finally {
        client.close();
      }
      expect(await daemon.call<{ ok: boolean }>("doctor.run")).toMatchObject({ ok: true });
    });
  });

  test("registered plans supply spec hashes and reject unknown nodes", async () => {
    await withDaemon(async ({ socketPath }) => {
      const plan = {
        version: 1,
        project: "demo",
        defaults: { role: "implement" },
        nodes: [{ id: "alpha", title: "Alpha" }],
      };
      const client = await RpcClient.dial(socketPath);
      try {
        const registered = await client.call<{ planId: string; nodes: string[] }>(
          "plan.register",
          { plan, path: "/tmp/plan.json" },
        );
        expect(registered.planId).toMatch(/^[0-9a-f]{64}$/);
        expect(registered.nodes).toEqual(["alpha"]);

        const submitted = await client.call<{ taskId: string }>("task.submit", {
          project: "demo",
          nodeId: "alpha",
        });
        expect(submitted.taskId).toBe("demo/alpha");
        const view = await client.call<Record<string, unknown>>("task.get", {
          taskId: "demo/alpha",
        });
        expect(view.specHash).toMatch(/^[0-9a-f]{64}$/);

        const failure = await client
          .call("task.submit", { project: "demo", nodeId: "ghost" })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(RpcFailure);
        expect((failure as RpcFailure).code).toBe(RPC_ERROR_CODES.notFound);
      } finally {
        client.close();
      }
    });
  });
});
