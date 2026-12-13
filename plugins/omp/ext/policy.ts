/**
 * Policy injection.
 *
 * `session_start` adds one compact block as a hidden next-turn custom message
 * (omp cannot replace the system prompt from session_start). Every
 * `before_agent_start` appends a stable, small block to the system prompt; the
 * override lives only for that turn, so it must be reapplied.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  detectHerdSession,
  orchestrationDir,
  parseJson,
  runHerdctl,
  truncateText,
  type HerdSession,
  type OmpContext,
  type OmpExtensionAPI,
} from "./shared";

export interface PolicyInput {
  agent: string;
  role: string;
  mode: string;
  writeRoots: string[];
  worktree?: string;
  repo?: string;
  brief?: string;
  ready: string[];
  status: string;
  prefs: string;
}

export interface PolicyState {
  input: PolicyInput;
  sessionBlock: string;
  turnBlock: string;
}

const SESSION_BLOCK_BYTES = 1_500;
const TURN_BLOCK_BYTES = 400;

function attr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function clip(value: string, max: number): string {
  return truncateText(value.replace(/\s+/gu, " ").trim(), max, "…").text;
}

export function buildPolicyBlock(input: PolicyInput, maxBytes = SESSION_BLOCK_BYTES): string {
  const roots = input.writeRoots.length > 0 ? input.writeRoots.join(":") : "(read-only; no write roots)";
  const lines = [
    `<herd-policy v="1" agent="${attr(clip(input.agent, 48))}" role="${attr(clip(input.role, 24))}" mode="${attr(clip(input.mode, 16))}">`,
    `Write only: ${clip(roots, 240)}`,
    `Worktree: ${clip(input.worktree ?? "(none)", 160)}  Repo: ${clip(input.repo ?? "(unknown)", 160)}`,
    `Brief: ${clip(input.brief ?? "(none)", 160)}`,
    `Ready: ${clip(input.ready.length > 0 ? input.ready.join(", ") : "none", 240)}`,
    `Status: ${clip(input.status || "(no STATUS.md)", 360)}`,
    `Prefs: ${clip(input.prefs || "(none)", 400)}`,
    "Tools: herd_status, herd_digest, herd_tail, herd_prefs, herd_reflect, herd_plan, herd_next, herd_spawn, herd_send, herd_wait. CLI fallback: herdctl.",
    "</herd-policy>",
  ];
  return truncateText(lines.join("\n"), maxBytes, "\n…\n</herd-policy>").text;
}

export function buildTurnBlock(input: PolicyInput, maxBytes = TURN_BLOCK_BYTES): string {
  const roots = input.writeRoots.length > 0 ? input.writeRoots.join(":") : "(read-only)";
  const ready = input.ready.length > 0 ? input.ready.slice(0, 4).join(",") : "none";
  const lines = [
    `<herd v="1" agent="${attr(clip(input.agent, 32))}" role="${attr(clip(input.role, 16))}" mode="${attr(clip(input.mode, 12))}">`,
    `Write only: ${clip(roots, 120)}. Ready: ${clip(ready, 80)}.`,
    "Use herd_* tools; no ship/pages; spawn only when the user asks.",
    "</herd>",
  ];
  return truncateText(lines.join("\n"), maxBytes, "\n…\n</herd>").text;
}

/** Keep prefs data, not instructions: known namespaces, short values, no secrets. */
export function summarizePreferences(entries: readonly PreferenceEntry[], maxBytes = 500): string {
  const parts: string[] = [];
  for (const entry of entries) {
    if (!/^(orchestration|interaction|games)\./u.test(entry.key)) continue;
    if (/secret|token|password|credential/iu.test(entry.key)) continue;
    const value = formatPreferenceValue(entry.value);
    if (value.length === 0 || value.length > 200) continue;
    parts.push(`${entry.key}=${value}`);
  }
  return truncateText(parts.join(", "), maxBytes, "…").text;
}

export interface PreferenceEntry {
  key: string;
  value: unknown;
  source?: string;
}

function formatPreferenceValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value && typeof value === "object") return JSON.stringify(value);
  return "";
}

function readStatusSummary(env: Record<string, string | undefined>): string {
  try {
    const text = readFileSync(join(orchestrationDir(env), "STATUS.md"), "utf8");
    const lines = text
      .split("\n")
      .map((line) => line.replace(/^#+\s*/u, "").trim())
      .filter((line) => line.length > 0)
      .slice(0, 8);
    return truncateText(lines.join(" · "), 380, "…").text;
  } catch {
    return "";
  }
}

function preferenceEntries(payload: unknown): PreferenceEntry[] {
  if (!payload || typeof payload !== "object" || !("entries" in payload)) return [];
  const entries = payload.entries;
  if (!Array.isArray(entries)) return [];
  const output: PreferenceEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !("key" in entry)) continue;
    if (typeof entry.key !== "string") continue;
    output.push({
      key: entry.key,
      value: "value" in entry ? entry.value : undefined,
      source: "source" in entry && typeof entry.source === "string" ? entry.source : undefined,
    });
  }
  return output;
}

function readyNodes(payload: unknown): string[] {
  if (!Array.isArray(payload)) return [];
  const ids: string[] = [];
  for (const node of payload) {
    if (!node || typeof node !== "object" || !("id" in node) || typeof node.id !== "string") continue;
    ids.push(node.id);
    if (ids.length >= 8) break;
  }
  return ids;
}

async function loadPolicyInput(cwd: string, session: HerdSession, ctx: OmpContext): Promise<PolicyInput> {
  const env = process.env;
  const prefsResult = await runHerdctl(["prefs", "list", "--json"], { cwd, timeoutMs: 8_000 });
  let prefs = "";
  if (prefsResult.ok) {
    const parsed = parseJson(prefsResult.stdout);
    if (parsed.ok) prefs = summarizePreferences(preferenceEntries(parsed.value));
  }

  const nextResult = await runHerdctl(["task", "next", "--json"], { cwd, timeoutMs: 8_000 });
  let ready: string[] = [];
  if (nextResult.ok) {
    const parsed = parseJson(nextResult.stdout);
    if (parsed.ok) ready = readyNodes(parsed.value);
  }

  const agent = env.HERD_AGENT_NAME?.trim() || ctx.agent.id || "orchestrator";
  return {
    agent,
    role: session.role,
    mode: session.mode,
    writeRoots: session.writeRoots,
    worktree: env.HERD_WORKTREE,
    repo: env.HERD_REPO_ROOT,
    brief: env.HERD_BRIEF,
    ready,
    status: readStatusSummary(env),
    prefs,
  };
}

const states = new Map<string, PolicyState>();

function stateKey(ctx: OmpContext): string {
  try {
    return `${ctx.sessionManager.getSessionId()}:${ctx.agent.id}`;
  } catch {
    return `${ctx.cwd}:${ctx.agent.id}`;
  }
}

async function getOrBuildState(ctx: OmpContext): Promise<PolicyState | undefined> {
  const key = stateKey(ctx);
  const cached = states.get(key);
  if (cached) return cached;

  const session = detectHerdSession(ctx.cwd);
  if (!session.active) return undefined;

  const input = await loadPolicyInput(ctx.cwd, session, ctx);
  const state: PolicyState = {
    input,
    sessionBlock: buildPolicyBlock(input),
    turnBlock: buildTurnBlock(input),
  };
  states.set(key, state);
  return state;
}

export default function herdPolicy(pi: OmpExtensionAPI): void {
  pi.on("session_start", async (_event, ctx: OmpContext) => {
    try {
      const state = await getOrBuildState(ctx);
      if (!state) return;
      pi.sendMessage(
        {
          customType: "herd-policy",
          content: state.sessionBlock,
          display: false,
        },
        { deliverAs: "nextTurn" },
      );
      pi.logger.debug("herdctl policy injected", { agent: state.input.agent, bytes: state.sessionBlock.length });
    } catch (error) {
      pi.logger.warn("herdctl policy session_start failed", { error: String(error) });
    }
  });

  pi.on("before_agent_start", async (event, ctx: OmpContext) => {
    if (event.reason === "revive") return undefined;
    try {
      const state = await getOrBuildState(ctx);
      if (!state) return undefined;
      if (event.systemPrompt.some((part) => part.includes('<herd v="1"'))) return undefined;
      return { systemPrompt: [...event.systemPrompt, state.turnBlock] };
    } catch (error) {
      pi.logger.warn("herdctl policy before_agent_start failed", { error: String(error) });
      return undefined;
    }
  });

}
