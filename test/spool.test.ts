import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "bun:test";
import { readNewPaneEvents, titleHookCommand, writeHookScript } from "../src/spool";

test("readNewPaneEvents only advances past complete lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-spool-"));
  const path = join(dir, "idle.panes");
  try {
    writeFileSync(path, "%1\n%2\n%3");
    const first = readNewPaneEvents(path, 0);
    expect(first.panes).toEqual(["%1", "%2"]);
    expect(first.offset).toBe(Buffer.byteLength("%1\n%2\n"));

    const second = readNewPaneEvents(path, first.offset);
    expect(second.panes).toEqual([]);
    expect(second.offset).toBe(Buffer.byteLength("%1\n%2\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readNewPaneEvents resets after truncation", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-spool-"));
  const path = join(dir, "idle.panes");
  try {
    writeFileSync(path, "%1\n%2\n");
    const first = readNewPaneEvents(path, 0);
    writeFileSync(path, "%3\n");
    const second = readNewPaneEvents(path, first.offset);
    expect(second.panes).toEqual(["%3"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeHookScript appends its argument", () => {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-spool-"));
  const spool = join(dir, "idle.panes");
  const script = join(dir, "on-idle.sh");
  try {
    writeHookScript(script, spool);
    const result = Bun.spawnSync(["sh", script, "%42"]);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(spool, "utf8")).toBe("%42\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("titleHookCommand guards on the idle title marker", () => {
  const hook = titleHookCommand("/tmp/on-idle.sh");
  expect(hook).toContain("#{m:*π >*,#{pane_title}}");
  expect(hook).toContain("run-shell -b");
  expect(hook).toContain("#{hook_pane}");
});
