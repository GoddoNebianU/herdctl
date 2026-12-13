#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { collectAgents, type AgentStatus } from "./agents";
import { numberFlag, parseArgs, stringFlag } from "./args";
import { HerdError } from "./errors";
import { buildIdleMessage, idleTransitions } from "./notify";
import { cleanPane, parseFooter } from "./omp";
import {
  defaultHookScriptPath,
  defaultSpoolPath,
  ensureSpool,
  previousHookPath,
  readNewPaneEvents,
  titleHookCommand,
  writeHookScript,
} from "./spool";
import {
  capturePane,
  hasSession,
  listPanes,
  newSession,
  newWindow,
  sendText,
  shellQuote,
  tmux,
  tmuxVersion,
} from "./tmux";
import {
  color,
  formatAge,
  formatPct,
  formatUsd,
  renderTable,
  shortHome,
  stateColor,
  truncate,
} from "./ui";
import { formatBytes, inspectWorkspace, type WorkspaceInfo } from "./workspace";
import {
  buildReflectReport,
  collectReadiness,
  formatReflectText,
  inspectNotifyLog,
  inspectSpool,
} from "./reflect";
import { buildInstructions, formatInstructions } from "./instructions";
import {
  dependentsOf,
  evaluatePlan,
  loadPlan,
  nodeToJson,
  planLevels,
  resolvePlanPath,
  type EvaluationState,
  type LoadedPlan,
  type Plan,
  type PlanEvaluation,
  type PlanStatus,
} from "./plan";
import { runPages, type PagesAction, type PagesResult, type WorkflowAction } from "./pages";
import {
  editPreferences,
  ensurePreferences,
  formatPreferenceValue,
  getPreference,
  listPreferences,
  parsePreferenceValue,
  preferencesPath,
  setPreference,
  unsetPreference,
} from "./prefs";
import { DEFAULT_OWNER, runShip, type FileAction, type ShipResult } from "./ship";
import { currentSession, executeReap, selectReapable, sessionWindowCounts } from "./reap";
import { buildSpawnCommand, removeSessionMarker, writeSessionMarker } from "./session";

const VERSION = "0.1.0";

const HELP = `herdctl ${VERSION} - token-frugal orchestration for omp agents in tmux

Usage: herdctl <command> [agent...] [options]

Commands:
  status, ls [agent...]   One compact line per agent
  digest [agent...]       Status + workspace + last activity
  tail <agent...>         Clean recent screen output
  send <agent> <text>     Paste a message and press Enter
  wait [agent...]         Block until idle/busy/pattern
  watch [agent...]        Print state transitions only
  notify [agent...]       Inject an idle notice into a target pane or hook
  hook                    Install/status/uninstall the tmux idle-title hook
  spawn <name>            Start omp in a new tmux session/window
  reap                    Close idle omp sessions; --ephemeral workers self-exit
  ship [dir]              Add LICENSE/README/.gitignore, commit, publish to GitHub
  pages [dir]             Add and deploy the GitHub Pages workflow
  reflect [agent...]      Read-only cost/hook/shipping report with suggestions
  prefs [action]          Show or edit persisted preferences
  instructions            Bootstrap a fresh orchestrator session
  plan validate|graph     Validate a task plan or print its dependency graph
  task next|list|show     Read-only dispatch readiness for a task plan
  doctor                  Check tmux/omp/bun and count agents

Agent selectors: session name, session:window, pane id (%12), window name,
directory basename, or a substring of the task title. No selector = all
deduped omp panes.

Global: --help, --version
Docs: https://github.com/GoddoNebianU/herdctl`;

const STATUS_HELP = `Usage: herdctl status [agent...] [--json|--porcelain|--wide]

Prints NAME STATE TIME CTX COST DIR TASK. Reads only the tmux pane title and
the last screen lines, so it is cheap enough to call every few seconds.

  --json        Full machine-readable array
  --porcelain   name|state|elapsed|ctx|cost|dir|task (no header)
  --wide        Full directory and task text`;

const DIGEST_HELP = `Usage: herdctl digest [agent...] [--lines N] [--no-files] [--json]

Per agent: header line, workspace file count/size/newest file, last N screen
lines, and any detected error or approval prompt.`;

const TAIL_HELP = `Usage: herdctl tail <agent...> [-n N] [--raw] [--grep REGEX] [--footer]

Strips TUI borders, composer rows and the status footer. --raw keeps the pane
verbatim. --footer prints only the parsed model/context/cost line.`;

const SEND_HELP = `Usage: herdctl send <agent> <text...> [--file PATH] [--force] [--no-enter]
       [--wait] [--timeout SECONDS] [--json]

Refuses to send while the agent is busy or showing an approval prompt unless
--force is given. --file - reads stdin. --wait waits for the turn to finish.`;

const WAIT_HELP = `Usage: herdctl wait [agent...] [--busy] [--pattern REGEX]
       [--timeout SECONDS] [--interval SECONDS] [--settle N] [--json]

Default waits for idle. Exit 0 when every agent matches, 2 on timeout.`;

const WATCH_HELP = `Usage: herdctl watch [agent...] [--interval SECONDS] [--heartbeat SECONDS]
       [--jsonl PATH] [--once]

Prints only state transitions. With --jsonl, appends one JSON object per
transition. Safe to background and tail; no model calls are made.`;

const NOTIFY_HELP = `Usage: herdctl notify [agent...] (--to TARGET | --exec CMD)
       [--debounce SECONDS] [--interval SECONDS] [--initial] [--once]
       [--dry-run] [--jsonl PATH]

Watches child agents and, when one goes idle, batches idle events and injects a
compact notice into TARGET (an omp pane) after TARGET is idle. It never types
into a busy turn. --exec receives the message on stdin and in HERDCTL_MESSAGE.
--initial also reports agents that are already idle at startup.`;

const HOOK_HELP = `Usage: herdctl hook install|status|uninstall [--spool PATH] [--force] [--json]

Install a tmux pane-title-changed hook that appends a pane id when an omp title
turns idle (π >). Pair it with \`herdctl notify --hook\`; no polling and no omp
restart are needed. Install backs up any previous pane-title-changed hook.

  --spool PATH   Event file (default: ~/.cache/herdctl/idle.panes)
  --force        Replace a non-herdctl pane-title-changed hook
  --json         Machine-readable result`;

const SPAWN_HELP = `Usage: herdctl spawn <name> --dir DIR (--brief FILE | --prompt TEXT)
       [--group SESSION] [--window-name NAME] [--model MODEL] [--hook FILE]
       [--no-auto-approve] [--ephemeral] [--json]

Starts omp detached in tmux. --brief passes a compact "read this file and do
it" prompt instead of inlining the brief. --group adds a window to an existing
session, or creates that session. --hook loads an omp hook module (for example
hooks/herdctl-idle.ts) in the new session.

--ephemeral marks the worker one-shot: it sets HERD_AUTO_EXIT=1 and
HERD_AGENT_NAME, writes a session marker under the orchestration state root,
and the idle hook exits omp on its terminal turn. Because the session runs a
single command, it disappears instead of lingering as an idle pane. Not valid
with --group; interactive sessions stay open without this flag.`;

const REAP_HELP = `Usage: herdctl reap [--dry-run] [--idle-minutes N] [--keep a,b] [--json]

Closes idle omp sessions. Only single-window tmux sessions whose omp pane is
idle for at least N minutes qualify (default 0). The current session ($TMUX_PANE)
and --keep names are never closed; multi-window sessions are skipped because
killing them would close unrelated agents.

  --dry-run          Print what would be closed; run no kill-session
  --idle-minutes N   Minimum idle time (default 0)
  --keep a,b         Session or agent names to leave alone
  --json             {killed:[...],skipped:[...],dryRun}

Ephemeral workers started with \`spawn --ephemeral\` exit on their own after the
final turn; reap is for older, manual, or non-orchestrated sessions.`;

const DOCTOR_HELP = `Usage: herdctl doctor [--json]

Checks tmux/omp/bun availability, the tmux server, and the number of omp panes.
Reports idle sessions and suggests \`herdctl reap --dry-run\` when any remain.`;

const SHIP_HELP = `Usage: herdctl ship [dir] --repo NAME [--owner OWNER] [--description TEXT]
       [--message TEXT] [--dry-run] [--json] [--no-push] [--force]

Publishes a directory. Adds a missing LICENSE (MIT), README.md scaffold, and
.gitignore; never overwrites existing files. Initializes git when needed,
commits changes, then creates or pushes OWNER/NAME on GitHub.

  --owner OWNER      GitHub owner (default: ${DEFAULT_OWNER})
  --description TEXT One-line repository and README description
  --message TEXT     Commit subject (default: chore: publish NAME)
  --dry-run          Print the plan; no filesystem, git, or network changes
  --no-push          Stop after the local commit; no GitHub or gh access
  --json             Machine-readable result
  --force            Replace a conflicting origin and force-with-lease push

Without --dry-run or --no-push, gh must be installed and authenticated.`;

const REFLECT_HELP = `Usage: herdctl reflect [agent...] [--json] [--spool PATH]
       [--notify-log PATH]

Read-only operational report: per-agent cost and context, duplicate linked
panes, title-hook and spool health, notify events, and shipping readiness per
agent directory. Suggestions appear only when the evidence is present.

  --spool PATH       Idle spool (default: ~/.cache/herdctl/idle.panes)
  --notify-log PATH  Notify JSONL log (default: /tmp/herd-game-idle.jsonl)
  --json             Machine-readable report

No model calls and no mutations.`;

const PAGES_HELP = `Usage: herdctl pages [dir] --repo NAME [--owner OWNER] [--dry-run]
       [--json] [--no-push] [--force]

Adds .github/workflows/pages.yml for a Bun + Vite project, commits and pushes
it, then enables GitHub Pages with build_type=workflow. Existing workflows are
left untouched unless --force. Project pages need a relative Vite base,
base: './'; herdctl warns but never edits the Vite config.

  --owner OWNER  GitHub owner (default: ${DEFAULT_OWNER})
  --dry-run      Print the plan; no filesystem, git, or network changes
  --no-push      Commit locally; skip the push and Pages API
  --json         Machine-readable result
  --force        Replace an existing pages workflow

Without --dry-run or --no-push, gh must be installed and authenticated.`;

const PREFS_HELP = `Usage: herdctl prefs [list|get|set|unset|edit] [KEY] [VALUE]
       [--json] [--path PATH]

View and edit persisted preferences. Defaults are merged under the user file,
which is created with the defaults on first use. Unknown keys are preserved.

  list          KEY VALUE SOURCE per preference, plus the file path
  get KEY       Print one merged value
  set KEY VALUE Parse JSON (string, number, boolean, array); bare text is a string
  unset KEY     Remove the user override; a default value is shown again
  edit          Open the file in $EDITOR, or print its path
  --json        Machine-readable result
  --path PATH   Override the preferences file

Environment: HERDCTL_PREFERENCES_PATH overrides the path.`;

const INSTRUCTIONS_HELP = `Usage: herdctl instructions [--json] [--path PATH]

Print a compact bootstrap for a fresh orchestrator: delegation and evolution
principles, current preferences, and the key herdctl commands. Read-only; no
model calls and no mutations.`;

const PLAN_HELP = `Usage: herdctl plan validate|graph [--file PATH] [--json] [--mermaid]

validate  Parse the plan, then check schema, dependencies, cycles and write
          conflicts. Prints warnings for unverifiable done nodes.
graph     Group nodes by topological level. --mermaid prints a Mermaid diagram.

The default plan is
\${HERD_STATE_DIR:-\${XDG_DATA_HOME:-\$HOME/.local/share}/herdctl/orchestration}/plans/default.json.
--file PATH and HERD_PLAN override it. P0 is read-only: it never spawns or
runs a node. Exit 0 means valid; exit 1 means invalid or a usage error.`;

const TASK_HELP = `Usage: herdctl task next|list|show <id> [--file PATH] [--json]

next   Nodes whose dependencies are done and that may be dispatched now
list   Every node with its stored status and derived readiness
show   One node contract, direct dependents and readiness reason

Readiness is computed from the plan file and never writes it. The default plan
is plans/default.json under the herdctl orchestration state root (see
\`herdctl plan --help\`); --file PATH and HERD_PLAN override it. One writer per
worktree is enforced: a second write node waits for the first.`;

function printHelp(): void {
  console.log(HELP);
}

function compactStatus(agent: AgentStatus): string {
  const time = agent.elapsed ?? "-";
  return `${agent.name} ${agent.state} ${time} ctx ${formatPct(agent.contextPct)} cost ${formatUsd(agent.costUsd)}`;
}

function resolveOneAgent(selector: string): AgentStatus {
  const agents = collectAgents({ query: [selector] });
  if (agents.length !== 1) {
    const names = agents.map((agent) => agent.name).join(", ");
    throw new HerdError(
      `"${selector}" matched ${agents.length} panes${names ? ` (${names})` : ""}; use a more specific selector`,
    );
  }
  return agents[0]!;
}

function cmdStatus(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    porcelain: { type: "bool" },
    wide: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(STATUS_HELP);
    return;
  }

  const agents = collectAgents({ query: parsed.positionals });
  if (agents.length === 0) {
    console.log("no omp agents in tmux");
    return;
  }
  if (parsed.flags.json) {
    console.log(JSON.stringify(agents, null, 2));
    return;
  }

  if (parsed.flags.porcelain) {
    for (const agent of agents) {
      console.log(
        [
          agent.name,
          agent.state,
          agent.elapsed ?? "-",
          agent.contextPct?.toFixed(1) ?? "-",
          agent.costUsd?.toFixed(2) ?? "-",
          shortHome(agent.dir),
          agent.task.replaceAll("|", "/"),
        ].join("|"),
      );
    }
    return;
  }

  const wide = Boolean(parsed.flags.wide);
  const rows: string[][] = [
    ["AGENT", "STATE", "TIME", "CTX", "COST", "DIR", "TASK"],
    ...agents.map((agent) => [
      agent.name,
      agent.state,
      agent.elapsed ?? "-",
      formatPct(agent.contextPct),
      formatUsd(agent.costUsd),
      wide ? shortHome(agent.dir) : basename(agent.dir),
      truncate(agent.task, wide ? 70 : 40),
    ]),
  ];
  console.log(renderTable(rows));
}

function cmdDigest(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    lines: { type: "value", alias: "n" },
    "no-files": { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(DIGEST_HELP);
    return;
  }

  const recentLines = Math.min(20, numberFlag(parsed.flags, "lines", 1));
  const agents = collectAgents({ query: parsed.positionals, recentLines });
  if (agents.length === 0) {
    console.log("no omp agents in tmux");
    return;
  }

  const workspaces = new Map<string, WorkspaceInfo>();
  if (!parsed.flags["no-files"]) {
    for (const agent of agents) {
      if (!workspaces.has(agent.dir)) workspaces.set(agent.dir, inspectWorkspace(agent.dir));
    }
  }

  if (parsed.flags.json) {
    const enriched = agents.map((agent) => ({
      ...agent,
      workspace: workspaces.get(agent.dir),
    }));
    console.log(JSON.stringify(enriched, null, 2));
    return;
  }

  for (const agent of agents) {
    console.log(
      `${agent.name} ${stateColor(agent.state)} ${agent.elapsed ?? "-"} ctx ${formatPct(agent.contextPct)} cost ${formatUsd(agent.costUsd)}`,
    );
    const workspace = workspaces.get(agent.dir);
    if (workspace) {
      const bits = [
        `${workspace.files} files`,
        formatBytes(workspace.bytes),
        workspace.hasPackage ? "pkg" : "no-pkg",
        workspace.hasNodeModules ? "deps" : "no-deps",
        workspace.hasDist ? "dist" : "no-dist",
      ];
      if (workspace.scripts.length > 0) bits.push(`scripts:${workspace.scripts.slice(0, 4).join("/")}`);
      console.log(`  ${shortHome(agent.dir)} · ${bits.join(" ")}`);
      if (workspace.newest) {
        console.log(
          `  newest ${workspace.newest.path} ${formatAge(workspace.newest.mtime)}`,
        );
      }
    }
    for (const line of agent.recent ?? []) console.log(`  ${color.dim("·")} ${line}`);
    if (agent.attention) console.log(`  ${color.red("!")} ${agent.attention}`);
    if (agent.error) console.log(`  ${color.red("!")} ${agent.error}`);
  }
}

function cmdTail(argv: string[]): void {
  const parsed = parseArgs(argv, {
    lines: { type: "value", alias: "n" },
    raw: { type: "bool" },
    grep: { type: "value" },
    footer: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(TAIL_HELP);
    return;
  }

  const lines = numberFlag(parsed.flags, "lines", 40);
  const agents = collectAgents({ query: parsed.positionals });
  if (agents.length === 0) {
    console.log("no omp agents in tmux");
    return;
  }

  const grepSource = stringFlag(parsed.flags, "grep");
  let grep: RegExp | undefined;
  if (grepSource) {
    try {
      grep = new RegExp(grepSource);
    } catch (error) {
      throw new HerdError(`invalid --grep: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const agent of agents) {
    if (agents.length > 1) console.log(`== ${agent.name} ==`);
    if (parsed.flags.footer) {
      const footer = parseFooter(capturePane(agent.target, 18, true));
      console.log(footer.raw ?? "(no footer)");
      continue;
    }

    const raw = capturePane(agent.target, lines, !parsed.flags.raw);
    let output = raw;
    if (!parsed.flags.raw) {
      let cleaned = cleanPane(raw);
      if (grep) {
        cleaned = cleaned.filter((line) => grep.test(line));
      }
      output = cleaned.join("\n");
    } else if (grep) {
      output = output
        .split("\n")
        .filter((line) => grep.test(line))
        .join("\n");
    }
    console.log(output.trimEnd() || "(empty)");
  }
}

interface WaitOptions {
  mode: "idle" | "busy" | "pattern";
  pattern?: RegExp;
  timeoutSeconds: number;
  intervalSeconds: number;
  settle: number;
}

async function waitForAgents(agents: AgentStatus[], options: WaitOptions): Promise<AgentStatus[]> {
  const targets = agents.map((agent) => agent.paneId);
  const deadline = options.timeoutSeconds > 0 ? Date.now() + options.timeoutSeconds * 1000 : Number.POSITIVE_INFINITY;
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
      return options.pattern?.test(raw) === true || options.pattern?.test(cleanPane(raw).join("\n")) === true;
    });

    if (matches.length > 0 && matches.every(Boolean)) {
      stable += 1;
      if (stable >= Math.max(1, options.settle)) return latest;
    } else {
      stable = 0;
    }

    if (Date.now() >= deadline) {
      const states = latest.map((agent) => compactStatus(agent)).join("; ");
      throw new HerdError(`timeout after ${options.timeoutSeconds}s waiting for ${options.mode}; ${states}`, 2);
    }
    await Bun.sleep(interval * 1000);
  }
}

async function cmdSend(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    file: { type: "value" },
    force: { type: "bool" },
    "no-enter": { type: "bool" },
    wait: { type: "bool" },
    timeout: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(SEND_HELP);
    return;
  }

  const target = parsed.positionals[0];
  if (!target) throw new HerdError("send needs an agent selector");
  let text = parsed.positionals.slice(1).join(" ").trim();
  const file = stringFlag(parsed.flags, "file");
  if (file) text = file === "-" ? (await Bun.stdin.text()).trim() : readFileSync(resolve(file), "utf8").trim();
  if (!text) throw new HerdError("send needs text or --file");

  const agent = resolveOneAgent(target);
  if (!parsed.flags.force) {
    if (agent.attention) throw new HerdError(`"${agent.name}" is waiting: ${agent.attention}; use --force`, 3);
    if (agent.state === "busy") {
      throw new HerdError(`"${agent.name}" is busy (${agent.elapsed ?? "working"}); use --force to queue`, 3);
    }
  }

  const enter = !parsed.flags["no-enter"];
  await sendText(agent.target, text, enter);

  let finished: AgentStatus | undefined;
  if (parsed.flags.wait) {
    const timeout = numberFlag(parsed.flags, "timeout", 600);
    const start = Date.now();
    let sawBusy = false;
    while (Date.now() - start < 5_000) {
      const current = collectAgents({ query: [agent.target] })[0];
      if (current?.state === "busy") {
        sawBusy = true;
        break;
      }
      await Bun.sleep(250);
    }
    if (sawBusy) {
      const done = await waitForAgents([agent], {
        mode: "idle",
        timeoutSeconds: timeout,
        intervalSeconds: 2,
        settle: 1,
      });
      finished = done[0];
    }
  }

  if (parsed.flags.json) {
    console.log(JSON.stringify({ sent: text, enter, agent, finished }, null, 2));
    return;
  }
  const done = finished
    ? `; done ctx ${formatPct(finished.contextPct)} cost ${formatUsd(finished.costUsd)}`
    : "";
  console.log(`sent ${enter ? "and submitted " : ""}to ${agent.name}${done}`);
}


async function cmdWait(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    busy: { type: "bool" },
    pattern: { type: "value" },
    timeout: { type: "value" },
    interval: { type: "value" },
    settle: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(WAIT_HELP);
    return;
  }

  const patternSource = stringFlag(parsed.flags, "pattern");
  if (parsed.flags.busy && patternSource) throw new HerdError("use --busy or --pattern, not both");

  let pattern: RegExp | undefined;
  if (patternSource) {
    try {
      pattern = new RegExp(patternSource);
    } catch (error) {
      throw new HerdError(`invalid --pattern: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const agents = collectAgents({ query: parsed.positionals });
  if (agents.length === 0) throw new HerdError("no omp agents in tmux");

  const result = await waitForAgents(agents, {
    mode: patternSource ? "pattern" : parsed.flags.busy ? "busy" : "idle",
    pattern,
    timeoutSeconds: numberFlag(parsed.flags, "timeout", 300),
    intervalSeconds: numberFlag(parsed.flags, "interval", 2),
    settle: numberFlag(parsed.flags, "settle", 2),
  });

  if (parsed.flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const agent of result) console.log(compactStatus(agent));
}

function cmdWatch(argv: string[]): Promise<void> | void {
  const parsed = parseArgs(argv, {
    interval: { type: "value" },
    heartbeat: { type: "value" },
    jsonl: { type: "value" },
    once: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(WATCH_HELP);
    return;
  }

  const interval = Math.max(1, numberFlag(parsed.flags, "interval", 5));
  const heartbeat = numberFlag(parsed.flags, "heartbeat", 300);
  const jsonl = stringFlag(parsed.flags, "jsonl");

  const agents = collectAgents({ query: parsed.positionals });
  if (agents.length === 0) throw new HerdError("no omp agents in tmux");

  const printSnapshot = (agent: AgentStatus, prefix = ""): void => {
    const time = new Date().toLocaleTimeString("en-GB", { hour12: false });
    const line = `[${time}] ${prefix}${agent.name} ${agent.state} ${agent.elapsed ?? "-"} ctx ${formatPct(agent.contextPct)} cost ${formatUsd(agent.costUsd)}${agent.attention ? ` ! ${agent.attention}` : ""}`;
    console.log(line);
    if (jsonl) {
      appendFileSync(
        resolve(jsonl),
        `${JSON.stringify({
          at: new Date().toISOString(),
          name: agent.name,
          state: agent.state,
          elapsed: agent.elapsed,
          contextPct: agent.contextPct,
          costUsd: agent.costUsd,
          task: agent.task,
          attention: agent.attention,
          error: agent.error,
          lastLine: agent.lastLine,
        })}\n`,
      );
    }
  };

  if (parsed.flags.once) {
    for (const agent of agents) printSnapshot(agent);
    return;
  }

  let running = true;
  process.on("SIGINT", () => {
    running = false;
  });

  return (async () => {
    const lastState = new Map<string, string>();
    let lastHeartbeat = Date.now();
    for (const agent of agents) {
      lastState.set(agent.target, agent.state);
      printSnapshot(agent, "start ");
    }

    while (running) {
      await Bun.sleep(interval * 1000);
      if (!running) break;
      const current = collectAgents({ query: agents.map((agent) => agent.paneId) });
      let heartbeatDue = heartbeat > 0 && Date.now() - lastHeartbeat >= heartbeat * 1000;
      for (const agent of current) {
        const previous = lastState.get(agent.target);
        if (previous !== agent.state) {
          printSnapshot(agent, "change ");
          lastState.set(agent.target, agent.state);
          heartbeatDue = false;
        } else if (heartbeatDue) {
          printSnapshot(agent);
        }
      }
      if (heartbeatDue) lastHeartbeat = Date.now();
    }
  })();
}

function runExecHook(command: string, message: string, agents: AgentStatus[]): boolean {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.HERDCTL_MESSAGE = message;
  env.HERDCTL_AGENTS = agents.map((agent) => agent.name).join(",");
  const result = Bun.spawnSync(["sh", "-c", command], {
    stdin: new TextEncoder().encode(message),
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
  return result.exitCode === 0;
}

function cmdHook(argv: string[]): void {
  const parsed = parseArgs(argv, {
    spool: { type: "value" },
    force: { type: "bool" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(HOOK_HELP);
    return;
  }

  const action = parsed.positionals[0] ?? "status";
  const hookName = "pane-title-changed";
  const spoolPath = stringFlag(parsed.flags, "spool") ?? defaultSpoolPath();
  const scriptPath = defaultHookScriptPath();

  if (action === "install") {
    ensureSpool(spoolPath);
    writeHookScript(scriptPath, spoolPath);

    const hooksRaw = tmux(["show-hooks", "-g", hookName]).stdout.trim();
    const existing = /^pane-title-changed\[\d+\]\s+/m.test(hooksRaw) ? hooksRaw : "";
    const isOurHook = existing.includes("on-idle-title") || existing.includes(scriptPath);
    if (existing && !isOurHook && !parsed.flags.force) {
      throw new HerdError(
        `a ${hookName} hook already exists; use --force to replace it (current hook: ${existing})`,
      );
    }
    if (existing) writeFileSync(previousHookPath(), `${existing}\n`);

    const command = titleHookCommand(scriptPath);
    const result = tmux(["set-hook", "-g", hookName, command]);
    if (!result.ok) throw new HerdError(`tmux set-hook failed: ${result.stderr.trim()}`);
    writeFileSync(spoolPath, "");

    if (parsed.flags.json) {
      console.log(JSON.stringify({ action, hook: command, spool: spoolPath, script: scriptPath }, null, 2));
      return;
    }
    console.log(`installed ${hookName} -> ${spoolPath}`);
    console.log(`hook: ${command}`);
    return;
  }

  if (action === "uninstall") {
    const previous = existsSync(previousHookPath()) ? readFileSync(previousHookPath(), "utf8").trim() : "";
    const previousLine = previous
      .split("\n")
      .map((line) => /^pane-title-changed\[\d+\]\s+(.*)$/s.exec(line)?.[1])
      .find((line): line is string => Boolean(line) && !line!.includes("on-idle-title"));

    const result = previousLine
      ? tmux(["set-hook", "-g", hookName, previousLine])
      : tmux(["set-hook", "-gu", hookName]);
    if (!result.ok) throw new HerdError(`tmux set-hook failed: ${result.stderr.trim()}`);
    if (existsSync(scriptPath)) unlinkSync(scriptPath);

    if (parsed.flags.json) {
      console.log(JSON.stringify({ action, restored: Boolean(previousLine) }, null, 2));
      return;
    }
    console.log(previousLine ? `restored previous ${hookName} hook` : `removed ${hookName} hook`);
    return;
  }

  if (action === "status") {
    const hooks = tmux(["show-hooks", "-g", hookName]);
    const hookText = hooks.ok ? hooks.stdout.trim() : "";
    const installed = hookText.includes("on-idle-title");
    const report = {
      installed,
      hook: hookText,
      spool: spoolPath,
      spoolExists: existsSync(spoolPath),
      script: scriptPath,
      scriptExists: existsSync(scriptPath),
    };
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`installed: ${installed ? "yes" : "no"}`);
    console.log(`hook: ${hookText || "(none)"}`);
    console.log(`spool: ${spoolPath}${report.spoolExists ? "" : " (missing)"}`);
    return;
  }

  throw new HerdError(`unknown hook action "${action}"; use install, status, or uninstall`);
}

async function cmdNotify(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    to: { type: "value" },
    exec: { type: "value" },
    debounce: { type: "value" },
    interval: { type: "value" },
    initial: { type: "bool" },
    once: { type: "bool" },
    "dry-run": { type: "bool" },
    hook: { type: "bool" },
    spool: { type: "value" },
    jsonl: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(NOTIFY_HELP);
    return;
  }

  const to = stringFlag(parsed.flags, "to");
  const execCommand = stringFlag(parsed.flags, "exec");
  if (!to && !execCommand) throw new HerdError("notify needs --to TARGET or --exec CMD");
  if (to && execCommand) throw new HerdError("use --to or --exec, not both");

  const debounce = numberFlag(parsed.flags, "debounce", 8);
  const interval = Math.max(0.5, numberFlag(parsed.flags, "interval", 3));
  const jsonl = stringFlag(parsed.flags, "jsonl");
  const dryRun = Boolean(parsed.flags["dry-run"]);
  const useHook = Boolean(parsed.flags.hook);
  const customSpool = stringFlag(parsed.flags, "spool");
  if (useHook && customSpool) throw new HerdError("use --hook or --spool, not both");
  const spoolPath = useHook ? defaultSpoolPath() : customSpool;
  let spoolOffset = 0;
  if (spoolPath) {
    ensureSpool(spoolPath);
    spoolOffset = statSync(spoolPath).size;
  }

  const target = to ? resolveOneAgent(to) : undefined;
  let children = collectAgents({ query: parsed.positionals, recentLines: 1 });
  if (target) children = children.filter((agent) => agent.target !== target.target);
  if (children.length === 0) throw new HerdError("notify has no child agents to watch");

  const childTargets = children.map((agent) => agent.target);
  const allowedTargets = new Set(childTargets);
  const previous = new Map<string, AgentStatus["state"]>();
  const pending = new Map<string, AgentStatus>();
  let lastIdleAt = 0;
  let waitingLogged = false;

  const writeEvent = (event: string, data: Record<string, unknown> = {}): void => {
    if (!jsonl) return;
    appendFileSync(
      resolve(jsonl),
      `${JSON.stringify({ at: new Date().toISOString(), event, ...data })}\n`,
    );
  };
  const log = (message: string): void => {
    const stamp = new Date().toLocaleTimeString("en-GB", { hour12: false });
    console.log(`[${stamp}] ${message}`);
  };

  for (const agent of children) {
    previous.set(agent.target, agent.state);
    if (parsed.flags.initial && agent.state === "idle") {
      pending.set(agent.target, agent);
      lastIdleAt = Date.now();
      log(`queued initial ${agent.name} idle`);
      writeEvent("idle", {
        name: agent.name,
        target: agent.target,
        task: agent.task,
        contextPct: agent.contextPct,
        costUsd: agent.costUsd,
        lastLine: agent.lastLine,
        initial: true,
      });
    }
  }

  const destination = target ? target.name : `exec: ${execCommand}`;
  const source = spoolPath ? ` via hook ${spoolPath}` : "";
  log(`watching ${children.length} agent(s)${source} -> ${destination}`);
  if (useHook) {
    const hookText = tmux(["show-hooks", "-g", "pane-title-changed"]).stdout;
    if (!hookText.includes("on-idle-title")) {
      log("warning: title hook not installed; run herdctl hook install");
    }
  }

  let running = true;
  process.on("SIGINT", () => {
    running = false;
  });

  let failures = 0;
  while (running) {
    try {
      if (spoolPath) {
        const events = readNewPaneEvents(spoolPath, spoolOffset);
        spoolOffset = events.offset;
        for (const pane of events.panes) {
          if (pane === target?.target || !allowedTargets.has(pane) || pending.has(pane)) continue;
          let status: AgentStatus | undefined;
          try {
            status = collectAgents({ query: [pane], recentLines: 1 })[0];
          } catch {
            continue;
          }
          if (!status || status.state !== "idle") continue;
          pending.set(pane, status);
          lastIdleAt = Date.now();
          waitingLogged = false;
          log(`event ${status.name} idle`);
          writeEvent("idle", {
            name: status.name,
            target: status.target,
            task: status.task,
            contextPct: status.contextPct,
            costUsd: status.costUsd,
            lastLine: status.lastLine,
            source: "hook",
          });
        }
      } else {
        const current = collectAgents({ query: childTargets, recentLines: 1 });
        for (const agent of idleTransitions(previous, current)) {
          pending.set(agent.target, agent);
          lastIdleAt = Date.now();
          waitingLogged = false;
          log(`queued ${agent.name} idle`);
          writeEvent("idle", {
            name: agent.name,
            target: agent.target,
            task: agent.task,
            contextPct: agent.contextPct,
            costUsd: agent.costUsd,
            lastLine: agent.lastLine,
          });
        }
        for (const agent of current) previous.set(agent.target, agent.state);
      }
      failures = 0;
    } catch (error) {
      failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      log(`watch error (${failures}/5): ${message}`);
      writeEvent("error", { message });
      if (failures >= 5) throw error;
      await Bun.sleep(interval * 1000);
      continue;
    }

    if (pending.size > 0 && Date.now() - lastIdleAt >= debounce * 1000) {
      const batch = [...pending.values()].sort((left, right) => left.name.localeCompare(right.name));
      const message = buildIdleMessage(batch);

      if (dryRun) {
        console.log(message);
        log(`dry-run ${batch.length} agent(s)`);
        writeEvent("dry-run", { names: batch.map((agent) => agent.name) });
        pending.clear();
        lastIdleAt = 0;
        waitingLogged = false;
        if (parsed.flags.once) break;
      } else if (execCommand) {
        const ok = runExecHook(execCommand, message, batch);
        log(`${ok ? "exec ok" : "exec failed"} for ${batch.length} agent(s)`);
        writeEvent("exec", { names: batch.map((agent) => agent.name), ok });
        pending.clear();
        lastIdleAt = 0;
        waitingLogged = false;
        if (parsed.flags.once) break;
      } else if (target) {
        const targetNow = collectAgents({ query: [target.target] })[0];
        if (!targetNow) throw new HerdError(`target pane ${target.target} disappeared`);
        if (targetNow.attention) {
          if (!waitingLogged) log(`waiting: ${target.name} shows ${targetNow.attention}`);
          waitingLogged = true;
        } else if (targetNow.state !== "idle") {
          if (!waitingLogged) log(`waiting for ${target.name} to be idle`);
          waitingLogged = true;
        } else {
          await sendText(target.target, message, true);
          log(`notified ${batch.length} agent(s) -> ${target.name}`);
          writeEvent("notified", {
            names: batch.map((agent) => agent.name),
            target: target.target,
          });
          pending.clear();
          lastIdleAt = 0;
          waitingLogged = false;
          if (parsed.flags.once) break;
        }
      }
    }

    if (!running) break;
    await Bun.sleep(interval * 1000);
  }
}

function cmdSpawn(argv: string[]): void {
  const parsed = parseArgs(argv, {
    dir: { type: "value" },
    brief: { type: "value" },
    prompt: { type: "value" },
    group: { type: "value" },
    "window-name": { type: "value" },
    model: { type: "value" },
    hook: { type: "value" },
    "no-auto-approve": { type: "bool" },
    ephemeral: { type: "bool" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(SPAWN_HELP);
    return;
  }

  const name = parsed.positionals[0];
  if (!name) throw new HerdError("spawn needs a name");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(name)) {
    throw new HerdError("name must be 1-48 chars: letters, digits, dot, underscore, dash");
  }

  const dirFlag = stringFlag(parsed.flags, "dir");
  if (!dirFlag) throw new HerdError("spawn needs --dir");
  const dir = resolve(dirFlag);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new HerdError(`--dir is not a directory: ${dir}`);
  }

  const promptFlag = stringFlag(parsed.flags, "prompt");
  const briefFlag = stringFlag(parsed.flags, "brief");
  if (!promptFlag && !briefFlag) throw new HerdError("spawn needs --brief FILE or --prompt TEXT");
  if (promptFlag && briefFlag) throw new HerdError("use --brief or --prompt, not both");

  let prompt: string;
  if (briefFlag) {
    const briefPath = briefFlag.startsWith("/") ? briefFlag : join(dir, briefFlag);
    if (!existsSync(briefPath)) throw new HerdError(`brief not found: ${briefPath}`);
    prompt = `Read ${briefFlag} in this folder and execute it end to end. Work autonomously: do not ask questions, make reasonable decisions, and do not stop until the deliverable is complete and verified.`;
  } else {
    prompt = promptFlag!;
  }

  const group = stringFlag(parsed.flags, "group");
  const ephemeral = parsed.flags.ephemeral === true;
  if (ephemeral && group) {
    throw new HerdError("--ephemeral cannot be combined with --group; the session would outlive the worker");
  }

  const hook = stringFlag(parsed.flags, "hook");
  let hookPath: string | undefined;
  if (hook) {
    hookPath = resolve(hook);
    if (!existsSync(hookPath)) throw new HerdError(`hook not found: ${hookPath}`);
  }

  const command = buildSpawnCommand({
    prompt,
    autoApprove: !parsed.flags["no-auto-approve"],
    model: stringFlag(parsed.flags, "model"),
    hook: hookPath,
    ephemeral,
    agentName: ephemeral ? name : undefined,
  });

  const windowName = stringFlag(parsed.flags, "window-name") ?? name;
  let target: string;
  if (group) {
    if (hasSession(group)) {
      target = newWindow(group, windowName, dir, command);
    } else {
      target = newSession(group, dir, command, windowName);
    }
  } else {
    if (hasSession(name)) throw new HerdError(`tmux session "${name}" already exists`);
    target = newSession(name, dir, command, windowName);
  }

  let marker: string | undefined;
  if (ephemeral) {
    try {
      marker = writeSessionMarker({
        name,
        dir,
        prompt,
        target,
        ephemeral: true,
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      tmux(["kill-session", "-t", `=${name}`]);
      throw error;
    }
  }

  if (parsed.flags.json) {
    console.log(JSON.stringify({ name, target, dir, prompt, command, ephemeral, marker }, null, 2));
    return;
  }
  console.log(`spawned ${name} -> ${target} (${shortHome(dir)})${ephemeral ? " [ephemeral]" : ""}`);
}

function cmdReap(argv: string[]): void {
  const parsed = parseArgs(argv, {
    "dry-run": { type: "bool" },
    "idle-minutes": { type: "value" },
    keep: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(REAP_HELP);
    return;
  }
  if (parsed.positionals.length > 0) {
    throw new HerdError(`reap takes no arguments; got "${parsed.positionals.join(" ")}"`);
  }

  const idleMinutes = numberFlag(parsed.flags, "idle-minutes", 0);
  const keep = (stringFlag(parsed.flags, "keep") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const dryRun = parsed.flags["dry-run"] === true;

  const agents = collectAgents({ captureLines: 12 });
  const selection = selectReapable(agents, {
    idleMinutes,
    keep,
    currentSession: currentSession(),
    windowCounts: sessionWindowCounts(listPanes()),
  });
  const report = executeReap(selection, dryRun);

  if (!dryRun) {
    for (const session of report.killed) removeSessionMarker(session);
  }

  if (parsed.flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`${dryRun ? "would kill" : "killed"} ${report.killed.length}, skipped ${report.skipped.length}`);
  for (const session of report.killed) console.log(`  ${dryRun ? "would close" : "closed"} ${session}`);
  for (const entry of report.skipped) {
    console.log(`  skipped ${entry.name}: ${entry.reason}`);
  }
}

function fileActionLabel(action: FileAction): string {
  if (action === "exists") return "kept existing";
  if (action === "would-create") return "would create";
  return "created";
}

function formatShipText(result: ShipResult, dryRun: boolean, noPush: boolean): string {
  const lines = [
    `${dryRun ? "ship plan" : "ship"} ${result.repo} -> ${shortHome(result.dir)}`,
    `  LICENSE     ${fileActionLabel(result.license)}`,
    `  README.md   ${fileActionLabel(result.readme)}`,
    `  .gitignore  ${fileActionLabel(result.gitignore)}`,
    `  git         ${
      result.gitInit ? (dryRun ? "would initialize (main)" : "initialized (main)") : "already a repository"
    }`,
    `  commit      ${
      result.commit ?? (dryRun ? "if there are changes" : "no changes; skipped")
    }`,
    `  push        ${
      dryRun
        ? "would create or push the GitHub repository"
        : result.pushed
          ? "pushed"
          : noPush
            ? "skipped (--no-push)"
            : "not pushed"
    }`,
    `  url         ${result.url}`,
  ];
  return lines.join("\n");
}

function cmdShip(argv: string[]): void {
  const parsed = parseArgs(argv, {
    repo: { type: "value" },
    owner: { type: "value" },
    description: { type: "value" },
    message: { type: "value" },
    "dry-run": { type: "bool" },
    "no-push": { type: "bool" },
    json: { type: "bool" },
    force: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(SHIP_HELP);
    return;
  }

  const dir = parsed.positionals[0] ?? ".";
  if (parsed.positionals.length > 1) {
    throw new HerdError("ship takes one directory; quote paths that contain spaces");
  }
  const repo = stringFlag(parsed.flags, "repo");
  if (!repo) throw new HerdError("ship needs --repo NAME");

  const dryRun = Boolean(parsed.flags["dry-run"]);
  const noPush = Boolean(parsed.flags["no-push"]);
  const result = runShip({
    dir,
    repo,
    owner: stringFlag(parsed.flags, "owner"),
    description: stringFlag(parsed.flags, "description"),
    message: stringFlag(parsed.flags, "message"),
    dryRun,
    noPush,
    force: Boolean(parsed.flags.force),
  });

  if (parsed.flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(formatShipText(result, dryRun, noPush));
}

function cmdReflect(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    spool: { type: "value" },
    "notify-log": { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(REFLECT_HELP);
    return;
  }

  const agents = collectAgents({ query: parsed.positionals });
  const panes = listPanes();
  const spoolPath = stringFlag(parsed.flags, "spool") ?? defaultSpoolPath();
  const notifyPath = stringFlag(parsed.flags, "notify-log") ?? "/tmp/herd-game-idle.jsonl";
  const hook = tmux(["show-hooks", "-g", "pane-title-changed"]);
  const spool = inspectSpool(spoolPath);
  const report = buildReflectReport({
    agents,
    panes,
    readiness: collectReadiness(agents),
    hookInstalled: hook.stdout.includes("on-idle-title"),
    spoolPath,
    spoolEvents: spool.events,
    spoolLastEventAgeSeconds: spool.lastEventAgeSeconds,
    notifyPath,
    notify: inspectNotifyLog(notifyPath),
  });

  if (parsed.flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(formatReflectText(report));
}

function workflowLabel(action: WorkflowAction, dryRun: boolean): string {
  if (action === "would-create") return "would create";
  if (action === "would-overwrite") return "would overwrite";
  if (action === "overwritten") return "overwritten";
  if (action === "created") return "created";
  return dryRun ? "would keep existing" : "kept existing";
}

function pagesActionLabel(action: PagesAction): string {
  if (action === "would-enable") return "would enable";
  if (action === "enabled") return "enabled";
  if (action === "updated") return "updated";
  if (action === "already") return "already enabled";
  return "skipped (--no-push)";
}

function formatPagesText(result: PagesResult, dryRun: boolean, noPush: boolean): string {
  const lines = [
    `${dryRun ? "pages plan" : "pages"} ${result.owner}/${result.repo} -> ${shortHome(result.dir)}`,
    `  workflow    ${workflowLabel(result.workflow, dryRun)}`,
    `  commit      ${result.commit ?? (dryRun ? "if the workflow changes" : "no changes; skipped")}`,
    `  push        ${
      dryRun
        ? "would push the workflow"
        : result.pushed
          ? "pushed"
          : noPush
            ? "skipped (--no-push)"
            : "not pushed"
    }`,
    `  pages       ${pagesActionLabel(result.pages)}`,
    `  url         ${result.url}`,
  ];
  for (const warning of result.warnings) lines.push(`  warning     ${warning}`);
  return lines.join("\n");
}

function cmdPages(argv: string[]): void {
  const parsed = parseArgs(argv, {
    repo: { type: "value" },
    owner: { type: "value" },
    "dry-run": { type: "bool" },
    "no-push": { type: "bool" },
    json: { type: "bool" },
    force: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(PAGES_HELP);
    return;
  }

  const dir = parsed.positionals[0] ?? ".";
  if (parsed.positionals.length > 1) {
    throw new HerdError("pages takes one directory; quote paths that contain spaces");
  }
  const repo = stringFlag(parsed.flags, "repo");
  if (!repo) throw new HerdError("pages needs --repo NAME");

  const dryRun = Boolean(parsed.flags["dry-run"]);
  const noPush = Boolean(parsed.flags["no-push"]);
  const result = runPages({
    dir,
    repo,
    owner: stringFlag(parsed.flags, "owner"),
    dryRun,
    noPush,
    force: Boolean(parsed.flags.force),
  });

  if (parsed.flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(formatPagesText(result, dryRun, noPush));
}

function cmdPrefs(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    path: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(PREFS_HELP);
    return;
  }

  const path = stringFlag(parsed.flags, "path") ?? preferencesPath();
  const action = parsed.positionals[0] ?? "list";
  const rest = parsed.positionals.slice(1);

  if (!["list", "get", "set", "unset", "edit"].includes(action)) {
    throw new HerdError(
      `unknown prefs action "${action}"; use list, get, set, unset, or edit`,
    );
  }
  ensurePreferences(path);

  if (action === "list") {
    if (rest.length > 0) throw new HerdError("prefs list takes no arguments");
    const list = listPreferences(path);
    if (parsed.flags.json) {
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    const rows = [
      ["KEY", "VALUE", "SOURCE"],
      ...list.entries.map((entry) => [
        entry.key,
        formatPreferenceValue(entry.value),
        entry.source,
      ]),
    ];
    console.log(renderTable(rows));
    console.log(`path: ${list.path}`);
    return;
  }

  if (action === "get") {
    const key = rest[0];
    if (!key || rest.length > 1) throw new HerdError("prefs get needs exactly one KEY");
    const entry = getPreference(key, path);
    if (parsed.flags.json) {
      console.log(JSON.stringify(entry, null, 2));
      return;
    }
    console.log(formatPreferenceValue(entry.value));
    return;
  }

  if (action === "set") {
    const key = rest[0];
    const raw = rest.slice(1).join(" ");
    if (!key) throw new HerdError("prefs set needs a KEY and VALUE");
    if (raw.length === 0) throw new HerdError("prefs set needs a VALUE");
    const entry = setPreference(key, parsePreferenceValue(raw), path);
    if (parsed.flags.json) {
      console.log(JSON.stringify(entry, null, 2));
      return;
    }
    console.log(`${entry.key} = ${formatPreferenceValue(entry.value)}`);
    return;
  }

  if (action === "unset") {
    const key = rest[0];
    if (!key || rest.length > 1) throw new HerdError("prefs unset needs exactly one KEY");
    const result = unsetPreference(key, path);
    if (parsed.flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (!result.removed) {
      console.log(`${key} was not set`);
    } else if (result.source === "default") {
      console.log(`${key} unset; using default ${formatPreferenceValue(result.value)}`);
    } else {
      console.log(`${key} unset`);
    }
    return;
  }

  if (action === "edit") {
    if (rest.length > 0) throw new HerdError("prefs edit takes no arguments");
    const result = editPreferences(path);
    if (parsed.flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(result.edited ? `edited ${result.path}` : result.path);
    return;
  }

  throw new HerdError(
    `unknown prefs action "${action}"; use list, get, set, unset, or edit`,
  );
}

function cmdInstructions(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    path: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(INSTRUCTIONS_HELP);
    return;
  }

  const report = buildInstructions(stringFlag(parsed.flags, "path"));
  if (parsed.flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(formatInstructions(report));
}

function requirePlan(loaded: LoadedPlan): Plan {
  if (!loaded.validation.plan) {
    const details = loaded.validation.errors.map((issue) => `  - ${issue.message}`).join("\n");
    throw new HerdError(`plan ${loaded.path} is invalid:\n${details}`);
  }
  return loaded.validation.plan;
}

function planState(state: EvaluationState | PlanStatus, width = 8): string {
  const label = state.padEnd(width);
  if (state === "ready") return color.green(label);
  if (state === "running" || state === "waiting") return color.yellow(label);
  if (state === "blocked" || state === "failed") return color.red(label);
  return color.dim(label);
}

function formatPlanGraph(plan: Plan, file: string): string {
  const levels = planLevels(plan);
  const lines = [
    `plan "${plan.project}": ${plan.nodes.length} node(s), ${levels.length} level(s)`,
    `file: ${shortHome(file)}`,
  ];
  levels.forEach((nodes, index) => {
    lines.push(`level ${index}`);
    for (const node of nodes) {
      lines.push(
        `  ${node.id.padEnd(18)} ${node.role.padEnd(10)} ${planState(node.status, 7)} ${node.title}`,
      );
    }
  });
  return lines.join("\n");
}

function formatPlanMermaid(plan: Plan): string {
  const ids = new Map(plan.nodes.map((node, index) => [node.id, `n${index}`]));
  const lines = ["graph TD"];
  for (const node of plan.nodes) {
    const title = node.title.replace(/[\r\n]+/g, " ").replace(/"/g, "'");
    lines.push(`  ${ids.get(node.id)!}["${node.id}: ${title} (${node.status})"]`);
  }
  for (const node of plan.nodes) {
    const to = ids.get(node.id)!;
    for (const need of node.needs) {
      const from = ids.get(need);
      if (from) lines.push(`  ${from} --> ${to}`);
    }
  }
  return lines.join("\n");
}

function stateCounts(evaluation: PlanEvaluation): string {
  const order: EvaluationState[] = [
    "ready",
    "running",
    "waiting",
    "blocked",
    "failed",
    "skipped",
    "done",
  ];
  const counts = new Map<EvaluationState, number>();
  for (const entry of evaluation.nodes) {
    counts.set(entry.state, (counts.get(entry.state) ?? 0) + 1);
  }
  return order
    .filter((state) => (counts.get(state) ?? 0) > 0)
    .map((state) => `${state} ${counts.get(state)}`)
    .join(", ");
}

function cmdPlan(argv: string[]): void {
  const parsed = parseArgs(argv, {
    file: { type: "value", alias: "f" },
    json: { type: "bool" },
    mermaid: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help || parsed.positionals.length === 0) {
    console.log(PLAN_HELP);
    return;
  }

  const action = parsed.positionals[0]!;
  if (parsed.positionals.length > 1) {
    throw new HerdError(`plan ${action} takes no arguments`);
  }
  const path = resolvePlanPath(stringFlag(parsed.flags, "file"));

  if (action === "validate") {
    if (parsed.flags.mermaid) throw new HerdError("--mermaid is only valid for plan graph");
    const loaded = loadPlan(path);
    const { validation } = loaded;
    const ok = validation.errors.length === 0 && validation.plan !== null;

    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          {
            ok,
            file: loaded.path,
            project: validation.plan?.project ?? null,
            nodes: validation.plan?.nodes.length ?? 0,
            errors: validation.errors,
            warnings: validation.warnings,
          },
          null,
          2,
        ),
      );
      if (!ok) process.exitCode = 1;
      return;
    }

    if (!ok) {
      for (const issue of validation.errors) console.error(`error: ${issue.message}`);
      for (const issue of validation.warnings) console.error(`warning: ${issue.message}`);
      console.error(`plan invalid: ${validation.errors.length} error(s)`);
      process.exitCode = 1;
      return;
    }

    const plan = validation.plan!;
    console.log(`ok: ${plan.nodes.length} node(s), project "${plan.project}"`);
    for (const issue of validation.warnings) console.log(`warning: ${issue.message}`);
    console.log(`file: ${shortHome(loaded.path)}`);
    return;
  }

  if (action === "graph") {
    if (parsed.flags.json) throw new HerdError("--json is not supported for plan graph");
    const loaded = loadPlan(path);
    const plan = requirePlan(loaded);
    console.log(
      parsed.flags.mermaid ? formatPlanMermaid(plan) : formatPlanGraph(plan, loaded.path),
    );
    return;
  }

  throw new HerdError(`unknown plan action "${action}"; use validate or graph`);
}

function cmdTask(argv: string[]): void {
  const parsed = parseArgs(argv, {
    file: { type: "value", alias: "f" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help || parsed.positionals.length === 0) {
    console.log(TASK_HELP);
    return;
  }

  const action = parsed.positionals[0]!;
  if (!["next", "list", "show"].includes(action)) {
    if (action === "mark") {
      throw new HerdError(
        "task mark lands with P1; P0 only validates and computes readiness from the plan file",
      );
    }
    throw new HerdError(`unknown task action "${action}"; use next, list or show`);
  }
  const path = resolvePlanPath(stringFlag(parsed.flags, "file"));
  const loaded = loadPlan(path);
  const plan = requirePlan(loaded);
  const evaluation = evaluatePlan(plan);

  if (action === "next") {
    if (parsed.positionals.length > 1) throw new HerdError("task next takes no arguments");
    const ready = evaluation.ready;
    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          ready.map((node) => ({ ...nodeToJson(node), state: "ready" })),
          null,
          2,
        ),
      );
      return;
    }
    if (ready.length === 0) {
      console.log(`no ready nodes (${stateCounts(evaluation)})`);
      return;
    }
    const rows = [
      ["ID", "ROLE", "GATE", "WORKTREE", "TITLE"],
      ...ready.map((node) => [node.id, node.role, node.gate, node.worktree, node.title]),
    ];
    console.log(`ready: ${ready.length}`);
    console.log(renderTable(rows));
    return;
  }

  if (action === "list") {
    if (parsed.positionals.length > 1) throw new HerdError("task list takes no arguments");
    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          {
            project: plan.project,
            file: loaded.path,
            nodes: evaluation.nodes.map((entry) => ({
              ...nodeToJson(entry.node),
              state: entry.state,
              reason: entry.reason,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }
    const rows = [
      ["ID", "STATE", "ROLE", "GATE", "NEEDS", "WORKTREE", "TITLE"],
      ...evaluation.nodes.map((entry) => [
        entry.node.id,
        entry.state.padEnd(8),
        entry.node.role,
        entry.node.gate,
        entry.node.needs.join(",") || "-",
        entry.node.worktree,
        entry.node.title,
      ]),
    ];
    console.log(renderTable(rows));
    return;
  }

  if (action === "show") {
    const id = parsed.positionals[1];
    if (!id || parsed.positionals.length > 2) {
      throw new HerdError("task show needs exactly one node id");
    }
    const entry = evaluation.nodes.find((candidate) => candidate.node.id === id);
    if (!entry) throw new HerdError(`unknown node "${id}"; run herdctl task list`);
    const node = entry.node;
    const dependents = dependentsOf(plan, node.id);

    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          {
            ...nodeToJson(node),
            state: entry.state,
            reason: entry.reason,
            dependents,
          },
          null,
          2,
        ),
      );
      return;
    }

    const lines = [
      `id: ${node.id}`,
      `title: ${node.title}`,
      `role: ${node.role}  status: ${node.status}  state: ${planState(entry.state, 0)}`,
    ];
    if (entry.reason) lines.push(`reason: ${entry.reason}`);
    lines.push(`worktree: ${node.worktree}  branch: ${node.branch ?? "-"}`);
    lines.push(
      `gate: ${node.gate}  on_fail: ${node.onFail}  parallel_group: ${node.parallelGroup ?? "-"}`,
    );
    lines.push(`needs: ${node.needs.join(", ") || "-"}`);
    lines.push(`dependents: ${dependents.join(", ") || "-"}`);
    lines.push(`write_scope: ${node.writeScope.join(", ") || "-"}`);
    lines.push(`read_scope: ${node.readScope.join(", ") || "-"}`);
    lines.push(`artifacts: ${node.artifacts.join(", ") || "-"}`);
    if (node.checks.length === 0) {
      lines.push("checks: -");
    } else {
      lines.push("checks:");
      for (const check of node.checks) {
        lines.push(`  - ${check.name ? `${check.name}: ` : ""}${check.run}`);
      }
    }
    const budget = [
      node.budget.maxTurns === undefined ? null : `turns=${node.budget.maxTurns}`,
      node.budget.maxMinutes === undefined ? null : `minutes=${node.budget.maxMinutes}`,
      node.budget.maxTokens === undefined ? null : `tokens=${node.budget.maxTokens}`,
      `stop_after=${node.budget.stopAfter ?? 1}`,
    ].filter((part): part is string => part !== null);
    lines.push(`budget: ${budget.join(" ")}`);
    console.log(lines.join("\n"));
    return;
  }
}

function commandVersion(command: string): string {
  const result = Bun.spawnSync([command, "--version"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return "unavailable";
  return result.stdout.toString().trim().split("\n")[0] ?? "unavailable";
}

function cmdDoctor(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(DOCTOR_HELP);
    return;
  }

  const agents = collectAgents({ captureLines: 12 });
  const busy = agents.filter((agent) => agent.state === "busy").length;
  const idle = agents.filter((agent) => agent.state === "idle").length;
  const reapHint = idle > 0 ? `run herdctl reap --dry-run to review ${idle} idle session(s)` : null;
  const report = {
    tmux: tmuxVersion(),
    omp: commandVersion("omp"),
    bun: Bun.version,
    agents: agents.length,
    busy,
    idle,
    idleSessions: idle,
    reapHint,
    panes: agents.map((agent) => ({ name: agent.name, state: agent.state, dir: agent.dir })),
  };

  if (parsed.flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`tmux: ${report.tmux}`);
  console.log(`omp:  ${report.omp}`);
  console.log(`bun:  ${report.bun}`);
  console.log(`agents: ${report.agents} (${report.busy} busy, ${report.idle} idle)`);
  console.log(`idle sessions: ${report.idleSessions}${report.reapHint ? `; ${report.reapHint}` : ""}`);
  for (const pane of report.panes) {
    console.log(`  ${pane.name.padEnd(14)} ${pane.state.padEnd(7)} ${shortHome(pane.dir)}`);
  }
}

async function main(argv: string[]): Promise<void> {
  const command = argv[0];
  const rest = argv.slice(1);

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  if (command === "version" || command === "--version" || command === "-v") {
    console.log(VERSION);
    return;
  }

  switch (command) {
    case "status":
    case "ls":
      cmdStatus(rest);
      return;
    case "digest":
      cmdDigest(rest);
      return;
    case "tail":
      cmdTail(rest);
      return;
    case "send":
      await cmdSend(rest);
      return;
    case "wait":
      await cmdWait(rest);
      return;
    case "watch":
      await cmdWatch(rest);
      return;
    case "notify":
      await cmdNotify(rest);
      return;
    case "hook":
      cmdHook(rest);
      return;
    case "spawn":
      cmdSpawn(rest);
      return;
    case "reap":
      cmdReap(rest);
      return;
    case "ship":
      cmdShip(rest);
      return;
    case "pages":
      cmdPages(rest);
      return;
    case "reflect":
      cmdReflect(rest);
      return;
    case "prefs":
      cmdPrefs(rest);
      return;
    case "instructions":
      cmdInstructions(rest);
      return;
    case "plan":
      cmdPlan(rest);
      return;
    case "task":
      cmdTask(rest);
      return;
    case "doctor":
      cmdDoctor(rest);
      return;
    default:
      throw new HerdError(`unknown command "${command}"; run herdctl help`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof HerdError) {
    console.error(`herdctl: ${error.message}`);
    process.exit(error.exitCode);
  }
  console.error(`herdctl: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
