#!/usr/bin/env bun
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { collectAgents, type AgentStatus } from "./agents";
import { numberFlag, parseArgs, stringFlag } from "./args";
import {
  callOnce,
  type ApprovalDecideResult,
  type ApprovalView,
  type IntegrationItemView,
} from "../packages/daemon/src/index";
import {
  SchedulerConfigError,
  schedulerConfigFromEnv,
  ScriptedExecutor,
  type AttemptExecutor,
  type SchedulerConfig,
} from "../packages/scheduler/src/index";
import type { TaskEvent } from "../packages/core/src/index";
import {
  compareEngines,
  engineComparisonText,
  engineForManagedExecution,
  engineFromEnv,
  type Engine,
} from "./engine";
import { runPlanV2 } from "./engine-v2";
import { OmpAttemptExecutor } from "./executor";
import { dualRun, formatDualRunReport } from "./dualrun";
import {
  DEFAULT_MAX_LOG_BYTES,
  defaultLogDirs,
  defaultStorePath,
  enforceLogCaps,
  formatDoctorInvariants,
} from "./observability";
import { collectStats, formatStatsReport } from "./stats";
import {
  exportLegacyView,
  importLegacyState,
  inspectStore,
  openStore,
  type LegacyExportResult,
} from "../packages/store/src/index";
import { HerdError } from "./errors";
import {
  cliInvocation,
  daemonDbPath,
  daemonPing,
  daemonSocketPath,
  loadRuntimeStateV2,
  rpcHerdError,
  startForegroundDaemon,
  waitForDaemon,
  waitForDaemonStop,
} from "./v2";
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
import { capturePane, listPanes, sendText, tmux, tmuxVersion } from "./tmux";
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
  PLAN_STATUSES,
  resolvePlanPath,
  stateRoot,
  type EvaluationState,
  type LoadedPlan,
  type Plan,
  type PlanEvaluation,
  type PlanStatus,
} from "./plan";
import { runPlan, summaryText, verifyNode, type RunSummary } from "./runner";
import { spawnAgent } from "./spawn";
import {
  applyState,
  evidenceDirFor,
  newState,
  nodeStateOf,
  planHash,
  readState,
  statePathFor,
  writeState,
  type NodeState,
  type RunState,
} from "./state";
import { listLocks } from "./locks";
import { compactAgentStatus, waitForAgents } from "./wait";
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
import { removeSessionMarker } from "./session";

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
  up [--foreground]       Start the v2 daemon (JSON-RPC over a Unix socket)
  down                    Stop the v2 daemon and wait for it to drain
  run [--file PATH]       Managed plan runner: v2 by default, v1 fallback
  plan validate|graph     Validate a task plan or print its dependency graph
  task next|run|...       Dispatch readiness and the P1 plan runner
  doctor                  Check tmux/omp/bun; --invariants checks the event store
  stats                   Event counts, append rate, database/log sizes, drift
  db import|export        Move v1 JSON state into or out of the v2 event store
  approve <task>          Human approval; prints a single-use token
  integrate <action>      Merge queue over the daemon: enqueue, prepare, status,
                          list, approve, apply, revert, push, resolve
  audit                   Security events: capability, approval, guard, sandbox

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

const DOCTOR_HELP = `Usage: herdctl doctor [--json] [--compare | --dual-run | --invariants [--store PATH]]

Checks tmux/omp/bun availability, the tmux server, and the number of omp panes.
Reports idle sessions and suggests \`herdctl reap --dry-run\` when any remain.

  --compare     Print v1/v2 engine readiness and the active HERD_ENGINE selection
                without touching state. v2 is the default for managed execution;
                v1 is the one-release fallback and the legacy tmux adapters.
  --dual-run    Import the v1 state into a temporary v2 store, export it back,
                and report every difference with a reason. No worker is spawned
                and no check command runs. Requires --file and optionally
                --state.
  --invariants  Check the event store: schema, SQLite integrity, hash chain,
                head/sequence agreement, replay projection, idempotency keys and
                orphaned references. Fails closed with exit 2 and a diagnosis.
  --file PATH   Plan for --dual-run (default: $HERD_PLAN or the state-root plan)
  --state PATH  v1 state file for --dual-run
  --store PATH  Store file for --invariants (default: $HERD_STORE or
                <state root>/herd.db)

Environment: HERD_ENGINE=v2 (managed default) | v1 (legacy fallback).`;

const UP_HELP = `Usage: herdctl up [--foreground|--detach] [--socket PATH] [--db PATH]
       [--max-parallel N] [--max-queue N] [--json]

Start the v2 daemon: one SQLite store and a versioned JSON-RPC 2.0 API over a
Unix socket. Detached is the default; --foreground keeps this process attached.
Refuses to replace a live daemon, recovers a stale socket file, and exits 0 when
the daemon is already running. Exit 3 when another daemon holds the socket.

  --socket PATH  Socket path (default: $HERD_SOCKET or
                 $XDG_RUNTIME_DIR/herdctl/<state-hash>.sock)
  --db PATH      SQLite store (default: $HERD_DB or <state root>/events.db)
  --json         One machine-readable line instead of prose
  --max-parallel N  Concurrent leases cap (default 4; finite positive integer)
  --max-queue N     Waiting-task cap (default 1024)

The socket directory is 0700 and the socket file is 0600; same-UID access is
the boundary. Signal SIGTERM/SIGINT drains in-flight requests and exits.`;

const DOWN_HELP = `Usage: herdctl down [--socket PATH] [--json]

Gracefully stop the v2 daemon: ask it to drain, wait for the socket to close,
then fall back to SIGTERM by recorded PID. Exit 0 when it is already stopped.`;

const RUN_HELP = `Usage: herdctl run [--file PATH] [--engine v1|v2]
       [--max-parallel N] [--max-queue N] [--stop-after N] [--reset-state]
       [--executor omp|scripted|none] [--verifier KIND:ID]
       [--check-timeout MS] [--auto-approve] [--dry-run] [--json]

Managed plan execution for one plan. Default v2: embedded host, SQLite event
log, scheduler with leases and attempt worktrees, omp RPC transport, then the
node checks, sealed evidence and gate. --dry-run validates and reports without
creating or registering anything. Widths are finite positive integers; invalid
values are refused, never clamped.

  --engine v1   Legacy runner (same as HERD_ENGINE=v1); --max-queue is v2-only.
  --executor    omp (default), scripted (deterministic test seam) or none
                (reproduce the pre-cutover refusal, exit 3).
  --verifier    agent:ID or human:ID for gate: reviewer; absent fails closed.
  --auto-approve  Pass omp --auto-approve (or set HERD_AUTO_APPROVE=1). Default
                fails closed: an unhandled permission request fails the attempt.
                The v1 runner (HERD_ENGINE=v1) is unchanged and still opts in.

State: <state root>/events.db plus evidence/ and artifacts/. Kill and restart
the same plan to resume: recovery requeues unowned attempts once and never
duplicates a terminal task.`;

const DB_HELP = `Usage: herdctl db import --state PATH [--plan PATH] [--store PATH] [--json]
       herdctl db export --project NAME | --plan PATH
              [--store PATH] [--out PATH] [--json]

Import a v1 state/<project>.json into the v2 SQLite event log, or export the v2
projection back to the v1 JSON shape (the rollback path). The store defaults to
$HERD_DB or <state root>/events.db; export writes stdout unless --out is given.

  db import   Preserves attempts, timestamps, evidence paths and last error.
              Malformed nodes become blocked(legacy_corrupt), never dropped.
              Re-importing the same state is a no-op; importing changed state
              into a store that already holds those tasks fails closed.
  db export   Writes the v1 shape for rollback or external scripts. The .db is
              never deleted by a rollback; it stays for forensics.

Rollback: stop the daemon, \`db export --project P --out state/P.json\`, then
start the legacy engine with HERD_ENGINE=v1.`;

const STATS_HELP = `Usage: herdctl stats [--store PATH] [--json] [--apply-caps]
       [--max-log-bytes N]

Reports event counts by type, project and task; append rate; database, WAL and
log sizes; retention policy; and whether the stored projection matches replay.

  --store PATH        Store file (default: $HERD_STORE or <state root>/herd.db)
  --json              Machine-readable report
  --apply-caps        Enforce the per-file log cap below the state root. Only
                      external logs/evidence are rewritten; events are never
                      deleted.
  --max-log-bytes N   Per-file cap (default: 10485760).

Retention: events forever; logs 90 days; worktrees 30 days; artifacts while
referenced. Caps are size-only and always keep the tail of a log.`;

const APPROVE_HELP = `Usage: herdctl approve <task> --yes|--no [--action ACTION]
       [--attempt N] [--identity ID] [--by ID] [--reason TEXT] [--scope a,b]
       [--ttl SECONDS] [--approval ID] [--socket PATH] [--json]

Decides an approval as a human and prints the single-use token. Without
--approval, a request is created for the task and then decided in one step.
The token is shown once; only its SHA-256 is written to the event log. It is
bound to the task, attempt, action, scope and identity, and expires.

  --action ACTION  complete (default) | push | merge | delete | deploy | secret
                   | scope | guard.bypass
  --identity ID    Subject the token authorizes (default: agent)
  --by ID          Human deciding (default: $USER)
  --scope a,b      Approval scope, e.g. origin/main or a command hash
  --ttl SECONDS    Lifetime (default 900, maximum 86400)

Non-completion actions are audit records; they do not move the task state.
Integration items use \`herdctl integrate approve\`, which derives the scope.`;

const INTEGRATE_HELP = `Usage: herdctl integrate <action> [options]

Every action is one daemon JSON-RPC call; there is no local queue state.

  enqueue --project P --target BRANCH --candidate REF [--check CMD ...]
          [--task ID ...] [--attempt N] [--base REF] [--item ID] [--reason TEXT]
  prepare <item> [--project P]      Merge and run checks; no ref update
  status <item> [--project P]       Item, conflict manifest and approval scopes
  list [--project P] [--target B] [--status S]
  approve <item> [--for merge|revert|push] --yes|--no [--identity ID] [--ttl S]
          [--by ID] [--project P]   Human decision; prints a single-use token
  apply <item> --token TOKEN [--identity ID] [--project P]
  revert <item> --token TOKEN --reason TEXT [--identity ID] [--project P]
  push <item> --remote NAME --token TOKEN [--reason TEXT] [--project P]
  resolve <item> --candidate REF --reason TEXT [--check CMD ...] [--project P]

The target ref moves only after green post-merge checks and a WP-7 approval
token bound to project, target, item, candidate commit and action. Tokens are
single-use and expire; replay, wrong scope and wrong identity are refused.
No command takes a force flag.`;

const INTEGRATE_ACTIONS = [
  "enqueue",
  "prepare",
  "status",
  "list",
  "approve",
  "apply",
  "revert",
  "push",
  "resolve",
] as const;

const AUDIT_HELP = `Usage: herdctl audit [--task ID] [--project NAME] [--type TYPE]
       [--after N] [--through N] [--limit N] [--socket PATH] [--json]

Prints security events from the v2 event store in append order: capability
grants and denials, approval request/grant/reject/use/expiry, guard blocks,
scope violations, sandbox assessments and secret access. The events are part
of the hash-chained log; editing one breaks \`herdctl doctor --invariants\`.

  --type TYPE  Comma-separated filter, e.g. guard.blocked,approval.used
  --limit N    Maximum events (default 100, maximum 10000)`;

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

const TASK_HELP = `Usage: herdctl task <action> [options]

Read-only:
  next|list|show <id>   Readiness and node contracts, with runtime state overlaid

Runtime:
  run [--file PATH] [--engine v1|v2] [--max-parallel N] [--max-queue N]
      [--stop-after N] [--dry-run] [--reset-state] [--executor omp|scripted|none]
      [--auto-approve]
        Managed execution. Default v2: embedded scheduler + SQLite log + omp RPC
        transport + checks/evidence; widen with --max-parallel (default 1).
        v2 fails closed on a permission request; --auto-approve (or
        HERD_AUTO_APPROVE=1) opts in. HERD_ENGINE=v1 (or --engine v1)
        reproduces the legacy runner, which keeps auto-approve on.
        --dry-run validates and prints actions without writing; --executor
        scripted/none are test and diagnostic seams.
  verify <id> [--mark-done]
        Run checks and artifact checks in the existing worktree; write evidence.
        Does not change status unless --mark-done and everything is green.
  report <id> [--status S] [--error TEXT]
        Record an agent or human failure/blocked report. Refuses done.
  mark <id> <status> [--force]
        Human override. Marking done past absent or red checks requires --force.
  logs <id> [--attempt N]
        Print the latest evidence summary and its path.
  status
        Stored status, attempts, checks, locks, and last error per node.

The default plan is plans/default.json under the herdctl orchestration state
root (see \`herdctl plan --help\`); --file PATH and HERD_PLAN override it.
Exit codes: 0 success, 1 usage/validation, 2 node failed, 3 blocked/lock.

Read commands keep the v1 default unless HERD_ENGINE=v2 (or --engine v2) is
set; under v2, next/list/show/status/logs read projections from the daemon
started by \`herdctl up\` (--socket PATH selects it). Managed execution defaults
to v2; HERD_ENGINE=v1 is the one-release fallback. Legacy tmux commands
(spawn/status/wait/notify/reap) are unaffected.`;

function printHelp(): void {
  console.log(HELP);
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
  for (const agent of result) console.log(compactAgentStatus(agent));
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
  const dirFlag = stringFlag(parsed.flags, "dir");
  if (!dirFlag) throw new HerdError("spawn needs --dir");

  const result = spawnAgent({
    name,
    dir: dirFlag,
    prompt: stringFlag(parsed.flags, "prompt"),
    brief: stringFlag(parsed.flags, "brief"),
    group: stringFlag(parsed.flags, "group"),
    windowName: stringFlag(parsed.flags, "window-name"),
    model: stringFlag(parsed.flags, "model"),
    hook: stringFlag(parsed.flags, "hook"),
    autoApprove: !parsed.flags["no-auto-approve"],
    ephemeral: parsed.flags.ephemeral === true,
  });

  if (parsed.flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`spawned ${result.name} -> ${result.target} (${shortHome(result.dir)})${result.ephemeral ? " [ephemeral]" : ""}`);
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

function engineFlag(value: string | boolean | undefined, fallback: Engine): Engine {
  if (value === undefined) return fallback;
  if (value !== "v1" && value !== "v2") {
    throw new HerdError(`--engine must be v1 or v2, got "${String(value)}"`);
  }
  return value;
}

function managedEngine(value: string | boolean | undefined): Engine {
  if (value !== undefined) return engineFlag(value, "v1");
  return engineForManagedExecution().engine;
}

function verifierIdentity(
  raw: string | undefined,
): { kind: "agent" | "human"; id: string } | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const separator = raw.indexOf(":");
  if (separator <= 0 || separator === raw.length - 1) {
    throw new HerdError('verifier must be "kind:id" with kind agent or human (for example agent:reviewer)');
  }
  const kind = raw.slice(0, separator);
  if (kind !== "agent" && kind !== "human") {
    throw new HerdError(`verifier kind must be agent or human, got "${kind}"`);
  }
  return { kind, id: raw.slice(separator + 1) };
}

function managedExecutor(
  evidenceRoot: string,
  repoRoot: string,
  flags: Record<string, string | boolean | undefined>,
): AttemptExecutor | undefined {
  const kind = stringFlag(flags, "executor") ?? process.env.HERD_EXECUTOR ?? "omp";
  if (kind === "none") return undefined;
  if (kind === "scripted") {
    const delay = Number(process.env.HERD_SCRIPTED_DELAY_MS ?? "20");
    return new ScriptedExecutor({
      delayMs: Number.isFinite(delay) && delay >= 0 ? delay : 20,
      name: "scripted",
    });
  }
  if (kind !== "omp") {
    throw new HerdError(`--executor must be omp, scripted or none, got "${kind}"`);
  }
  const verifier = verifierIdentity(
    stringFlag(flags, "verifier") ?? process.env.HERD_VERIFIER,
  );
  const rawCheckTimeout =
    stringFlag(flags, "check-timeout") ?? process.env.HERD_CHECK_TIMEOUT_MS;
  const checkTimeout = rawCheckTimeout === undefined ? 0 : Number(rawCheckTimeout);
  if (!Number.isInteger(checkTimeout) || checkTimeout < 0) {
    throw new HerdError("--check-timeout needs a non-negative integer in milliseconds");
  }
  return new OmpAttemptExecutor({
    stateDir: evidenceRoot,
    repoRoot,
    ...(process.env.HERD_OMP_BIN === undefined ? {} : { ompBin: process.env.HERD_OMP_BIN }),
    ...(process.env.HERD_MODEL === undefined ? {} : { model: process.env.HERD_MODEL }),
    ...(verifier === undefined ? {} : { verifier }),
    ...(checkTimeout > 0 ? { checkTimeoutMs: checkTimeout } : {}),
    autoApprove: flags["auto-approve"] === true || process.env.HERD_AUTO_APPROVE === "1",
  });
}

function loadRuntimeState(plan: Plan): { root: string; path: string; state: RunState | null; error: string | null } {
  const root = stateRoot();
  const path = statePathFor(root, plan);
  const read = readState(path);
  return { root, path, state: read.state, error: read.error };
}

function taskStateFor(plan: Plan, path: string, state: RunState | null): RunState {
  return state ?? newState(plan, path);
}

function formatChecks(checks: NodeState["checks"]): string {
  if (checks.length === 0) return "-";
  return checks.map((check) => `${check.name ?? check.run}=${check.exitCode}`).join(", ");
}

async function cmdTask(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    file: { type: "value", alias: "f" },
    json: { type: "bool" },
    "max-parallel": { type: "value" },
    "stop-after": { type: "value" },
    "dry-run": { type: "bool" },
    "reset-state": { type: "bool" },
    "max-queue": { type: "value" },
    force: { type: "bool" },
    engine: { type: "value" },
    executor: { type: "value" },
    verifier: { type: "value" },
    "check-timeout": { type: "value" },
    "auto-approve": { type: "bool" },
    status: { type: "value" },
    error: { type: "value" },
    "mark-done": { type: "bool" },
    attempt: { type: "value" },
    socket: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help || parsed.positionals.length === 0) {
    console.log(TASK_HELP);
    return;
  }

  const action = parsed.positionals[0]!;
  const known = ["next", "list", "show", "run", "verify", "report", "mark", "logs", "status"];
  if (!known.includes(action)) {
    throw new HerdError(`unknown task action "${action}"; use ${known.join(", ")}`);
  }
  const path = resolvePlanPath(stringFlag(parsed.flags, "file"));
  const loaded = loadPlan(path);
  const plan = requirePlan(loaded);
  const root = stateRoot();
  const readEngine = engineFlag(parsed.flags.engine, engineFromEnv().engine);
  let runtime = loadRuntimeState(plan);
  if (readEngine === "v2") {
    if (["verify", "report", "mark"].includes(action)) {
      throw new HerdError(
        `task ${action} writes v1 state; under v2 use the task.verify RPC or \`herdctl approve\` (WP-6/WP-7). ` +
          "Set HERD_ENGINE=v1 to use the legacy writer.",
      );
    }
    if (["list", "status", "show", "next", "logs"].includes(action)) {
      runtime = await loadRuntimeStateV2(plan, loaded.path, {
        root,
        socketPath: stringFlag(parsed.flags, "socket"),
      });
    }
  }

  if (action === "run") {
    if (parsed.positionals.length > 1) throw new HerdError("task run takes no arguments");
    const maxParallel = numberFlag(parsed.flags, "max-parallel", 1);
    if (!Number.isInteger(maxParallel) || maxParallel < 1) {
      throw new HerdError("--max-parallel needs a positive integer");
    }
    const stopAfter = numberFlag(parsed.flags, "stop-after", 0);
    if (parsed.flags["max-queue"] !== undefined && managedEngine(parsed.flags.engine) === "v1") {
      throw new HerdError("--max-queue is v2-only; remove it or pass --engine v2");
    }
    const engine = managedEngine(parsed.flags.engine);
    if (engine === "v2") {
      const executor = managedExecutor(dirname(daemonDbPath()), process.cwd(), parsed.flags);
      const v2Summary = await runPlanV2(plan, loaded.path, {
        dryRun: Boolean(parsed.flags["dry-run"]),
        maxParallel,
        ...(parsed.flags["max-queue"] === undefined
          ? {}
          : { maxQueue: numberFlag(parsed.flags, "max-queue", 1) }),
        ...(executor === undefined ? {} : { executor }),
      });
      if (parsed.flags.json) console.log(JSON.stringify(v2Summary, null, 2));
      else console.log(summaryText(v2Summary));
      if (v2Summary.error) console.error(`error: ${v2Summary.error}`);
      process.exitCode = v2Summary.exitCode;
      return;
    }
    const summary: RunSummary = await runPlan(plan, {
      planFile: loaded.path,
      root,
      cwd: process.cwd(),
      maxParallel,
      stopAfter: stopAfter > 0 ? Math.floor(stopAfter) : 0,
      resetState: Boolean(parsed.flags["reset-state"]),
      dryRun: Boolean(parsed.flags["dry-run"]),
      onEvent: (line) => {
        if (!parsed.flags.json) console.log(line);
      },
    });
    if (parsed.flags.json) console.log(JSON.stringify(summary, null, 2));
    else console.log(summaryText(summary));
    if (summary.error) console.error(`error: ${summary.error}`);
    process.exitCode = summary.exitCode;
    return;
  }

  if (action === "verify") {
    const id = parsed.positionals[1];
    if (!id || parsed.positionals.length > 2) throw new HerdError("task verify needs exactly one node id");
    const result = await verifyNode(plan, id, {
      planFile: loaded.path,
      root,
      cwd: process.cwd(),
      markDone: Boolean(parsed.flags["mark-done"]),
    });
    if (parsed.flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`node ${result.node}: ${result.ok ? "green" : "failed"} (status ${result.status})`);
      for (const check of result.checks) {
        console.log(`  ${check.exitCode === 0 ? "ok  " : "FAIL"} ${check.name ?? check.run}`);
      }
      if (result.missingArtifacts.length) console.log(`missing: ${result.missingArtifacts.join(", ")}`);
      if (result.error) console.log(`error: ${result.error}`);
      console.log(`evidence: ${result.evidenceDir}`);
      if (result.markedDone) console.log("marked done");
    }
    process.exitCode = result.exitCode;
    return;
  }

  if (action === "report") {
    const id = parsed.positionals[1];
    if (!id || parsed.positionals.length > 2) throw new HerdError("task report needs exactly one node id");
    const node = plan.nodes.find((candidate) => candidate.id === id);
    if (!node) throw new HerdError(`unknown node "${id}"; run herdctl task list`);
    const statusFlag = stringFlag(parsed.flags, "status");
    if (statusFlag === "done") {
      throw new HerdError("task report cannot set done; run checks with task verify and use task mark --force");
    }
    if (statusFlag && !(PLAN_STATUSES as readonly string[]).includes(statusFlag)) {
      throw new HerdError(`unknown status "${statusFlag}"; use ${PLAN_STATUSES.join(", ")}`);
    }
    const errorText = stringFlag(parsed.flags, "error");
    if (!statusFlag && !errorText) throw new HerdError("task report needs --status or --error");
    if (runtime.error) throw new HerdError(runtime.error);
    if (runtime.state && runtime.state.planHash !== planHash(plan)) {
      throw new HerdError(`plan changed since state was written (${runtime.path}); run task run --reset-state`);
    }
    const state = taskStateFor(plan, loaded.path, runtime.state);
    const stored = (state.nodes[id] ??= nodeStateOf(state, node));
    if (statusFlag) {
      stored.status = statusFlag as PlanStatus;
      stored.endedAt = ["failed", "blocked", "skipped", "done"].includes(statusFlag)
        ? new Date().toISOString()
        : null;
    }
    if (errorText) stored.lastError = errorText;
    writeState(runtime.path, state);
    if (parsed.flags.json) {
      console.log(JSON.stringify({ node: id, status: stored.status, lastError: stored.lastError }, null, 2));
    } else {
      console.log(`node ${id}: ${stored.status}`);
      if (stored.lastError) console.log(`last error: ${stored.lastError}`);
    }
    return;
  }

  if (action === "mark") {
    const id = parsed.positionals[1];
    const status = parsed.positionals[2];
    if (!id || !status || parsed.positionals.length > 3) {
      throw new HerdError("task mark needs <id> <status>");
    }
    if (!(PLAN_STATUSES as readonly string[]).includes(status)) {
      throw new HerdError(`unknown status "${status}"; use ${PLAN_STATUSES.join(", ")}`);
    }
    if (runtime.error) throw new HerdError(runtime.error);
    if (runtime.state && runtime.state.planHash !== planHash(plan)) {
      throw new HerdError(`plan changed since state was written (${runtime.path}); run task run --reset-state`);
    }
    const node = plan.nodes.find((candidate) => candidate.id === id);
    if (!node) throw new HerdError(`unknown node "${id}"; run herdctl task list`);
    const state = taskStateFor(plan, loaded.path, runtime.state);
    const stored = (state.nodes[id] ??= nodeStateOf(state, node));
    const checksGreen =
      node.checks.length > 0 &&
      stored.checks.length === node.checks.length &&
      stored.checks.every((check) => check.exitCode === 0);
    if (status === "done" && !checksGreen && !parsed.flags.force) {
      throw new HerdError(
        `node "${id}" has no green checks recorded; use --force to mark done past checks`,
      );
    }
    stored.status = status as PlanStatus;
    stored.endedAt = status === "pending" ? null : new Date().toISOString();
    if (status === "done" || status === "pending") stored.lastError = null;
    writeState(runtime.path, state);
    if (parsed.flags.json) {
      console.log(JSON.stringify({ node: id, status: stored.status, attempts: stored.attempts }, null, 2));
      return;
    }
    console.log(`node ${id}: ${stored.status} (attempts ${stored.attempts})`);
    return;
  }

  if (action === "logs") {
    const id = parsed.positionals[1];
    if (!id || parsed.positionals.length > 2) throw new HerdError("task logs needs exactly one node id");
    const node = plan.nodes.find((candidate) => candidate.id === id);
    if (!node) throw new HerdError(`unknown node "${id}"; run herdctl task list`);
    if (runtime.error) throw new HerdError(runtime.error);
    const state = runtime.state;
    if (!state?.nodes[id]?.evidenceDir) throw new HerdError(`no evidence recorded for "${id}"; run task verify`);
    const attemptFlag = numberFlag(parsed.flags, "attempt", 0);
    const stored = state.nodes[id]!;
    const dir = attemptFlag > 0 ? evidenceDirFor(root, plan, id, attemptFlag) : stored.evidenceDir!;
    let checks: NodeState["checks"] = stored.checks;
    try {
      checks = JSON.parse(readFileSync(join(dir, "checks.json"), "utf8")) as NodeState["checks"];
    } catch {
      // checks.json is absent for failures before the first check
    }
    let failure: string | null = null;
    try {
      failure = readFileSync(join(dir, "failure.md"), "utf8");
    } catch {
      failure = null;
    }
    let files: string[] = [];
    try {
      files = readdirSync(dir).sort();
    } catch {
      files = [];
    }
    if (parsed.flags.json) {
      console.log(
        JSON.stringify({ node: id, status: stored.status, attempts: stored.attempts, evidenceDir: dir, checks, failure, files }, null, 2),
      );
      return;
    }
    console.log(`node ${id}: ${stored.status} (attempts ${stored.attempts})`);
    console.log(`evidence: ${dir}`);
    for (const check of checks) console.log(`  ${check.exitCode === 0 ? "ok  " : "FAIL"} ${check.name ?? check.run}`);
    if (files.length) console.log(`files: ${files.join(", ")}`);
    if (failure) console.log(`\n${failure.trim()}`);
    return;
  }

  if (action === "status") {
    if (parsed.positionals.length > 1) throw new HerdError("task status takes no arguments");
    if (runtime.state && runtime.state.planHash !== planHash(plan)) {
      console.error(`warning: state belongs to a different plan version; ignoring ${runtime.path}`);
      runtime.state = null;
    }
    const effective = applyState(plan, runtime.state);
    const evaluation = evaluatePlan(effective);
    const locks = listLocks(root);
    const nodes = evaluation.nodes.map((entry) => {
      const stored = runtime.state?.nodes[entry.node.id];
      const lock = locks.find((candidate) => candidate.info?.node === entry.node.id)?.info ?? null;
      return {
        ...nodeToJson(entry.node),
        id: entry.node.id,
        state: entry.state,
        reason: entry.reason,
        attempts: stored?.attempts ?? 0,
        checks: stored?.checks ?? [],
        evidenceDir: stored?.evidenceDir ?? null,
        lastError: stored?.lastError ?? null,
        lock,
      };
    });
    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          {
            project: plan.project,
            file: loaded.path,
            state: runtime.path,
            stateError: runtime.error,
            nodes,
            locks,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (runtime.error) console.log(`warning: ${runtime.error}`);
    const rows = [
      ["ID", "STATUS", "ATTEMPTS", "CHECKS", "LOCK", "LAST ERROR"],
      ...nodes.map((entry) => [
        entry.id,
        entry.state.padEnd(8),
        String(entry.attempts),
        formatChecks(entry.checks),
        entry.lock ? `pid ${entry.lock.pid}` : "-",
        entry.lastError ?? "-",
      ]),
    ];
    console.log(renderTable(rows));
    console.log(`state: ${runtime.path}`);
    for (const lock of locks) {
      if (!lock.info) continue;
      console.log(`lock ${lock.info.worktree}: pid ${lock.info.pid} node ${lock.info.node || "-"} since ${lock.info.time}`);
    }
    return;
  }

  if (runtime.state && runtime.state.planHash !== planHash(plan)) {
    console.error(`warning: state belongs to a different plan version; ignoring ${runtime.path}`);
    runtime.state = null;
  }
  const effective = applyState(plan, runtime.state);
  const evaluation = evaluatePlan(effective);
  if (runtime.error) console.error(`warning: ${runtime.error}`);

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
            state: runtime.path,
            nodes: evaluation.nodes.map((entry) => {
              const stored = runtime.state?.nodes[entry.node.id];
              return {
                ...nodeToJson(entry.node),
                state: entry.state,
                reason: entry.reason,
                attempts: stored?.attempts ?? 0,
                lastError: stored?.lastError ?? null,
              };
            }),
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

  const id = parsed.positionals[1];
  if (!id || parsed.positionals.length > 2) {
    throw new HerdError("task show needs exactly one node id");
  }
  const entry = evaluation.nodes.find((candidate) => candidate.node.id === id);
  if (!entry) throw new HerdError(`unknown node "${id}"; run herdctl task list`);
  const node = entry.node;
  const dependents = dependentsOf(plan, node.id);
  const stored = runtime.state?.nodes[node.id];

  if (parsed.flags.json) {
    console.log(
      JSON.stringify(
        {
          ...nodeToJson(node),
          state: entry.state,
          reason: entry.reason,
          dependents,
          attempts: stored?.attempts ?? 0,
          checks: stored?.checks ?? [],
          evidenceDir: stored?.evidenceDir ?? null,
          lastError: stored?.lastError ?? null,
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
  if (stored) {
    lines.push(`attempts: ${stored.attempts}  checks: ${formatChecks(stored.checks)}`);
    if (stored.evidenceDir) lines.push(`evidence: ${stored.evidenceDir}`);
    if (stored.lastError) lines.push(`last error: ${stored.lastError}`);
  }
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
}

function commandVersion(command: string): string {
  const result = Bun.spawnSync([command, "--version"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return "unavailable";
  return result.stdout.toString().trim().split("\n")[0] ?? "unavailable";
}

function cmdDoctor(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    compare: { type: "bool" },
    "dual-run": { type: "bool" },
    invariants: { type: "bool" },
    file: { type: "value", alias: "f" },
    state: { type: "value" },
    store: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(DOCTOR_HELP);
    return;
  }

  if (parsed.flags["dual-run"]) {
    const path = resolvePlanPath(stringFlag(parsed.flags, "file"));
    const loaded = loadPlan(path);
    const plan = requirePlan(loaded);
    const root = stateRoot();
    const statePath =
      stringFlag(parsed.flags, "state") ?? statePathFor(root, plan);
    const report = dualRun({ plan, planPath: loaded.path, statePath, root });
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDualRunReport(report));
    }
    if (!report.ok) process.exitCode = 2;
    return;
  }

  if (parsed.flags.invariants) {
    const path = resolve(stringFlag(parsed.flags, "store") ?? defaultStorePath());
    const report = inspectStore(path);
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorInvariants(report));
    }
    if (!report.ok) {
      const failed = report.invariants.filter((entry) => !entry.ok).map((entry) => entry.name);
      throw new HerdError(
        `store invariant check failed (${failed.join(", ")}) at ${path}`,
        2,
      );
    }
    return;
  }

  if (parsed.flags.compare) {
    const comparison = compareEngines();
    if (parsed.flags.json) {
      console.log(JSON.stringify(comparison, null, 2));
      return;
    }
    console.log(engineComparisonText(comparison));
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

async function cmdUp(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    foreground: { type: "bool" },
    detach: { type: "bool" },
    socket: { type: "value" },
    db: { type: "value" },
    "max-parallel": { type: "value" },
    "max-queue": { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(UP_HELP);
    return;
  }
  if (parsed.positionals.length > 0) throw new HerdError("up takes no arguments");
  if (parsed.flags.foreground && parsed.flags.detach) {
    throw new HerdError("--foreground and --detach are mutually exclusive");
  }
  const socketFlag = stringFlag(parsed.flags, "socket");
  const dbFlag = stringFlag(parsed.flags, "db");
  const socketPath = socketFlag ? resolve(socketFlag) : daemonSocketPath();
  const dbPath = dbFlag ? resolve(dbFlag) : daemonDbPath();
  const json = Boolean(parsed.flags.json);
  const schedulerConfig = upSchedulerConfig(parsed.flags);

  if (parsed.flags.foreground) {
    const existing = await daemonPing(socketPath, 500);
    if (existing !== null) {
      printUp(json, true, socketPath, dbPath, existing.pid);
      return;
    }
    const daemon = await startForegroundDaemon({
      socketPath,
      dbPath,
      lockPath: `${socketPath}.lock`,
      version: VERSION,
      schedulerConfig,
    });
    printUp(json, false, socketPath, dbPath, daemon.pid);
    const stop = (signal: string): void => {
      console.error(`herdctl daemon: ${signal}, draining`);
      void daemon.stop();
    };
    process.once("SIGTERM", () => stop("SIGTERM"));
    process.once("SIGINT", () => stop("SIGINT"));
    await daemon.waitStopped();
    return;
  }

  const existing = await daemonPing(socketPath, 500);
  if (existing !== null) {
    printUp(json, true, socketPath, dbPath, existing.pid);
    return;
  }
  const args = ["up", "--foreground"];
  if (socketFlag) args.push("--socket", socketPath);
  if (dbFlag) args.push("--db", dbPath);
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) childEnv[key] = value;
  }
  if (socketFlag) childEnv.HERD_SOCKET = socketPath;
  if (dbFlag) childEnv.HERD_DB = dbPath;
  childEnv.HERD_MAX_AGENTS = String(schedulerConfig.maxAgents);
  childEnv.HERD_MAX_QUEUE = String(schedulerConfig.maxQueue);
  const child = Bun.spawn(cliInvocation(args), {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  });
  child.unref();
  if (!(await waitForDaemon(socketPath, 5000))) {
    try {
      child.kill();
    } catch {
      // already exited
    }
    throw new HerdError(
      `daemon did not become ready at ${socketPath} within 5s; run \`herdctl up --foreground\` to see the error`,
      3,
    );
  }
  const ping = await daemonPing(socketPath, 1000);
  printUp(json, false, socketPath, dbPath, ping?.pid ?? child.pid);
}

function upSchedulerConfig(flags: Record<string, string | boolean | undefined>): SchedulerConfig {
  try {
    return schedulerConfigFromEnv(process.env, {
      ...(flags["max-parallel"] === undefined
        ? {}
        : { maxAgents: numberFlag(flags, "max-parallel", 4) }),
      ...(flags["max-queue"] === undefined
        ? {}
        : { maxQueue: numberFlag(flags, "max-queue", 1024) }),
    });
  } catch (error) {
    if (error instanceof SchedulerConfigError) throw new HerdError(error.message, 1);
    throw error;
  }
}

function printUp(json: boolean, already: boolean, socketPath: string, dbPath: string, pid: number): void {
  if (json) {
    console.log(JSON.stringify({ running: true, already, socket: socketPath, db: dbPath, pid }));
    return;
  }
  console.log(`herdctl daemon ${already ? "already running" : "listening"}`);
  console.log(`  socket ${socketPath}`);
  console.log(`  db     ${dbPath}`);
  console.log(`  pid    ${pid}`);
}

async function cmdDown(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    socket: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(DOWN_HELP);
    return;
  }
  if (parsed.positionals.length > 0) throw new HerdError("down takes no arguments");
  const socketFlag = stringFlag(parsed.flags, "socket");
  const socketPath = socketFlag ? resolve(socketFlag) : daemonSocketPath();
  const json = Boolean(parsed.flags.json);
  const ping = await daemonPing(socketPath, 500);
  if (ping === null) {
    if (json) console.log(JSON.stringify({ running: false, stopped: false, socket: socketPath }));
    else console.log(`herdctl daemon is not running (${socketPath})`);
    return;
  }
  try {
    await callOnce(socketPath, "daemon.shutdown");
  } catch {
    // The daemon may close the socket before replying; the wait below decides.
  }
  let stopped = await waitForDaemonStop(socketPath, 3000);
  if (!stopped) {
    try {
      process.kill(ping.pid, "SIGTERM");
    } catch {
      // already gone
    }
    stopped = await waitForDaemonStop(socketPath, 2000);
  }
  if (!stopped) throw new HerdError(`daemon at ${socketPath} did not stop`, 3);
  if (json) console.log(JSON.stringify({ running: false, stopped: true, socket: socketPath }));
  else console.log(`herdctl daemon stopped (${socketPath})`);
}

async function cmdRun(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    file: { type: "value", alias: "f" },
    "max-parallel": { type: "value" },
    "max-queue": { type: "value" },
    "stop-after": { type: "value" },
    "reset-state": { type: "bool" },
    engine: { type: "value" },
    executor: { type: "value" },
    verifier: { type: "value" },
    "check-timeout": { type: "value" },
    "auto-approve": { type: "bool" },
    "dry-run": { type: "bool" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(RUN_HELP);
    return;
  }
  if (parsed.positionals.length > 0) throw new HerdError("run takes no arguments");
  const path = resolvePlanPath(stringFlag(parsed.flags, "file"));
  const loaded = loadPlan(path);
  const plan = requirePlan(loaded);
  const engine = managedEngine(parsed.flags.engine);
  const maxParallel = numberFlag(parsed.flags, "max-parallel", 1);
  if (engine === "v1") {
    if (!Number.isInteger(maxParallel) || maxParallel < 1) {
      throw new HerdError("--max-parallel needs a positive integer");
    }
    if (parsed.flags["max-queue"] !== undefined) {
      throw new HerdError("--max-queue is v2-only; remove it or pass --engine v2");
    }
    const summary: RunSummary = await runPlan(plan, {
      planFile: loaded.path,
      root: stateRoot(),
      cwd: process.cwd(),
      maxParallel,
      stopAfter: numberFlag(parsed.flags, "stop-after", 0),
      resetState: Boolean(parsed.flags["reset-state"]),
      dryRun: Boolean(parsed.flags["dry-run"]),
      onEvent: (line) => {
        if (!parsed.flags.json) console.log(line);
      },
    });
    if (parsed.flags.json) console.log(JSON.stringify(summary, null, 2));
    else console.log(summaryText(summary));
    if (summary.error) console.error(`error: ${summary.error}`);
    process.exitCode = summary.exitCode;
    return;
  }
  const executor = managedExecutor(dirname(daemonDbPath()), process.cwd(), parsed.flags);
  const summary = await runPlanV2(plan, loaded.path, {
    dryRun: Boolean(parsed.flags["dry-run"]),
    maxParallel,
    ...(parsed.flags["max-queue"] === undefined
      ? {}
      : { maxQueue: numberFlag(parsed.flags, "max-queue", 1) }),
    ...(executor === undefined ? {} : { executor }),
  });
  if (parsed.flags.json) console.log(JSON.stringify(summary, null, 2));
  else console.log(summaryText(summary));
  if (summary.error) console.error(`error: ${summary.error}`);
  process.exitCode = summary.exitCode;
}

function cmdDb(argv: string[]): void {
  const parsed = parseArgs(argv, {
    state: { type: "value" },
    plan: { type: "value" },
    store: { type: "value" },
    project: { type: "value" },
    out: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help || parsed.positionals.length === 0) {
    console.log(DB_HELP);
    return;
  }
  const action = parsed.positionals[0];
  if (parsed.positionals.length > 1) {
    throw new HerdError(`db ${action} takes no positional arguments`);
  }
  const storePath = resolve(stringFlag(parsed.flags, "store") ?? daemonDbPath());
  if (action === "import") {
    const statePath = stringFlag(parsed.flags, "state");
    if (statePath === undefined) throw new HerdError("db import needs --state PATH");
    const resolved = resolve(statePath);
    let state: unknown;
    try {
      state = JSON.parse(readFileSync(resolved, "utf8"));
    } catch (error) {
      throw new HerdError(
        `cannot read v1 state ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const planFlag = stringFlag(parsed.flags, "plan");
    const plan = planFlag === undefined ? null : requirePlan(loadPlan(planFlag));
    mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
    const store = openStore(storePath);
    try {
      const result = importLegacyState(store, {
        state,
        plan,
        statePath: resolved,
      });
      const report = {
        schema: "herd.v2.db.import",
        store: storePath,
        state: resolved,
        ...result,
      };
      if (parsed.flags.json) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(
          `imported ${result.imported.length} task(s) into ${storePath}: ` +
            `${result.blocked.length} blocked, ${result.diagnostics} diagnostic(s)`,
        );
      }
    } finally {
      store.close();
    }
    return;
  }
  if (action === "export") {
    const planFlag = stringFlag(parsed.flags, "plan");
    const plan = planFlag === undefined ? null : requirePlan(loadPlan(planFlag));
    const project = stringFlag(parsed.flags, "project") ?? plan?.project;
    if (project === undefined) throw new HerdError("db export needs --project NAME or --plan PATH");
    if (!existsSync(storePath)) throw new HerdError(`no event store at ${storePath}`, 2);
    const store = openStore(storePath, { verifyChain: false, verifyProjection: false });
    let result: LegacyExportResult;
    try {
      result = exportLegacyView(store, project);
    } finally {
      store.close();
    }
    const out = stringFlag(parsed.flags, "out");
    if (out === undefined) {
      console.log(result.json.trimEnd());
      return;
    }
    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, result.json);
    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          { schema: "herd.v2.db.export", store: storePath, project, out: target, nodes: Object.keys(result.state.nodes).length },
          null,
          2,
        ),
      );
    } else {
      console.log(`exported ${Object.keys(result.state.nodes).length} node(s) to ${target}`);
    }
    return;
  }
  throw new HerdError(`unknown db action "${action}"; use import or export`);
}

function cmdStats(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    store: { type: "value" },
    "apply-caps": { type: "bool" },
    "max-log-bytes": { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(STATS_HELP);
    return;
  }

  const path = resolve(stringFlag(parsed.flags, "store") ?? defaultStorePath());
  if (!existsSync(path)) {
    throw new HerdError(`no event store at ${path}; pass --store PATH`, 2);
  }
  const maxLogBytes = numberFlag(parsed.flags, "max-log-bytes", DEFAULT_MAX_LOG_BYTES);
  const logDirs = defaultLogDirs();

  const store = openStore(path, { verifyChain: false, verifyProjection: false });
  try {
    const capReport = parsed.flags["apply-caps"]
      ? enforceLogCaps({ dirs: logDirs, maxBytes: maxLogBytes })
      : null;
    const report = collectStats({
      store,
      path,
      logDirs,
      maxLogBytes,
      capReport,
    });
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatStatsReport(report));
  } finally {
    store.close();
  }
}

function auditEventDetail(event: TaskEvent): string {
  switch (event.type) {
    case "capability.granted":
    case "capability.denied":
      return `${event.payload.decision} ${event.payload.capability}`;
    case "approval.requested":
      return `${event.payload.action} requested for ${event.payload.identity}`;
    case "approval.granted":
      return `${event.payload.action} granted by ${event.payload.grantedBy ?? event.actor.id}`;
    case "approval.rejected":
      return `${event.payload.action} rejected`;
    case "approval.used":
      return `${event.payload.action} used`;
    case "approval.expired":
      return `${event.payload.action} expired`;
    case "guard.blocked":
      return `${event.payload.decision} ${event.payload.rule}`;
    case "scope.violation":
      return `${event.payload.capability} ${event.payload.path}`;
    case "sandbox.assessed":
      return `${event.payload.mode} available=${event.payload.available}`;
    case "secret.accessed":
      return event.payload.name;
    default:
      return "";
  }
}

async function cmdApprove(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    yes: { type: "bool" },
    no: { type: "bool" },
    action: { type: "value" },
    attempt: { type: "value" },
    identity: { type: "value" },
    by: { type: "value" },
    reason: { type: "value" },
    scope: { type: "value" },
    ttl: { type: "value" },
    approval: { type: "value" },
    socket: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(APPROVE_HELP);
    return;
  }
  const yes = parsed.flags.yes === true;
  const no = parsed.flags.no === true;
  if (yes === no) throw new HerdError("approve needs exactly one of --yes or --no");
  const socketPath = stringFlag(parsed.flags, "socket") ?? daemonSocketPath();
  const by = stringFlag(parsed.flags, "by") ?? process.env.USER ?? "human";
  const actor = { kind: "human" as const, id: by };
  const reason = stringFlag(parsed.flags, "reason");
  const existing = stringFlag(parsed.flags, "approval");
  const decision = yes ? "approved" : "rejected";

  try {
    let result: ApprovalView | ApprovalDecideResult;
    if (existing !== undefined) {
      result = await callOnce<ApprovalDecideResult>(socketPath, "approval.decide", {
        approvalId: existing,
        decision,
        ...(reason === undefined ? {} : { reason }),
        actor,
      });
    } else {
      const taskId = parsed.positionals[0];
      if (taskId === undefined || parsed.positionals.length > 1) {
        throw new HerdError("approve needs exactly one task id (or --approval ID)");
      }
      const task = await callOnce<{ attempt: number }>(socketPath, "task.get", { taskId });
      const attemptFlag = stringFlag(parsed.flags, "attempt");
      const attempt = attemptFlag === undefined ? task.attempt : Number(attemptFlag);
      if (!Number.isInteger(attempt) || attempt < 0) {
        throw new HerdError("--attempt needs a non-negative integer");
      }
      const ttlFlag = stringFlag(parsed.flags, "ttl");
      const ttlSeconds = ttlFlag === undefined ? 900 : Number(ttlFlag);
      if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
        throw new HerdError("--ttl needs a positive integer");
      }
      const scopeFlag = stringFlag(parsed.flags, "scope");
      const scope =
        scopeFlag === undefined
          ? []
          : scopeFlag
              .split(",")
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);
      const request = await callOnce<ApprovalView>(socketPath, "approval.request", {
        taskId,
        attempt,
        action: stringFlag(parsed.flags, "action") ?? "complete",
        identity: stringFlag(parsed.flags, "identity") ?? "agent",
        scope,
        ttlSeconds,
        ...(reason === undefined ? {} : { reason }),
        actor,
      });
      result = await callOnce<ApprovalDecideResult>(socketPath, "approval.decide", {
        approvalId: request.approvalId,
        decision,
        ...(reason === undefined ? {} : { reason }),
        actor,
      });
    }

    if (parsed.flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`approval ${result.approvalId}: ${result.status}`);
    console.log(`task: ${result.taskId} attempt ${result.attempt}`);
    console.log(`action: ${result.action} scope=${result.scope.join(",") || "(none)"}`);
    console.log(`identity: ${result.identity}`);
    console.log(`expires: ${result.expiresAt}`);
    if ("token" in result && typeof result.token === "string") {
      console.log(`token: ${result.token}`);
      console.log("The token is single-use and is not stored; save it now.");
    }
  } catch (error) {
    throw rpcHerdError(socketPath, error);
  }
}

function integrationLine(item: IntegrationItemView): string {
  const lines = [
    `item ${item.itemId} ${item.status} target=${item.target} candidate=${item.candidate.sha.slice(0, 12)}`,
    `  project ${item.project} attempt ${item.attempt} base ${item.baseSha.slice(0, 12)}`,
  ];
  if (item.prepared !== null) {
    lines.push(
      `  prepared ${item.prepared.candidateCommit.slice(0, 12)} on ${item.prepared.integrationBranch}`,
    );
    lines.push(`  worktree ${item.prepared.worktree}`);
  }
  if (item.checkResult !== null) {
    lines.push(
      `  checks ${item.checkResult.passed ? "green" : "red"} ${item.checkResult.evidenceDir}`,
    );
  }
  if (item.integrated !== null) {
    lines.push(`  integrated ${item.integrated.integratedSha.slice(0, 12)} by ${item.integrated.authorizedBy}`);
  }
  if (item.reverted !== null) {
    lines.push(
      `  reverted ${item.reverted.revertedSha.slice(0, 12)} -> ${item.reverted.newTargetSha.slice(0, 12)}: ${item.reverted.reason}`,
    );
  }
  if (item.pushed !== null) {
    lines.push(`  pushed ${item.pushed.sha.slice(0, 12)} to ${item.pushed.remote}`);
  }
  if (item.conflict !== null) {
    lines.push(`  conflict ${item.conflict.reason}: ${item.conflict.files.map((file) => file.path).join(", ")}`);
    for (const file of item.conflict.files) {
      lines.push(
        `    ${file.path} stages=${file.stages.join(",")} hunks=${file.hunks.length}`,
      );
    }
  }
  if (item.blockReason !== null) lines.push(`  blocked ${item.blockReason}`);
  for (const [action, offer] of Object.entries(item.approval)) {
    if (offer !== null) lines.push(`  approval ${action}: ${offer.scope.join(" ")}`);
  }
  return lines.join("\n");
}

async function cmdIntegrate(argv: string[]): Promise<void> {
  const checkArgs: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--check") {
      const value = argv[index + 1];
      if (value === undefined) throw new HerdError("--check needs a command");
      checkArgs.push(value);
      index += 1;
      continue;
    }
    rest.push(token!);
  }
  const parsed = parseArgs(rest, {
    project: { type: "value" },
    target: { type: "value" },
    candidate: { type: "value" },
    status: { type: "value" },
    task: { type: "value" },
    attempt: { type: "value" },
    base: { type: "value" },
    item: { type: "value", alias: "i" },
    reason: { type: "value" },
    remote: { type: "value" },
    token: { type: "value" },
    identity: { type: "value" },
    for: { type: "value" },
    by: { type: "value" },
    ttl: { type: "value" },
    yes: { type: "bool" },
    no: { type: "bool" },
    socket: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  const action = parsed.positionals[0];
  if (parsed.flags.help || action === undefined) {
    console.log(INTEGRATE_HELP);
    return;
  }
  if (!(INTEGRATE_ACTIONS as readonly string[]).includes(action)) {
    throw new HerdError(
      `unknown integrate action "${action}"; use ${INTEGRATE_ACTIONS.join(", ")}`,
    );
  }
  const socketPath = stringFlag(parsed.flags, "socket") ?? daemonSocketPath();
  const project = stringFlag(parsed.flags, "project");
  const itemId = parsed.positionals[1] ?? stringFlag(parsed.flags, "item");
  const needsItem = action !== "enqueue" && action !== "list";
  if (needsItem && itemId === undefined) {
    throw new HerdError(`integrate ${action} needs an item id`);
  }
  if (action !== "enqueue" && action !== "list" && parsed.positionals.length > 2) {
    throw new HerdError(`integrate ${action} takes one item id`);
  }
  const checks = checkArgs.length === 0 ? undefined : checkArgs.map((run) => ({ run }));
  const attemptFlag = stringFlag(parsed.flags, "attempt");
  const attempt =
    attemptFlag === undefined
      ? undefined
      : (() => {
          const value = Number(attemptFlag);
          if (!Number.isInteger(value) || value < 0) {
            throw new HerdError("--attempt needs a non-negative integer");
          }
          return value;
        })();
  const commonProject = project === undefined ? {} : { project };

  try {
    if (action === "enqueue") {
      const target = stringFlag(parsed.flags, "target");
      const candidate = stringFlag(parsed.flags, "candidate");
      if (project === undefined || target === undefined || candidate === undefined) {
        throw new HerdError("integrate enqueue needs --project, --target and --candidate");
      }
      const tasksFlag = stringFlag(parsed.flags, "task");
      const tasks =
        tasksFlag === undefined
          ? undefined
          : tasksFlag.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      const result = await callOnce<IntegrationItemView>(socketPath, "integration.enqueue", {
        project,
        target,
        candidate,
        ...(checks === undefined ? {} : { checks }),
        ...(tasks === undefined ? {} : { tasks }),
        ...(attempt === undefined ? {} : { attempt }),
        ...(stringFlag(parsed.flags, "base") === undefined
          ? {}
          : { base: stringFlag(parsed.flags, "base") }),
        ...(itemId === undefined ? {} : { itemId }),
        ...(stringFlag(parsed.flags, "reason") === undefined
          ? {}
          : { reason: stringFlag(parsed.flags, "reason") }),
      });
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    if (action === "list") {
      const target = stringFlag(parsed.flags, "target");
      const status = stringFlag(parsed.flags, "status");
      const result = await callOnce<{ items: IntegrationItemView[] }>(
        socketPath,
        "integration.list",
        {
          ...commonProject,
          ...(target === undefined ? {} : { target }),
          ...(status === undefined ? {} : { status }),
        },
      );
      if (parsed.flags.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      for (const item of result.items) console.log(integrationLine(item));
      if (result.items.length === 0) console.log("no integration items");
      return;
    }

    if (action === "status") {
      const result = await callOnce<IntegrationItemView>(socketPath, "integration.status", {
        itemId,
        ...commonProject,
      });
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    if (action === "prepare") {
      const result = await callOnce<IntegrationItemView>(socketPath, "integration.prepare", {
        itemId,
        ...commonProject,
      });
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    if (action === "approve") {
      const yes = parsed.flags.yes === true;
      const no = parsed.flags.no === true;
      if (yes === no) throw new HerdError("integrate approve needs exactly one of --yes or --no");
      const item = await callOnce<IntegrationItemView>(socketPath, "integration.status", {
        itemId,
        ...commonProject,
      });
      const wanted = stringFlag(parsed.flags, "for");
      const offers = item.approval;
      const offer =
        wanted === undefined
          ? (offers.merge ?? offers.push ?? offers.revert)
          : wanted === "merge"
            ? offers.merge
            : wanted === "push"
              ? offers.push
              : wanted === "revert"
                ? offers.revert
                : null;
      if (offer === null) {
        throw new HerdError(
          wanted === undefined
            ? "no approval is pending for this item; prepare or integrate it first"
            : `no ${wanted} approval is available for this item`,
        );
      }
      const by = stringFlag(parsed.flags, "by") ?? process.env.USER ?? "human";
      const actor = { kind: "human" as const, id: by };
      const ttlRaw = stringFlag(parsed.flags, "ttl");
      const ttlSeconds = ttlRaw === undefined ? 900 : Number(ttlRaw);
      if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
        throw new HerdError("--ttl needs a positive integer");
      }
      const reason = stringFlag(parsed.flags, "reason");
      const request = await callOnce<ApprovalView>(
        socketPath,
        "approval.request",
        {
          taskId: offer.taskId,
          attempt: offer.attempt,
          action: offer.action,
          identity: stringFlag(parsed.flags, "identity") ?? "agent",
          scope: offer.scope,
          ttlSeconds,
          actor,
          ...(reason === undefined ? {} : { reason }),
        },
      );
      const decided = await callOnce<ApprovalDecideResult>(socketPath, "approval.decide", {
        approvalId: request.approvalId,
        decision: yes ? "approved" : "rejected",
        actor,
        ...(reason === undefined ? {} : { reason }),
      });
      if (parsed.flags.json) {
        console.log(JSON.stringify(decided, null, 2));
        return;
      }
      console.log(`approval ${decided.approvalId}: ${decided.status}`);
      console.log(`item ${itemId} action ${decided.action} attempt ${decided.attempt}`);
      console.log(`scope: ${decided.scope.join(" ")}`);
      if (decided.token !== null) {
        console.log(`token: ${decided.token}`);
        console.log("The token is single-use and is not stored; save it now.");
      }
      return;
    }

    if (action === "apply" || action === "revert" || action === "push") {
      const approvalToken = stringFlag(parsed.flags, "token");
      if (approvalToken === undefined) throw new HerdError(`integrate ${action} needs --token`);
      const identity = stringFlag(parsed.flags, "identity");
      const reason = stringFlag(parsed.flags, "reason");
      let params: Record<string, unknown>;
      if (action === "apply") {
        params = { itemId, token: approvalToken, ...commonProject };
      } else if (action === "revert") {
        if (reason === undefined) throw new HerdError("integrate revert needs --reason");
        params = { itemId, token: approvalToken, reason, ...commonProject };
      } else {
        const remote = stringFlag(parsed.flags, "remote");
        if (remote === undefined) throw new HerdError("integrate push needs --remote");
        params = {
          itemId,
          token: approvalToken,
          remote,
          ...(reason === undefined ? {} : { reason }),
          ...commonProject,
        };
      }
      if (identity !== undefined) params.identity = identity;
      const result = await callOnce<IntegrationItemView>(
        socketPath,
        `integration.${action}`,
        params,
      );
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    const candidate = stringFlag(parsed.flags, "candidate");
    const reason = stringFlag(parsed.flags, "reason");
    if (candidate === undefined || reason === undefined) {
      throw new HerdError("integrate resolve needs --candidate and --reason");
    }
    const result = await callOnce<IntegrationItemView>(socketPath, "integration.resolve", {
      itemId,
      candidate,
      reason,
      ...(checks === undefined ? {} : { checks }),
      ...(attempt === undefined ? {} : { attempt }),
      ...commonProject,
    });
    console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
  } catch (error) {
    throw rpcHerdError(socketPath, error);
  }
}

async function cmdAudit(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    task: { type: "value" },
    project: { type: "value" },
    type: { type: "value" },
    after: { type: "value" },
    through: { type: "value" },
    limit: { type: "value" },
    socket: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(AUDIT_HELP);
    return;
  }
  const socketPath = stringFlag(parsed.flags, "socket") ?? daemonSocketPath();
  const task = stringFlag(parsed.flags, "task");
  const project = stringFlag(parsed.flags, "project");
  const typeFlag = stringFlag(parsed.flags, "type");
  const types =
    typeFlag === undefined
      ? undefined
      : typeFlag
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
  const parseOffset = (name: string): number | undefined => {
    const raw = stringFlag(parsed.flags, name);
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
      throw new HerdError(`--${name} needs a non-negative integer`);
    }
    return value;
  };
  const after = parseOffset("after");
  const through = parseOffset("through");
  const limitRaw = stringFlag(parsed.flags, "limit");
  const limit = limitRaw === undefined ? 100 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 0 || limit > 10_000) {
    throw new HerdError("--limit needs an integer between 0 and 10000");
  }

  try {
    const result = await callOnce<{
      count: number;
      events: { offset: number; event: TaskEvent }[];
    }>(socketPath, "audit.query", {
      ...(task === undefined ? {} : { taskId: task }),
      ...(project === undefined ? {} : { project }),
      ...(types === undefined ? {} : { types }),
      ...(after === undefined ? {} : { afterOffset: after }),
      ...(through === undefined ? {} : { throughOffset: through }),
      limit,
    });
    if (parsed.flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    for (const entry of result.events) {
      const event = entry.event;
      const detail = auditEventDetail(event);
      console.log(
        `#${entry.offset} ${event.ts} ${event.type} ${event.taskId} ` +
          `${event.actor.kind}:${event.actor.id}${detail.length > 0 ? ` ${detail}` : ""}`,
      );
    }
    if (result.events.length === 0) console.log("no security events");
  } catch (error) {
    throw rpcHerdError(socketPath, error);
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
    case "up":
      await cmdUp(rest);
      return;
    case "down":
      await cmdDown(rest);
      return;
    case "run":
      await cmdRun(rest);
      return;
    case "plan":
      cmdPlan(rest);
      return;
    case "task":
      await cmdTask(rest);
      return;
    case "doctor":
      cmdDoctor(rest);
      return;
    case "stats":
      cmdStats(rest);
      return;
    case "db":
      cmdDb(rest);
      return;
    case "approve":
      await cmdApprove(rest);
      return;
    case "integrate":
      await cmdIntegrate(rest);
      return;
    case "audit":
      await cmdAudit(rest);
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
