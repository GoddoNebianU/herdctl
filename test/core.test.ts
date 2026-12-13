import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "../src/tmux";
import { inspectWorkspace } from "../src/workspace";

describe("shellQuote", () => {
  test("quotes apostrophes safely", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  test("round-trips through sh", () => {
    const value = `a b 'c' $d "e"`;
    const result = Bun.spawnSync(["sh", "-c", `printf %s ${shellQuote(value)}`]);
    expect(result.stdout.toString()).toBe(value);
  });
});

describe("inspectWorkspace", () => {
  test("counts files while skipping node_modules", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-ws-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite", build: "vite build" } }));
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "main.ts"), "console.log(1)\n");
      mkdirSync(join(dir, "node_modules"));
      writeFileSync(join(dir, "node_modules", "ignored.js"), "x".repeat(1000));
      mkdirSync(join(dir, "dist"));
      writeFileSync(join(dir, "dist", "bundle.js"), "x".repeat(1000));

      const info = inspectWorkspace(dir);
      expect(info.files).toBe(2);
      expect(info.hasPackage).toBe(true);
      expect(info.hasNodeModules).toBe(true);
      expect(info.hasDist).toBe(true);
      expect(info.scripts).toContain("build");
      expect(info.newest?.path).toMatch(/package\.json|src\/main\.ts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
