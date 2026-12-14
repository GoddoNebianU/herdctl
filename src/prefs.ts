import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HerdError } from "./errors";
import { DEFAULT_PLAN_BUDGET } from "../packages/core/src/plan";
import { shellQuote } from "./shell";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type Preferences = Record<string, JsonValue>;
export type PreferenceSource = "default" | "file";

/** Minutes `run` waits for the scheduler to settle; the run timeout budget. */
export const SETTLE_MINUTES_KEY = "orchestration.run.settleMinutes";
export const DEFAULT_SETTLE_MINUTES = 15;

/** Default per-node budget applied when a plan or node omits a narrower cap. */
export const PLAN_MAX_TURNS_KEY = "orchestration.plan.maxTurns";
export const PLAN_MAX_MINUTES_KEY = "orchestration.plan.maxMinutes";

export const DEFAULT_PREFERENCES: Readonly<Preferences> = Object.freeze({
  [SETTLE_MINUTES_KEY]: DEFAULT_SETTLE_MINUTES,
  [PLAN_MAX_TURNS_KEY]: DEFAULT_PLAN_BUDGET.maxTurns,
  [PLAN_MAX_MINUTES_KEY]: DEFAULT_PLAN_BUDGET.maxMinutes,
  "orchestration.roots": [],
  "change.policy": "propose a change, get approval, then delegate the edit; never self-edit",
  "games.ui.defaultLanguage": "en",
  "games.ui.languageToggle": true,
  "games.readme.defaultLanguage": "en",
  "games.readme.translations": ["zh-CN"],
  "games.readme.chineseFile": "README.zh-CN.md",
  "games.deploy": "github-pages",
  "games.pages.base": "relative",
});

export function isValidSettleMinutes(value: JsonValue): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function isValidPlanBudgetLimit(value: JsonValue): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function planBudgetFromEntries(
  entries: readonly PreferenceEntry[],
): { maxTurns: number; maxMinutes: number } {
  const turns = entries.find((entry) => entry.key === PLAN_MAX_TURNS_KEY);
  const minutes = entries.find((entry) => entry.key === PLAN_MAX_MINUTES_KEY);
  return {
    maxTurns:
      turns !== undefined && isValidPlanBudgetLimit(turns.value)
        ? turns.value
        : DEFAULT_PLAN_BUDGET.maxTurns,
    maxMinutes:
      minutes !== undefined && isValidPlanBudgetLimit(minutes.value)
        ? minutes.value
        : DEFAULT_PLAN_BUDGET.maxMinutes,
  };
}

export interface PreferenceEntry {
  key: string;
  value: JsonValue;
  source: PreferenceSource;
}

export interface PreferenceList {
  path: string;
  entries: PreferenceEntry[];
}

export interface ResolvedPreference extends PreferenceEntry {
  path: string;
}

export interface UnsetResult {
  path: string;
  key: string;
  /** True when the key existed in the user file. */
  existed: boolean;
  value: JsonValue | null;
  source: PreferenceSource | null;
}

export interface EditResult {
  path: string;
  edited: boolean;
  editor: string | null;
}

function cloneValue(value: JsonValue): JsonValue {
  return structuredClone(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value === "object") return Object.values(value).every(isJsonValue);
  return false;
}

export function defaultPreferences(): Preferences {
  const values: Preferences = {};
  for (const [key, value] of Object.entries(DEFAULT_PREFERENCES)) {
    values[key] = cloneValue(value);
  }
  return values;
}

export function preferencesPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HERDCTL_PREFERENCES_PATH;
  if (override) return resolve(override);
  const configHome =
    env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0
      ? env.XDG_CONFIG_HOME
      : join(env.HOME || homedir(), ".config");
  return join(configHome, "herdctl", "preferences.json");
}

export function readPreferencesFile(path: string): Preferences {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HerdError(`invalid preferences JSON at ${path}: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HerdError(`preferences must be a JSON object: ${path}`);
  }
  const values: Preferences = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!isJsonValue(value)) {
      throw new HerdError(`invalid JSON value for preference "${key}" in ${path}`);
    }
    values[key] = value;
  }
  return values;
}

export function writePreferences(path: string, values: Preferences): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new HerdError(`failed to write ${path}: ${message}`);
  }
}

export function ensurePreferences(path = preferencesPath()): { path: string; created: boolean } {
  if (existsSync(path)) return { path, created: false };
  writePreferences(path, defaultPreferences());
  return { path, created: true };
}

export function listPreferences(path = preferencesPath()): PreferenceList {
  const file = readPreferencesFile(path);
  const keys = [...new Set([...Object.keys(DEFAULT_PREFERENCES), ...Object.keys(file)])];
  const entries = keys.map((key): PreferenceEntry => {
    const inFile = Object.hasOwn(file, key);
    const value = inFile ? file[key]! : DEFAULT_PREFERENCES[key]!;
    return {
      key,
      value: cloneValue(value),
      source: inFile ? "file" : "default",
    };
  });
  return { path, entries };
}

export function getPreference(key: string, path = preferencesPath()): ResolvedPreference {
  const list = listPreferences(path);
  const entry = list.entries.find((candidate) => candidate.key === key);
  if (!entry) throw new HerdError(`unknown preference "${key}"; run herdctl prefs list`);
  return { path: list.path, ...entry };
}

export function parsePreferenceValue(raw: string): JsonValue {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isJsonValue(parsed)) return parsed;
  } catch {
    return trimmed;
  }
  return trimmed;
}

export function setPreference(
  key: string,
  value: JsonValue,
  path = preferencesPath(),
): ResolvedPreference {
  if (!key.trim()) throw new HerdError("preference key is empty");
  if (!isJsonValue(value)) throw new HerdError(`preference "${key}" is not JSON-serializable`);
  ensurePreferences(path);
  const file = readPreferencesFile(path);
  file[key] = cloneValue(value);
  writePreferences(path, file);
  return { path, key, value: cloneValue(value), source: "file" };
}

export function unsetPreference(key: string, path = preferencesPath()): UnsetResult {
  if (!key.trim()) throw new HerdError("preference key is empty");
  ensurePreferences(path);
  const file = readPreferencesFile(path);
  const existed = Object.hasOwn(file, key);
  if (existed) {
    delete file[key];
    writePreferences(path, file);
  }
  const hasDefault = Object.hasOwn(DEFAULT_PREFERENCES, key);
  return {
    path,
    key,
    existed,
    value: hasDefault ? cloneValue(DEFAULT_PREFERENCES[key]!) : null,
    source: hasDefault ? "default" : null,
  };
}

export function formatPreferenceValue(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function editPreferences(
  path = preferencesPath(),
  env: NodeJS.ProcessEnv = process.env,
): EditResult {
  ensurePreferences(path);
  const editor = env.EDITOR?.trim() || env.VISUAL?.trim();
  if (!editor) return { path, edited: false, editor: null };
  const result = Bun.spawnSync(["sh", "-c", `${editor} ${shellQuote(path)}`], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = result.exitCode ?? 1;
  if (code !== 0) throw new HerdError(`editor exited with code ${code}`);
  return { path, edited: true, editor };
}
