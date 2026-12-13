import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_PREFERENCES,
  defaultPreferences,
  ensurePreferences,
  getPreference,
  listPreferences,
  parsePreferenceValue,
  preferencesPath,
  readPreferencesFile,
  setPreference,
  unsetPreference,
  writePreferences,
} from "../src/prefs";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("preferences", () => {
  test("seeds the user file with every default on first use", () => {
    const dir = tempDir("herdctl-prefs-seed-");
    const path = join(dir, "config", "preferences.json");
    try {
      const seeded = ensurePreferences(path);
      expect(seeded.created).toBe(true);
      expect(existsSync(path)).toBe(true);

      const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      expect(Object.keys(raw).sort()).toEqual(Object.keys(DEFAULT_PREFERENCES).sort());
      expect(raw["games.ui.defaultLanguage"]).toBe("en");
      expect(raw["games.ui.languageToggle"]).toBe(true);
      expect(raw["games.readme.translations"]).toEqual(["zh-CN"]);
      expect(raw["games.pages.base"]).toBe("relative");

      const list = listPreferences(path);
      expect(list.path).toBe(path);
      expect(list.entries.every((entry) => entry.source === "file")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("merges file values over defaults and reports sources", () => {
    const dir = tempDir("herdctl-prefs-merge-");
    const path = join(dir, "preferences.json");
    try {
      writeFileSync(
        path,
        JSON.stringify({
          "games.deploy": "cloudflare",
          "custom.extra": { nested: 1 },
        }),
      );
      const list = listPreferences(path);
      const deploy = list.entries.find((entry) => entry.key === "games.deploy");
      const language = list.entries.find((entry) => entry.key === "games.ui.defaultLanguage");
      const extra = list.entries.find((entry) => entry.key === "custom.extra");

      expect(deploy).toEqual({ key: "games.deploy", value: "cloudflare", source: "file" });
      expect(language).toEqual({
        key: "games.ui.defaultLanguage",
        value: "en",
        source: "default",
      });
      expect(extra?.source).toBe("file");
      expect(extra?.value).toEqual({ nested: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("set overrides, get reads, and unset reveals the default", () => {
    const dir = tempDir("herdctl-prefs-set-");
    const path = join(dir, "preferences.json");
    try {
      ensurePreferences(path);
      const set = setPreference("games.deploy", "cloudflare", path);
      expect(set).toEqual({ path, key: "games.deploy", value: "cloudflare", source: "file" });
      expect(getPreference("games.deploy", path).value).toBe("cloudflare");

      const reset = unsetPreference("games.deploy", path);
      expect(reset.removed).toBe(true);
      expect(reset.source).toBe("default");
      expect(reset.value).toBe("github-pages");
      expect(getPreference("games.deploy", path).value).toBe("github-pages");
      expect(Object.hasOwn(readPreferencesFile(path), "games.deploy")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("set and unset preserve unknown keys", () => {
    const dir = tempDir("herdctl-prefs-preserve-");
    const path = join(dir, "preferences.json");
    try {
      writePreferences(path, { "custom.keep": "yes", "games.deploy": "cloudflare" });
      setPreference("games.pages.base", "./", path);
      let raw = readPreferencesFile(path);
      expect(raw["custom.keep"]).toBe("yes");
      expect(raw["games.deploy"]).toBe("cloudflare");

      const removed = unsetPreference("custom.keep", path);
      expect(removed.removed).toBe(true);
      expect(removed.source).toBeNull();
      expect(removed.value).toBeNull();
      raw = readPreferencesFile(path);
      expect(Object.hasOwn(raw, "custom.keep")).toBe(false);
      expect(raw["games.pages.base"]).toBe("./");
      expect(readdirSync(dirname(path))).toEqual(["preferences.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses JSON scalars, arrays, objects, and falls back to text", () => {
    expect(parsePreferenceValue("true")).toBe(true);
    expect(parsePreferenceValue("3.5")).toBe(3.5);
    expect(parsePreferenceValue('"en"')).toBe("en");
    expect(parsePreferenceValue("en")).toBe("en");
    expect(parsePreferenceValue('["zh-CN"]')).toEqual(["zh-CN"]);
    expect(parsePreferenceValue('{"nested":1}')).toEqual({ nested: 1 });

    const dir = tempDir("herdctl-prefs-json-");
    const path = join(dir, "preferences.json");
    try {
      setPreference("games.ui.languageToggle", parsePreferenceValue("false"), path);
      setPreference("games.readme.translations", parsePreferenceValue('["zh-CN","ja"]'), path);
      expect(getPreference("games.ui.languageToggle", path).value).toBe(false);
      expect(getPreference("games.readme.translations", path).value).toEqual(["zh-CN", "ja"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves the config path and supports a read-only view", () => {
    expect(preferencesPath({ XDG_CONFIG_HOME: "/tmp/xdg-test" })).toBe(
      "/tmp/xdg-test/herdctl/preferences.json",
    );
    expect(preferencesPath({ HERDCTL_PREFERENCES_PATH: "/tmp/custom.json" })).toBe(
      "/tmp/custom.json",
    );

    const dir = tempDir("herdctl-prefs-readonly-");
    const path = join(dir, "missing.json");
    try {
      const list = listPreferences(path);
      expect(existsSync(path)).toBe(false);
      expect(list.entries.length).toBe(Object.keys(DEFAULT_PREFERENCES).length);
      expect(list.entries.every((entry) => entry.source === "default")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defaultPreferences returns an independent copy", () => {
    const first = defaultPreferences();
    const translations = first["games.readme.translations"];
    expect(Array.isArray(translations)).toBe(true);
    if (Array.isArray(translations)) translations.push("ja");
    const second = defaultPreferences();
    expect(second["games.readme.translations"]).toEqual(["zh-CN"]);
  });
});
