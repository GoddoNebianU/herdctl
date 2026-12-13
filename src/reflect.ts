import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { AgentStatus } from "./agents";
import { isOmpTitle } from "./omp";
import { inspectRepoReadiness, type RepoReadiness } from "./ship";
import type { Pane } from "./tmux";
import { formatPct, formatUsd, renderTable, shortHome, truncate } from "./ui";

export interface ReflectAgent {
  name: string;
  dir: string;
  state: string;
  elapsed: string | null;
  contextPct: number | null;
  costUsd: number | null;
  idle: boolean;
  shipping: { ready: boolean; issues: string[] } | null;
}

export interface ReflectReport {
  agents: ReflectAgent[];
  totals: {
    agents: number;
    busy: number;
    idle: number;
    costUsd: number;
    maxContextPct: number | null;
  };
  duplicates: string[];
  hook: {
    installed: boolean;
    spool: string;
    events: number;
    lastEventAgeSeconds: number | null;
    healthy: boolean;
  };
  notify: {
    path: string;
    present: boolean;
    events: number;
    lastEventAgeSeconds: number | null;
    recent: NotifyEvent[];
  };
  suggestions: string[];
}

export interface SpoolSummary {
  events: number;
  lastEventAgeSeconds: number | null;
}

export interface NotifyEvent {
  at: string;
  event: string;
  name?: string;
}

export interface NotifySummary {
  present: boolean;
  events: number;
  lastEventAgeSeconds: number | null;
  recent: NotifyEvent[];
}

export interface ReflectInput {
  agents: AgentStatus[];
  panes?: Pane[];
  readiness?: Record<string, RepoReadiness>;
  hookInstalled: boolean;
  spoolPath: string;
  spoolEvents: number;
  spoolLastEventAgeSeconds: number | null;
  notifyPath: string;
  notify: NotifySummary;
}

const STALE_SECONDS = 3600;

export function inspectSpool(path: string, now = Date.now()): SpoolSummary {
  if (!existsSync(path)) return { events: 0, lastEventAgeSeconds: null };
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().startsWith("%"));
  if (lines.length === 0) return { events: 0, lastEventAgeSeconds: null };
  const age = Math.max(0, Math.round((now - statSync(path).mtimeMs) / 1000));
  return { events: lines.length, lastEventAgeSeconds: age };
}

export function inspectNotifyLog(path: string, now = Date.now()): NotifySummary {
  if (!existsSync(path)) {
    return { present: false, events: 0, lastEventAgeSeconds: null, recent: [] };
  }
  const recent: NotifyEvent[] = [];
  let events = 0;
  let lastAt: number | null = null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as unknown;
      if (typeof record !== "object" || record === null) continue;
      events += 1;
      if ("at" in record && typeof record.at === "string") {
        const parsed = Date.parse(record.at);
        if (Number.isFinite(parsed)) lastAt = Math.max(lastAt ?? 0, parsed);
      }
      if (
        "event" in record &&
        typeof record.event === "string" &&
        "at" in record &&
        typeof record.at === "string"
      ) {
        recent.push({
          at: record.at,
          event: record.event,
          ...("name" in record && typeof record.name === "string" ? { name: record.name } : {}),
        });
      }
    } catch {
      continue;
    }
  }
  const stamp = lastAt ?? statSync(path).mtimeMs;
  return {
    present: true,
    events,
    lastEventAgeSeconds: Math.max(0, Math.round((now - stamp) / 1000)),
    recent: recent.slice(-5),
  };
}

function humanAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function findDuplicates(agents: AgentStatus[], panes: Pane[]): string[] {
  const messages: string[] = [];
  const agentPaneIds = new Set(agents.map((agent) => agent.paneId));
  const relevant = panes.filter((pane) => agentPaneIds.has(pane.paneId) || isOmpTitle(pane.title));

  const byPid = new Map<number, Pane[]>();
  for (const pane of relevant) {
    const group = byPid.get(pane.pid);
    if (group) group.push(pane);
    else byPid.set(pane.pid, [pane]);
  }
  for (const group of byPid.values()) {
    if (group.length > 1) {
      const labels = [...new Set(group.map((pane) => `${pane.session}:${pane.windowIndex}`))];
      messages.push(
        `pane ${group[0]!.paneId} is linked in ${group.length} entries (${labels.join(", ")})`,
      );
    }
  }

  const byDir = new Map<string, AgentStatus[]>();
  for (const agent of agents) {
    const group = byDir.get(agent.dir);
    if (group) group.push(agent);
    else byDir.set(agent.dir, [agent]);
  }
  for (const [dir, group] of byDir) {
    if (group.length > 1) {
      messages.push(`${group.map((agent) => agent.name).join(", ")} share ${basename(dir)}`);
    }
  }
  return messages;
}

function buildSuggestions(report: Omit<ReflectReport, "suggestions">): string[] {
  const suggestions: string[] = [];
  const { totals, hook, notify } = report;

  if (totals.agents === 0) {
    suggestions.push(
      "no omp agents found; start one with `herdctl spawn <name> --dir DIR --brief FILE`",
    );
  }
  if (!hook.installed) {
    suggestions.push("title hook is not installed; run `herdctl hook install`");
  } else if (hook.events === 0) {
    suggestions.push("hook is installed but the spool has no events yet");
  } else if (hook.lastEventAgeSeconds !== null && hook.lastEventAgeSeconds > STALE_SECONDS) {
    suggestions.push(
      `spool last changed ${humanAge(hook.lastEventAgeSeconds)} ago; check the title hook`,
    );
  }

  if (notify.present && hook.events > 0 && notify.events === 0) {
    suggestions.push("spool has events but the notify log has none; is `herdctl notify` running?");
  } else if (
    notify.events > 0 &&
    notify.lastEventAgeSeconds !== null &&
    notify.lastEventAgeSeconds > STALE_SECONDS
  ) {
    suggestions.push(
      `notify log last changed ${humanAge(notify.lastEventAgeSeconds)} ago; the watcher may have stopped`,
    );
  }

  for (const agent of report.agents) {
    if (agent.idle && agent.contextPct !== null && agent.contextPct >= 20) {
      suggestions.push(
        `${agent.name} is idle at ${agent.contextPct.toFixed(1)}% context; close or reuse it if the task is done`,
      );
    }
  }

  const seenDirs = new Set<string>();
  for (const agent of report.agents) {
    if (!agent.shipping || agent.shipping.ready || seenDirs.has(agent.dir)) continue;
    seenDirs.add(agent.dir);
    suggestions.push(
      `${agent.name} (${shortHome(agent.dir)}): ${agent.shipping.issues.join(", ")}; run \`herdctl ship "${agent.dir}" --repo ${basename(agent.dir)} --dry-run\``,
    );
  }

  return suggestions;
}

export function buildReflectReport(input: ReflectInput): ReflectReport {
  const agents: ReflectAgent[] = input.agents.map((agent) => {
    const readiness = input.readiness?.[agent.dir] ?? input.readiness?.[resolve(agent.dir)];
    return {
      name: agent.name,
      dir: agent.dir,
      state: agent.state,
      elapsed: agent.elapsed ?? null,
      contextPct: agent.contextPct ?? null,
      costUsd: agent.costUsd ?? null,
      idle: agent.state === "idle",
      shipping: readiness ? { ready: readiness.ready, issues: readiness.issues } : null,
    };
  });

  const knownContext = agents
    .map((agent) => agent.contextPct)
    .filter((value): value is number => value !== null);
  const totals = {
    agents: agents.length,
    busy: agents.filter((agent) => agent.state === "busy").length,
    idle: agents.filter((agent) => agent.idle).length,
    costUsd: agents.reduce((sum, agent) => sum + (agent.costUsd ?? 0), 0),
    maxContextPct: knownContext.length > 0 ? Math.max(...knownContext) : null,
  };

  const base = {
    agents,
    totals,
    duplicates: findDuplicates(input.agents, input.panes ?? []),
    hook: {
      installed: input.hookInstalled,
      spool: input.spoolPath,
      events: input.spoolEvents,
      lastEventAgeSeconds: input.spoolLastEventAgeSeconds,
      healthy:
        input.hookInstalled &&
        input.spoolEvents > 0 &&
        input.spoolLastEventAgeSeconds !== null &&
        input.spoolLastEventAgeSeconds <= STALE_SECONDS,
    },
    notify: {
      path: input.notifyPath,
      present: input.notify.present,
      events: input.notify.events,
      lastEventAgeSeconds: input.notify.lastEventAgeSeconds,
      recent: input.notify.recent,
    },
  };
  return { ...base, suggestions: buildSuggestions(base) };
}

export function collectReadiness(agents: AgentStatus[]): Record<string, RepoReadiness> {
  const readiness: Record<string, RepoReadiness> = {};
  for (const agent of agents) {
    if (readiness[agent.dir]) continue;
    try {
      readiness[agent.dir] = inspectRepoReadiness(agent.dir);
    } catch {
      readiness[agent.dir] = {
        dir: agent.dir,
        git: false,
        origin: null,
        license: false,
        readme: false,
        issues: ["cannot inspect directory"],
        ready: false,
      };
    }
  }
  return readiness;
}

export function formatReflectText(report: ReflectReport): string {
  const lines: string[] = [];

  if (report.agents.length === 0) {
    lines.push("agents: none");
  } else {
    const rows = [
      ["AGENT", "STATE", "TIME", "CTX", "COST", "SHIP", "DIR"],
      ...report.agents.map((agent) => [
        agent.name,
        agent.state,
        agent.elapsed ?? "-",
        formatPct(agent.contextPct ?? undefined),
        formatUsd(agent.costUsd ?? undefined),
        agent.shipping === null ? "-" : agent.shipping.ready ? "ok" : "issues",
        truncate(shortHome(agent.dir), 34),
      ]),
    ];
    lines.push(renderTable(rows));
  }

  const totals = report.totals;
  lines.push(
    `totals: ${totals.agents} agent(s), ${totals.busy} busy, ${totals.idle} idle, $${totals.costUsd.toFixed(2)}, max ctx ${formatPct(totals.maxContextPct ?? undefined)}`,
  );

  const hook = report.hook;
  const hookAge =
    hook.lastEventAgeSeconds === null ? "no events" : `last ${humanAge(hook.lastEventAgeSeconds)}`;
  lines.push(
    `hook: ${hook.installed ? "installed" : "missing"} · spool ${shortHome(hook.spool)} · ${hook.events} event(s) · ${hookAge} · ${hook.healthy ? "healthy" : "stale"}`,
  );

  const notify = report.notify;
  const notifyAge =
    notify.lastEventAgeSeconds === null ? "" : ` · last ${humanAge(notify.lastEventAgeSeconds)}`;
  lines.push(
    `notify: ${notify.present ? `${notify.events} event(s)${notifyAge} · ${shortHome(notify.path)}` : `missing (${shortHome(notify.path)})`}`,
  );
  if (notify.recent.length > 0) {
    const recent = notify.recent.slice(-3).map((entry) => {
      const time = new Date(entry.at).toLocaleTimeString("en-GB", { hour12: false });
      return `${time} ${entry.event}${entry.name ? ` ${entry.name}` : ""}`;
    });
    lines.push(`  recent: ${recent.join(" · ")}`);
  }

  if (report.duplicates.length > 0) {
    lines.push("duplicates:");
    for (const duplicate of report.duplicates) lines.push(`  - ${duplicate}`);
  }

  lines.push(`suggestions: ${report.suggestions.length === 0 ? "none" : ""}`.trimEnd());
  for (const suggestion of report.suggestions) lines.push(`  - ${suggestion}`);
  return lines.join("\n");
}
