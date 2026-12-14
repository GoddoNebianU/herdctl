import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmbeddedHost,
  RpcFailure,
  type ApprovalDecideResult,
  type ApprovalView,
  type AuthorizationResult,
  type GuardCheckResult,
} from "../packages/daemon/src/index";
import { openStore, sha256 } from "../packages/store/src/index";
import {
  AUDIT_EVENT_TYPES,
  type CapabilityManifest,
  type SandboxAssessment,
  type TaskEvent,
} from "../packages/core/src/index";
import { isObject } from "../packages/core/src/validate";

const NOW = Date.parse("2026-12-14T00:00:00.000Z");
const NONE_SANDBOX: SandboxAssessment = {
  v: 1,
  mode: "none",
  available: false,
  isolation: "none",
  bwrapPath: null,
  userNamespaces: null,
  reasons: ["test host has no bwrap"],
  checkedAt: new Date(NOW).toISOString(),
};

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
    sandbox: NONE_SANDBOX,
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

interface CapabilityResponse {
  manifest: CapabilityManifest;
  manifestHash: string;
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

describe("capability interface", () => {
  test("the daemon compiles role capabilities from the registered plan", async () => {
    const { host, dir, tasks } = await fixture();
    const result = await host.call<CapabilityResponse>("policy.manifest", { taskId: tasks.build });
    expect(result.manifest.subject).toBe("implement");
    expect(result.manifest.attempt).toBe(0);
    expect(result.manifest.filesystem.write).toEqual([`${dir}/src`]);
    expect(result.manifestHash).toHaveLength(64);

    const inside = await host.call<{ allowed: boolean; decision: string }>("policy.check", {
      taskId: tasks.build,
      capability: "worktree.write",
      path: "src/terrain.ts",
    });
    expect(inside.allowed).toBe(true);
    expect(inside.decision).toBe("allow");

    const outside = await host.call<{ allowed: boolean; reason: string }>("policy.check", {
      taskId: tasks.build,
      capability: "worktree.write",
      path: "lib/terrain.ts",
    });
    expect(outside.allowed).toBe(false);
    expect(outside.reason).toContain("outside worktree.write roots");

    const granted = await host.call<CapabilityResponse>("policy.grant", { taskId: tasks.build });
    expect(granted.manifest.grants).toContain("worktree.write");

    const events = await audit(host, { taskId: tasks.build });
    expect(events.some((entry) => entry.event.type === "capability.denied")).toBe(true);
    expect(events.some((entry) => entry.event.type === "capability.granted")).toBe(true);
    expect(events.some((entry) => entry.event.type === "scope.violation")).toBe(true);
  });

  test("unknown capabilities are denied and verifiers cannot write", async () => {
    const { host, tasks } = await fixture();
    const unknown = await host.call<{ allowed: boolean; reason: string }>("policy.check", {
      taskId: tasks.build,
      capability: "root.everything",
    });
    expect(unknown.allowed).toBe(false);
    expect(unknown.reason).toContain("unknown capability");

    const verify = await host.call<CapabilityResponse>("policy.manifest", { taskId: tasks.gate });
    expect(verify.manifest.subject).toBe("verify");
    expect(verify.manifest.filesystem.write).toEqual([]);
    const write = await host.call<{ allowed: boolean }>("policy.check", {
      taskId: tasks.gate,
      capability: "worktree.write",
      path: "src/a.ts",
    });
    expect(write.allowed).toBe(false);
  });

  test("push without an approval is refused, then allowed once with a token", async () => {
    const { host, tasks } = await fixture();
    const refused = await host.call<AuthorizationResult>("policy.authorize", {
      taskId: tasks.land,
      capability: "git.push",
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(refused.allowed).toBe(false);
    expect(refused.requiresApproval).toBe(true);

    const request = await requestPush(host, tasks.land);
    const decision = await grant(host, request.approvalId);
    expect(decision.token).toBeTruthy();
    const allowed = await host.call<AuthorizationResult>("policy.authorize", {
      taskId: tasks.land,
      capability: "git.push",
      approvalToken: decision.token,
      identity: "agent:build",
      scope: ["origin/main"],
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.approval?.action).toBe("push");

    await reject(
      host.call("policy.authorize", {
        taskId: tasks.land,
        capability: "git.push",
        approvalToken: decision.token,
        identity: "agent:build",
        scope: ["origin/main"],
        actor: { kind: "agent", id: "agent:build" },
      }),
      "approval_replayed",
    );
  });

  test("a write outside the scope escalates only with an explicit approval", async () => {
    const { host, tasks } = await fixture();
    const refused = await host.call<AuthorizationResult>("policy.authorize", {
      taskId: tasks.build,
      capability: "worktree.write",
      path: "lib/terrain.ts",
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(refused.allowed).toBe(false);
    expect(refused.requiresApproval).toBe(true);

    const request = await host.call<ApprovalView>("approval.request", {
      taskId: tasks.build,
      attempt: 0,
      action: "scope",
      identity: "agent:build",
      scope: ["lib/terrain.ts"],
      ttlSeconds: 60,
      actor: { kind: "agent", id: "agent:build" },
    });
    const decision = await grant(host, request.approvalId);
    const allowed = await host.call<AuthorizationResult>("policy.authorize", {
      taskId: tasks.build,
      capability: "worktree.write",
      path: "lib/terrain.ts",
      identity: "agent:build",
      approvalToken: decision.token,
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.approval?.action).toBe("scope");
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

  test("secret access consumes a secret approval and is audited", async () => {
    const { host, tasks } = await fixture();
    const request = await host.call<ApprovalView>("approval.request", {
      taskId: tasks.build,
      attempt: 0,
      action: "secret",
      identity: "agent:build",
      scope: ["NPM_TOKEN"],
      ttlSeconds: 60,
      actor: { kind: "agent", id: "agent:build" },
    });
    const decision = await grant(host, request.approvalId);
    const access = await host.call<{ approvalId: string; name: string }>("secret.access", {
      taskId: tasks.build,
      attempt: 0,
      name: "NPM_TOKEN",
      identity: "agent:build",
      token: decision.token,
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(access.name).toBe("NPM_TOKEN");
    expect(access.approvalId).toBe(request.approvalId);
    const events = await audit(host, { taskId: tasks.build });
    expect(events.some((entry) => entry.event.type === "approval.used")).toBe(true);
    expect(events.some((entry) => entry.event.type === "secret.accessed")).toBe(true);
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

describe("guard and audit", () => {
  test("the guard blocks a catastrophe and records the audit event", async () => {
    const { host, dir, tasks } = await fixture();
    const blocked = await host.call<GuardCheckResult>("guard.check", {
      command: "rm -rf /",
      cwd: dir,
      writableRoots: [dir],
      taskId: tasks.build,
      attempt: 0,
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(blocked.decision).toBe("block");
    expect(blocked.effective).toBe("block");
    expect(blocked.bypassable).toBe(false);

    const benign = await host.call<GuardCheckResult>("guard.check", {
      command: "git status",
      cwd: dir,
      writableRoots: [dir],
      taskId: tasks.build,
      attempt: 0,
    });
    expect(benign.decision).toBe("allow");

    const events = await audit(host, { taskId: tasks.build });
    const guardEvents = events.filter((entry) => entry.event.type === "guard.blocked");
    expect(guardEvents).toHaveLength(1);
    const guardEvent = guardEvents[0]!.event;
    if (guardEvent.type !== "guard.blocked") throw new Error("expected guard.blocked");
    expect(guardEvent.payload.rule).toBe("destructive_system_path");
    expect(guardEvent.payload.decision).toBe("block");
  });

  test("an approval waives approval_required but never a block", async () => {
    const { host, dir, tasks } = await fixture();
    const command = "git push origin main";
    const commandHash = sha256(command);
    const request = await host.call<ApprovalView>("approval.request", {
      taskId: tasks.land,
      attempt: 0,
      action: "guard.bypass",
      identity: "agent:build",
      scope: [commandHash],
      ttlSeconds: 60,
      actor: { kind: "agent", id: "agent:build" },
    });
    const decision = await grant(host, request.approvalId);

    const waived = await host.call<GuardCheckResult>("guard.check", {
      command,
      cwd: dir,
      writableRoots: [dir],
      taskId: tasks.land,
      attempt: 0,
      identity: "agent:build",
      approvalToken: decision.token,
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(waived.effective).toBe("allow");
    expect(waived.approval?.action).toBe("guard.bypass");

    const catastrophic = "rm -rf /";
    const catHash = sha256(catastrophic);
    const catRequest = await host.call<ApprovalView>("approval.request", {
      taskId: tasks.land,
      attempt: 0,
      action: "guard.bypass",
      identity: "agent:build",
      scope: [catHash],
      ttlSeconds: 60,
      actor: { kind: "agent", id: "agent:build" },
    });
    const catDecision = await grant(host, catRequest.approvalId);
    const stillBlocked = await host.call<GuardCheckResult>("guard.check", {
      command: catastrophic,
      cwd: dir,
      writableRoots: [dir],
      taskId: tasks.land,
      attempt: 0,
      identity: "agent:build",
      approvalToken: catDecision.token,
      actor: { kind: "agent", id: "agent:build" },
    });
    expect(stillBlocked.decision).toBe("block");
    expect(stillBlocked.effective).toBe("block");
  });

  test("sandbox absence is exposed and recorded on the attempt", async () => {
    const { host, tasks } = await fixture();
    const status = await host.call<{ assessment: SandboxAssessment }>("sandbox.status", {});
    expect(status.assessment.mode).toBe("none");
    expect(status.assessment.available).toBe(false);

    const assessed = await host.call<{ assessment: SandboxAssessment }>("sandbox.assess", {
      taskId: tasks.build,
      attempt: 0,
      actor: { kind: "daemon", id: "sandbox" },
    });
    expect(assessed.assessment.mode).toBe("none");

    const view = await host.call<{ sandbox: string | null }>("task.get", { taskId: tasks.build });
    expect(view.sandbox).toBe("none");
    const events = await audit(host, { taskId: tasks.build });
    const sandboxEvent = events.find((entry) => entry.event.type === "sandbox.assessed");
    expect(sandboxEvent).toBeDefined();
    if (sandboxEvent!.event.type !== "sandbox.assessed") throw new Error("missing sandbox event");
    expect(sandboxEvent!.event.payload.available).toBe(false);
  });

  test("audit defaults to security events and stays append-only", async () => {
    const { host, dir, tasks } = await fixture();
    await host.call("guard.check", {
      command: "rm -rf /",
      cwd: dir,
      taskId: tasks.build,
      attempt: 0,
    });
    const events = await audit(host);
    expect(events.length).toBeGreaterThan(0);
    for (const entry of events) {
      expect((AUDIT_EVENT_TYPES as readonly string[]).includes(entry.event.type)).toBe(true);
    }
    expect(events.some((entry) => entry.event.type === "task.created")).toBe(false);

    const offsets = events.map((entry) => entry.offset);
    expect([...offsets].sort((left, right) => left - right)).toEqual(offsets);
  });
});

describe("audit tamper detection", () => {
  test("editing a security event breaks the existing hash chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-tamper-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "events.db");
    const host = EmbeddedHost.open({
      dbPath,
      now: () => new Date(NOW).toISOString(),
      startedAt: new Date(NOW).toISOString(),
      sandbox: NONE_SANDBOX,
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
      await host.call("guard.check", {
        command: "rm -rf /",
        cwd: dir,
        taskId: "policy/build",
        attempt: 0,
      });
    } finally {
      host.close();
    }

    const db = new Database(dbPath);
    const row = db
      .query("SELECT offset, record FROM events WHERE type = 'guard.blocked' LIMIT 1")
      .get() as { offset: number; record: string } | null;
    expect(row).not.toBeNull();
    const parsed: unknown = JSON.parse(row!.record);
    if (!isObject(parsed) || !isObject(parsed.payload)) throw new Error("unexpected record shape");
    parsed.payload.detail = "tampered";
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
