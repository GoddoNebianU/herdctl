import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentStatus } from "../src/agents";
import {
  buildReflectReport,
  formatReflectText,
  inspectNotifyLog,
  inspectSpool,
} from "../src/reflect";
import type { RepoReadiness } from "../src/ship";
import type { Pane } from "../src/tmux";

function agent(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    name: "agent",
    target: "%1",
    paneId: "%1",
    session: "s",
    window: "s:1",
    windowIndex: 1,
    windowName: "w",
    paneIndex: 0,
    pid: 100,
    dir: "/tmp/project",
    command: "omp",
    title: "π > task",
    task: "task",
    state: "busy",
    attached: false,
    capturedAt: "2026-12-13T12:00:00.000Z",
    ...overrides,
  };
}

function pane(overrides: Partial<Pane> = {}): Pane {
  return {
    session: "s",
    windowIndex: 1,
    windowName: "w",
    paneIndex: 0,
    paneId: "%1",
    pid: 100,
    command: "omp",
    path: "/tmp/project",
    attached: false,
    title: "π > task",
    ...overrides,
  };
}

function readiness(dir: string, ready: boolean, issues: string[] = []): RepoReadiness {
  return {
    dir,
    git: ready,
    origin: ready ? "https://github.com/acme/demo.git" : null,
    license: ready,
    readme: ready,
    issues,
    ready,
  };
}

function baseInput(agents: AgentStatus[]) {
  return {
    agents,
    panes: agents.map((entry) =>
      pane({ paneId: entry.paneId, pid: entry.pid, path: entry.dir, title: entry.title }),
    ),
    hookInstalled: true,
    spoolPath: "/tmp/spool",
    spoolEvents: 3,
    spoolLastEventAgeSeconds: 10,
    notifyPath: "/tmp/notify.jsonl",
    notify: { present: true, events: 2, lastEventAgeSeconds: 5, recent: [] },
  };
}

describe("buildReflectReport", () => {
  test("summarizes cost, context, duplicates, and shipping gaps", () => {
    const agents = [
      agent({
        name: "hcr",
        state: "busy",
        dir: "/tmp/hcr",
        costUsd: 0.05,
        contextPct: 8,
        elapsed: "14m",
      }),
      agent({
        name: "pvz",
        state: "idle",
        dir: "/tmp/pvz",
        costUsd: 0.27,
        contextPct: 26.3,
        elapsed: "44m",
        paneId: "%2",
        pid: 200,
      }),
    ];
    const report = buildReflectReport({
      ...baseInput(agents),
      panes: [
        pane({ paneId: "%1", pid: 100, session: "games", title: "π > hcr" }),
        pane({ paneId: "%1", pid: 100, session: "games-group", title: "π > hcr" }),
        pane({ paneId: "%2", pid: 200, title: "π > pvz" }),
      ],
      readiness: {
        "/tmp/hcr": readiness("/tmp/hcr", true),
        "/tmp/pvz": readiness("/tmp/pvz", false, [
          "missing LICENSE",
          "missing README.md",
          "not a git repository",
        ]),
      },
      hookInstalled: false,
      spoolEvents: 0,
      spoolLastEventAgeSeconds: null,
      notify: { present: false, events: 0, lastEventAgeSeconds: null, recent: [] },
    });

    expect(report.totals.agents).toBe(2);
    expect(report.totals.busy).toBe(1);
    expect(report.totals.idle).toBe(1);
    expect(report.totals.costUsd).toBeCloseTo(0.32, 5);
    expect(report.totals.maxContextPct).toBe(26.3);
    expect(report.duplicates).toContain("pane %1 is linked in 2 entries (games:1, games-group:1)");
    expect(report.hook.healthy).toBe(false);

    const suggestions = report.suggestions.join("\n");
    expect(suggestions).toContain("title hook is not installed");
    expect(suggestions).toContain("pvz is idle at 26.3% context");
    expect(suggestions).toContain("missing LICENSE");
    expect(suggestions).toContain("herdctl ship");
  });

  test("healthy operations produce no suggestions", () => {
    const dir = "/tmp/healthy";
    const agents = [agent({ name: "hcr", dir, state: "busy", costUsd: 0.1, contextPct: 42 })];
    const report = buildReflectReport({
      ...baseInput(agents),
      readiness: { [dir]: readiness(dir, true) },
      panes: [pane({ paneId: "%1", pid: 100, path: dir })],
    });
    expect(report.hook.healthy).toBe(true);
    expect(report.duplicates).toEqual([]);
    expect(report.suggestions).toEqual([]);
    expect(formatReflectText(report)).toContain("suggestions: none");
  });

  test("stale spool and notify logs produce evidence-based suggestions", () => {
    const dir = "/tmp/stale";
    const report = buildReflectReport({
      ...baseInput([agent({ name: "hcr", dir, state: "busy" })]),
      readiness: { [dir]: readiness(dir, true) },
      hookInstalled: true,
      spoolEvents: 4,
      spoolLastEventAgeSeconds: 7200,
      notify: { present: true, events: 0, lastEventAgeSeconds: null, recent: [] },
    });
    expect(report.hook.healthy).toBe(false);
    const suggestions = report.suggestions.join("\n");
    expect(suggestions).toContain("spool last changed 2h ago");
    expect(suggestions).toContain("notify log has none");
  });

  test("reports no agents without inventing costs", () => {
    const report = buildReflectReport({
      ...baseInput([]),
      hookInstalled: false,
      spoolEvents: 0,
      spoolLastEventAgeSeconds: null,
      notify: { present: false, events: 0, lastEventAgeSeconds: null, recent: [] },
    });
    expect(report.agents).toEqual([]);
    expect(report.totals).toEqual({
      agents: 0,
      busy: 0,
      idle: 0,
      costUsd: 0,
      maxContextPct: null,
    });
    expect(report.suggestions.join("\n")).toContain("no omp agents found");
  });
});

describe("inspectSpool", () => {
  test("counts complete pane events and reports the last age", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-reflect-spool-"));
    const path = join(dir, "idle.panes");
    try {
      writeFileSync(path, "%1\n%2\nnot-an-event\n");
      const now = Date.now();
      const summary = inspectSpool(path, now);
      expect(summary.events).toBe(2);
      expect(summary.lastEventAgeSeconds).toBeGreaterThanOrEqual(0);
      expect(summary.lastEventAgeSeconds).toBeLessThan(5);
      expect(inspectSpool(join(dir, "missing"), now)).toEqual({
        events: 0,
        lastEventAgeSeconds: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("inspectNotifyLog", () => {
  test("counts JSONL events and uses the newest timestamp", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-reflect-notify-"));
    const path = join(dir, "idle.jsonl");
    const now = Date.now();
    try {
      writeFileSync(
        path,
        [
          JSON.stringify({ at: new Date(now - 120_000).toISOString(), event: "idle" }),
          JSON.stringify({ at: new Date(now - 60_000).toISOString(), event: "notified" }),
          "not-json",
        ].join("\n"),
      );
      const summary = inspectNotifyLog(path, now);
      expect(summary.present).toBe(true);
      expect(summary.events).toBe(2);
      expect(summary.lastEventAgeSeconds).toBeGreaterThanOrEqual(59);
      expect(summary.lastEventAgeSeconds).toBeLessThanOrEqual(61);
      expect(summary.recent.map((entry) => entry.event)).toEqual(["idle", "notified"]);
      expect(inspectNotifyLog(join(dir, "missing"), now)).toEqual({
        present: false,
        events: 0,
        lastEventAgeSeconds: null,
        recent: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
