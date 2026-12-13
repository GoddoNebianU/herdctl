import { collectAgents, type AgentStatus } from "./agents";
import { HerdError } from "./errors";
import { cleanPane } from "./omp";
import { capturePane } from "./tmux";
import { formatPct, formatUsd } from "./ui";

export interface WaitOptions {
  mode: "idle" | "busy" | "pattern";
  pattern?: RegExp;
  timeoutSeconds: number;
  intervalSeconds: number;
  settle: number;
}

export function compactAgentStatus(agent: AgentStatus): string {
  const time = agent.elapsed ?? "-";
  return `${agent.name} ${agent.state} ${time} ctx ${formatPct(agent.contextPct)} cost ${formatUsd(agent.costUsd)}`;
}

/**
 * Poll tmux pane metadata (never human-readable output) until every selected
 * agent matches the requested mode. Internal state is parsed from the pane
 * title and footer by collectAgents.
 */
export async function waitForAgents(
  agents: AgentStatus[],
  options: WaitOptions,
): Promise<AgentStatus[]> {
  const targets = agents.map((agent) => agent.paneId);
  const deadline =
    options.timeoutSeconds > 0
      ? Date.now() + options.timeoutSeconds * 1000
      : Number.POSITIVE_INFINITY;
  const interval = Math.max(0.2, options.intervalSeconds);
  let stable = 0;
  let latest = agents;

  for (;;) {
    try {
      latest = collectAgents({ query: targets, captureLines: 60 });
    } catch (error) {
      if (error instanceof HerdError) throw error;
      throw new HerdError(error instanceof Error ? error.message : String(error));
    }

    const matches = latest.map((agent) => {
      if (options.mode === "idle") return agent.state === "idle";
      if (options.mode === "busy") return agent.state === "busy";
      const raw = capturePane(agent.target, 80, true);
      return (
        options.pattern?.test(raw) === true ||
        options.pattern?.test(cleanPane(raw).join("\n")) === true
      );
    });

    if (matches.length > 0 && matches.every(Boolean)) {
      stable += 1;
      if (stable >= Math.max(1, options.settle)) return latest;
    } else {
      stable = 0;
    }

    if (Date.now() >= deadline) {
      const states = latest.map((agent) => compactAgentStatus(agent)).join("; ");
      throw new HerdError(
        `timeout after ${options.timeoutSeconds}s waiting for ${options.mode}; ${states}`,
        2,
      );
    }
    await Bun.sleep(interval * 1000);
  }
}
