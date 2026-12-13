import { describe, expect, test } from "bun:test";
import { paneLabel } from "../src/agents";
import type { Pane } from "../src/tmux";

function pane(overrides: Partial<Pane>): Pane {
  return {
    session: "s",
    windowIndex: 0,
    windowName: "s",
    paneIndex: 0,
    paneId: "%1",
    pid: 1,
    command: "bun",
    path: "/tmp/s",
    attached: false,
    title: "π > s",
    ...overrides,
  };
}

describe("paneLabel", () => {
  test("uses the standalone session for a linked pane", () => {
    const panes = [
      pane({ session: "games", windowIndex: 1, windowName: "hcr", paneId: "%10", pid: 10, path: "/tmp/hcr" }),
      pane({ session: "hcr", windowIndex: 0, windowName: "hcr", paneId: "%10", pid: 10, path: "/tmp/hcr" }),
      pane({ session: "games", windowIndex: 3, windowName: "planewar", paneId: "%12", pid: 12, path: "/tmp/plane" }),
      pane({ session: "planewar", windowIndex: 0, windowName: "planewar", paneId: "%12", pid: 12, path: "/tmp/plane" }),
    ];
    expect(paneLabel(panes[0]!, panes)).toBe("hcr");
    expect(paneLabel(panes[2]!, panes)).toBe("planewar");
  });

  test("keeps a group label when the pane has no standalone twin", () => {
    const panes = [
      pane({ session: "group", windowIndex: 1, windowName: "one", paneId: "%20", pid: 20 }),
      pane({ session: "group", windowIndex: 2, windowName: "two", paneId: "%21", pid: 21 }),
    ];
    expect(paneLabel(panes[0]!, panes)).toBe("group:1");
  });

  test("uses a plain session name for a single-window session", () => {
    const panes = [pane({ session: "solo", paneId: "%30", pid: 30 })];
    expect(paneLabel(panes[0]!, panes)).toBe("solo");
  });
});
