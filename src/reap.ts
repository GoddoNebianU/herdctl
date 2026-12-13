import type { AgentStatus } from "./agents";
import { formatDuration } from "./omp";
import { tmux, type Pane } from "./tmux";

export interface ReapSkip {
  name: string;
  session: string;
  reason: string;
}

export interface ReapOptions {
  idleMinutes?: number;
  keep?: string[];
  currentSession?: string | null;
  windowCounts?: Map<string, number>;
}

export interface ReapSelection {
  kill: AgentStatus[];
  skipped: ReapSkip[];
}

export interface ReapReport {
  killed: string[];
  skipped: ReapSkip[];
  dryRun: boolean;
}

export interface ReapCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function sessionWindowCounts(panes: Pane[]): Map<string, number> {
  const windows = new Map<string, Set<number>>();
  for (const pane of panes) {
    let set = windows.get(pane.session);
    if (!set) {
      set = new Set<number>();
      windows.set(pane.session, set);
    }
    set.add(pane.windowIndex);
  }
  const counts = new Map<string, number>();
  for (const [session, set] of windows) counts.set(session, set.size);
  return counts;
}

function keepMatches(agent: AgentStatus, keep: string[]): boolean {
  const keys = new Set([
    agent.name,
    agent.session,
    agent.windowName,
    `${agent.session}:${agent.windowIndex}`,
    `${agent.session}:${agent.windowName}`,
  ]);
  return keep.some((entry) => keys.has(entry));
}

export function selectReapable(agents: AgentStatus[], options: ReapOptions = {}): ReapSelection {
  const threshold = (options.idleMinutes ?? 0) * 60;
  const keep = (options.keep ?? []).map((entry) => entry.trim()).filter(Boolean);
  const counts = options.windowCounts ?? new Map<string, number>();
  const kill: AgentStatus[] = [];
  const skipped: ReapSkip[] = [];
  const seen = new Set<string>();

  for (const agent of agents) {
    const skip = (reason: string) =>
      skipped.push({ name: agent.name, session: agent.session, reason });

    if (agent.state !== "idle") {
      skip(`state=${agent.state}`);
      continue;
    }
    if (agent.elapsedSeconds === undefined) {
      skip("no elapsed time");
      continue;
    }
    if (agent.elapsedSeconds < threshold) {
      skip(`idle ${formatDuration(agent.elapsedSeconds)} < ${formatDuration(threshold)}`);
      continue;
    }
    if (keepMatches(agent, keep)) {
      skip("kept (--keep)");
      continue;
    }
    if (options.currentSession && agent.session === options.currentSession) {
      skip("current session");
      continue;
    }
    const windows = counts.get(agent.session) ?? 1;
    if (windows > 1) {
      skip(`multi-window session (${windows} windows)`);
      continue;
    }
    if (seen.has(agent.session)) {
      skip("session already selected");
      continue;
    }
    seen.add(agent.session);
    kill.push(agent);
  }

  return { kill, skipped };
}

export function executeReap(
  selection: ReapSelection,
  dryRun: boolean,
  kill: (session: string) => ReapCommandResult = (session) => tmux(["kill-session", "-t", `=${session}`]),
): ReapReport {
  const killed: string[] = [];
  const skipped = [...selection.skipped];

  for (const agent of selection.kill) {
    if (dryRun) {
      killed.push(agent.session);
      continue;
    }
    const result = kill(agent.session);
    if (result.ok) {
      killed.push(agent.session);
    } else {
      const reason = result.stderr.trim() || "kill-session failed";
      skipped.push({ name: agent.name, session: agent.session, reason: `kill failed: ${reason}` });
    }
  }

  return { killed, skipped, dryRun };
}

export function currentSession(env: NodeJS.ProcessEnv = process.env): string | null {
  const pane = env.TMUX_PANE;
  const args = pane
    ? ["display-message", "-p", "-t", pane, "#{session_name}"]
    : ["display-message", "-p", "#{session_name}"];
  const result = tmux(args);
  if (!result.ok) return null;
  return result.stdout.trim() || null;
}
