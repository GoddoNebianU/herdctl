import { describe, expect, test } from "bun:test";
import type { AgentStatus } from "../src/agents";
import { buildIdleMessage, idleTransitions } from "../src/notify";

function makeAgent(overrides: Partial<AgentStatus>): AgentStatus {
  return {
    name: "a",
    target: "%1",
    paneId: "%1",
    session: "a",
    window: "a:0",
    windowIndex: 0,
    windowName: "a",
    paneIndex: 0,
    pid: 100,
    dir: "/tmp/a",
    command: "bun",
    title: "π > a",
    task: "build a thing",
    state: "idle",
    contextPct: 4.2,
    costUsd: 0.07,
    lastLine: "⎋ Running build",
    attached: false,
    capturedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("idleTransitions", () => {
  test("emits only non-idle to idle", () => {
    const previous = new Map([
      ["%1", "busy" as const],
      ["%2", "idle" as const],
      ["%4", "unknown" as const],
    ]);
    const current = [
      makeAgent({ target: "%1", state: "idle" }),
      makeAgent({ target: "%2", state: "idle" }),
      makeAgent({ target: "%3", state: "idle" }),
      makeAgent({ target: "%4", state: "idle" }),
    ];
    expect(idleTransitions(previous, current).map((agent) => agent.target)).toEqual(["%1", "%4"]);
  });
});

describe("buildIdleMessage", () => {
  test("summarizes one agent", () => {
    const message = buildIdleMessage([makeAgent({ name: "hcr", elapsed: "12m" })]);
    expect(message).toContain("[herdctl] hcr is idle");
    expect(message).toContain("hcr 12m ctx 4.2% cost $0.07");
    expect(message).toContain("last: ⎋ Running build");
    expect(message).toContain("herdctl digest <name>");
  });

  test("batches several agents", () => {
    const message = buildIdleMessage([
      makeAgent({ name: "hcr", target: "%1" }),
      makeAgent({ name: "pvz", target: "%2" }),
    ]);
    expect(message).toContain("[herdctl] 2 agents idle");
    expect(message).toContain("- hcr ");
    expect(message).toContain("- pvz ");
  });
});
