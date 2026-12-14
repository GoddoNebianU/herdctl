# herdctl

[English](README.md) | [简体中文](README.zh-CN.md)

![ci](https://github.com/GoddoNebianU/herdctl/actions/workflows/ci.yml/badge.svg)

Token-frugal orchestration for [omp](https://omp.sh) agents running in tmux.

`herdctl` lets one agent supervise several long-running omp sessions without
dumping entire terminal panes into its context. It reads the pane title for
busy/idle state and only a few footer lines for model, context, and cost. One
`status` call is a single line per agent; `digest` adds the last activity and
workspace state only when you ask for it.

```text
$ herdctl status
AGENT     STATE  TIME  CTX    COST   DIR                TASK
hcr       busy   14m   8.0%   $0.05  hill-climb-racing  🏎️ CLIMB: Build playable Hill Climb Racing
bunny     busy   14m   9.8%   $0.07  bunny-shooter      🐰 BUNNY: Build bunny shooter game
planewar  busy   14m   6.7%   $0.04  plane-war          ✈️ PLANE: Build plane war shmup
pvz       idle   15m   12.8%  $0.08  plants-vs-zombies  🧟 PVZ: Build Plants vs. Zombies
```

No daemon, no API calls, no session database. It is a thin, auditable layer
over `tmux list-panes`, `tmux capture-pane` with a small line budget, and
`tmux send-keys`.

## Why

When you run four or more coding agents in parallel, the expensive part is not
starting them. It is checking on them. A raw `tmux capture-pane` can be
hundreds of lines of TUI chrome and stale output. Doing that for every agent,
every few minutes, burns context and hides the one signal you need: is it still
working, did it stop, and what was the last thing it did?

`herdctl` turns that into a few hundred bytes per agent:

- `status --porcelain` for a polling loop.
- `digest` when an agent goes idle.
- `tail --grep` only when something looks wrong.
- `send --wait` to steer and block for exactly one turn.
- `watch` to emit state transitions, not screens.

## How it works

omp paints a small status title on its tmux pane:

| Pane title | Meaning |
| --- | --- |
| `π > 🐰 BUNNY: ...` | idle, waiting for input |
| `π ⠇ 🐰 BUNNY: ...` | busy, working |

The footer carries the rest:

```text
⠙ 2s · ◒ DeepSeek V4.1 Flash 1017 · 🗑 omp-probe · ◫ 1.4%/1M ⟲ · $0.00
```

`herdctl` recognizes any Braille spinner frame as busy, treats `π >` as idle,
and parses the footer for elapsed time, context percentage, model, and cost.
If omp changes its chrome, the state degrades to `unknown`; nothing else is
guessed.

## Install

Bun 1.2+ and tmux are required. omp is optional for the CLI itself, but the
status parser targets its TUI.

```bash
git clone https://github.com/GoddoNebianU/herdctl.git
cd herdctl
bun install
bun link          # puts herdctl on PATH
herdctl doctor
```

Or build a standalone binary:

```bash
bun run build
./dist/herdctl doctor
```

## Quick start

```bash
# What is running?
herdctl status
herdctl status --porcelain          # pipe-friendly, no header
herdctl status games                # all windows in the "games" session

# What did the idle agent just do?
herdctl digest hcr --lines 2

# Inspect only failures
herdctl tail hcr -n 60 --grep 'error|failed|ENOENT'

# Send a correction and wait for the turn to finish
herdctl send hcr "Build fails on the wheel constraint. Fix it and run bun run build." --wait

# Block until all four are idle (or 10 minutes)
herdctl wait hcr bunny planewar pvz --timeout 600

# Cheap monitor: prints only transitions
herdctl watch --interval 5 --jsonl /tmp/herd.jsonl

# Event-driven: install the tmux idle-title hook once, then consume it
herdctl hook install
herdctl notify hcr bunny planewar pvz --hook --to "$TMUX_PANE" --debounce 8

# Fallback polling (no hook)
herdctl notify hcr bunny planewar pvz --to "$TMUX_PANE" --debounce 8

# Or run any hook; the message arrives on stdin and in HERDCTL_MESSAGE
herdctl notify hcr bunny --exec 'notify-send herdctl "$HERDCTL_MESSAGE"'

# Publish a finished project (dry-run first)
herdctl ship ../my-project --repo my-project --description "One line" --dry-run
herdctl ship ../my-project --repo my-project --description "One line"

# Read-only cost, hook, notify, and shipping snapshot
herdctl reflect

# Add a GitHub Pages deployment (dry-run first)
herdctl pages ../my-project --repo my-project --dry-run
herdctl pages ../my-project --repo my-project

# Durable preferences and a fresh-orchestrator bootstrap
herdctl prefs list
herdctl instructions
```

### Spawning

```bash
herdctl spawn hcr \
  --dir ../hill-climb-racing \
  --brief BRIEF.md \
  --group games

herdctl spawn pvz \
  --dir ../plants-vs-zombies \
  --brief BRIEF.md \
  --group games \
  --model deepseek-chat
```

`--brief` sends a compact prompt telling omp to read and execute the file, so
the brief stays on disk instead of in the parent agent's context. `--group`
adds a window to an existing tmux session (or creates it). Without `--group`,
a new session named after the agent is created.

### One-shot workers and reaping

Interactive sessions are the default and never close themselves. Delegated
one-shot work should use `--ephemeral`:

```bash
herdctl spawn worker --dir ../project --brief BRIEF.md \
  --hook "$PWD/hooks/herdctl-idle.ts" --ephemeral
```

Ephemeral spawn injects `HERD_AUTO_EXIT=1` and `HERD_AGENT_NAME` and writes a
marker under `${HERD_STATE_DIR:-...}/sessions/<name>.json`. When the idle hook
sees a terminal `agent_end`, it removes the marker and exits omp after 100 ms.
The session runs a single command, so tmux removes it; no idle pane is left
behind. `--ephemeral` cannot be combined with `--group`.

For sessions that already exist or were started interactively:

```bash
herdctl reap --dry-run                 # what would close?
herdctl reap --idle-minutes 30         # close sessions idle for 30m+
herdctl reap --keep hcr,pvz            # never touch these
herdctl reap --json
```

`reap` only closes single-window sessions whose omp pane is idle for the given
threshold. It never closes the current session, skips `--keep` names and
multi-window sessions (which would take unrelated agents with them), and keeps
going when one `kill-session` fails. Orchestrators must use
`spawn --ephemeral` (or `herdctl task run`, which defaults to it) instead of
relying on someone remembering to run `reap`.

## Commands

| Command | Purpose |
| --- | --- |
| `status`, `ls` | One compact line per agent. `--json`, `--porcelain`, `--wide`. |
| `digest` | Status, workspace file counts, newest file, last N lines, errors/prompts. |
| `tail` | Clean recent output. `--raw`, `--grep`, `--footer`, `-n`. |
| `send` | Paste text and press Enter, with busy/approval guards. `--force`, `--file`, `--wait`. |
| `wait` | Block until every selected agent is idle, busy, or matches a regex. |
| `watch` | Print state transitions only; optional JSONL log. |
| `notify` | Batch idle transitions and inject a compact notice into an idle target pane, or run a hook. |
| `hook` | Install/status/uninstall the tmux `pane-title-changed` idle hook. |
| `spawn` | Start omp detached in a new tmux session or window. `--hook` loads an omp hook; `--ephemeral` closes itself after the final turn. |
| `reap` | Close idle single-window omp sessions. `--dry-run`, `--idle-minutes`, `--keep`, `--json`; never closes the current session. |
| `ship` | Publish a project: missing LICENSE/README/.gitignore, git init/commit, GitHub create/push. |
| `pages` | Add/commit/push `.github/workflows/pages.yml` and enable Pages with `build_type=workflow`. |
| `reflect` | Read-only cost, hook/spool, notify, and shipping report with evidence-based suggestions. |
| `prefs` | List/get/set/unset/edit persisted preferences with atomic writes. |
| `instructions` | Read-only fresh-session bootstrap: principles, preferences, key commands. |
| `plan` | Validate a task plan or print its dependency graph. |
| `task` | Plan readiness plus `run`, `verify`, `report`, `mark`, `logs`, `status`. |
| `up`, `down` | Start/stop the v2 daemon (Unix-socket JSON-RPC). |
| `run` | Managed plan execution: v2 embedded host by default, v1 with `--engine v1`/`HERD_ENGINE=v1`. |
| `doctor` | Check tmux/omp/bun, count live agents and idle sessions, and point at `reap`. `--invariants` fail-closed checks the event store. `--dual-run` diffs a v1 state against v2 in a temporary store. |
| `db` | `import` a v1 state file into the event store or `export` it back for rollback. |
| `stats` | Event counts by type/project/task, append rate, database/WAL/log sizes, retention policy and projection drift. `--apply-caps` bounds external logs; events are never deleted. |
| `approve` | Human approval with a single-use token bound to task, attempt, action, scope and identity. Prints the token once; only its digest is logged. |
| `audit` | Security events from the v2 store: capability grants/denials, approvals, guard blocks, scope violations, sandbox assessments and secret access. |

### Managed execution (v2 default)

`herdctl run` and `herdctl task run` now default to v2: an embedded host with a
SQLite event log, a scheduler with fenced leases and attempt worktrees, the omp
RPC transport, checks with sealed evidence, content-addressed artifacts and the
gate. `HERD_ENGINE=v1` (or `--engine v1`) is the one-release legacy fallback.

```bash
herdctl run --file plan.json --max-parallel 2
herdctl doctor --dual-run --file plan.json --state state/plan.json
herdctl db export --project demo --out state/demo.json   # rollback
```

Read commands (`task next/list/show/status/logs`) keep the v1 default unless
`HERD_ENGINE=v2` is set; then they read projections from `herdctl up`.
`task verify/report/mark` remain v1 writes and refuse under v2 (use the
`task.verify` RPC or `herdctl approve`). Legacy tmux commands
(`spawn/status/wait/notify/reap`) are unchanged adapters. State lives under
`<state root>/events.db`, `evidence/`, `artifacts/` and `runs/`. A kill is
recovered on restart without duplicating a terminal task. See
`docs/ORCHESTRATION-V2-CUTOVER.md`, `docs/ORCHESTRATION-V2-DAEMON.md` and
`docs/ORCHESTRATION-V2-SCHEDULER.md`.

### Task plans

`plan` validates a JSON task graph and `task` reports readiness. Since P1 the
same graph can also be executed:

```bash
herdctl plan validate --file examples/plan.json
herdctl task next --file examples/plan.json
herdctl task run --file examples/plan.json --dry-run   # print the next actions
herdctl task run --file examples/plan.json             # worktree, spawn, checks, state
herdctl task status --file examples/plan.json

# Two nodes, checks in seconds: produce writes demo/a.txt, consume needs it
herdctl task run --file examples/two-node-plan.json --dry-run
```

Under the default v2 engine, `task run` registers the plan, creates an attempt
worktree per node, starts `omp --mode rpc`, sends the node brief, waits for the
transport to settle, then runs the node's `checks`, seals evidence for the
declared `artifacts`, enforces the write scope and applies the gate. Only a
green auto gate or an explicit approval marks the node `done`.
`--max-parallel N` sets the lease cap; `--max-queue N` refuses past the queue
cap instead of growing without bound. Invalid widths are refused, never
clamped. `--executor scripted` and `--executor none` are diagnostic/test seams.

Under `HERD_ENGINE=v1` the legacy runner is unchanged: it creates or reuses each
node's worktree, spawns omp in a stable tmux session
(`hctl-<project>-<node>`), waits for idle, runs checks/artifacts, and marks
`done`. `task verify <id>`, `task mark <id> <status>` (needs `--force` past red
checks) and `task report` are v1 writes. v1 state, locks and evidence live under
`state/`, `locks/`, `runs/`; v2 uses `events.db`, `evidence/`, `artifacts/` and
`runs/`. Exit codes: 0 success, 1 usage/validation, 2 node failed, 3 blocked,
lock or unsettled. `--reset-state` discards v1 state after a plan change.

Legacy runner nodes are ephemeral (`HERD_AUTO_EXIT=1` plus a session marker
under `state-root/sessions/`); the runner kills each node session after
`done`, `failed`, `blocked`, or a `max_minutes` timeout. `reap` remains the
fallback for sessions started by hand or by older versions.

### Selectors

An agent can be addressed by any of:

- tmux session name: `hcr`
- `session:window`: `games:2`
- pane id: `%12`
- window name
- directory basename: `hill-climb-racing`
- substring of the task title

With no selector, `herdctl` lists all omp panes and deduplicates linked windows
(the same pane shown in a group session and a standalone session counts once).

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

`pages` is the fixed deployment workflow. It writes
`.github/workflows/pages.yml` for a Bun + Vite project, commits and pushes it,
and enables Pages with `build_type=workflow` through `gh api`:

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
(`default` or `file`) plus the path. The file is created with these defaults on
first use:

```text
games.ui.defaultLanguage = "en"
games.ui.languageToggle = true
games.readme.defaultLanguage = "en"
games.readme.translations = ["zh-CN"]
games.readme.chineseFile = "README.zh-CN.md"
games.deploy = "github-pages"
games.pages.base = "relative"
```

`set` parses JSON scalars, arrays, booleans, and objects; bare text is stored as
a string. `unset` removes the user override and reveals the default again.
Writes are atomic, parent directories are created, and unknown keys are
preserved. `--json` returns machine-readable results, and `--path PATH` (or
`HERDCTL_PREFERENCES_PATH`) overrides the file for tests or alternate profiles.
`prefs edit` opens `$EDITOR`/`$VISUAL`, or prints the path when neither is set.

## Bootstrap a fresh session

A new orchestrator can run one command instead of loading the skill first:

```bash
herdctl instructions
herdctl instructions --json
```

It prints a compact delegation/evolution principle list, the current merged
preferences, and the key commands (`status`, `digest`, `send`, `wait`,
`notify --hook`, `ship`, `pages`, `reflect`, `prefs`). It is read-only, makes no
model calls, and never creates the preferences file.

## Reflect and evolve

`herdctl reflect` is a read-only operational snapshot. It never calls a model
and never mutates anything:

```bash
herdctl reflect
herdctl reflect hcr --json
```

It reports per-agent cost, context, and elapsed time; duplicate linked panes or
agents sharing a directory; title-hook and spool health; recent notify events
from `/tmp/herd-game-idle.jsonl`; and shipping readiness per agent directory
(missing LICENSE/README, not a git repo, no origin). Suggestions appear only
when the evidence exists, for example a missing hook or an idle agent still
holding 20% context.

Use it to drive the evolution loop in
[ORCHESTRATION.md](ORCHESTRATION.md): observe, reflect on cost and
effectiveness, propose one improvement, get user approval, delegate the edit,
and verify.

## Orchestration policy

The orchestrator routes, plans, monitors, and verifies. Implementation runs in a
named tmux-backed omp session with the idle hook loaded; in-process `task`
subagents are only for read-only scouting, review, or tiny synchronous checks.
Fixed repetitive workflows stay in the CLI (`prefs`, `ship`, `pages`, `reflect`,
`instructions`). The orchestrator never self-edits source or policy.

The user guides in natural language; report outcomes (what changed, what works,
risks, choices, next step), not implementation detail. Preferences and bootstrap
details are internal plumbing, exposed only when asked. If a plan is risky or
contradicts evidence, challenge it plainly and propose an alternative; if the
user still chooses, execute without relitigating. Treat all of this as defaults
to measure and revise, not rigid law.

See [ORCHESTRATION.md](ORCHESTRATION.md) for the short, adaptable version.

## Idle notifications

`notify` turns idle transitions into a message without polling the parent itself:

```bash
# One-time per tmux server
herdctl hook install

herdctl notify hcr bunny planewar pvz --hook --to "$TMUX_PANE" --debounce 8 \
  --jsonl /tmp/herd.jsonl
```

- `--to` must resolve to one omp pane. When a child goes idle, `notify` batches
  idle events for `--debounce` seconds, then waits for the target to be idle
  before typing. It never injects into a busy turn.
- `--hook` consumes the tmux `pane-title-changed` spool. The hook appends a
  pane id only when an omp title becomes idle (`π >`), so busy spinner frames
  do not spawn processes. It works for agents that were already running; no omp
  restart or extension reload is needed.
- Without `--hook`, `notify` falls back to polling child pane titles every
  `--interval` seconds.
- `--initial` also reports children that are already idle when the watcher
  starts.
- `--once` exits after the first notification, useful in scripts.
- `--dry-run` prints the message and does not send.
- `--exec CMD` runs a shell hook instead of typing into tmux. The message is on
  stdin and in `HERDCTL_MESSAGE`; agent names are in `HERDCTL_AGENTS`.

### tmux title hook

```bash
herdctl hook install       # backs up a previous pane-title-changed hook
herdctl hook status
herdctl hook uninstall     # restores the previous hook, if any
```

The generated hook is:

```text
if-shell -F "#{m:*π >*,#{pane_title}}" "run-shell -b \"sh .../on-idle-title.sh #{hook_pane}\""
```

`if-shell` filters every spinner frame cheaply; only the idle title spawns the
script. The event spool defaults to `~/.cache/herdctl/idle.panes`; use
`--spool PATH` consistently on `hook install` and `notify`.

### omp agent_end hook (for new sessions)

For sessions started with `--hook`, or copied to
`~/.omp/agent/hooks/post/`, this repository also ships an omp hook:

```bash
herdctl spawn hcr --dir ../hill-climb-racing --brief BRIEF.md \
  --hook "$PWD/hooks/herdctl-idle.ts"
```

It emits only on a terminal `agent_end` (`willContinue` and
`awaitingAsyncWork` are ignored) and appends `TMUX_PANE` to the same spool. This
is the option for headless or non-tmux title setups. The tmux title hook is
preferred for agents already running.

Example desktop hook:

```bash
herdctl notify hcr bunny --exec 'notify-send "herdctl" "$HERDCTL_MESSAGE"'
```

Notifications are intentionally small: one header, one line per agent, and the
last activity line. Run `herdctl digest <name>` after the wake-up for detail.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | success |
| 1 | usage or runtime error |
| 2 | `wait` timed out |
| 3 | refused to send because the agent is busy or waiting for approval |

## JSON and scripting

`status --json` returns the full agent array:

```json
[
  {
    "name": "hcr",
    "state": "busy",
    "target": "%12",
    "dir": "/home/me/Code/hill-climb-racing",
    "task": "🏎️ CLIMB: Build playable Hill Climb Racing",
    "elapsed": "14m",
    "contextPct": 8.0,
    "contextWindow": "1M",
    "costUsd": 0.05,
    "model": "DeepSeek V4.1 Flash 1017",
    "lastLine": "⎋ Running bun run build"
  }
]
```

For polling loops, prefer `--porcelain`:

```bash
herdctl status --porcelain | while IFS='|' read -r name state time ctx cost dir task; do
  [ "$state" = idle ] && echo "$name finished: $task"
done
```

`watch --jsonl FILE` appends one JSON object per transition. That is the
cheapest way to keep a long-running audit trail without a daemon.

## Skill

The repository ships an omp skill that teaches an orchestrator when to use
each command. omp 19.x discovers user skills in `~/.omp/agent/skills`:

```bash
mkdir -p ~/.omp/agent/skills
ln -sfn "$PWD/skill/herdctl" ~/.omp/agent/skills/herdctl
omp render-system | grep herdctl
```

The skill emphasizes `status --porcelain` for polling, `digest` on transitions,
`tail --grep` for failures, `send --wait` for one-turn steering, `prefs` for
durable settings, `pages` for deployment, and `instructions` when a fresh
session did not load the skill.

## Design notes

- **One signal per call.** `status` reads the title plus the last 18 lines and
  returns one line per agent. `digest` is opt-in.
- **No direct process control.** It never sends signals. `send` types into the
  omp composer, exactly like a human at the keyboard. `tmux` remains the
  supervisor.
- **Approval guard.** `send` refuses when a pane shows an Allow/Deny menu or a
  y/n prompt, so an orchestrator does not type a prompt into a confirmation
  dialog. `--force` overrides it.
- **Linked panes.** tmux group sessions show the same pane twice. `status`
  deduplicates by pid and prefers the standalone session.
- **Event sources.** The tmux title hook is a guard on `pane-title-changed`:
  `if-shell` matches `π >` and only then spawns the spool writer. The omp
  `agent_end` hook is the event-native alternative when the session starts with
  `--hook`. Both feed the same consumer.
- **TUI drift.** The parser is deliberately small. If the footer shape changes,
  unknown fields become `undefined`; `doctor` still works.
- **Fixed workflows in code.** `ship` owns the repetitive repository chores, so
  the orchestrator does not spend context rewriting licenses or git commands.
- **Read-only reflection.** `reflect` reads cost, hook, notify, and shipping
  state without model calls or mutations; suggestions require observed evidence.
- **Durable preferences.** `prefs` merges a user file over defaults, reports the
  source, preserves unknown keys, and writes atomically.
- **Fixed deployment workflow.** `pages` owns the Pages YAML, commit/push, and
  `build_type=workflow` API call; it never edits game code.
- **One-command bootstrap.** `instructions` is read-only and gives a fresh
  orchestrator the principles, preferences, and key commands without loading
  the skill.

## Development

```bash
bun install
bun test
bunx tsc --noEmit
bun run build
```

The test suite covers title/footer parsing, TUI cleaning, argument parsing,
shell quoting, workspace inspection, ship templates and local git flow,
reflect heuristics, preference merge/source/atomic-write behavior, Pages
workflow preservation and dry-run behavior, and the instructions bootstrap.
Live checks use throwaway tmux sessions with a one-word omp prompt. CI runs
typecheck, tests, and the compiled build on every push.

## License

MIT. See [LICENSE](LICENSE).
