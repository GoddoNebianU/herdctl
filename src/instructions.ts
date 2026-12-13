import {
  formatPreferenceValue,
  listPreferences,
  preferencesPath,
  type PreferenceEntry,
} from "./prefs";

export const INSTRUCTION_PRINCIPLES = [
  "The user guides in natural language; translate that into work and report outcomes, not implementation detail.",
  "Delegate implementation to a named tmux-backed omp session with the idle hook loaded; use spawn, send, wait, and notify.",
  "Use in-process task subagents only for read-only scouting, review, or tiny synchronous checks.",
  "Challenge assumptions with evidence, propose an alternative, then execute the user's call without relitigating.",
  "Fixed repetitive workflows live in the CLI: ship, pages, prefs, reflect, and this bootstrap.",
  "Never self-edit code or policy; propose the change, get user approval, and delegate the edit.",
  "Evolution loop: observe -> reflect -> propose one change -> approval -> delegate -> verify -> repeat.",
  "Treat this workflow as defaults to measure and revise, not doctrine; prefer lighter paths for read-only work, and keep preferences as internal plumbing.",
];

export interface InstructionCommand {
  command: string;
  purpose: string;
}

export const INSTRUCTION_COMMANDS: readonly InstructionCommand[] = [
  { command: "herdctl status --porcelain", purpose: "compact agent state, cheap to poll" },
  { command: "herdctl digest <agent>", purpose: "workspace and recent output on a transition" },
  { command: "herdctl send <agent> \"...\" --wait", purpose: "one correction, block for the turn" },
  { command: "herdctl wait <agent...> --timeout 600", purpose: "block until every agent is idle" },
  {
    command: 'herdctl notify <agent...> --hook --to "$TMUX_PANE"',
    purpose: "wake the orchestrator on idle",
  },
  { command: "herdctl ship <dir> --repo <name> [--dry-run]", purpose: "publish repository chores" },
  { command: "herdctl pages <dir> --repo <name> [--dry-run]", purpose: "add the Pages deployment workflow" },
  { command: "herdctl reflect [--json]", purpose: "cost, hook, notify, and shipping snapshot" },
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
