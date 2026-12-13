import type { AgentStatus } from "./agents";
import type { AgentState } from "./omp";
import { formatPct, formatUsd, truncate } from "./ui";

export function idleTransitions(
  previous: Map<string, AgentState>,
  current: AgentStatus[],
): AgentStatus[] {
  const events: AgentStatus[] = [];
  for (const agent of current) {
    const before = previous.get(agent.target);
    if (before !== undefined && before !== "idle" && agent.state === "idle") {
      events.push(agent);
    }
  }
  return events;
}

export function buildIdleMessage(agents: AgentStatus[], prefix = "[herdctl]"): string {
  if (agents.length === 0) return `${prefix} no agents idle`;
  const header =
    agents.length === 1
      ? `${prefix} ${agents[0]!.name} is idle`
      : `${prefix} ${agents.length} agents idle`;
  const lines = [header];

  for (const agent of agents) {
    const meta = [
      agent.elapsed,
      `ctx ${formatPct(agent.contextPct)}`,
      `cost ${formatUsd(agent.costUsd)}`,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" ");
    lines.push(`- ${agent.name} ${meta} · ${truncate(agent.task, 90)}`);
    if (agent.lastLine) lines.push(`  last: ${truncate(agent.lastLine, 140)}`);
  }

  lines.push("Run `herdctl digest <name>` for details.");
  return lines.join("\n");
}
