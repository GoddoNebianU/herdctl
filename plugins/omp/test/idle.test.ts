import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendIdleEvent, type IdleEvent } from "../ext/idle";

const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herd-idle-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function event(pane: string | null): IdleEvent {
  return {
    ts: "2026-12-13T10:00:00.000Z",
    pane,
    session: "hcr",
    cwd: "/repo/.herd-worktrees/project/hcr",
    status: "idle",
    reason: "agent_end",
  };
}

describe("idle spool", () => {
  test("writes one JSONL record and the legacy pane line", () => {
    const dir = tempDir();
    const log = join(dir, "idle.jsonl");
    const spool = join(dir, "idle.panes");
    appendIdleEvent(event("%12"), log, spool);

    const record = JSON.parse(readFileSync(log, "utf8").trim());
    expect(record).toEqual(event("%12"));
    expect(readFileSync(spool, "utf8")).toBe("%12\n");
  });

  test("without a tmux pane only the JSONL record is written", () => {
    const dir = tempDir();
    const log = join(dir, "idle.jsonl");
    const spool = join(dir, "idle.panes");
    appendIdleEvent(event(null), log, spool);

    expect(JSON.parse(readFileSync(log, "utf8").trim()).pane).toBeNull();
    expect(() => readFileSync(spool, "utf8")).toThrow();
  });

  test("multiple events append as separate lines", () => {
    const dir = tempDir();
    const log = join(dir, "idle.jsonl");
    const spool = join(dir, "idle.panes");
    appendIdleEvent(event("%1"), log, spool);
    appendIdleEvent(event("%2"), log, spool);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
    expect(readFileSync(spool, "utf8")).toBe("%1\n%2\n");
  });
});
