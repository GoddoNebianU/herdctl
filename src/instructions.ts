import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_PLAN_BUDGET } from "../packages/core/src/plan";
import { DEFAULT_CHECK_TIMEOUT_MS } from "../packages/verify/src/check";
import {
  DEFAULT_SETTLE_MINUTES,
  SETTLE_MINUTES_KEY,
  formatPreferenceValue,
  isValidSettleMinutes,
  listPreferences,
  planBudgetFromEntries,
  preferencesPath,
  type PreferenceEntry,
  type PreferenceList,
} from "./prefs";

export const INSTRUCTION_PRINCIPLES = [
  "The user guides in natural language; translate that into work and report outcomes, not implementation detail.",
  "Describe work as a plan of nodes: each node has a title, scopes, artifacts, checks and a gate.",
  "Let the daemon own execution: register the plan, run it, and read task state from the event log.",
  "Treat a green check plus sealed evidence as the only completion signal; a model report is a claim.",
  "Challenge assumptions with evidence, propose an alternative, then execute the user's call without relitigating.",
  "Approvals are single-use tokens for one task, attempt, action, scope and identity; never reuse one.",
  "Merge through the queue: prepare, run the post-merge checks, approve, then apply and push.",
  "Fixed repetitive workflows live in the CLI: ship, pages, prefs, and this bootstrap.",
  "Never self-edit code or policy; propose the change, get user approval, and delegate the edit.",
  "Evolution loop: observe -> reflect -> propose one change -> approval -> delegate -> verify -> repeat.",
  "Treat this workflow as defaults to measure and revise, not doctrine; prefer lighter paths for read-only work.",
];

export interface InstructionCommand {
  command: string;
  purpose: string;
}

export const INSTRUCTION_COMMANDS: readonly InstructionCommand[] = [
  { command: "herdctl up", purpose: "start the daemon that owns the event log" },
  { command: "herdctl run --file plan.json", purpose: "execute a plan end to end" },
  { command: "herdctl status --porcelain", purpose: "one line per task, cheap to poll" },
  { command: "herdctl wait --timeout 900", purpose: "block until every task settles" },
  { command: "herdctl task show <node>", purpose: "node contract plus its projected state" },
  { command: "herdctl approve <node> --yes", purpose: "human decision, single-use token" },
  { command: "herdctl integrate prepare|apply|push", purpose: "merge queue with approval gates" },
  { command: "herdctl ship <dir> --repo <name> [--dry-run]", purpose: "publish repository chores" },
  { command: "herdctl pages <dir> --repo <name> [--dry-run]", purpose: "add the Pages deployment workflow" },
  { command: "herdctl prefs list", purpose: "view durable preferences" },
  { command: "herdctl gc --dry-run", purpose: "preview expired worktree and evidence cleanup" },
  { command: "herdctl instructions --check", purpose: "find drift between the session contract and these settings" },
];

export { DEFAULT_PLAN_BUDGET };

/** One supervisor per state root; a daemon and `run` never share the scheduler. */
export const SUPERVISOR_RULE = "one scheduler per state root";

/** Attempt worktrees live under the state root; a path is never reused. */
export const WORKTREE_TEMPLATE = "<state>/runs/<project>/<node>/<attempt>/wt";

export interface InstructionsLimits {
  settleMinutes: number;
  planBudget: { maxTurns: number; maxMinutes: number };
  supervisor: string;
  worktreeTemplate: string;
  checkTimeoutMs: number;
}

export interface InstructionsReport {
  principles: string[];
  preferences: {
    path: string;
    entries: PreferenceEntry[];
  };
  limits: InstructionsLimits;
  commands: InstructionCommand[];
}

function effectiveCheckTimeout(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HERD_CHECK_TIMEOUT_MS;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_CHECK_TIMEOUT_MS;
}

function limitsFromEntries(entries: readonly PreferenceEntry[]): InstructionsLimits {
  const settle = entries.find((entry) => entry.key === SETTLE_MINUTES_KEY);
  return {
    settleMinutes:
      settle !== undefined && isValidSettleMinutes(settle.value)
        ? settle.value
        : DEFAULT_SETTLE_MINUTES,
    planBudget: planBudgetFromEntries(entries),
    supervisor: SUPERVISOR_RULE,
    worktreeTemplate: WORKTREE_TEMPLATE,
    checkTimeoutMs: effectiveCheckTimeout(),
  };
}

/** The effective execution limits; an invalid stored value falls back to the default. */
export function effectiveLimits(path = preferencesPath()): InstructionsLimits {
  return limitsFromEntries(listPreferences(path).entries);
}

export function buildInstructions(path = preferencesPath()): InstructionsReport {
  const preferences = listPreferences(path);
  return {
    principles: [...INSTRUCTION_PRINCIPLES],
    preferences: {
      path: preferences.path,
      entries: preferences.entries,
    },
    limits: limitsFromEntries(preferences.entries),
    commands: INSTRUCTION_COMMANDS.map((entry) => ({ ...entry })),
  };
}

export interface DoctorSettingsInvariant {
  name: string;
  ok: boolean;
  detail: string;
  diagnosis: Array<{ code: string; detail: string }>;
}

/**
 * `doctor --invariants` view of the limits preference. A stored value that is
 * not a positive finite number fails closed instead of being silently ignored.
 */
export function settingsInvariant(path = preferencesPath()): DoctorSettingsInvariant {
  let list: PreferenceList;
  try {
    list = listPreferences(path);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      name: "preferences",
      ok: false,
      detail: `${path} is unreadable: ${detail}`,
      diagnosis: [{ code: "preferences_unreadable", detail }],
    };
  }
  const entry = list.entries.find((candidate) => candidate.key === SETTLE_MINUTES_KEY);
  if (entry === undefined) {
    return {
      name: "preferences",
      ok: false,
      detail: `${SETTLE_MINUTES_KEY} is missing from the defaults and ${path}`,
      diagnosis: [{ code: "preference_missing", detail: SETTLE_MINUTES_KEY }],
    };
  }
  if (!isValidSettleMinutes(entry.value)) {
    const detail = `${SETTLE_MINUTES_KEY} must be a positive finite number, got ${JSON.stringify(
      entry.value,
    )} (${entry.source})`;
    return {
      name: "preferences",
      ok: false,
      detail,
      diagnosis: [{ code: "preference_invalid", detail }],
    };
  }
  return {
    name: "preferences",
    ok: true,
    detail: `${SETTLE_MINUTES_KEY} = ${formatPreferenceValue(entry.value)} (${entry.source})`,
    diagnosis: [],
  };
}

const CHANGE_POLICY_POINTER = "herdctl prefs get change.policy";

const PREFERENCE_REFERENCE = /\bherdctl\s+prefs\s+(?:get|set|unset)\s+([A-Za-z0-9][A-Za-z0-9._-]*)/g;
/** A bare dotted key, e.g. a preference written without the prefs command. */
const BARE_PREFERENCE = /(?<![A-Za-z0-9_.-])([a-z][a-z0-9]*(?:\.[A-Za-z0-9_-]+)+)/g;
const MAX_TURNS = /\bmax[_-]?turns?\b\s*[:=]?\s*(\d+)/i;
const MAX_MINUTES = /\bmax[_-]?minutes?\b\s*[:=]?\s*(\d+)/i;
const PROSE_TURNS = /\b(\d+)\s*turns?\b/i;
const PROSE_MINUTES = /\b(\d+)\s*(?:minutes?|mins?)\b/i;
const SETTLE_KEY = /\bsettle(?:Minutes)?\b\s*[:=]?\s*(\d+(?:\.\d+)?)/i;

export interface SessionContractOptions {
  /** AGENTS.md path; a missing or empty file has no findings. */
  agents?: string | null;
  /** Shipped skill/SKILL.md path; a missing or empty file has no findings. */
  skill?: string | null;
  preferencesPath?: string;
}

function readContract(path: string | null | undefined): string | null {
  if (!path) return null;
  if (!existsSync(path)) return null;
  try {
    const text = readFileSync(path, "utf8");
    return text.trim().length === 0 ? null : text;
  } catch {
    return null;
  }
}

function pushNumber(
  findings: string[],
  label: string,
  actual: number,
  expected: number,
  what: string,
): void {
  if (actual === expected) return;
  findings.push(`${label}: ${what} ${actual} contradicts the effective limit ${expected}`);
}

function numberFindings(
  text: string,
  label: string,
  limits: InstructionsLimits,
): string[] {
  const findings: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const settle = SETTLE_KEY.exec(line) ?? (/settle/i.test(line) ? PROSE_MINUTES.exec(line) : null);
    if (settle !== null) {
      pushNumber(findings, label, Number(settle[1]), limits.settleMinutes, "settle budget in minutes");
    }
    const turns = MAX_TURNS.exec(line);
    if (turns !== null) {
      pushNumber(findings, label, Number(turns[1]), limits.planBudget.maxTurns, "max turns");
    }
    const minutes = MAX_MINUTES.exec(line);
    if (minutes !== null && settle === null) {
      pushNumber(findings, label, Number(minutes[1]), limits.planBudget.maxMinutes, "max minutes");
    }
    const budget = /\bbudget\b/i.test(line);
    if (budget && turns === null) {
      const proseTurns = PROSE_TURNS.exec(line);
      if (proseTurns !== null) {
        pushNumber(findings, label, Number(proseTurns[1]), limits.planBudget.maxTurns, "max turns");
      }
    }
    if (budget && minutes === null && settle === null) {
      const proseMinutes = PROSE_MINUTES.exec(line);
      if (proseMinutes !== null) {
        pushNumber(findings, label, Number(proseMinutes[1]), limits.planBudget.maxMinutes, "max minutes");
      }
    }
  }
  return findings;
}

function preferenceFindings(
  text: string,
  label: string,
  known: Set<string>,
  namespaces: Set<string>,
): string[] {
  const findings: string[] = [];
  const seen = new Set<string>();
  const unknown = (key: string): void => {
    if (known.has(key) || seen.has(key)) return;
    seen.add(key);
    findings.push(`${label}: preference "${key}" does not exist; run herdctl prefs list`);
  };
  for (const match of text.matchAll(PREFERENCE_REFERENCE)) unknown(match[1]!);
  for (const match of text.matchAll(BARE_PREFERENCE)) {
    const key = match[1]!;
    if (namespaces.has(key.slice(0, key.indexOf(".")))) unknown(key);
  }
  return findings;
}

/**
 * Compare the session contract with the effective limits. One line per
 * finding; an empty result means the documents agree and the caller stays
 * quiet. A missing or empty file contributes no findings.
 */
export function checkSessionContract(options: SessionContractOptions = {}): string[] {
  const preferences = listPreferences(options.preferencesPath ?? preferencesPath());
  const limits = limitsFromEntries(preferences.entries);
  const known = new Set(preferences.entries.map((entry) => entry.key));
  const namespaces = new Set([...known].map((key) => key.slice(0, key.indexOf("."))));
  const findings: string[] = [];
  const documents: Array<[string, string]> = [];
  const agents = readContract(options.agents);
  if (agents !== null && options.agents) documents.push([options.agents, agents]);
  const skill = readContract(options.skill);
  if (skill !== null && options.skill) documents.push([options.skill, skill]);

  for (const [label, text] of documents) {
    if (/change[\s_-]?policy/i.test(text) && !text.includes(CHANGE_POLICY_POINTER)) {
      findings.push(
        `${label}: restates the change policy; point at \`${CHANGE_POLICY_POINTER}\` instead`,
      );
    }
    findings.push(...numberFindings(text, label, limits));
    findings.push(...preferenceFindings(text, label, known, namespaces));
  }
  return findings;
}

export function formatInstructions(report: InstructionsReport): string {
  const lines = ["herdctl instructions", ""];
  for (const principle of report.principles) lines.push(`- ${principle}`);
  lines.push("", `Preferences: ${report.preferences.path}`);
  for (const entry of report.preferences.entries) {
    lines.push(`  ${entry.key} = ${formatPreferenceValue(entry.value)} (${entry.source})`);
  }
  lines.push("", "Limits:");
  lines.push(`  settle budget            ${report.limits.settleMinutes} minute(s)`);
  lines.push(
    `  default plan budget      ${report.limits.planBudget.maxTurns} turns / ` +
      `${report.limits.planBudget.maxMinutes} minutes`,
  );
  lines.push(`  supervisor               ${report.limits.supervisor}`);
  lines.push(`  worktree                 ${report.limits.worktreeTemplate}`);
  lines.push(
    `  check timeout            ${report.limits.checkTimeoutMs} ms ` +
      "(default; override with --check-timeout or HERD_CHECK_TIMEOUT_MS)",
  );
  lines.push("", "Commands:");
  for (const entry of report.commands) {
    lines.push(`  ${entry.command.padEnd(52)} ${entry.purpose}`);
  }
  return lines.join("\n");
}

/** Default shipped skill path, resolved from the source tree. */
export function defaultSkillPath(): string {
  return join(dirname(import.meta.dir), "skill", "herdctl", "SKILL.md");
}
