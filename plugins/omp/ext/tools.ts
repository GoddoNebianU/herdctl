/**
 * LLM-callable tools. Every tool shells out to `herdctl`; no status, wait or
 * send logic is reimplemented here. Failures are structured, never thrown.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cliFailure,
  isNoAgents,
  jsonResult,
  numberInRange,
  parseFailure,
  parseJson,
  runHerdctl,
  textResult,
  truncateText,
  usageFailure,
  herdStateDir,
  detectHerdSession,
  isRecord,
  type HerdResult,
  type OmpContext,
  type OmpExtensionAPI,
  type OmpToolDefinition,
  type OmpToolResult,
} from "./shared";

export const HERD_TOOL_NAMES = [
  "herd_status",
  "herd_digest",
  "herd_tail",
  "herd_prefs",
  "herd_reflect",
  "herd_plan",
  "herd_next",
  "herd_spawn",
  "herd_send",
  "herd_wait",
] as const;

const STATUS_BYTES = 4_096;
const DIGEST_BYTES = 8_192;
const TAIL_BYTES = 8_192;
const REFLECT_BYTES = 6_144;
const PLAN_BYTES = 8_192;
const SPAWN_BYTES = 3_072;
const SEND_BYTES = 2_048;
const WAIT_BYTES = 2_048;

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord);
}

function field(record: Record<string, unknown> | undefined, key: string): unknown {
  return record && key in record ? record[key] : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
  if (typeof value === "string") return [value];
  return [];
}

function formatPct(value: unknown): string {
  const numeric = asNumber(value);
  return numeric === undefined ? "-" : `${numeric.toFixed(1)}%`;
}

function formatUsd(value: unknown): string {
  const numeric = asNumber(value);
  return numeric === undefined ? "-" : `$${numeric.toFixed(2)}`;
}

function formatAgentLine(agent: Record<string, unknown>): string {
  const name = asString(field(agent, "name")) ?? "?";
  const state = asString(field(agent, "state")) ?? "?";
  const elapsed = asString(field(agent, "elapsed")) ?? "-";
  const dir = asString(field(agent, "dir")) ?? "-";
  const task = truncateText(asString(field(agent, "task")) ?? "", 60, "…").text;
  return `${name} ${state} ${elapsed} ctx ${formatPct(field(agent, "contextPct"))} cost ${formatUsd(field(agent, "costUsd"))} ${dir} :: ${task}`;
}

function workspaceBits(workspace: Record<string, unknown> | undefined): string {
  if (!workspace) return "";
  const files = asNumber(field(workspace, "files")) ?? 0;
  const bytes = asNumber(field(workspace, "bytes")) ?? 0;
  const flags = [
    field(workspace, "hasPackage") === true ? "pkg" : "no-pkg",
    field(workspace, "hasNodeModules") === true ? "deps" : "no-deps",
    field(workspace, "hasDist") === true ? "dist" : "no-dist",
  ];
  const scripts = stringList(field(workspace, "scripts")).slice(0, 4);
  if (scripts.length > 0) flags.push(`scripts:${scripts.join("/")}`);
  return `${files} files ${bytes}B ${flags.join(" ")}`;
}

// ---------------------------------------------------------------------------
// Argument builders (pure; unit-tested)
// ---------------------------------------------------------------------------

export function statusArgs(params: Record<string, unknown>): string[] {
  return ["status", "--json", ...stringList(params.agents)];
}

export function digestArgs(params: Record<string, unknown>): string[] {
  const agent = asString(params.agent);
  const lines = numberInRange(params.lines, 2, 1, 20);
  const args = ["digest", ...(agent ? [agent] : []), "--json", "--lines", String(lines)];
  if (params.files === false) args.push("--no-files");
  return args;
}

export function tailArgs(params: Record<string, unknown>): string[] {
  const agent = asString(params.agent) ?? "";
  const lines = numberInRange(params.lines, 40, 1, 80);
  const grep = asString(params.grep);
  return ["tail", agent, "--lines", String(lines), ...(grep ? ["--grep", grep] : [])];
}

export function prefsArgs(params: Record<string, unknown>): string[] {
  const key = asString(params.key)?.trim();
  return key ? ["prefs", "get", key, "--json"] : ["prefs", "list", "--json"];
}

export function reflectArgs(params: Record<string, unknown>): string[] {
  return ["reflect", ...stringList(params.agents), "--json"];
}

export function nextArgs(params: Record<string, unknown>): string[] {
  const file = asString(params.file);
  return ["task", "next", "--json", ...(file ? ["--file", file] : [])];
}

export function planArgs(params: Record<string, unknown>): string[][] {
  const file = asString(params.file);
  const fileArgs = file ? ["--file", file] : [];
  const node = asString(params.node)?.trim();
  if (node) return [["task", "show", node, "--json", ...fileArgs]];
  return [
    ["plan", "validate", "--json", ...fileArgs],
    ["task", "list", "--json", ...fileArgs],
  ];
}

export function sendArgs(params: Record<string, unknown>): string[] {
  const agent = asString(params.agent) ?? "";
  const text = asString(params.text) ?? "";
  const timeoutSeconds = numberInRange(params.timeoutSeconds, 600, 1, 3_600);
  const args = ["send", agent, text, "--json", "--timeout", String(timeoutSeconds)];
  if (params.wait !== false) args.push("--wait");
  // --force (queue) only when the caller explicitly asked to queue.
  if (params.queue === true) args.push("--force");
  return args;
}

export function waitArgs(params: Record<string, unknown>): string[] {
  const timeoutSeconds = numberInRange(params.timeoutSeconds, 300, 1, 600);
  const settle = numberInRange(params.settle, 2, 1, 5);
  return ["wait", ...stringList(params.agents), "--json", "--timeout", String(timeoutSeconds), "--settle", String(settle)];
}

export function spawnArgs(
  params: Record<string, unknown>,
  briefFile: string,
  dir: string,
  role: string,
  capabilities: { worktree: boolean; base: boolean },
): string[] {
  const name = asString(params.name) ?? "";
  const model = asString(params.model);
  const group = asString(params.group);
  const args = ["spawn", name, "--dir", dir, "--brief", briefFile, "--no-title", "--json"];
  args.push("--role", role);
  if (role === "implement") args.push("--worktree", dir);
  if (capabilities.base && asString(params.base)) args.push("--base", asString(params.base) as string);
  if (model) args.push("--model", model);
  if (group) args.push("--group", group);
  const env = [
    `HERD_AGENT_NAME=${name}`,
    `HERD_ROLE=${role}`,
    `HERD_REPO_ROOT=${dir}`,
    `HERD_WORKTREE=${dir}`,
    `HERD_WRITE_ROOTS=${role === "implement" ? dir : ""}`,
    `HERD_BRIEF=${briefFile}`,
  ];
  for (const entry of env) args.push("--env", entry);
  return args;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

async function herdStatus(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const result = await runHerdctl(statusArgs(params), { cwd: ctx.cwd, timeoutMs: 10_000 });
  if (!result.ok) return cliFailure("herd_status", result);
  if (!result.stdout.trim() || isNoAgents(result.stdout)) return jsonResult({ ok: true, agents: [] });
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_status", parsed);
  const agents = records(parsed.value);
  const text = agents.length === 0 ? "no agents" : agents.map(formatAgentLine).join("\n");
  return textResult(truncateText(text, STATUS_BYTES).text, { agents: agents.length });
}

async function herdDigest(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const result = await runHerdctl(digestArgs(params), { cwd: ctx.cwd, timeoutMs: 15_000 });
  if (!result.ok) return cliFailure("herd_digest", result);
  if (!result.stdout.trim() || isNoAgents(result.stdout)) return jsonResult({ ok: true, agents: [] });
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_digest", parsed);
  const agents = records(parsed.value);
  const lines: string[] = [];
  for (const agent of agents) {
    lines.push(formatAgentLine(agent));
    const workspace = field(agent, "workspace");
    const bits = isRecord(workspace) ? workspaceBits(workspace) : "";
    if (bits) lines.push(`  ${bits}`);
    const recent = stringList(field(agent, "recent")).slice(-2);
    if (recent.length > 0) lines.push(`  recent: ${truncateText(recent.join(" / "), 300).text}`);
  }
  return textResult(truncateText(lines.join("\n"), DIGEST_BYTES).text, { agents: agents.length });
}

async function herdTail(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const agent = asString(params.agent)?.trim();
  if (!agent) return usageFailure("herd_tail", "agent is required");
  const grep = asString(params.grep);
  if (!grep && params.lines === undefined) {
    return usageFailure("herd_tail", "pass grep (preferred) or an explicit lines value (1..80)");
  }
  const result = await runHerdctl(tailArgs(params), { cwd: ctx.cwd, timeoutMs: 10_000 });
  if (!result.ok) return cliFailure("herd_tail", result);
  const text = result.stdout.trim();
  if (!text || isNoAgents(text)) return textResult(grep ? "(no match)" : "(no output)");
  return textResult(truncateText(text, TAIL_BYTES).text);
}

async function herdPrefs(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const result = await runHerdctl(prefsArgs(params), { cwd: ctx.cwd, timeoutMs: 8_000 });
  if (!result.ok) return cliFailure("herd_prefs", result);
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_prefs", parsed);
  const key = asString(params.key)?.trim();
  if (key) return jsonResult({ ok: true, key, entry: parsed.value }, 2_048);
  const payload = parsed.value;
  const entries = records(isRecord(payload) ? field(payload, "entries") : undefined);
  const lines = entries.map((entry) => {
    const name = asString(field(entry, "key")) ?? "?";
    const value = field(entry, "value");
    const source = asString(field(entry, "source")) ?? "?";
    const rendered = typeof value === "string" ? value : JSON.stringify(value);
    return `${name} = ${rendered} (${source})`;
  });
  const path = isRecord(payload) ? asString(field(payload, "path")) : undefined;
  if (path) lines.push(`path: ${path}`);
  return textResult(truncateText(lines.join("\n"), 2_048).text);
}

async function herdReflect(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const result = await runHerdctl(reflectArgs(params), { cwd: ctx.cwd, timeoutMs: 20_000 });
  if (!result.ok) return cliFailure("herd_reflect", result);
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_reflect", parsed);
  const report = isRecord(parsed.value) ? parsed.value : {};
  const lines: string[] = [];
  const totals = field(report, "totals");
  if (isRecord(totals)) {
    lines.push(
      `totals: agents ${asNumber(field(totals, "agents")) ?? 0} busy ${asNumber(field(totals, "busy")) ?? 0} idle ${asNumber(field(totals, "idle")) ?? 0} cost ${formatUsd(field(totals, "costUsd"))} maxCtx ${formatPct(field(totals, "maxContextPct"))}`,
    );
  }
  const hook = field(report, "hook");
  if (isRecord(hook)) {
    lines.push(
      `hook: installed=${field(hook, "installed") === true} healthy=${field(hook, "healthy") === true} events=${asNumber(field(hook, "events")) ?? 0}`,
    );
  }
  for (const agent of records(field(report, "agents"))) {
    const shipping = field(agent, "shipping");
    const shippingReady = isRecord(shipping) ? field(shipping, "ready") === true : false;
    lines.push(
      `${asString(field(agent, "name")) ?? "?"} ${asString(field(agent, "state")) ?? "?"} ctx ${formatPct(field(agent, "contextPct"))} cost ${formatUsd(field(agent, "costUsd"))} ship-ready=${shippingReady}`,
    );
  }
  const suggestions = stringList(field(report, "suggestions"));
  if (suggestions.length > 0) lines.push(`suggestions: ${suggestions.join(" | ")}`);
  return textResult(truncateText(lines.join("\n") || "no report", REFLECT_BYTES).text);
}

async function herdPlan(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const calls = planArgs(params);
  if (asString(params.node)?.trim()) {
    const result = await runHerdctl(calls[0]!, { cwd: ctx.cwd, timeoutMs: 10_000 });
    if (!result.ok) return cliFailure("herd_plan", result);
    const parsed = parseJson(result.stdout);
    if (!parsed.ok) return parseFailure("herd_plan", parsed);
    return jsonResult({ ok: true, node: parsed.value }, PLAN_BYTES);
  }

  const validated = await runHerdctl(calls[0]!, { cwd: ctx.cwd, timeoutMs: 10_000 });
  if (!validated.ok) return cliFailure("herd_plan", validated);
  const validatedJson = parseJson(validated.stdout);
  if (!validatedJson.ok) return parseFailure("herd_plan", validatedJson);
  const summary = isRecord(validatedJson.value) ? validatedJson.value : {};

  const listed = await runHerdctl(calls[1]!, { cwd: ctx.cwd, timeoutMs: 10_000 });
  if (!listed.ok) return cliFailure("herd_plan", listed);
  const listedJson = parseJson(listed.stdout);
  if (!listedJson.ok) return parseFailure("herd_plan", listedJson);
  const nodes = records(listedJson.value);

  const counts = new Map<string, number>();
  const ready: string[] = [];
  for (const node of nodes) {
    const state = asString(field(node, "state")) ?? "unknown";
    counts.set(state, (counts.get(state) ?? 0) + 1);
    if (state === "ready") ready.push(asString(field(node, "id")) ?? "?");
  }
  const stateText = [...counts.entries()].map(([state, count]) => `${state} ${count}`).join(", ") || "no nodes";
  const rawErrors = field(summary, "errors");
  const rawWarnings = field(summary, "warnings");
  const errorCount = Array.isArray(rawErrors) ? rawErrors.length : 0;
  const warningCount = Array.isArray(rawWarnings) ? rawWarnings.length : 0;
  const lines = [
    `plan: ${asString(field(summary, "project")) ?? "(unknown)"} ok=${field(summary, "ok") === true} nodes=${asNumber(field(summary, "nodes")) ?? nodes.length} errors=${errorCount} warnings=${warningCount}`,
    `states: ${stateText}`,
    `ready: ${ready.length > 0 ? ready.join(", ") : "none"}`,
    `file: ${asString(field(summary, "file")) ?? "(default)"}`,
  ];
  return textResult(truncateText(lines.join("\n"), PLAN_BYTES).text, { ready: ready.length, nodes: nodes.length });
}

async function herdNext(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const result = await runHerdctl(nextArgs(params), { cwd: ctx.cwd, timeoutMs: 10_000 });
  if (!result.ok) return cliFailure("herd_next", result);
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_next", parsed);
  const ready = records(parsed.value).map((node) => ({
    id: asString(field(node, "id")),
    title: asString(field(node, "title")),
    role: asString(field(node, "role")),
    gate: asString(field(node, "gate")),
    worktree: asString(field(node, "worktree")),
    needs: stringList(field(node, "needs")),
    state: asString(field(node, "state")),
  }));
  return jsonResult({ ok: true, ready }, PLAN_BYTES);
}

const SPAWN_FLAGS = ["--role", "--env", "--no-title"] as const;

function spawnHelp(text: string): { worktree: boolean; base: boolean } {
  return { worktree: text.includes("--worktree"), base: text.includes("--base") };
}

async function herdSpawn(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const name = asString(params.name)?.trim() ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/u.test(name)) {
    return usageFailure("herd_spawn", "name must be 1-48 chars: letters, digits, dot, underscore, dash");
  }
  const repoInput = asString(params.repo)?.trim() || ctx.cwd;
  const dir = repoInput.startsWith("/") ? repoInput : join(ctx.cwd, repoInput);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return usageFailure("herd_spawn", `repo is not a directory: ${dir}`);
  }
  const role = asString(params.role) ?? "implement";
  if (!["implement", "research", "review"].includes(role)) {
    return usageFailure("herd_spawn", 'role must be "implement", "research" or "review"');
  }
  const briefText = asString(params.briefText);
  const briefPath = asString(params.briefPath)?.trim();
  if (!briefText && !briefPath) return usageFailure("herd_spawn", "pass briefText or briefPath");
  if (briefText && briefPath) return usageFailure("herd_spawn", "use briefText or briefPath, not both");
  let brief = briefText ?? "";
  if (briefPath) {
    try {
      brief = readFileSync(briefPath, "utf8").trim();
    } catch (error) {
      return usageFailure("herd_spawn", `cannot read briefPath: ${String(error)}`);
    }
  }
  if (!brief) return usageFailure("herd_spawn", "brief is empty");

  const help = await runHerdctl(["spawn", "--help"], { cwd: ctx.cwd, timeoutMs: 8_000 });
  if (!help.ok) return cliFailure("herd_spawn", help);
  const capabilities = spawnHelp(help.stdout + help.stderr);
  const missing: string[] = [];
  for (const flag of SPAWN_FLAGS) {
    if (!help.stdout.includes(flag)) missing.push(flag);
  }
  if (role === "implement" && !capabilities.worktree) missing.push("--worktree");
  if (asString(params.base) && !capabilities.base) missing.push("--base");
  if (missing.length > 0) {
    return jsonResult(
      {
        ok: false,
        code: "unimplemented",
        stderr: `this herdctl build lacks ${missing.join(", ")}; upgrade herdctl before using herd_spawn`,
        missing,
      },
      SPAWN_BYTES,
      true,
    );
  }

  const stateDir = herdStateDir();
  const briefDir = join(stateDir, "briefs");
  const briefFile = join(briefDir, `${name}.md`);
  try {
    mkdirSync(briefDir, { recursive: true });
    writeFileSync(briefFile, `${brief}\n`);
  } catch (error) {
    return usageFailure("herd_spawn", `cannot write brief: ${String(error)}`);
  }

  const result = await runHerdctl(spawnArgs(params, briefFile, dir, role, capabilities), {
    cwd: ctx.cwd,
    timeoutMs: 20_000,
  });
  if (!result.ok) return cliFailure("herd_spawn", result, { brief: briefFile });
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_spawn", parsed);
  const payload = isRecord(parsed.value) ? parsed.value : {};
  return jsonResult(
    {
      ok: true,
      agent: asString(field(payload, "name")) ?? name,
      target: asString(field(payload, "target")),
      dir: asString(field(payload, "dir")) ?? dir,
      brief: briefFile,
      role,
    },
    SPAWN_BYTES,
  );
}

async function herdSend(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const agent = asString(params.agent)?.trim();
  const text = asString(params.text)?.trim();
  if (!agent) return usageFailure("herd_send", "agent is required");
  if (!text) return usageFailure("herd_send", "text is required");
  const args = sendArgs(params);
  const timeoutSeconds = numberInRange(params.timeoutSeconds, 600, 1, 3_600);
  const result = await runHerdctl(args, { cwd: ctx.cwd, timeoutMs: (timeoutSeconds + 15) * 1_000 });
  if (!result.ok) {
    // Exit 3 is a busy/approval guard: surface it, never force automatically.
    return cliFailure("herd_send", result, result.code === 3 ? { reason: "busy-or-approval" } : {});
  }
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_send", parsed);
  const payload = isRecord(parsed.value) ? parsed.value : {};
  const finished = field(payload, "finished");
  return jsonResult(
    {
      ok: true,
      sent: asString(field(payload, "sent")),
      agent: asString(field(payload, "agent")) ?? agent,
      finished: isRecord(finished) ? formatAgentLine(finished) : undefined,
    },
    SEND_BYTES,
  );
}

export function timeoutStates(result: HerdResult): string[] | undefined {
  if (result.code !== 2) return undefined;
  const message = result.stderr.replace(/^herdctl:\s*/u, "").trim();
  const match = /timeout after .*?waiting for \w+;\s*(.*)$/isu.exec(message);
  if (!match) {
    return /timeout after/iu.test(message) ? [] : undefined;
  }
  return match[1]!
    .split("; ")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

async function herdWait(params: Record<string, unknown>, ctx: OmpContext): Promise<OmpToolResult> {
  const timeoutSeconds = numberInRange(params.timeoutSeconds, 300, 1, 600);
  const result = await runHerdctl(waitArgs(params), {
    cwd: ctx.cwd,
    timeoutMs: (timeoutSeconds + 10) * 1_000,
  });
  const states = timeoutStates(result);
  if (states) {
    return jsonResult({ ok: true, timedOut: true, states }, WAIT_BYTES);
  }
  if (!result.ok) return cliFailure("herd_wait", result);
  const parsed = parseJson(result.stdout);
  if (!parsed.ok) return parseFailure("herd_wait", parsed);
  const agents = records(parsed.value).map((agent) => ({
    name: asString(field(agent, "name")),
    state: asString(field(agent, "state")),
    elapsed: asString(field(agent, "elapsed")),
    contextPct: asNumber(field(agent, "contextPct")),
    costUsd: asNumber(field(agent, "costUsd")),
    dir: asString(field(agent, "dir")),
  }));
  return jsonResult({ ok: true, timedOut: false, agents }, WAIT_BYTES);
}

function register(pi: OmpExtensionAPI, definition: OmpToolDefinition): void {
  pi.registerTool({ ...definition, defaultInactive: true });
}

export default function herdTools(pi: OmpExtensionAPI): void {
  const t = pi.arktype;

  register(pi, {
    name: "herd_status",
    label: "Herd Status",
    description: "One compact line per tmux omp agent (state, context, cost, dir, task). Read-only.",
    parameters: t({ "agents?": t("string[]") }),
    loadMode: "essential",
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdStatus(params, ctx),
  });

  register(pi, {
    name: "herd_digest",
    label: "Herd Digest",
    description: "Status plus workspace facts and recent activity for one or all agents. Read-only; max 8 KiB.",
    parameters: t({ "agent?": t("string"), "lines?": t("number"), "files?": t("boolean") }),
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdDigest(params, ctx),
  });

  register(pi, {
    name: "herd_tail",
    label: "Herd Tail",
    description:
      "Recent clean pane output. Pass grep for a filter; otherwise an explicit lines value is required. lines is clamped to 1..80.",
    parameters: t({ agent: t("string"), "lines?": t("number"), "grep?": t("string") }),
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdTail(params, ctx),
  });

  register(pi, {
    name: "herd_prefs",
    label: "Herd Preferences",
    description: "List merged herdctl preferences, or read one key. Read-only; never edits prefs.",
    parameters: t({ "key?": t("string") }),
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdPrefs(params, ctx),
  });

  register(pi, {
    name: "herd_reflect",
    label: "Herd Reflect",
    description: "Read-only cost/context/hook/shipping report for tmux agents. Truncated to 6 KiB.",
    parameters: t({ "agents?": t("string[]") }),
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdReflect(params, ctx),
  });

  register(pi, {
    name: "herd_plan",
    label: "Herd Plan",
    description:
      "Plan summary (project, node states, ready ids) or one node contract when node is set. Reads the plan via herdctl.",
    parameters: t({ "node?": t("string"), "file?": t("string") }),
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdPlan(params, ctx),
  });

  register(pi, {
    name: "herd_next",
    label: "Herd Next",
    description: "Ready plan nodes with id/title/role/gate/worktree/needs. Call this instead of guessing readiness.",
    parameters: t({ "file?": t("string") }),
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdNext(params, ctx),
  });

  register(pi, {
    name: "herd_spawn",
    label: "Herd Spawn",
    description:
      "Spawn a managed herd worker: writes the brief to the herd state dir, then calls herdctl spawn with HERD_* env. Returns unimplemented when the CLI lacks P1 flags.",
    parameters: t({
      name: t("string"),
      "repo?": t("string"),
      "briefText?": t("string"),
      "briefPath?": t("string"),
      role: t("'implement' | 'research' | 'review'"),
      "base?": t("string"),
      "model?": t("string"),
      "group?": t("string"),
    }),
    loadMode: "essential",
    approval: "write",
    execute: async (_id, params, _signal, _update, ctx) => herdSpawn(params, ctx),
  });

  register(pi, {
    name: "herd_send",
    label: "Herd Send",
    description:
      "Paste a message into an agent and submit it. Defaults to --wait. Never forces: queue:true maps to --force only when the user asked to queue.",
    parameters: t({
      agent: t("string"),
      text: t("string"),
      "wait?": t("boolean"),
      "queue?": t("boolean"),
      "timeoutSeconds?": t("number"),
    }),
    loadMode: "essential",
    approval: "write",
    execute: async (_id, params, _signal, _update, ctx) => herdSend(params, ctx),
  });

  register(pi, {
    name: "herd_wait",
    label: "Herd Wait",
    description:
      "Block until agents are idle. A timeout is a normal result ({timedOut:true, states}); do not retry or poll with sleep.",
    parameters: t({ "agents?": t("string[]"), "timeoutSeconds?": t("number"), "settle?": t("number") }),
    approval: "read",
    execute: async (_id, params, _signal, _update, ctx) => herdWait(params, ctx),
  });

  // Tool schemas stay invisible outside herd sessions. Activation runs after
  // every extension has registered, so getAllTools() sees this feature's tools.
  pi.on("session_start", async (_event, ctx: OmpContext) => {
    try {
      if (!detectHerdSession(ctx.cwd).active) return;
      const known = new Set(pi.getAllTools().map((tool) => tool.name));
      const active = new Set(pi.getActiveTools());
      const add = HERD_TOOL_NAMES.filter((name) => known.has(name) && !active.has(name));
      if (add.length > 0) await pi.setActiveTools([...active, ...add]);
    } catch (error) {
      pi.logger.warn("herdctl tool activation failed", { error: String(error) });
    }
  });
}

