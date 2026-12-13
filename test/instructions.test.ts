import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInstructions, formatInstructions } from "../src/instructions";

describe("instructions", () => {
  test("builds the text and JSON bootstrap shape", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-instructions-"));
    const path = join(dir, "preferences.json");
    try {
      writeFileSync(
        path,
        JSON.stringify({
          "games.ui.defaultLanguage": "fr",
          "custom.flag": true,
        }),
      );
      const report = buildInstructions(path);

      expect(Object.keys(report).sort()).toEqual(["commands", "preferences", "principles"]);
      expect(report.principles.length).toBeGreaterThanOrEqual(5);
      expect(report.principles.length).toBeLessThanOrEqual(8);
      const principles = report.principles.join("\n");
      expect(principles).toContain("Delegate");
      expect(principles).toContain("Challenge assumptions");
      expect(principles).toContain("named tmux-backed omp session");

      expect(report.preferences.path).toBe(path);
      const language = report.preferences.entries.find(
        (entry) => entry.key === "games.ui.defaultLanguage",
      );
      expect(language).toEqual({
        key: "games.ui.defaultLanguage",
        value: "fr",
        source: "file",
      });
      const deploy = report.preferences.entries.find((entry) => entry.key === "games.deploy");
      expect(deploy?.source).toBe("default");

      const commands = report.commands.map((entry) => entry.command).join("\n");
      expect(commands).toContain("status --porcelain");
      expect(commands).toContain("digest");
      expect(commands).toContain("send");
      expect(commands).toContain("wait");
      expect(commands).toContain("notify");
      expect(commands).toContain("ship");
      expect(commands).toContain("pages");
      expect(commands).toContain("reflect");
      expect(commands).toContain("prefs");

      const text = formatInstructions(report);
      expect(text).toContain("herdctl instructions");
      expect(text).toContain(`Preferences: ${path}`);
      expect(text).toContain("games.ui.defaultLanguage = fr (file)");
      expect(text).toContain("Commands:");
      expect(text).toContain("herdctl status --porcelain");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is read-only when the preferences file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdctl-instructions-missing-"));
    const path = join(dir, "missing.json");
    try {
      const report = buildInstructions(path);
      expect(existsSync(path)).toBe(false);
      expect(report.preferences.entries.length).toBeGreaterThan(0);
      expect(report.preferences.entries.every((entry) => entry.source === "default")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
