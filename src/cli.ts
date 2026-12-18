#!/usr/bin/env bun
import { cmdAgents } from "./agents";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { numberFlag, parseArgs, stringFlag } from "./args";
import {
  auditQueryView,
  listTaskViews,
  type ApprovalDecideResult,
  type ApprovalView,
  type IntegrationItemView,
  type TaskView,
} from "../packages/daemon/src/index";
import {
  evaluatePlanTasks,
  nodeSpecHash,
  SchedulerConfigError,
  schedulerConfigFromEnv,
  ScriptedExecutor,
  type AttemptExecutor,
  type SchedulerConfig,
} from "../packages/scheduler/src/index";
import {
  AUDIT_EVENT_TYPES,
  evidenceDirFor,
  isAuditEventType,
  isUnsettledState,
  validatePlan,
  type AuditEventType,
  type TaskEvent,
  type VerificationCheck,
} from "../packages/core/src/index";
import { ArtifactStore, auditEvidence, readEvidence, type EvidenceAudit } from "../packages/verify/src/index";
import { OmpAttemptExecutor } from "./executor";
import {
  DEFAULT_MAX_LOG_BYTES,
  defaultLogDirs,
  enforceLogCaps,
  formatDoctorInvariants,
  storePath,
} from "./observability";
import { collectStats, formatStatsReport } from "./stats";
import { collectGarbage, formatGcReport } from "./gc";
import {
  inspectStore,
  openStore,
  openStoreReadOnly,
  type EventStore,
} from "../packages/store/src/index";
import { HerdError } from "./errors";
import {
  callDaemon,
  cliInvocation,
  daemonPing,
  daemonSocketPath,
  rpcHerdError,
  startForegroundDaemon,
  waitForDaemon,
  waitForDaemonStop,
} from "./daemon";
import { color, formatAge, renderTable, shortHome } from "./ui";
import {
  buildInstructions,
  checkSessionContract,
  defaultSkillPath,
  formatInstructions,
  settingsInvariant,
} from "./instructions";
import {
  dependentsOf,
  loadPlan,
  nodeToJson,
  planLevels,
  resolvePlanPath,
  type EvaluationState,
  type LoadedPlan,
  type Plan,
  type PlanStatus,
} from "./plan";
import { resolveSettleMinutes, runPlan, summaryText } from "./run";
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
import { runPages, type PagesAction, type PagesResult, type WorkflowAction } from "./pages";

const VERSION = "0.1.0";

/** Checks, git ref updates and pushes can outlast the 5s default RPC bound. */
const LONG_DAEMON_CALL_TIMEOUT_MS = 60 * 60_000;

const HELP = `herdctl ${VERSION} - token-frugal orchestration for omp agents

Usage: herdctl <command> [options]

Commands:
  up, down                Start or stop the daemon that owns the event log
  run [--file PATH]       Execute a plan: worktrees, attempts, checks, evidence
  plan validate|graph     Validate a plan or print its dependency graph
  task <action>           Contracts and projected task state; retry, cancel, cleanup
  status [--project P]    One compact line per task from the event store
  wait [--project P]      Block until every task settles
  approve <task>          Human approval; prints a single-use token
  integrate <action>      Merge queue over the daemon: enqueue, prepare, status,
                          list, approve, apply, revert, push, resolve
  audit                   Approval lifecycle events from the event store
  stats                   Event counts, append rate, database/log sizes, drift
  gc                      Remove expired terminal worktrees and evidence
  doctor                  Host, daemon and store checks; --invariants fails closed
  ship [dir]              Add LICENSE/README/.gitignore, commit, publish to GitHub
  pages [dir]             Add and deploy the GitHub Pages workflow
  prefs [action]          Show or edit persisted preferences
  agents                  Install or update optional omp instructions
  instructions            Print effective preferences/limits; drift-check with --check

A task is addressed by node id (the plan's id) or by its task id.
Exit codes: 0 success, 1 usage/validation, 2 node failed, 3 blocked, awaiting
approval or daemon unavailable.

Global: --help, --version
Docs: https://github.com/GoddoNebianU/herdctl`;

const STATUS_HELP = `Usage: herdctl status [--project NAME] [--json|--porcelain]

Prints PROJECT NODE STATE ATTEMPT UPDATED for every task in the event store.
Reads SQLite directly in read-only mode; no daemon or plan file is required.

  --project NAME  Only tasks of one project
  --json          Full machine-readable array
  --porcelain     project|node|state|attempt|updated (no header)`;

const WAIT_HELP = `Usage: herdctl wait [--project NAME] [--timeout SECONDS] [--interval SECONDS]
       [--json]

Blocks until no task is proposed, queued, leased, running, awaiting input or
verifying. Reads SQLite directly in read-only mode; no daemon is required.
Exit 0 when everything settled, 2 on timeout or a failed task, 3 when a task is
blocked or awaiting approval.`;

const DOCTOR_HELP = `Usage: herdctl doctor [--json] [--invariants [--store PATH]]

Without flags: host and daemon check (bun, omp, socket, store sizes, queue).

  --invariants  Check the event store: schema, SQLite integrity, hash chain,
                head/sequence agreement, replay projection, idempotency keys and
                orphaned references. Fails closed with exit 2 and a diagnosis.
  --store PATH  Store file (default: $HERD_DB or <state root>/events.db)

Exit 3 when no daemon answers the socket.`;

const UP_HELP = `Usage: herdctl up [--foreground|--detach] [--socket PATH] [--db PATH]
       [--max-parallel N] [--max-queue N] [--json]

Start the daemon: one SQLite event store and one JSON-RPC API over a Unix
socket. Detached is the default; --foreground keeps this process attached.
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

Gracefully stop the daemon: ask it to drain, wait for the socket to close, then
fall back to SIGTERM by recorded PID. Exit 0 when it is already stopped.`;

const RUN_HELP = `Usage: herdctl run [--file PATH] [--max-parallel N] [--max-queue N]
       [--executor omp|scripted|none] [--verifier KIND:ID]
       [--check-timeout MS] [--settle-minutes N] [--auto-approve] [--dry-run]
       [--json] [--socket PATH]

Executes one plan end to end: an embedded host registers the plan, the scheduler
leases nodes, each attempt runs in its own worktree through the omp RPC
transport, then the node checks, sealed evidence and gate decide the outcome.
The run settles only when every node is terminal or awaiting approval.
--dry-run validates and reports without creating or registering anything.
Widths are finite positive integers; invalid values are refused, never clamped.

  --executor    omp (default), scripted (deterministic test seam) or none
                (report only; exit 3).
  --verifier    agent:ID or human:ID for gate: reviewer; absent fails closed.
  --auto-approve  Pass omp --auto-approve (or set HERD_AUTO_APPROVE=1). Default
                fails closed: an unhandled permission request fails the attempt.
  --settle-minutes N  Wait budget in minutes. Precedence: this flag, then
                $HERD_SETTLE_MINUTES, then orchestration.run.settleMinutes,
                then 15. Printed with the state root before dispatch.
  --check-timeout MS  Per-check timeout; 0 (default) uses the executor default.

A live daemon owns the scheduler; stop it first (\`herdctl down\`) when the
scheduler must run in-process.

State: <state root>/events.db plus evidence/ and artifacts/. Kill and restart
the same plan to resume within budget.stop_after. Changed plans need a new
project name. Once independent work drains, failed prerequisites exit 2 and
pending approvals exit 3. Use task verify to recheck sealed evidence.`;

const STATS_HELP = `Usage: herdctl stats [--store PATH] [--json] [--apply-caps]
       [--max-log-bytes N]

Reports event counts by type, project and task; append rate; database, WAL and
log sizes; retention policy; and whether the stored projection matches replay.

  --store PATH        Store file (default: $HERD_DB or <state root>/events.db)
  --json              Machine-readable report
  --apply-caps        Enforce the per-file log cap below the state root. Only
                      external logs/evidence are rewritten; events are never
                      deleted.
  --max-log-bytes N   Per-file cap (default: 10485760).

Retention: events forever; logs 90 days; worktrees 30 days; artifacts while
referenced. Caps are size-only and always keep the tail of a log. Run
\`herdctl gc\` to apply the retention policy.`;

const GC_HELP = `Usage: herdctl gc [--store PATH] [--dry-run] [--json]
       [--worktree-days N] [--log-days N]

Deletes expired attempt worktrees and evidence directories under the state
root. Only terminal attempts without a live lease are eligible; worktrees with
uncommitted or untracked changes are skipped instead of deleted. Events are
never deleted and artifacts are kept. Attempt branches are retained for the
merge queue. Git worktree metadata is pruned.

  --store PATH        Store file (default: $HERD_DB or <state root>/events.db)
  --dry-run           Report what would be removed without changing anything
  --worktree-days N   Worktree retention window (default: 30)
  --log-days N        Evidence retention window (default: 90)
  --json              Machine-readable report`;

const APPROVE_HELP = `Usage: herdctl approve <task> --yes|--no [--action ACTION]
       [--attempt N] [--identity ID] [--by ID] [--reason TEXT] [--scope a,b]
       [--ttl SECONDS] [--approval ID] [--socket PATH] [--json]

Decides an approval as a human and prints the single-use token. Without
--approval, a request is created for the task and then decided in one step.
The token is shown once; only its SHA-256 is written to the event log. It is
bound to the task, attempt, action, scope and identity, and expires.

  --action ACTION  complete (default) | push | merge
  --identity ID    Subject the token authorizes (default: agent)
  --by ID          Human deciding (default: $USER)
  --scope a,b      Approval scope, e.g. origin/main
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

The target ref moves only after green post-merge checks and an approval token
bound to project, target, item, candidate commit and action. Tokens are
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
       [--after N] [--through N] [--limit N] [--json]

Prints approval lifecycle events from the event store in append order:
request, grant, reject, use and expiry. Reads SQLite directly in read-only
mode; no daemon is required. The events are part of the hash-chained log;
editing one breaks \`herdctl doctor --invariants\`.

  --type TYPE  Comma-separated filter, e.g. approval.used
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
       [--check [--agents PATH] [--skill PATH]]

Print the merged preferences and the effective execution limits block
(settle budget, plan budget, supervisor rule, worktree template, check
timeout). Read-only; no model calls and no mutations. \`--check\` is the drift
gate for the session contract and shipped skill.

  --check       Compare the session contract with the effective limits and
                exit 1 with one line per finding: a restated change policy
                instead of \`herdctl prefs get change.policy\`, a settle or
                budget number that contradicts these limits, or a referenced
                preference key that does not exist.
  --agents PATH Default AGENTS.md in the current directory
  --skill PATH  Default shipped skill/herdctl/SKILL.md
  --path PATH   Preferences file used for limits and key existence

A missing or empty contract file contributes no findings; a clean check prints
nothing and exits 0.`;

const PLAN_HELP = `Usage: herdctl plan validate|graph [--file PATH] [--json] [--mermaid]

validate  Parse the plan, then check schema, dependencies, cycles and write
          conflicts. Prints warnings for unverifiable done nodes.
graph     Group nodes by topological level. --mermaid prints a Mermaid diagram.

The default plan is
\${HERD_STATE_DIR:-\${XDG_DATA_HOME:-\$HOME/.local/share}/herdctl/orchestration}/plans/default.json.
--file PATH and HERD_PLAN override it. P0 is read-only: it never spawns or
runs a node. Exit 0 means valid; exit 1 means invalid or a usage error.`;

const TASK_HELP = `Usage: herdctl task <action> [id] [options]

Reads (SQLite in read-only mode; no daemon required):
  next              Ready nodes according to the scheduler and stored task state
  list              Node contracts with their projected state
  show <id>         One node: contract, state, attempts, evidence, last error
  status            Table of every node: state, attempt, checks, last error
  verify <id>       Audit sealed evidence against the log [--attempt N]
  logs <id>         Evidence directory, check results, failure text, files

Operator actions (daemon-backed):
  retry <id>        Requeue a failed or canceled node for another attempt
  cancel <id>       Cancel a proposed, queued, leased or running node
  cleanup <id>      Remove a finished attempt worktree (--attempt N, default latest)

Operator actions go to the daemon started by \`herdctl up\`; --socket PATH
selects a different socket. Reads never open the daemon socket. The plan
defaults to
\${HERD_STATE_DIR:-\${XDG_DATA_HOME:-\$HOME/.local/share}/herdctl/orchestration}/plans/default.json;
--file PATH and HERD_PLAN override it. The projected state, not the plan file,
decides readiness and completion.
Exit codes: 0 success, 1 usage/validation, 2 node failed, 3 blocked/awaiting
approval or daemon unavailable.`;

function printHelp(): void {
  console.log(HELP);
}

/** Run a query against the SQLite store without creating, migrating or writing it. */
function withReadStore<T>(fallback: T, read: (store: EventStore) => T): T {
  const path = storePath();
  if (!existsSync(path)) return fallback;
  const store = openStoreReadOnly(path);
  try {
    return read(store);
  } finally {
    store.close();
  }
}


async function listTasks(params: { project: string | undefined }): Promise<TaskView[]> {
  return withReadStore<TaskView[]>([], (store) => listTaskViews(store, params.project));
}

async function cmdStatus(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    project: { type: "value" },
    socket: { type: "value" },
    json: { type: "bool" },
    porcelain: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(STATUS_HELP);
    return;
  }
  if (parsed.positionals.length > 0) {
    throw new HerdError("status takes no arguments; use --project NAME");
  }
  const tasks = (await listTasks({ project: stringFlag(parsed.flags, "project") })).sort(
    (a, b) => a.project.localeCompare(b.project) || a.nodeId.localeCompare(b.nodeId),
  );

  if (parsed.flags.json) {
    console.log(JSON.stringify(tasks, null, 2));
    return;
  }
  if (tasks.length === 0) {
    console.log("no tasks in the event store");
    return;
  }
  if (parsed.flags.porcelain) {
    for (const task of tasks) {
      console.log(
        [task.project, task.nodeId, task.state, String(task.attempt), task.updatedAt].join("|"),
      );
    }
    return;
  }
  const rows = [
    ["PROJECT", "NODE", "STATE", "ATTEMPT", "UPDATED"],
    ...tasks.map((task) => [
      task.project,
      task.nodeId,
      task.state,
      String(task.attempt),
      formatAge(Date.parse(task.updatedAt)),
    ]),
  ];
  console.log(renderTable(rows));
}

/** Keep queued descendants resumable while reporting a stopped DAG to waiters. */
function waitingOnGates(tasks: TaskView[]): Set<string> {
  const held = new Set<string>();
  if (tasks.some(task => ["running", "leased", "verifying"].includes(task.state))) return held;
  const projects = new Set(tasks.filter(task => isUnsettledState(task.state)).map(task => task.project));
  if (projects.size === 0) return held;
  const projections = new Map(tasks.map(task => [task.taskId, task]));
  return withReadStore(held, store => {
    for (const project of projects) {
      const saved = store.getPlanByProject(project);
      if (!saved) continue;
      const { plan } = validatePlan(JSON.parse(saved.document));
      if (!plan) continue;
      const evaluation = evaluatePlanTasks(plan, projections, new Map());
      if (evaluation.ready.length) continue;
      for (const entry of evaluation.nodes.values()) {
        if (["blocked", "skipped", "waiting"].includes(entry.state)) held.add(entry.taskId);
      }
    }
    return held;
  });
}

async function cmdWait(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    project: { type: "value" },
    socket: { type: "value" },
    timeout: { type: "value" },
    interval: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(WAIT_HELP);
    return;
  }
  if (parsed.positionals.length > 0) {
    throw new HerdError("wait takes no arguments; use --project NAME");
  }
  const project = stringFlag(parsed.flags, "project");
  const timeoutSeconds = numberFlag(parsed.flags, "timeout", 900);
  const intervalMs = Math.max(1, numberFlag(parsed.flags, "interval", 2)) * 1000;
  const deadline = Date.now() + timeoutSeconds * 1000;
  let tasks = await listTasks({ project });
  let held: Set<string>;
  for (;;) {
    held = waitingOnGates(tasks);
    const unsettled = tasks.filter((task) => isUnsettledState(task.state) && !held.has(task.taskId));
    if (unsettled.length === 0) break;
    if (Date.now() >= deadline) {
      const pending = unsettled.map((task) => `${task.project}/${task.nodeId} (${task.state})`);
      if (parsed.flags.json) {
        console.log(JSON.stringify({ settled: false, pending, tasks }, null, 2));
      } else {
        console.log(`timeout: ${pending.length} task(s) still unsettled`);
        for (const line of pending) console.log(`  ${line}`);
      }
      process.exitCode = 2;
      return;
    }
    await Bun.sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    tasks = await listTasks({ project });
  }

  const failed = tasks.filter((task) => task.state === "failed" || task.state === "canceled");
  const blocked = tasks.filter((task) => held.has(task.taskId) || task.state === "blocked" || task.state === "skipped");
  const awaiting = tasks.filter((task) => task.state === "awaiting_approval");
  if (parsed.flags.json) {
    console.log(JSON.stringify({ settled: true, tasks, held: [...held] }, null, 2));
  } else {
    console.log(
      `settled: ${tasks.length} task(s), ${failed.length} failed, ` +
        `${blocked.length} blocked, ${awaiting.length} awaiting approval`,
    );
    for (const task of tasks) {
      if (held.has(task.taskId)) {
        console.log(`  ${task.taskId} waiting on dependencies`);
        continue;
      }
      console.log(`  ${task.project}/${task.nodeId} ${task.state}`);
    }
  }
  if (failed.length > 0) process.exitCode = 2;
  else if (blocked.length > 0 || awaiting.length > 0) process.exitCode = 3;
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
    if (!result.existed) {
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
    check: { type: "bool" },
    agents: { type: "value" },
    skill: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(INSTRUCTIONS_HELP);
    return;
  }
  const preferencesPathFlag = stringFlag(parsed.flags, "path");

  if (parsed.flags.check) {
    if (parsed.positionals.length > 0) throw new HerdError("instructions --check takes no arguments");
    const findings = checkSessionContract({
      agents: stringFlag(parsed.flags, "agents") ?? resolve("AGENTS.md"),
      skill: stringFlag(parsed.flags, "skill") ?? defaultSkillPath(),
      ...(preferencesPathFlag === undefined ? {} : { preferencesPath: preferencesPathFlag }),
    });
    if (findings.length > 0) {
      for (const line of findings) console.log(line);
      process.exitCode = 1;
    }
    return;
  }
  if (parsed.positionals.length > 0) throw new HerdError("instructions takes no arguments");

  const report = buildInstructions(preferencesPathFlag);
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
    ...(process.env.HERD_OMP_BIN === undefined ? {} : { ompBin: process.env.HERD_OMP_BIN }),
    ...(process.env.HERD_MODEL === undefined ? {} : { model: process.env.HERD_MODEL }),
    ...(verifier === undefined ? {} : { verifier }),
    ...(checkTimeout > 0 ? { checkTimeoutMs: checkTimeout } : {}),
    autoApprove: flags["auto-approve"] === true || process.env.HERD_AUTO_APPROVE === "1",
  });
}

function formatChecks(checks: readonly VerificationCheck[]): string {
  if (checks.length === 0) return "-";
  return checks
    .map((check) => `${check.name ?? check.command}=${check.exitCode}`)
    .join(", ");
}

interface TaskLookup {
  plan: Plan;
  tasks: TaskView[];
  byNode: Map<string, TaskView>;
}

function buildLookup(plan: Plan, tasks: TaskView[]): TaskLookup {
  const scoped = tasks.filter((task) => task.project === plan.project);
  return {
    plan,
    tasks: scoped,
    byNode: new Map(scoped.map((task) => [task.nodeId, task])),
  };
}

async function lookupTasksRead(plan: Plan): Promise<TaskLookup> {
  return buildLookup(plan, await listTasks({ project: plan.project }));
}

async function lookupTasksDaemon(
  plan: Plan,
  socket: string | undefined,
): Promise<TaskLookup> {
  const socketPath = socket ?? daemonSocketPath();
  const tasks = await callDaemon<TaskView[]>(
    socketPath,
    "task.list",
    { project: plan.project },
  );
  return buildLookup(plan, tasks);
}

/** Resolve a CLI id: a node id in this plan, or an exact `project/node` task id. */
function resolveTaskId(lookup: TaskLookup, id: string): TaskView {
  const byTaskId = lookup.tasks.find((task) => task.taskId === id);
  if (byTaskId !== undefined) return byTaskId;
  const byNode = lookup.byNode.get(id);
  if (byNode !== undefined) return byNode;
  const node = lookup.plan.nodes.find((candidate) => candidate.id === id);
  if (node !== undefined) {
    throw new HerdError(`node "${id}" has no task yet; run \`herdctl run --file <plan>\``, 3);
  }
  throw new HerdError(`unknown node "${id}"; run herdctl task list`);
}

function taskState(task: TaskView | undefined): string {
  return task?.state ?? "not started";
}

function auditAttempt(taskId: string, attempt: number, evidenceDir: string): EvidenceAudit {
  try {
    const anchor = withReadStore<string | undefined>(undefined, store => {
      if (!store.verifyChain().ok) throw new Error("event hash chain verification failed");
      for (const event of store.readEvents({ taskId })) {
        if (event.type === "verification.completed" && event.attempt === attempt) {
          return event.payload.manifestHash;
        }
      }
      return undefined;
    });
    if (!anchor) throw new Error("no sealed verification event for this attempt");
    const manifest = readEvidence(evidenceDir);
    if (manifest.taskId !== taskId || manifest.attempt !== attempt) throw new Error("wrong attempt in manifest");
    return auditEvidence(manifest, {
      evidenceDir, expectedManifestHash: anchor,
      artifactStore: new ArtifactStore(join(dirname(storePath()), "artifacts")),
    });
  } catch (error) {
    return { ok: false, issues: [{ code: "unverifiable", message: String(error), check: null }] };
  }
}

async function cmdTask(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    file: { type: "value", alias: "f" },
    json: { type: "bool" },
    socket: { type: "value" },
    attempt: { type: "value" },
    reason: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help || parsed.positionals.length === 0) {
    console.log(TASK_HELP);
    return;
  }

  const action = parsed.positionals[0]!;
  const known = ["next", "list", "show", "status", "logs", "verify", "retry", "cancel", "cleanup"];
  if (!known.includes(action)) {
    throw new HerdError(`unknown task action "${action}"; use ${known.join(", ")}`);
  }
  const loaded = loadPlan(resolvePlanPath(stringFlag(parsed.flags, "file")));
  const socket = stringFlag(parsed.flags, "socket");
  const mutation = action === "retry" || action === "cancel" || action === "cleanup";

  if (mutation) {
    const plan = requirePlan(loaded);
    const lookup = await lookupTasksDaemon(plan, socket);
    const id = parsed.positionals[1];
    if (!id || parsed.positionals.length > 2) {
      throw new HerdError(`task ${action} needs exactly one node id`);
    }
    const task = resolveTaskId(lookup, id);
    const socketPath = socket ?? daemonSocketPath();
    const attempt =
      action === "cleanup" ? numberFlag(parsed.flags, "attempt", task.attempt) : undefined;
    const result = await callDaemon<Record<string, unknown>>(
      socketPath,
      action === "retry"
        ? "task.retry"
        : action === "cancel"
          ? "task.cancel"
          : "task.cleanup",
      {
        taskId: task.taskId,
        ...(action === "retry"
          ? { reason: stringFlag(parsed.flags, "reason") ?? "retry requested from the CLI" }
          : {}),
        ...(attempt === undefined ? {} : { attempt }),
      },
    );
    if (parsed.flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (action === "cleanup") {
      console.log(
        `cleanup ${task.taskId} attempt ${String(result.attempt ?? attempt)}: ` +
          `${result.removed === true ? "removed" : "nothing to remove"}`,
      );
      return;
    }
    console.log(`${action} ${task.taskId}: ${String(result.state ?? "requested")}`);
    return;
  }

  if (loaded.validation.plan === null) {
    const tasks = await listTasks({ project: undefined });
    if (tasks.length === 0) {
      if (action === "next") {
        console.log(parsed.flags.json ? "[]" : "no ready nodes (0/0 succeeded)");
        return;
      }
      if (action === "list" || action === "status") {
        if (parsed.flags.json) {
          console.log(JSON.stringify({ project: null, file: loaded.path, nodes: [] }, null, 2));
          return;
        }
        const header =
          action === "list"
            ? ["ID", "STATE", "ATTEMPT", "ROLE", "GATE", "NEEDS", "WORKTREE", "TITLE"]
            : ["ID", "STATE", "ATTEMPT", "CHECKS", "LAST ERROR"];
        console.log(renderTable([header]));
        return;
      }
    }
  }
  const plan = requirePlan(loaded);
  const lookup = await lookupTasksRead(plan);

  const nodeSummary = lookup.plan.nodes.map((node) => {
    const task = lookup.byNode.get(node.id);
    return {
      id: node.id,
      title: node.title,
      role: node.role,
      gate: node.gate,
      worktree: node.worktree,
      needs: [...node.needs],
      state: taskState(task),
      attempt: task?.attempt ?? null,
      taskId: task?.taskId ?? null,
      checks: task?.evidence?.checks ?? [],
      failure: task?.failure ?? null,
      approval: task?.approval ?? null,
    };
  });

  if (action === "next") {
    if (parsed.positionals.length > 1) throw new HerdError("task next takes no arguments");
    const evaluation = evaluatePlanTasks(
      plan,
      new Map(lookup.tasks.map(task => [task.taskId, task])),
      new Map(plan.nodes.map(node => [node.id, nodeSpecHash(node)])),
    );
    const ready = nodeSummary.filter(node => evaluation.nodes.get(node.id)?.state === "ready");
    if (parsed.flags.json) {
      console.log(JSON.stringify(ready, null, 2));
      return;
    }
    if (ready.length === 0) {
      const done = nodeSummary.filter((node) => node.state === "succeeded").length;
      console.log(`no ready nodes (${done}/${nodeSummary.length} succeeded)`);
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

  if (action === "list" || action === "status") {
    if (parsed.positionals.length > 1) {
      throw new HerdError(`task ${action} takes no arguments`);
    }
    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          { project: plan.project, file: loaded.path, nodes: nodeSummary },
          null,
          2,
        ),
      );
      return;
    }
    const rows =
      action === "list"
        ? [
            ["ID", "STATE", "ATTEMPT", "ROLE", "GATE", "NEEDS", "WORKTREE", "TITLE"],
            ...nodeSummary.map((node) => [
              node.id,
              node.state,
              node.attempt === null ? "-" : String(node.attempt),
              node.role,
              node.gate,
              node.needs.join(",") || "-",
              node.worktree,
              node.title,
            ]),
          ]
        : [
            ["ID", "STATE", "ATTEMPT", "CHECKS", "LAST ERROR"],
            ...nodeSummary.map((node) => [
              node.id,
              node.state,
              node.attempt === null ? "-" : String(node.attempt),
              formatChecks(node.checks),
              node.failure?.message ?? "-",
            ]),
          ];
    console.log(renderTable(rows));
    return;
  }

  const id = parsed.positionals[1];
  if (!id || parsed.positionals.length > 2) {
    throw new HerdError(`task ${action} needs exactly one node id`);
  }
  const node = plan.nodes.find((candidate) => candidate.id === id);
  if (node === undefined) throw new HerdError(`unknown node "${id}"; run herdctl task list`);
  const task = lookup.byNode.get(node.id);
  const attempt = numberFlag(parsed.flags, "attempt", task?.attempt ?? 0);
  if (!Number.isSafeInteger(attempt) || attempt < 0) throw new HerdError("--attempt needs a non-negative integer");
  const evidenceDir = evidenceDirFor(dirname(storePath()), plan.project, node.id, attempt);
  if (action === "verify") {
    const taskId = `${plan.project}/${node.id}`;
    const audit = auditAttempt(taskId, attempt, evidenceDir);
    if (parsed.flags.json) console.log(JSON.stringify({ taskId, attempt, ...audit }, null, 2));
    else {
      console.log(`${taskId} attempt ${attempt}: evidence ${audit.ok ? "verified" : "unverified"}`);
      for (const issue of audit.issues) console.log(`  ${issue.code}: ${issue.message}`);
    }
    if (!audit.ok) process.exitCode = 2;
    return;
  }

  if (action === "logs") {
    const manifestPath = join(evidenceDir, "manifest.json");
    const manifestText = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
    const manifest =
      manifestText === null
        ? null
        : (JSON.parse(manifestText) as {
            checks?: VerificationCheck[];
            status?: string;
            failure?: { code: string; message: string } | null;
          });
    const checks = manifest?.checks ?? task?.evidence?.checks ?? [];
    const checkLogs = ((): string[] => {
      const dir = join(evidenceDir, "checks");
      return existsSync(dir) ? readdirSync(dir).sort() : [];
    })();
    if (parsed.flags.json) {
      console.log(
        JSON.stringify(
          {
            node: node.id,
            taskId: task?.taskId ?? null,
            state: taskState(task),
            attempt,
            evidenceDir,
            manifest,
            checkLogs,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(`node ${node.id}: ${taskState(task)}${manifest?.status ? ` (evidence: ${manifest.status})` : ""}`);
    console.log(`evidence: ${evidenceDir}`);
    for (const check of checks) {
      console.log(`  ${check.exitCode === 0 ? "ok  " : "FAIL"} ${check.name ?? check.command}`);
    }
    if (checkLogs.length) console.log(`logs: ${checkLogs.join(", ")}`);
    if (manifest?.failure) console.log(`failure: ${manifest.failure.code}: ${manifest.failure.message}`);
    return;
  }

  const dependents = dependentsOf(plan, node.id);
  if (parsed.flags.json) {
    console.log(
      JSON.stringify(
        {
          ...nodeToJson(node),
          taskId: task?.taskId ?? null,
          state: taskState(task),
          attempt: task?.attempt ?? null,
          checks: task?.evidence?.checks ?? [],
          failure: task?.failure ?? null,
          approval: task?.approval ?? null,
          evidenceDir,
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
    `role: ${node.role}  status: ${node.status}  state: ${taskState(task)}`,
  ];
  if (task !== null && task !== undefined && task.failure !== null) {
    lines.push(`failure: ${task.failure.code}: ${task.failure.message}`);
  }
  if (task !== null && task !== undefined && task.approval !== null) {
    lines.push(
      `approval: ${task.approval.action} by ${task.approval.actor.kind}:${task.approval.actor.id}` +
        ` (${task.approval.reason})`,
    );
  }
  lines.push(`worktree: ${node.worktree}  branch: ${node.branch ?? "-"}`);
  lines.push(
    `gate: ${node.gate}  on_fail: ${node.onFail}  parallel_group: ${node.parallelGroup ?? "-"}`,
  );
  lines.push(`needs: ${node.needs.join(", ") || "-"}`);
  lines.push(`dependents: ${dependents.join(", ") || "-"}`);
  lines.push(`write_scope: ${node.writeScope.join(", ") || "-"}`);
  lines.push(`read_scope: ${node.readScope.join(", ") || "-"}`);
  lines.push(`artifacts: ${node.artifacts.join(", ") || "-"}`);
  if (task !== undefined) {
    lines.push(`attempt: ${task.attempt}  checks: ${formatChecks(task.evidence?.checks ?? [])}`);
    lines.push(`evidence: ${evidenceDir}`);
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

function cmdGc(argv: string[]): void {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    "dry-run": { type: "bool" },
    store: { type: "value" },
    "worktree-days": { type: "value" },
    "log-days": { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(GC_HELP);
    return;
  }
  if (parsed.positionals.length > 0) throw new HerdError("gc takes no arguments");

  const path = resolve(stringFlag(parsed.flags, "store") ?? storePath());
  if (!existsSync(path)) {
    throw new HerdError(`no event store at ${path}; pass --store PATH`, 2);
  }
  const rawWorktrees = stringFlag(parsed.flags, "worktree-days");
  const rawLogs = stringFlag(parsed.flags, "log-days");
  const worktreeDays = rawWorktrees === undefined ? undefined : Number(rawWorktrees);
  const logDays = rawLogs === undefined ? undefined : Number(rawLogs);
  if (worktreeDays !== undefined && (!Number.isFinite(worktreeDays) || worktreeDays < 0)) {
    throw new HerdError("--worktree-days needs a non-negative number");
  }
  if (logDays !== undefined && (!Number.isFinite(logDays) || logDays < 0)) {
    throw new HerdError("--log-days needs a non-negative number");
  }

  const store = openStore(path);
  try {
    const report = collectGarbage({
      store,
      storePath: path,
      dryRun: parsed.flags["dry-run"] === true,
      ...(worktreeDays === undefined ? {} : { worktreeDays }),
      ...(logDays === undefined ? {} : { logDays }),
    });
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatGcReport(report));
  } finally {
    store.close();
  }
}

async function cmdDoctor(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, {
    json: { type: "bool" },
    invariants: { type: "bool" },
    socket: { type: "value" },
    store: { type: "value" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(DOCTOR_HELP);
    return;
  }
  if (parsed.positionals.length > 0) throw new HerdError("doctor takes no arguments");

  if (parsed.flags.invariants) {
    const path = resolve(stringFlag(parsed.flags, "store") ?? storePath());
    const settingsPath = preferencesPath();
    const report = inspectStore(path);
    report.invariants.push(settingsInvariant(settingsPath));
    report.ok = report.invariants.every((entry) => entry.ok);
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorInvariants(report));
    }
    if (!report.ok) {
      const failed = report.invariants.filter((entry) => !entry.ok).map((entry) => entry.name);
      throw new HerdError(
        `invariant check failed (${failed.join(", ")}); store ${path}; preferences ${settingsPath}`,
        2,
      );
    }
    return;
  }

  const socketPath = stringFlag(parsed.flags, "socket") ?? daemonSocketPath();
  const ping = await daemonPing(socketPath, 500);
  const status = ping === null ? null : await callDaemon<Record<string, unknown>>(socketPath, "daemon.status");
  const store = status === null ? null : (status.store as Record<string, unknown> | undefined) ?? null;
  const tasks = status === null ? null : (status.tasks as Record<string, unknown> | undefined) ?? null;
  const scheduler = status === null ? null : (status.scheduler as Record<string, unknown> | undefined) ?? null;
  const report = {
    bun: Bun.version,
    omp: commandVersion("omp"),
    socket: socketPath,
    daemon: ping === null ? null : { pid: ping.pid, version: ping.version, apiVersion: ping.apiVersion, startedAt: ping.startedAt },
    store: store === null ? null : { path: storePath(), schemaVersion: store.schemaVersion, events: store.events, tasks: store.tasks, bytes: store.bytes },
    tasks,
    scheduler,
  };

  if (parsed.flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`bun:  ${report.bun}`);
    console.log(`omp:  ${report.omp}`);
    if (report.daemon === null) {
      console.log(`daemon: not running (${socketPath}); start it with \`herdctl up\``);
    } else {
      console.log(
        `daemon: pid ${report.daemon.pid}, version ${report.daemon.version}, ` +
          `api ${report.daemon.apiVersion}, since ${report.daemon.startedAt}`,
      );
      console.log(`  socket ${socketPath}`);
      if (report.store !== null) {
        console.log(
          `  store ${report.store.path}: schema ${report.store.schemaVersion}, ` +
            `${report.store.events} event(s), ${report.store.tasks} task(s), ` +
            `${report.store.bytes} bytes`,
        );
      }
      if (report.scheduler !== null) {
        console.log(
          `  scheduler ${report.scheduler.running ? "running" : "stopped"}, ` +
            `${report.scheduler.active} active, executor ${report.scheduler.executor ?? "none"}`,
        );
      }
    }
  }
  if (ping === null) process.exitCode = 3;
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
  const dbPath = dbFlag ? resolve(dbFlag) : storePath();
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
    await callDaemon(socketPath, "daemon.shutdown");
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
    executor: { type: "value" },
    verifier: { type: "value" },
    "check-timeout": { type: "value" },
    "settle-minutes": { type: "value" },
    "auto-approve": { type: "bool" },
    "dry-run": { type: "bool" },
    socket: { type: "value" },
    json: { type: "bool" },
    help: { type: "bool", alias: "h" },
  });
  if (parsed.flags.help) {
    console.log(RUN_HELP);
    return;
  }
  if (parsed.positionals.length > 0) throw new HerdError("run takes no arguments");
  const socketPath = stringFlag(parsed.flags, "socket") ?? daemonSocketPath();
  if ((await daemonPing(socketPath, 300)) !== null) {
    throw new HerdError(
      `a daemon owns the scheduler at ${socketPath}; stop it with \`herdctl down\` or run through it`,
      3,
    );
  }
  const loaded = loadPlan(resolvePlanPath(stringFlag(parsed.flags, "file")));
  const plan = requirePlan(loaded);
  const maxParallel = numberFlag(parsed.flags, "max-parallel", 1);
  if (!Number.isInteger(maxParallel) || maxParallel < 1) {
    throw new HerdError("--max-parallel needs a positive integer");
  }
  const executor = managedExecutor(dirname(storePath()), parsed.flags);
  const settleFlag = stringFlag(parsed.flags, "settle-minutes");
  const settleMinutes = resolveSettleMinutes({
    ...(settleFlag === undefined ? {} : { flag: settleFlag }),
  });
  if (!parsed.flags.json) {
    console.log(`state root: ${dirname(storePath())}`);
    console.log(`settle budget: ${settleMinutes} minute(s)`);
  }
  const summary = await runPlan(plan, loaded.path, {
    dryRun: Boolean(parsed.flags["dry-run"]),
    maxParallel,
    settleMinutes,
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

  const path = resolve(stringFlag(parsed.flags, "store") ?? storePath());
  if (!existsSync(path)) {
    throw new HerdError(`no event store at ${path}; pass --store PATH`, 2);
  }
  const maxLogBytes = numberFlag(parsed.flags, "max-log-bytes", DEFAULT_MAX_LOG_BYTES);
  const logDirs = defaultLogDirs();

  const store = openStoreReadOnly(path);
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
    default:
      return "";
  }
}

/** Accept a node id or a full `project/node` task id for approvals. */
async function resolveApprovalTask(
  socketPath: string,
  id: string,
): Promise<{ taskId: string; attempt: number }> {
  try {
    return await callDaemon<{ taskId: string; attempt: number }>(socketPath, "task.get", { taskId: id });
  } catch (error) {
    if (error instanceof HerdError && id.includes("/")) throw error;
  }
  const tasks = await callDaemon<TaskView[]>(socketPath, "task.list", {});
  const matches = tasks.filter((task) => task.nodeId === id);
  if (matches.length === 1) {
    const match = matches[0]!;
    return { taskId: match.taskId, attempt: match.attempt };
  }
  if (matches.length > 1) {
    throw new HerdError(
      `"${id}" matches ${matches.length} tasks (${matches.map((task) => task.taskId).join(", ")}); use project/node`,
    );
  }
  throw new HerdError(`unknown task "${id}"; run herdctl status`);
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
      result = await callDaemon<ApprovalDecideResult>(socketPath, "approval.decide", {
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
      const task = await resolveApprovalTask(socketPath, taskId);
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
      const request = await callDaemon<ApprovalView>(socketPath, "approval.request", {
        taskId: task.taskId,
        attempt,
        action: stringFlag(parsed.flags, "action") ?? "complete",
        identity: stringFlag(parsed.flags, "identity") ?? "agent",
        scope,
        ttlSeconds,
        ...(reason === undefined ? {} : { reason }),
        actor,
      });
      result = await callDaemon<ApprovalDecideResult>(socketPath, "approval.decide", {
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
      const result = await callDaemon<IntegrationItemView>(
        socketPath,
        "integration.enqueue",
        {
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
        },
        LONG_DAEMON_CALL_TIMEOUT_MS,
      );
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    if (action === "list") {
      const target = stringFlag(parsed.flags, "target");
      const status = stringFlag(parsed.flags, "status");
      const result = await callDaemon<{ items: IntegrationItemView[] }>(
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
      const result = await callDaemon<IntegrationItemView>(socketPath, "integration.status", {
        itemId,
        ...commonProject,
      });
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    if (action === "prepare") {
      const result = await callDaemon<IntegrationItemView>(
        socketPath,
        "integration.prepare",
        { itemId, ...commonProject },
        LONG_DAEMON_CALL_TIMEOUT_MS,
      );
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    if (action === "approve") {
      const yes = parsed.flags.yes === true;
      const no = parsed.flags.no === true;
      if (yes === no) throw new HerdError("integrate approve needs exactly one of --yes or --no");
      const item = await callDaemon<IntegrationItemView>(socketPath, "integration.status", {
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
      const request = await callDaemon<ApprovalView>(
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
      const decided = await callDaemon<ApprovalDecideResult>(socketPath, "approval.decide", {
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
      const result = await callDaemon<IntegrationItemView>(
        socketPath,
        `integration.${action}`,
        params,
        LONG_DAEMON_CALL_TIMEOUT_MS,
      );
      console.log(parsed.flags.json ? JSON.stringify(result, null, 2) : integrationLine(result));
      return;
    }

    const candidate = stringFlag(parsed.flags, "candidate");
    const reason = stringFlag(parsed.flags, "reason");
    if (candidate === undefined || reason === undefined) {
      throw new HerdError("integrate resolve needs --candidate and --reason");
    }
    const result = await callDaemon<IntegrationItemView>(
      socketPath,
      "integration.resolve",
      {
        itemId,
        candidate,
        reason,
        ...(checks === undefined ? {} : { checks }),
        ...(attempt === undefined ? {} : { attempt }),
        ...commonProject,
      },
      LONG_DAEMON_CALL_TIMEOUT_MS,
    );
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

  const auditTypes =
    types === undefined
      ? undefined
      : types.map((type) => {
          if (!isAuditEventType(type)) {
            throw new HerdError(`params.types contains unknown audit type "${type}"`);
          }
          return type as AuditEventType;
        });
  const empty = {
    schema: "herd.audit" as const,
    count: 0,
    types: AUDIT_EVENT_TYPES,
    events: [] as { offset: number; event: TaskEvent }[],
  };
  const result = withReadStore(empty, (store) =>
    auditQueryView(store, {
      ...(task === undefined ? {} : { taskId: task }),
      ...(project === undefined ? {} : { project }),
      ...(auditTypes === undefined ? {} : { types: auditTypes }),
      ...(after === undefined ? {} : { afterOffset: after }),
      ...(through === undefined || through === 0 ? {} : { throughOffset: through }),
      limit,
    }),
  );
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
      await cmdStatus(rest);
      return;
    case "wait":
      await cmdWait(rest);
      return;
    case "ship":
      cmdShip(rest);
      return;
    case "pages":
      cmdPages(rest);
      return;
    case "prefs":
      cmdPrefs(rest);
      return;
    case "agents":
      cmdAgents(rest);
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
      await cmdDoctor(rest);
      return;
    case "stats":
      cmdStats(rest);
      return;
    case "gc":
      cmdGc(rest);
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
