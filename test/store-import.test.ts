import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  nodeToJson,
  validatePlan,
  type Plan,
} from "../packages/core/src/index";
import {
  exportLegacyView,
  importLegacyState,
  openStore,
  sha256,
  type LegacyImportResult,
  type LegacyNodeStateView,
  type LegacyRunStateView,
} from "../packages/store/src/index";

const NOW = "2026-12-15T00:00:00.000Z";
const FIXTURES = join(import.meta.dir, "fixtures");

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

function loadPlan(): Plan {
  const validation = validatePlan(readJson("legacy-plan-v1.json"));
  expect(validation.errors).toEqual([]);
  expect(validation.plan).not.toBeNull();
  return validation.plan as Plan;
}

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-import-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runImport(dir: string, name: string): { store: ReturnType<typeof openStore>; result: LegacyImportResult } {
  const store = openStore(join(dir, `${name}.db`));
  const result = importLegacyState(store, {
    state: readJson("legacy-state-v1.json"),
    plan: loadPlan(),
    statePath: "state/legacy-demo.json",
    now: NOW,
  });
  return { store, result };
}

describe("v1 state import", () => {
  test("imports deterministically from the real fixture", () => {
    withTempDir((dir) => {
      const first = runImport(dir, "a");
      const second = runImport(dir, "b");
      try {
        expect(first.store.projectionDump()).toBe(second.store.projectionDump());
        expect(keysOf(first.store)).toEqual(keysOf(second.store));
        expect(first.result.imported).toEqual(second.result.imported);
        expect(first.result.sourceHash).toBe(second.result.sourceHash);
        expect(first.result.blocked).toEqual(["legacy demo/broken", "legacy demo/ghost"]);
        expect(first.result.diagnostics).toBe(5);
        expect(first.result.imported.length).toBe(8);

        const plan = loadPlan();
        const alpha = plan.nodes.find((node) => node.id === "alpha");
        expect(alpha).toBeDefined();
        const created = first.store.readEvents({ taskId: "legacy demo/alpha" })[0];
        expect(created?.type).toBe("task.created");
        if (created?.type === "task.created") {
          expect(created.payload.specHash).toBe(
            sha256(canonicalJson(nodeToJson(alpha as NonNullable<typeof alpha>))),
          );
        }

        expect(first.store.getProjection("legacy demo/alpha")?.state).toBe("succeeded");
        expect(first.store.getProjection("legacy demo/alpha")?.attempt).toBe(2);
        expect(first.store.getProjection("legacy demo/beta")?.state).toBe("failed");
        expect(first.store.getProjection("legacy demo/gamma")?.state).toBe("queued");
        expect(first.store.getProjection("legacy demo/delta")?.state).toBe("blocked");
        expect(first.store.getProjection("legacy demo/epsilon")?.state).toBe("running");
        expect(first.store.getProjection("legacy demo/zeta")?.state).toBe("skipped");
        expect(first.store.getProjection("legacy demo/broken")?.state).toBe("blocked");
        expect(first.store.getProjection("legacy demo/ghost")?.state).toBe("blocked");

        const diagnostics = first.store.listDiagnostics("legacy demo");
        expect(diagnostics.map((entry) => entry.code).sort()).toEqual([
          "legacy_check_malformed",
          "legacy_corrupt",
          "legacy_corrupt",
          "legacy_corrupt",
          "legacy_corrupt",
        ]);
        const brokenReason = first.store.lastEventOf("legacy demo/broken");
        expect(brokenReason?.type).toBe("task.blocked");
        if (brokenReason?.type === "task.blocked") {
          expect(brokenReason.payload.reason).toContain("legacy_corrupt:");
        }
      } finally {
        first.store.close();
        second.store.close();
      }
    });
  });

  test("re-importing the same state appends no events and repeats no diagnostics", () => {
    withTempDir((dir) => {
      const { store, result } = runImport(dir, "events");
      try {
        const count = store.eventCount();
        const dump = store.projectionDump();
        const again = importLegacyState(store, {
          state: readJson("legacy-state-v1.json"),
          plan: loadPlan(),
          statePath: "state/legacy-demo.json",
          now: "2026-12-15T01:00:00.000Z",
        });
        expect(again.imported).toEqual(result.imported);
        expect(again.diagnostics).toBe(0);
        expect(store.eventCount()).toBe(count);
        expect(store.projectionDump()).toBe(dump);
        expect(store.listDiagnostics("legacy demo").length).toBe(5);
        expect(store.verifyChain().ok).toBe(true);
        expect(store.verifyProjection()).toEqual([]);
      } finally {
        store.close();
      }
    });
  });
});

function keysOf(store: ReturnType<typeof openStore>): string[] {
  return store
    .readEvents()
    .map((event) => `${event.taskId}:${event.seq}:${event.idempotencyKey}:${event.type}`);
}

describe("v1 export", () => {
  test("matches the expected v1 view", () => {
    withTempDir((dir) => {
      const { store } = runImport(dir, "export");
      try {
        const fixture = readJson("legacy-state-v1.json") as {
          planFile: string;
          planHash: string;
          createdAt: string;
          nodes: Record<string, { checks?: unknown[]; lastError?: string | null }>;
        };
        const nodes: Record<string, LegacyNodeStateView> = {
          alpha: {
            status: "done",
            attempts: 2,
            startedAt: "2026-12-01T10:05:00.000Z",
            endedAt: "2026-12-01T10:20:00.000Z",
            checks: fixture.nodes.alpha?.checks as LegacyNodeStateView["checks"],
            evidenceDir: "runs/legacy-demo/alpha/2",
            lastError: null,
            worktree: "/tmp/herdctl-wt/alpha",
            branch: "herd/alpha",
            commit: "abc1234",
            session: "herd-alpha",
          },
          beta: {
            status: "failed",
            attempts: 1,
            startedAt: "2026-12-01T10:30:00.000Z",
            endedAt: "2026-12-01T10:45:00.000Z",
            checks: fixture.nodes.beta?.checks as LegacyNodeStateView["checks"],
            evidenceDir: "runs/legacy-demo/beta/1",
            lastError: 'check "unit" exited 1',
            worktree: "/tmp/herdctl-wt/beta",
            branch: "herd/beta",
            commit: null,
            session: "herd-beta",
          },
          broken: {
            status: "blocked",
            attempts: 0,
            startedAt: null,
            endedAt: null,
            checks: [],
            evidenceDir: null,
            lastError:
              "legacy_corrupt: status 7 is not one of pending, running, done, failed, blocked, skipped; " +
              "attempts must be a non-negative integer, got undefined",
            worktree: null,
            branch: null,
            commit: null,
            session: null,
          },
          delta: {
            status: "blocked",
            attempts: 1,
            startedAt: "2026-12-01T11:10:00.000Z",
            endedAt: "2026-12-01T11:30:00.000Z",
            checks: fixture.nodes.delta?.checks as LegacyNodeStateView["checks"],
            evidenceDir: "runs/legacy-demo/delta/1",
            lastError: "gate human_approve requires an independent verifier or human; use task mark",
            worktree: "/tmp/herdctl-wt/delta",
            branch: "herd/delta",
            commit: "def5678",
            session: "herd-delta",
          },
          epsilon: {
            status: "running",
            attempts: 1,
            startedAt: "2026-12-02T09:00:00.000Z",
            endedAt: null,
            checks: [],
            evidenceDir: "runs/legacy-demo/epsilon/1",
            lastError: null,
            worktree: "/tmp/herdctl-wt/epsilon",
            branch: "herd/epsilon",
            commit: null,
            session: "herd-epsilon",
          },
          gamma: {
            status: "pending",
            attempts: 0,
            startedAt: null,
            endedAt: null,
            checks: [],
            evidenceDir: null,
            lastError: null,
            worktree: null,
            branch: null,
            commit: null,
            session: null,
          },
          ghost: {
            status: "blocked",
            attempts: 0,
            startedAt: null,
            endedAt: null,
            checks: [],
            evidenceDir: null,
            lastError: "legacy_corrupt: node entry must be an object",
            worktree: null,
            branch: null,
            commit: null,
            session: null,
          },
          zeta: {
            status: "skipped",
            attempts: 0,
            startedAt: null,
            endedAt: "2026-12-02T10:00:00.000Z",
            checks: [],
            evidenceDir: null,
            lastError: null,
            worktree: null,
            branch: null,
            commit: null,
            session: null,
          },
        };
        const expected: LegacyRunStateView = {
          version: 1,
          project: "legacy demo",
          planFile: fixture.planFile,
          planHash: fixture.planHash,
          createdAt: fixture.createdAt,
          updatedAt: "2026-12-02T12:00:00.000Z",
          nodes,
        };

        const count = store.eventCount();
        const exported = exportLegacyView(store, "legacy demo");
        expect(exported.state).toEqual(expected);
        expect(exported.json.endsWith("\n")).toBe(true);
        expect(JSON.parse(exported.json)).toEqual(expected);
        expect(store.eventCount()).toBe(count);
      } finally {
        store.close();
      }
    });
  });
});
