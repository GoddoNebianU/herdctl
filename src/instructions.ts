import {
  formatPreferenceValue,
  listPreferences,
  preferencesPath,
  type PreferenceEntry,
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
];

export interface InstructionsReport {
  principles: string[];
  preferences: {
    path: string;
    entries: PreferenceEntry[];
  };
  commands: InstructionCommand[];
}

export function buildInstructions(path = preferencesPath()): InstructionsReport {
  const preferences = listPreferences(path);
  return {
    principles: [...INSTRUCTION_PRINCIPLES],
    preferences: {
      path: preferences.path,
      entries: preferences.entries,
    },
    commands: INSTRUCTION_COMMANDS.map((entry) => ({ ...entry })),
  };
}

export function formatInstructions(report: InstructionsReport): string {
  const lines = ["herdctl instructions", ""];
  for (const principle of report.principles) lines.push(`- ${principle}`);
  lines.push("", `Preferences: ${report.preferences.path}`);
  for (const entry of report.preferences.entries) {
    lines.push(`  ${entry.key} = ${formatPreferenceValue(entry.value)} (${entry.source})`);
  }
  lines.push("", "Commands:");
  for (const entry of report.commands) {
    lines.push(`  ${entry.command.padEnd(52)} ${entry.purpose}`);
  }
  return lines.join("\n");
}
