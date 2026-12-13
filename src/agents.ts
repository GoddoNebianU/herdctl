import { basename } from "node:path";
import { HerdError } from "./errors";
import {
  AgentState,
  cleanPane,
  detectAttention,
  detectError,
  isOmpTitle,
  isSpinnerChar,
  lastMeaningfulLine,
  parseFooter,
  parseTitle,
} from "./omp";
import { capturePane, listPanes, type Pane } from "./tmux";

export interface AgentStatus {
  name: string;
  target: string;
  paneId: string;
  session: string;
  window: string;
  windowIndex: number;
  windowName: string;
  paneIndex: number;
  pid: number;
  dir: string;
  command: string;
  title: string;
  task: string;
  state: AgentState;
  elapsed?: string;
  elapsedSeconds?: number;
  sessionCreatedAt?: number;
  contextPct?: number;
  contextWindow?: string;
  costUsd?: number;
  model?: string;
  attention?: string;
  error?: string;
  lastLine?: string;
  recent?: string[];
  attached: boolean;
  capturedAt: string;
}

export interface CollectOptions {
  query?: string[];
  recentLines?: number;
  captureLines?: number;
}

function windowCounts(panes: Pane[]): Map<string, number> {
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

function sessionWindowCount(session: string, panes: Pane[]): number {
  return new Set(
    panes.filter((candidate) => candidate.session === session).map((candidate) => candidate.windowIndex),
  ).size;
}

export function paneLabel(pane: Pane, panes: Pane[]): string {
  if (sessionWindowCount(pane.session, panes) <= 1) return pane.session;
  const twin = panes.find(
    (candidate) => candidate.paneId === pane.paneId && candidate.session !== pane.session,
  );
  if (twin) {
    if (sessionWindowCount(twin.session, panes) <= 1) return twin.session;
    return `${twin.session}:${twin.windowIndex}`;
  }
  return `${pane.session}:${pane.windowIndex}`;
}

export function agentLabel(pane: Pane): string {
  return `${pane.session}:${pane.windowIndex}`;
}

function uniquePanes(panes: Pane[]): Pane[] {
  const seen = new Set<string>();
  const result: Pane[] = [];
  for (const pane of panes) {
    if (seen.has(pane.paneId)) continue;
    seen.add(pane.paneId);
    result.push(pane);
  }
  return result;
}

function matchQuery(panes: Pane[], query: string): Pane[] {
  const q = query.trim();
  if (!q) return [];

  if (q.startsWith("%")) {
    const byId = panes.filter((pane) => pane.paneId === q);
    if (byId.length) return byId;
  }

  const exact = panes.filter(
    (pane) => `${pane.session}:${pane.windowIndex}` === q || `${pane.session}:${pane.windowName}` === q,
  );
  if (exact.length) return uniquePanes(exact);

  const sessions = panes.filter((pane) => pane.session === q);
  if (sessions.length) return sessions;

  const windows = panes.filter((pane) => pane.windowName === q);
  if (windows.length) return uniquePanes(windows);

  const dirs = panes.filter((pane) => basename(pane.path) === q);
  if (dirs.length) return dirs;

  const lower = q.toLowerCase();
  return panes.filter(
    (pane) => pane.title.toLowerCase().includes(lower) || pane.path.toLowerCase().includes(lower),
  );
}

function pickBest(candidates: Pane[], counts: Map<string, number>): Pane {
  return [...candidates].sort((left, right) => {
    const leftGroup = (counts.get(left.session) ?? 0) > 1 ? 1 : 0;
    const rightGroup = (counts.get(right.session) ?? 0) > 1 ? 1 : 0;
    if (leftGroup !== rightGroup) return leftGroup - rightGroup;
    if (left.session !== right.session) return left.session.localeCompare(right.session);
    if (left.windowIndex !== right.windowIndex) return left.windowIndex - right.windowIndex;
    return left.paneIndex - right.paneIndex;
  })[0]!;
}

function dedupeByPid(panes: Pane[]): Pane[] {
  const counts = windowCounts(panes);
  const byPid = new Map<number, Pane>();
  for (const pane of panes) {
    const current = byPid.get(pane.pid);
    if (!current) {
      byPid.set(pane.pid, pane);
      continue;
    }
    byPid.set(pane.pid, pickBest([current, pane], counts));
  }
  return [...byPid.values()].sort((left, right) => {
    if (left.session !== right.session) return left.session.localeCompare(right.session);
    return left.windowIndex - right.windowIndex;
  });
}

export function collectAgents(options: CollectOptions = {}): AgentStatus[] {
  const panes = listPanes();
  if (panes.length === 0) return [];

  const queries = (options.query ?? []).filter((query) => query.trim().length > 0);
  let selected: Pane[];

  if (queries.length > 0) {
    selected = [];
    const misses: string[] = [];
    for (const query of queries) {
      const matches = matchQuery(panes, query);
      if (matches.length === 0) misses.push(query);
      selected.push(...matches);
    }
    if (misses.length > 0) {
      const available = [...new Set(panes.map((pane) => paneLabel(pane, panes)))].sort().join(", ");
      throw new HerdError(
        `no pane matched ${misses.map((miss) => `"${miss}"`).join(", ")}${available ? `; available: ${available}` : ""}`,
      );
    }
    selected = uniquePanes(selected);
  } else {
    selected = dedupeByPid(panes.filter((pane) => isOmpTitle(pane.title)));
  }

  selected.sort((left, right) => {
    const leftLabel = paneLabel(left, panes);
    const rightLabel = paneLabel(right, panes);
    return leftLabel.localeCompare(rightLabel);
  });

  return selected.map((pane) => readAgent(pane, panes, options));
}

function readAgent(pane: Pane, panes: Pane[], options: CollectOptions): AgentStatus {
  const linesRequested = options.captureLines ?? 18;
  const raw = capturePane(pane.paneId, linesRequested, true);
  const clean = cleanPane(raw);
  const titleInfo = parseTitle(pane.title);
  const footer = parseFooter(raw);

  let state: AgentState = titleInfo.state;
  if (state === "unknown") {
    const first = footer.raw?.trimStart()[0];
    if (isSpinnerChar(first)) state = "busy";
  }

  const attention = detectAttention(clean);
  const error = detectError(clean);
  const recentLines = options.recentLines ?? 0;
  const recent = recentLines > 0 ? clean.filter((line) => line.trim()).slice(-recentLines) : undefined;

  return {
    name: paneLabel(pane, panes),
    target: pane.paneId,
    paneId: pane.paneId,
    session: pane.session,
    window: `${pane.session}:${pane.windowIndex}`,
    windowIndex: pane.windowIndex,
    windowName: pane.windowName,
    paneIndex: pane.paneIndex,
    pid: pane.pid,
    dir: pane.path,
    command: pane.command,
    title: pane.title,
    task: titleInfo.task || basename(pane.path),
    state,
    elapsed: footer.elapsed,
    elapsedSeconds: footer.elapsedSeconds,
    sessionCreatedAt: pane.createdAt,
    contextPct: footer.contextPct,
    contextWindow: footer.contextWindow,
    costUsd: footer.costUsd,
    model: footer.model,
    attention,
    error,
    lastLine: lastMeaningfulLine(clean),
    recent,
    attached: pane.attached,
    capturedAt: new Date().toISOString(),
  };
}
