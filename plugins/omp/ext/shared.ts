/**
 * Shared plumbing for the herdctl omp plugin.
 *
 * Everything here is a thin wrapper over the herdctl CLI or a pure function.
 * The plugin never re-implements status/wait/send parsing: `--json` output is
 * the protocol, and every CLI failure becomes `{ok:false, code, stderr}`.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

// ---------------------------------------------------------------------------
// Minimal structural types for the omp extension API.
//
// The plugin is loaded by omp, which provides the real ExtensionAPI. Importing
// its package types would make this directory depend on omp's install layout,
// so only the surface used below is declared. `import type` is erased at load.
// ---------------------------------------------------------------------------

export interface OmpAgentIdentity {
  kind: "main" | "sub";
  id: string;
  name: string;
  depth: number;
  parentId?: string;
}

export interface OmpSessionManager {
  getSessionId(): string;
  getSessionFile?(): string | undefined;
  getHeader?(): { forkTrigger?: string } | undefined;
}

export interface OmpContext {
  cwd: string;
  agent: OmpAgentIdentity;
  sessionManager: OmpSessionManager;
}

export interface OmpToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
  isError?: boolean;
}

export interface OmpToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  defaultInactive?: boolean;
  loadMode?: "essential" | "discoverable";
  approval?: "read" | "write" | "exec";
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: OmpToolResult) => void) | undefined,
    ctx: OmpContext,
  ): Promise<OmpToolResult>;
}

export interface OmpBeforeAgentStartEvent {
  type: "before_agent_start";
  reason: "prompt" | "revive";
  prompt: string;
  systemPrompt: string[];
}

export interface OmpAgentEndEvent {
  type: "agent_end";
  willContinue?: boolean;
  awaitingAsyncWork?: boolean;
}

export interface OmpToolCallEvent {
  type: "tool_call";
  toolName: string;
  input: Record<string, unknown>;
}

export interface OmpToolCallResult {
  block?: boolean;
  reason?: string;
}

/** arktype's callable surface as used by these extensions. */
export type ArkTypeFactory = (input: string | Record<string, unknown>) => unknown;

export interface OmpExtensionAPI {
  logger: {
    debug(message: string, data?: unknown): void;
    info?(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
    error(message: string, data?: unknown): void;
  };
  /** Injected schema builders; only arktype is used here. */
  arktype: ArkTypeFactory;
  on(event: "session_start", handler: (event: unknown, ctx: OmpContext) => unknown): void;
  on(event: "before_agent_start", handler: (event: OmpBeforeAgentStartEvent, ctx: OmpContext) => unknown): void;
  on(event: "agent_end", handler: (event: OmpAgentEndEvent, ctx: OmpContext) => unknown): void;
  on(event: "tool_call", handler: (event: OmpToolCallEvent, ctx: OmpContext) => unknown): void;
  on(event: string, handler: (event: unknown, ctx: OmpContext) => unknown): void;
  registerTool(definition: OmpToolDefinition): void;
  getActiveTools(): string[];
  getAllTools(): Array<{ name: string }>;
  setActiveTools(names: string[]): Promise<void>;
  sendMessage(message: unknown, options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): void;
}

// ---------------------------------------------------------------------------
// CLI execution
// ---------------------------------------------------------------------------

export interface HerdResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface HerdRunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  bin?: string;
}

export function herdctlBin(env: Record<string, string | undefined> = process.env): string {
  const configured = env.HERDCTL_BIN?.trim();
  return configured && configured.length > 0 ? configured : "herdctl";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the CLI without a shell. Never throws: spawn failures are structured. */
export async function runHerdctl(args: string[], options: HerdRunOptions = {}): Promise<HerdResult> {
  const bin = options.bin ?? herdctlBin();
  const timeoutMs = options.timeoutMs ?? 15_000;
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn({
      cmd: [bin, ...args],
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return {
      ok: false,
      code: null,
      stdout: "",
      stderr: `herdctl unavailable (${bin}): ${errorMessage(error)}; install herdctl or set HERDCTL_BIN`,
    };
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);

  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return {
      ok: code === 0 && !timedOut,
      code: timedOut ? null : code,
      stdout,
      stderr: timedOut ? `herdctl ${args.join(" ")} timed out after ${timeoutMs}ms` : stderr,
      timedOut,
    };
  } catch (error) {
    return { ok: false, code: null, stdout: "", stderr: errorMessage(error) };
  } finally {
    clearTimeout(timer);
  }
}

export interface JsonParse<T> {
  ok: true;
  value: T;
}

export interface JsonParseFailure {
  ok: false;
  error: string;
  snippet: string;
}

/** Parse CLI JSON, keeping only a short snippet on failure. */
export function parseJson<T = unknown>(text: string): JsonParse<T> | JsonParseFailure {
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
      snippet: truncateText(text.trim(), 200).text,
    };
  }
}

// ---------------------------------------------------------------------------
// Output budget
// ---------------------------------------------------------------------------

export interface TruncatedText {
  text: string;
  truncated: boolean;
  bytes: number;
}

/** Truncate to a UTF-8 byte budget without splitting a code point. */
export function truncateText(text: string, maxBytes: number, suffix = " …[truncated]"): TruncatedText {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { text, truncated: false, bytes };

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  const raw = Buffer.from(text, "utf8").subarray(0, budget).toString("utf8");
  let cut = raw;
  while (cut.endsWith("\uFFFD")) cut = cut.slice(0, -1);
  return { text: cut + suffix, truncated: true, bytes };
}

export function stringifyCompact(value: unknown, maxBytes = 8_192): string {
  return truncateText(JSON.stringify(value), maxBytes).text;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function resolveUserPath(path: string, cwd: string): string {
  const expanded = expandHome(path);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

/**
 * Resolve symlinks where the path exists, and where it does not, resolve the
 * nearest existing ancestor and re-append the missing tail. This keeps guards
 * from being fooled by `missing/../outside` or a symlinked parent.
 */
export function realpathLoose(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return resolve(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      tail.push(basename(current));
      current = parent;
    }
  }
}

/** True when `target` is `root` itself or below it. Prefix siblings do not match. */
export function isWithin(root: string, target: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  const r = resolvedRoot === sep ? resolvedRoot : resolvedRoot.replace(/\/$/u, "");
  const t = resolvedTarget === sep ? resolvedTarget : resolvedTarget.replace(/\/$/u, "");
  return t === r || t.startsWith(r + sep);
} 

export function pathInsideAny(roots: readonly string[], target: string): boolean {
  return roots.some((root) => isWithin(root, target));
}

/**
 * Write roots from the environment.
 * - unset: current worktree (HERD_WORKTREE or cwd)
 * - set but empty: no roots (read-only)
 * - set: colon-separated paths, resolved and symlink-normalized
 */
export function writeRootsFor(env: Record<string, string | undefined>, cwd: string): string[] {
  const raw = env.HERD_WRITE_ROOTS;
  if (raw !== undefined) {
    const roots = raw
      .split(":")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => realpathLoose(resolveUserPath(part, cwd)));
    return [...new Set(roots)];
  }
  const fallback = env.HERD_WORKTREE?.trim() || cwd;
  return [realpathLoose(resolveUserPath(fallback, cwd))];
}

// ---------------------------------------------------------------------------
// Herd context detection
// ---------------------------------------------------------------------------

export interface HerdSession {
  active: boolean;
  managed: boolean;
  role: string;
  mode: string;
  cwd: string;
  writeRoots: string[];
}

export function findMarker(start: string, names: readonly string[], maxDepth = 8): string | undefined {
  let current = resolve(start);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    for (const name of names) {
      const candidate = join(current, name);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function preferencesFile(env: Record<string, string | undefined>): string {
  if (env.HERDCTL_PREFERENCES_PATH) return resolveUserPath(env.HERDCTL_PREFERENCES_PATH, process.cwd());
  const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(configHome, "herdctl", "preferences.json");
}

/** `orchestration.roots` from the prefs file, without shelling out. */
export function preferenceRoots(env: Record<string, string | undefined> = process.env): string[] {
  try {
    const raw = JSON.parse(readFileSync(preferencesFile(env), "utf8")) as Record<string, unknown>;
    const roots = raw["orchestration.roots"];
    if (Array.isArray(roots)) {
      return roots.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
    }
    if (typeof roots === "string" && roots.trim().length > 0) return [roots];
  } catch {
    // Preferences are optional; absence means no extra roots.
  }
  return [];
}

export function detectHerdSession(cwd: string, env: Record<string, string | undefined> = process.env): HerdSession {
  const mode = env.HERD_MODE ?? "observe";
  const base = (active: boolean, managed: boolean): HerdSession => ({
    active,
    managed,
    role: env.HERD_ROLE ?? (managed ? "implement" : "orchestrator"),
    mode,
    cwd,
    writeRoots: writeRootsFor(env, cwd),
  });

  if (mode === "off") return base(false, false);

  const managed = Boolean(env.HERD_AGENT_NAME?.trim());
  if (managed) return base(true, true);

  if (env.HERD_PLAN?.trim()) return base(true, false);

  const marker =
    findMarker(cwd, [".herd"]) ??
    findMarker(cwd, [join("plans", "default.json"), join(".herd", "plan.json")]);
  if (marker) return base(true, false);

  for (const root of preferenceRoots(env)) {
    const resolvedRoot = realpathLoose(resolveUserPath(root, cwd));
    if (isWithin(resolvedRoot, realpathLoose(cwd))) return base(true, false);
  }

  return base(false, false);
}

// ---------------------------------------------------------------------------
// State and output paths
// ---------------------------------------------------------------------------

export function herdStateDir(env: Record<string, string | undefined> = process.env): string {
  if (env.HERD_STATE_DIR?.trim()) return resolveUserPath(env.HERD_STATE_DIR, process.cwd());
  const stateHome = env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateHome, "herdctl");
}

export function orchestrationDir(env: Record<string, string | undefined> = process.env): string {
  if (env.HERD_ORCH_DIR?.trim()) return resolveUserPath(env.HERD_ORCH_DIR, process.cwd());
  const dataHome = env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(dataHome, "herdctl", "orchestration");
}

export function cacheDir(env: Record<string, string | undefined> = process.env): string {
  const cacheHome = env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(cacheHome, "herdctl");
}

export function idleLogPath(env: Record<string, string | undefined> = process.env): string {
  return env.HERD_IDLE_LOG?.trim() || join(cacheDir(env), "idle.jsonl");
}

/** Existing notify hook format: one `%pane` per line. */
export function paneSpoolPath(env: Record<string, string | undefined> = process.env): string {
  return env.HERDCTL_SPOOL?.trim() || join(cacheDir(env), "idle.panes");
}

// ---------------------------------------------------------------------------
// Tool result helpers
// ---------------------------------------------------------------------------

export function textResult(text: string, details?: unknown, isError = false): OmpToolResult {
  const result: OmpToolResult = { content: [{ type: "text", text }] };
  if (details !== undefined) result.details = details;
  if (isError) result.isError = true;
  return result;
}

export function jsonResult(value: unknown, maxBytes = 8_192, isError = false): OmpToolResult {
  return textResult(stringifyCompact(value, maxBytes), value, isError);
}

/** Canonical object guard for parsed CLI JSON. Fields stay `unknown`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Structured CLI failure with short stderr and no full stdout. */
export function cliFailure(tool: string, result: HerdResult, extra: Record<string, unknown> = {}): OmpToolResult {
  const stderr = truncateText((result.stderr || `${tool} failed`).trim(), 600).text;
  const stdout = truncateText(result.stdout.trim(), 300).text;
  const payload = {
    ok: false,
    code: result.code,
    stderr,
    ...(stdout ? { stdout } : {}),
    ...extra,
  };
  return jsonResult(payload, 2_048, true);
}

export function usageFailure(tool: string, message: string): OmpToolResult {
  return jsonResult({ ok: false, code: "usage", stderr: `${tool}: ${message}` }, 1_024, true);
}

export function parseFailure(tool: string, failure: JsonParseFailure): OmpToolResult {
  return jsonResult(
    { ok: false, code: "parse", stderr: `${tool}: invalid JSON from herdctl: ${failure.error}`, snippet: failure.snippet },
    1_024,
    true,
  );
}

export function isNoAgents(output: string): boolean {
  return /^no omp agents in tmux\s*$/iu.test(output.trim());
}

export function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
