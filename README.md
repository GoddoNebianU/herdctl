# herdctl

[English](README.md) | [简体中文](README.zh-CN.md)

![ci](https://github.com/GoddoNebianU/herdctl/actions/workflows/ci.yml/badge.svg)

Plan-driven orchestration for [omp](https://omp.sh) agents.

`herdctl` owns the durable orchestration plane and delegates the agent-side
plane to `omp`. It turns a JSON plan into supervised work: one daemon owns a
hash-chained SQLite event log, a scheduler leases nodes to attempts in isolated
git worktrees, an omp RPC transport runs each agent, and the node's own checks
plus sealed evidence and write-scope gate decide whether it finished. An
agent's RPC result is a claim, not a completion.

```text
$ herdctl status
PROJECT          NODE     STATE      ATTEMPT  UPDATED
herdctl          scope    succeeded  0        3m
herdctl          design   succeeded  0        2m
herdctl          build    running    0        12s
herdctl          verify   queued     0        12s
```

## Why

One orchestrating agent supervising several coding agents needs three things
that a terminal pane cannot give it: one source of truth, bounded context, and
completion it can trust. herdctl provides them:

- **One truth.** Every state change is an event in a hash-chained log. The task
  projection and every read command are derived from that log.
- **Bounded context.** `status` is one line per task; `task next` is the ready
  set; `task show` is one contract. No agent output is dumped into the
  orchestrator.
- **Verified completion.** Checks run in the attempt worktree under a timeout,
  evidence is sealed into a manifest anchored in the log, artifacts are
  content-addressed, and the gate decides: `auto`, `reviewer` or
  `human_approve`.
- **Recoverable execution.** Leases are fenced, attempts are recorded, and a
  restart requeues an orphan only when its attempt budget allows it.

## Split with omp

- **omp owns the agent-side plane:** the `omp --mode rpc` child, RPC completion
  from `prompt_result` and `session_settled`, approval-mode flags, sessions,
  skills and context.
- **herdctl owns the durable orchestration plane:** plan DAG validation,
  scheduler leases and attempt worktrees, sealed checks/evidence and the
  write-scope gate, single-use approval tokens for `human_approve` and
  merge/push actions, the hash-chained event log, merge queue, `gc`, `ship`,
  `pages` and `herd-run`.

Approval authorization is direct token validation bound to task, attempt,
action, scope and identity; only the token hash is stored.

## Install

Bun 1.2+ and git are required. `omp` is required only for the default executor.

```bash
git clone https://github.com/GoddoNebianU/herdctl.git
cd herdctl
bun install
bun link          # puts herdctl and herd-run on PATH
herdctl doctor
```

Or build a standalone binary:

```bash
bun run build
./dist/herdctl doctor
```

## Quick start

```bash
# Validate the plan before running anything
herdctl plan validate --file examples/two-node-plan.json
herdctl plan graph --file examples/two-node-plan.json --mermaid

# Execute it: worktrees, omp attempts, checks, evidence, gate
herdctl run --file examples/two-node-plan.json --max-parallel 2

# Watch and wait from another terminal
herdctl status
herdctl wait

# Reads query SQLite directly; the daemon owns approvals and the merge queue
herdctl up
herdctl status --project "herdctl two-node demo"
herdctl task show produce
herdctl down
```

`herdctl run` is self-contained: it starts an embedded host, registers the plan,
drains the scheduler and closes. `status`, `wait`, `task` reads, `audit` and
`stats` open the SQLite store directly in read-only mode, so they work with or
without a daemon, never open the daemon socket, and leave the store unchanged.
`herdctl up` runs the same host as a daemon so approvals and the merge queue do
not need the runner process. The scheduler has one owner: `run` refuses with
exit 3 while a daemon is live.

A long plan is launched through the shipped `herd-run` wrapper (`herd-run <name>
<plan.json> [minutes] [parallel]`): it owns the tmux session, the timestamped
log and the stall guard that stops a run whose plan project still has active
tasks while the run has no descendant process for the stall window. It
requires `tmux` and Bun; omit `minutes` (or pass `-`) to use the configured
settle limit. The wrapper never adds `--auto-approve`: set `HERD_AUTO_APPROVE=1`
explicitly to opt in. Do not launch a long plan with `herdctl run` in the
foreground.

### Resume a long run

Use one project name per plan. Run the same plan from the same repository
after an interruption or approval. The embedded runner only schedules and
recovers that project. A changed plan needs a new project name. A completed
node keeps its recorded result. Set `budget.stop_after` to at least 2 to allow
another attempt after a crash. The default allows one attempt in total.
For retryable execution failures also set `on_fail` to `retry`.

Each attempt has its own checkout. Declare files to pass on in the producer's
`artifacts` and list the producer in the consumer's `needs`. The agent and its
checks can both read `"$HERD_INPUTS/produce/demo/a.txt"` in the
[two-node example](examples/two-node-plan.json). Each consumer gets a separate
copy verified against the recorded SHA-256. Git changes stay in the producer's
worktree until integrated.

Once independent work finishes, failed prerequisites yield exit 2 and pending
approvals yield exit 3. Descendants remain eligible to resume. Inspect
`reasons` and `awaitingApproval` in the JSON run report. To audit a result
without running any commands from the plan, use
`herdctl task verify consume --file examples/two-node-plan.json`. It checks
the event chain, manifest anchor, check logs and input/output blobs. Use
`--attempt N` for an earlier zero-based attempt. Missing or unanchored
evidence exits 2. An intact record does not grant approval.

### Approvals

A node with `gate: human_approve` stops at `awaiting_approval`. A human decides
it with a single-use token bound to the task, attempt, action, scope and
identity:

```bash
herdctl up
herdctl wait                     # settles with one node awaiting approval
herdctl approve verify --yes --by "$USER"
```

The token is printed once; only its SHA-256 is written to the log. It expires
according to the requested TTL and can be used exactly once.

### Merge queue

The queue merges a candidate into a target branch, runs the post-merge checks in
a detached worktree, and moves the target ref only after green checks and an
approval bound to the item, target, candidate commit and action:

```bash
herdctl integrate enqueue --project demo --target main \
  --candidate refs/heads/feature --reason "ship feature"
herdctl integrate prepare i1                 # merge + checks, no ref update
herdctl integrate approve i1 --for merge --yes --by "$USER"
herdctl integrate apply i1 --token "<token>"
herdctl integrate push i1 --remote origin --token "<token>"
```

`integrate status` shows the conflict manifest for a conflicting candidate
(files, stages, hunks) and the scopes an approval would carry. `integrate
revert` moves the target back to the recorded pre-merge commit under a revert
token. When the target branch is checked out in a clean worktree, the queue
keeps that worktree in sync with the new tip; a dirty checked-out target is
blocked (`target_checked_out_dirty`) instead of overwritten. No command takes
a force flag.

## Plans

A plan is one JSON document: a project, defaults, and nodes.

```json
{
  "version": 1,
  "project": "demo",
  "defaults": { "role": "implement", "gate": "auto", "on_fail": "block" },
  "nodes": [
    {
      "id": "produce",
      "title": "Write demo/a.txt",
      "write_scope": ["demo/"],
      "artifacts": ["demo/a.txt"],
      "checks": [{ "name": "a-exists", "run": "test -f demo/a.txt" }]
    },
    {
      "id": "consume",
      "title": "Read demo/a.txt and write demo/b.txt",
      "needs": ["produce"],
      "read_scope": ["demo/"],
      "write_scope": ["demo/b.txt"],
      "checks": [{ "run": "test -f demo/b.txt" }]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Node id, unique in the plan; the task id is `<project>/<id>` |
| `needs` | Dependencies; a node is ready when all of them succeeded |
| `role` | `research`, `design`, `implement`, `review`, `verify`, `integrate` |
| `write_scope` / `read_scope` | Path scopes; overlapping write scopes in one worktree make the plan invalid |
| `worktree` / `branch` | Where the attempt runs; one writer per worktree |
| `artifacts` | Files verified after the attempt (hash and presence) |
| `checks` | Commands that decide completion; a node with none needs an approval |
| `budget` | `max_turns`, `max_minutes`, `max_tokens`, `stop_after`; defaults to the limits block when omitted |
| `gate` | `auto`, `reviewer` or `human_approve` |
| `parallel_group` | Admission hint for nodes that may run together |
| `on_fail` | `block`, `retry` or `skip` for dependents |

`plan validate` refuses cycles, unknown dependencies, duplicate ids, write
conflicts and invalid budgets. The default plan is
`${HERD_STATE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/herdctl/orchestration}/plans/default.json`;
`--file` and `HERD_PLAN` override it.

## Task states

```text
proposed → queued → leased → running → verifying → succeeded
                                   ↘ awaiting_approval → succeeded
              ↘ failed / canceled / blocked / skipped
```

- `leased` and `running` are fenced by an attempt epoch; a stale event from an
  old epoch or lease is rejected, never applied.
- `verifying` means omp settled the attempt through `prompt_result` and
  `session_settled`; checks, artifacts and the write-scope gate run next.
- `succeeded` is written only by verification or by an approved gate.
- `failed` carries a code and message; `task retry` reopens it at attempt + 1.
- `task cancel` stops a live attempt and marks it canceled.

## Commands

| Command | Purpose |
| --- | --- |
| `up`, `down` | Start or stop the daemon that owns the event log and RPC socket |
| `run` | Execute one plan end to end with the configured executor |
| `instructions` | Print effective preferences and limits; `--check` is the drift gate |
| `plan validate`, `plan graph` | Validate a plan; print levels or a Mermaid graph |
| `task next`, `list`, `status`, `show` | Readiness, contracts and projected state (read-only store) |
| `task logs` | Evidence directory, checks, failure text and files for one node |
| `task retry`, `task cancel` | Reopen a terminal task; stop a live attempt (daemon) |
| `task cleanup` | Remove a finished attempt worktree (daemon) |
| `status` | One compact line per task, straight from the event store (no daemon) |
| `wait` | Block until no task is unsettled (no daemon) |
| `approve` | Human decision; prints a single-use token (daemon) |
| `integrate` | Merge queue: enqueue, prepare, status, list, approve, apply, revert, push, resolve (daemon) |
| `audit` | Approval lifecycle events only, no write-scope enforcement (no daemon) |
| `stats` | Event counts, append rate, database and log sizes, retention, drift (no daemon) |
| `gc` | Remove expired terminal worktrees and evidence; prune git worktree metadata |
| `doctor` | Host, daemon and store check; `--invariants` fails closed |
| `ship` | Add LICENSE/README/.gitignore, commit, publish to GitHub |
| `pages` | Add and deploy the GitHub Pages workflow |
| `prefs` | Show or edit persisted preferences |

Every command takes `--help`.

`run` prints the effective state root and settle budget before dispatching.
The settle budget resolves in order: `--settle-minutes`, then
`HERD_SETTLE_MINUTES`, then the `orchestration.run.settleMinutes` preference,
then the built-in default. Read the effective value from the `limits` block of
`herdctl instructions --json`; never copy a limit into a plan or a brief.

### Executors

| `--executor` | Behavior |
| --- | --- |
| `omp` (default) | Start `omp --mode rpc`, send the node brief, enforce budgets, wait for `prompt_result`/`session_settled` |
| `scripted` | Deterministic no-agent executor for tests and dry runs |
| `none` | Refuse with exit 3; report only |

`--auto-approve` (or `HERD_AUTO_APPROVE=1`) forwards omp's auto-approve flag;
omp's own approval settings apply otherwise. Sessions, skills and context stay
owned by omp. The default fails closed: an unhandled permission request fails
the attempt.

### Verifiers

A `gate: reviewer` node fails closed unless a verifier is configured:
`--verifier agent:reviewer` or `--verifier human:alice` (or `HERD_VERIFIER`),
and the verifier must differ from the attempt's producer.

### Isolation and threat model

`herdctl` bounds durable work with git worktrees, plan write scopes, sealed
evidence and the write-scope gate. It does **not** provide OS isolation:
checks get an allowlisted environment but keep `HOME`/`PATH` and run as the
daemon user with normal filesystem access. Treat plans, agents and checks as
trusted local code; use a separate user or OS-level isolation if you need a
hard boundary. Scope verification snapshots the worktree before and after
checks, so files written by checks count toward the write scope too.

## Configuration

| Variable | Meaning |
| --- | --- |
| `HERD_STATE_DIR` | State root; default `${XDG_DATA_HOME:-$HOME/.local/share}/herdctl/orchestration` |
| `HERD_DB` | Event store path; default `<state root>/events.db` |
| `HERD_SOCKET` | Daemon socket; default `$XDG_RUNTIME_DIR/herdctl/<state-hash>.sock` |
| `HERD_PLAN` | Default plan path |
| `HERD_MAX_AGENTS` / `HERD_MAX_AGENTS_PER_PROJECT` | Lease caps |
| `HERD_MAX_QUEUE` | Waiting-task cap; past it, submissions are refused |
| `HERD_OMP_BIN`, `HERD_MODEL` | omp binary and model for the default executor |
| `HERD_VERIFIER` | Default reviewer identity (`kind:id`) |
| `HERD_CHECK_TIMEOUT_MS` | Per-check timeout in milliseconds (positive integer) |
| `HERD_SETTLE_MINUTES` | `run` settle budget in minutes; wins over the preference, loses to `--settle-minutes` |
| `HERD_SCRIPTED_DELAY_MS` | Delay for the scripted executor |
| `HERD_EXECUTOR` | Default `--executor` value |

Checks also receive `HERD_WORKTREE`, `HERD_TASK_ID`, `HERD_ATTEMPT`,
`HERD_CHECK` and `HERD_CHECK_INDEX`.

## State layout

```text
<state root>/
  events.db[-wal|-shm]     SQLite event log, projection and scheduler tables
  evidence/<project>/<node>/<attempt>/
                           BRIEF.md, manifest.json, checks/*.stdout.log
  artifacts/               content-addressed artifact blobs
  runs/<project>/<node>/<attempt>/wt   attempt worktrees
  plans/default.json       default plan
```

The socket directory is `0700` and the socket file `0600`; same-UID access is
the boundary. The event log is authoritative: `doctor --invariants` verifies the
schema, SQLite integrity, the hash chain, head and per-task sequence agreement,
the replay projection, idempotency keys and orphaned references.

Retention: events are kept forever and artifacts while referenced.
`herdctl gc [--dry-run]` removes terminal worktrees and evidence past the
configured retention windows (skipping dirty worktrees); override the windows
with `--worktree-days` and `--log-days`. Attempt branches are retained as
merge-queue candidates. `task cleanup <node>` removes one finished attempt
worktree explicitly.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | success |
| 1 | usage, validation or runtime error |
| 2 | a node failed, or `wait` timed out |
| 3 | blocked, awaiting approval, refused admission, or a daemon-backed command found no daemon |

## Publish a project

`ship` is the fixed publication workflow, so an orchestrator never hand-writes
license, README, or git chores in a prompt:

```bash
herdctl ship ../my-project --repo my-project --description "One line" --dry-run
herdctl ship ../my-project --repo my-project --description "One line"
```

It adds only missing files: an MIT `LICENSE` (2026, owner), a minimal README
scaffold, and a `.gitignore` for `node_modules`, `dist`, `.DS_Store`,
`.antislop-pixel`, and `.herd`. Existing files are never overwritten. It then
initializes git with `main` when needed, stages and commits changes, and creates
or pushes `OWNER/NAME` on GitHub.

- `--no-push` stops after the local commit; `gh` is not contacted.
- `--dry-run` prints the plan and makes no filesystem, git, or network changes.
- `--json` returns `{dir, repo, license, readme, gitignore, gitInit, commit,
  pushed, url}`.
- `--force` replaces a conflicting `origin` and uses `--force-with-lease` when
  pushing.
- Without `--dry-run` or `--no-push`, `gh` must be installed and authenticated.

## Deploy to GitHub Pages

`pages` writes `.github/workflows/pages.yml` for a Bun + Vite project, commits
and pushes it, and enables Pages with `build_type=workflow` through `gh api`:

```bash
herdctl pages ../my-project --repo my-project --dry-run
herdctl pages ../my-project --repo my-project
```

The workflow runs checkout, setup-bun, `bun install --frozen-lockfile`,
`bun run build`, `touch dist/.nojekyll`, `configure-pages`,
`upload-pages-artifact` with `path: dist`, and `deploy-pages`. It triggers on
pushes to `main` and `workflow_dispatch`, with `contents: read`, `pages: write`,
`id-token: write`, and a `pages` concurrency group.

- An existing workflow is left untouched unless `--force`; the result reports
  `exists` or `skipped`.
- `--dry-run` makes no filesystem, git, or network changes.
- `--no-push` commits locally and skips both the push and the Pages API.
- `pages` warns when `vite.config.*` has no relative `base`; project pages need
  `base: './'`. It never edits the Vite config or any game code.
- The directory must be a git repository with an `origin` remote.

## Preferences

`prefs` is the durable policy store at
`${XDG_CONFIG_HOME:-$HOME/.config}/herdctl/preferences.json`:

```bash
herdctl prefs list
herdctl prefs get games.pages.base
herdctl prefs set games.readme.translations '["zh-CN","ja"]'
herdctl prefs unset games.deploy
herdctl prefs edit
```

Defaults are merged under the user file, and `list` reports each value's source
(`default` or `file`) plus the path. The file is created from the built-in
defaults on first use. Keys:

```text
orchestration.run.settleMinutes
orchestration.plan.maxTurns
orchestration.plan.maxMinutes
orchestration.roots
change.policy
games.ui.defaultLanguage
games.ui.languageToggle
games.readme.defaultLanguage
games.readme.translations
games.readme.chineseFile
games.deploy
games.pages.base
```

Read values from `prefs list`, never from a copied example. The change policy
is authoritative only in the preference: run `herdctl prefs get change.policy`
and never restate or paraphrase it here.

The default plan budget resolves from `orchestration.plan.maxTurns` and
`orchestration.plan.maxMinutes`, then the built-in defaults; a plan or node
`budget` overrides it. Read the effective values from the `limits` block.

`set` parses JSON scalars, arrays, booleans, and objects; bare text is stored as
a string. `unset` removes the user override and reveals the default again.
Writes are atomic, parent directories are created, and unknown keys are
preserved. `--json` returns machine-readable results, and `--path PATH` (or
`HERDCTL_PREFERENCES_PATH`) overrides the file for tests or alternate profiles.
`prefs edit` opens `$EDITOR`/`$VISUAL`, or prints the path when neither is set.

## Bootstrap a fresh session

The shipped skill is the single workflow prose. `herdctl instructions` reports
the merged preferences and the effective `limits` block (settle budget, plan
budget, supervisor rule, worktree template and check timeout):

```bash
herdctl instructions
herdctl instructions --json
herdctl instructions --check
```

It is read-only, makes no model calls, and never creates the preferences file.
That `limits` block is the machine truth for execution limits; a plan or a
brief never restates it.

`--check` is the drift gate: it compares `AGENTS.md` and the shipped
`skill/herdctl/SKILL.md` with those limits and exits 1 with one line per
finding: a restated change policy instead of `herdctl prefs get change.policy`,
a settle or budget number that contradicts the limits, or a referenced
preference key that does not exist. Run it before sizing or launching a plan;
red means fix the document, not the gate. `--agents PATH` and `--skill PATH`
override the files; a missing or empty file has no findings.
`doctor --invariants` also fails when the settle preference is not a positive
finite number.

## Orchestration policy

The shipped skill is the workflow contract; [ORCHESTRATION.md](ORCHESTRATION.md)
is its short, adaptable policy version. herdctl owns the durable orchestration
plane and leaves agent execution, sessions, skills and context to omp. The
change policy is a preference, not prose: run `herdctl prefs get change.policy`
and follow it; never restate or paraphrase it here.

Execution limits come from the `limits` block of `herdctl instructions --json`.
Before sizing or launching a plan, `herdctl instructions --check` must be green
against the session contract and the shipped skill; red means fix the document.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the internals.

## Skill

The herdctl skill describes plan execution and recovery. omp discovers user skills in `~/.omp/agent/skills`.

```bash
mkdir -p ~/.omp/agent/skills
ln -sfn "$PWD/skill/herdctl" ~/.omp/agent/skills/herdctl
omp render-system | grep herdctl
```

### Optional global instructions

After linking the skill, you can add the [portable template](examples/AGENTS.md)
to `~/.omp/agent/AGENTS.md`. It explains when to use native omp and when to
load herdctl. It includes no personal communication or automatic push rules.

```bash
herdctl agents install --dry-run
herdctl agents install
herdctl agents update
```

If the file already contains instructions, preview with `herdctl agents install
--append --dry-run`, then use `herdctl agents install --append` to keep them
and add a managed section. Keep personal edits outside its markers. After
upgrading herdctl, `update` replaces only an unmodified managed section.
Both commands accept `--path FILE` and `--dry-run`. For a symlink, specify
the target file explicitly. The template is bundled in the standalone binary.

## Development

```bash
bun install
bun test
bunx tsc --noEmit
bun run build
```

`bun test` covers the event store, the scheduler and its recovery paths, the
transport and budget enforcement, verification and evidence, approvals, the
merge queue, the daemon and its RPC surface, the CLI, and a two-node dogfood
run through the scripted executor. CI runs typecheck, tests, and the compiled
build on every push.

## License

MIT. See [LICENSE](LICENSE).
