import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmbeddedHost,
  RPC_ERROR_CODES,
  RpcFailure,
  type ApprovalDecideResult,
  type ApprovalView,
} from "../packages/daemon/src/index";
import { openStore } from "../packages/store/src/index";
import { AUDIT_EVENT_TYPES, type TaskEvent } from "../packages/core/src/index";
import { isObject } from "../packages/core/src/validate";

const NOW = Date.parse("2026-12-14T00:00:00.000Z");

interface Fixture {
  host: EmbeddedHost;
  dir: string;
  clock: { value: number };
  tasks: { build: string; gate: string; land: string };
}

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const action of cleanup.splice(0)) action();
});

async function fixture(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { value: NOW };
  const host = EmbeddedHost.open({
    dbPath: join(dir, "events.db"),
    now: () => new Date(clock.value).toISOString(),
    startedAt: new Date(NOW).toISOString(),
    verifyStore: false,
  });
  cleanup.push(() => host.close());
  const plan = {
    version: 1,
    project: "policy",
    nodes: [
      {
        id: "build",
        title: "Build",
        role: "implement",
        read_scope: ["."],
        write_scope: ["src/"],
        worktree: ".",
      },
      {
        id: "gate",
        title: "Gate",
        role: "verify",
        needs: ["build"],
        read_scope: ["."],
        worktree: ".",
      },
      {
        id: "land",
        title: "Land",
        role: "integrate",
        needs: ["gate"],
        read_scope: ["."],
        write_scope: [],
        worktree: ".",
      },
    ],
  };
  await host.call("plan.register", { plan, path: join(dir, "plan.json") });
  for (const nodeId of ["build", "gate", "land"]) {
    await host.call("task.submit", {
      project: "policy",
      nodeId,
      actor: { kind: "human", id: "tester" },
    });
  }
  return {
    host,
    dir,
    clock,
    tasks: { build: "policy/build", gate: "policy/gate", land: "policy/land" },
  };
}

interface AuditEntry {
  offset: number;
  event: TaskEvent;
}

async function audit(host: EmbeddedHost, params: Record<string, unknown> = {}): Promise<AuditEntry[]> {
  const result = await host.call<{ events: AuditEntry[] }>("audit.query", params);
  return result.events;
}

function failureCode(error: unknown): string | null {
  if (!(error instanceof RpcFailure)) return null;
  const data = error.data;
  if (typeof data !== "object" || data === null || !("code" in data)) return null;
  return typeof data.code === "string" ? data.code : null;
}

async function reject(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcFailure);
    expect(failureCode(error)).toBe(code);
    return;
  }
  throw new Error(`expected rejection with ${code}`);
}

async function requestPush(
  host: EmbeddedHost,
  taskId: string,
  identity = "agent:build",
  scope: string[] = ["origin/main"],
  ttlSeconds = 60,
): Promise<ApprovalView> {
  return host.call<ApprovalView>("approval.request", {
    taskId,
    attempt: 0,
    action: "push",
    identity,
    scope,
    reason: "ship it",
    ttlSeconds,
    actor: { kind: "agent", id: identity },
  });
}

async function grant(
  host: EmbeddedHost,
  approvalId: string,
  actor = { kind: "human" as const, id: "reviewer" },
): Promise<ApprovalDecideResult> {
  return host.call<ApprovalDecideResult>("approval.decide", {
    approvalId,
    decision: "approved",
    reason: "checked",
    actor,
  });
}

describe("approval service surface", () => {
  test("deleted policy, guard, secret, sandbox and report methods are absent", async () => {
    const { host } = await fixture();
    for (const removed of [
      "policy.manifest",
      "policy.check",
      "policy.grant",
      "policy.authorize",
      "guard.check",
      "secret.access",
      "sandbox.status",
      "sandbox.assess",
      "task.report",
    ]) {
      try {
        await host.call(removed, {});
        throw new Error(`expected ${removed} to be absent`);
      } catch (error) {
        if (!(error instanceof RpcFailure)) throw error;
        expect(error.code).toBe(RPC_ERROR_CODES.methodNotFound);
      }
    }
    for (const kept of [
      "approval.request",
      "approval.decide",
      "approval.use",
      "approval.list",
      "approval.expire",
      "audit.query",
    ]) {
      try {
        await host.call(kept, {});
      } catch (error) {
        if (!(error instanceof RpcFailure)) throw error;
        expect(error.code).not.toBe(RPC_ERROR_CODES.methodNotFound);
      }
    }
  });
});

describe("approval lifecycle", () => {
  test("a token is single-use and its raw value is never logged", async () => {
    const { host, tasks } = await fixture();
    const request = await requestPush(host, tasks.build);
    expect(request.status).toBe("requested");
    expect(request.expiresAt > request.requestedAt).toBe(true);

    const decision = await grant(host, request.approvalId);
    const token = decision.token;
    expect(token).toBeTruthy();
    const logText = JSON.stringify(await audit(host, { taskId: tasks.build }));
    expect(logText).not.toContain(token!);
    expect(logText).toContain("tokenHash");

    const used = await host.call<{ approvalId: string }>("approval.use", {
      token,
      taskId: tasks.build,
      attempt: 0,
      action: "push",
      scope: ["origin/main"],
      identity: "agent:build",
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(used.approvalId).toBe(request.approvalId);

    const before = (await audit(host, { taskId: tasks.build })).length;
    await reject(
      host.call("approval.use", {
        token,
        taskId: tasks.build,
        attempt: 0,
        action: "push",
        scope: ["origin/main"],
        identity: "agent:build",
      }),
      "approval_replayed",
    );
    expect((await audit(host, { taskId: tasks.build })).length).toBe(before);

    const list = await host.call<ApprovalView[]>("approval.list", { taskId: tasks.build });
    expect(list[0]?.status).toBe("used");
  });

  test("concurrent uses consume the token exactly once", async () => {
    const { host, tasks } = await fixture();
    const request = await requestPush(host, tasks.build);
    const decision = await grant(host, request.approvalId);
    const params = {
      token: decision.token,
      taskId: tasks.build,
      attempt: 0,
      action: "push",
      scope: ["origin/main"],
      identity: "agent:build",
    };
    const results = await Promise.allSettled([
      host.call("approval.use", params),
      host.call("approval.use", params),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(failureCode(rejected[0]!.reason)).toBe("approval_replayed");
  });

  test("wrong identity or scope fails without consuming the token", async () => {
    const { host, tasks } = await fixture();
    const request = await requestPush(host, tasks.build);
    const decision = await grant(host, request.approvalId);

    await reject(
      host.call("approval.use", {
        token: decision.token,
        taskId: tasks.build,
        attempt: 0,
        action: "push",
        scope: ["origin/main"],
        identity: "agent:other",
      }),
      "approval_identity_mismatch",
    );
    await reject(
      host.call("approval.use", {
        token: decision.token,
        taskId: tasks.build,
        attempt: 0,
        action: "push",
        scope: ["origin/dev"],
        identity: "agent:build",
      }),
      "approval_scope_mismatch",
    );

    const used = await host.call<{ approvalId: string }>("approval.use", {
      token: decision.token,
      taskId: tasks.build,
      attempt: 0,
      action: "push",
      scope: ["origin/main"],
      identity: "agent:build",
    });
    expect(used.approvalId).toBe(request.approvalId);
  });

  test("expired approvals are refused and recorded", async () => {
    const { host, clock, tasks } = await fixture();
    const request = await requestPush(host, tasks.build, "agent:build", ["origin/main"], 1);
    const decision = await grant(host, request.approvalId);
    clock.value += 2000;
    await reject(
      host.call("approval.use", {
        token: decision.token,
        taskId: tasks.build,
        attempt: 0,
        action: "push",
        scope: ["origin/main"],
        identity: "agent:build",
      }),
      "approval_expired",
    );
    const events = await audit(host, { taskId: tasks.build });
    expect(events.some((entry) => entry.event.type === "approval.expired")).toBe(true);
  });

  test("only a human (or a distinct verifier for completion) may decide", async () => {
    const { host, tasks } = await fixture();
    const request = await requestPush(host, tasks.build);
    await reject(
      host.call("approval.decide", {
        approvalId: request.approvalId,
        decision: "approved",
        actor: { kind: "agent", id: "agent:reviewer" },
      }),
      "approval_identity_forbidden",
    );
  });

  test("a token from attempt 0 cannot authorize attempt 1", async () => {
    const { host, tasks } = await fixture();
    const request = await requestPush(host, tasks.build);
    const decision = await grant(host, request.approvalId);
    await host.call("task.cancel", { taskId: tasks.build, reason: "restart" });
    await host.call("task.retry", { taskId: tasks.build, reason: "retry" });
    const view = await host.call<{ attempt: number }>("task.get", { taskId: tasks.build });
    expect(view.attempt).toBe(1);
    await reject(
      host.call("approval.use", {
        token: decision.token,
        taskId: tasks.build,
        attempt: 1,
        action: "push",
        scope: ["origin/main"],
        identity: "agent:build",
      }),
      "approval_attempt_mismatch",
    );
  });

  test("a token cannot authorize another task", async () => {
    const { host, tasks } = await fixture();
    const request = await requestPush(host, tasks.build);
    const decision = await grant(host, request.approvalId);
    await reject(
      host.call("approval.use", {
        token: decision.token,
        taskId: tasks.gate,
        attempt: 0,
        action: "push",
        scope: ["origin/main"],
        identity: "agent:build",
      }),
      "approval_unknown",
    );
  });
});

describe("audit", () => {
  test("audit defaults to approval events and stays append-only", async () => {
    const { host, tasks } = await fixture();
    const request = await requestPush(host, tasks.build);
    await grant(host, request.approvalId);
    const events = await audit(host);
    expect(events.length).toBeGreaterThan(0);
    for (const entry of events) {
      expect((AUDIT_EVENT_TYPES as readonly string[]).includes(entry.event.type)).toBe(true);
    }
    expect(events.some((entry) => entry.event.type === "task.created")).toBe(false);
    const offsets = events.map((entry) => entry.offset);
    expect([...offsets].sort((left, right) => left - right)).toEqual(offsets);
  });

  test("editing a security event breaks the existing hash chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-tamper-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "events.db");
    const host = EmbeddedHost.open({
      dbPath,
      now: () => new Date(NOW).toISOString(),
      startedAt: new Date(NOW).toISOString(),
      verifyStore: false,
    });
    try {
      await host.call("plan.register", {
        plan: {
          version: 1,
          project: "policy",
          nodes: [{ id: "build", title: "Build", role: "implement", worktree: "." }],
        },
        path: join(dir, "plan.json"),
      });
      await host.call("task.submit", { project: "policy", nodeId: "build" });
      const request = await host.call<ApprovalView>("approval.request", {
        taskId: "policy/build",
        attempt: 0,
        action: "push",
        identity: "agent:build",
        scope: ["origin/main"],
        ttlSeconds: 60,
        actor: { kind: "agent", id: "agent:build" },
      });
      await host.call("approval.decide", {
        approvalId: request.approvalId,
        decision: "approved",
        actor: { kind: "human", id: "reviewer" },
      });
    } finally {
      host.close();
    }

    const db = new Database(dbPath);
    const row = db
      .query("SELECT offset, record FROM events WHERE type = 'approval.requested' LIMIT 1")
      .get() as { offset: number; record: string } | null;
    expect(row).not.toBeNull();
    const parsed: unknown = JSON.parse(row!.record);
    if (!isObject(parsed) || !isObject(parsed.payload)) throw new Error("unexpected record shape");
    parsed.payload.reason = "tampered";
    db.run("UPDATE events SET record = ? WHERE offset = ?", [JSON.stringify(parsed), row!.offset]);
    db.close();

    const store = openStore(dbPath, { verifyChain: false, verifyProjection: false });
    try {
      const chain = store.verifyChain();
      expect(chain.ok).toBe(false);
      const codes = chain.diagnosis.map((entry) => entry.code);
      expect(codes).toContain("hash_mismatch");
      expect(codes).toContain("column_mismatch");
    } finally {
      store.close();
    }
  });
});
