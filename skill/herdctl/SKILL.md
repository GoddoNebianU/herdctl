---
name: herdctl
description: Orchestrate multiple omp agents running in tmux with token-frugal status, digests, tails, sends, waits, and spawns. Use when supervising parallel omp sessions, checking whether an agent is busy or idle, sending a correction, waiting for a turn to finish, publishing a finished project, deploying GitHub Pages, managing preferences, bootstrapping a fresh orchestrator, or reflecting on cost and health.
---

# herdctl

`herdctl` supervises omp agents that already run in tmux. It reads the pane
title and a few footer lines instead of dumping whole screens.

## Start

```bash
herdctl doctor
herdctl status --porcelain
```

`status` exits 0 even when no agents exist; `doctor` reports tool and pane
counts. Never assume an agent name: use the names printed by `status`.

## Execution engines

Managed plan execution (`herdctl run`, `herdctl task run`) defaults to v2:
embedded scheduler, SQLite event log, omp RPC transport, checks and sealed
evidence. `HERD_ENGINE=v1` (or `--engine v1`) is the one-release legacy
fallback.

- Read commands (`task next/list/show/status/logs`) keep the v1 default unless
  `HERD_ENGINE=v2` is set; then they need `herdctl up`.
- `task verify/report/mark` are v1 writers and refuse under v2. Use
  `herdctl approve <task> --yes` for a human gate.
- `spawn`, `status`, `wait`, `notify`, `reap` are unchanged legacy adapters.
- Before switching a real plan, run
  `herdctl doctor --dual-run --file PLAN --state STATE`. It imports into a
  temporary store, diffs the views and exits 2 on an unexplained divergence.
- State: `<state root>/events.db`, `evidence/`, `artifacts/`, `runs/`.
  Rollback: `herdctl db export --project NAME --out STATE.json`, then run with
  `HERD_ENGINE=v1`.

## Poll cheaply

Use `--porcelain` for polling loops. It is one pipe-delimited line per agent:

```text
hcr|busy|14m|8.0|0.05|~/Code/FOSS/hill-climb-racing|🏎️ CLIMB: Build...
```

Fields: `name|state|elapsed|contextPct|costUsd|dir|task`. `state` is `busy`,
`idle`, `unknown`, and `blocked` is reserved.

Wait for a transition instead of sleeping:

```bash
herdctl wait hcr bunny planewar pvz --timeout 600
```

Exit 0 means every selected agent is idle. Exit 2 is a timeout; read the
printed states and decide whether to steer or kill. Do not re-poll in a tight
loop after a timeout without changing something.

## Inspect only when needed

```bash
herdctl digest hcr --lines 2
```

This adds workspace file counts, the newest file, the last two screen lines,
and any detected error or approval prompt. Run it when an agent changes state,
not on every poll.

For failures, filter instead of reading the pane:

```bash
herdctl tail hcr -n 80 --grep 'error|failed|ENOENT|EADDRINUSE|TypeError'
```

`tail` strips borders, the composer, ghost text, and the status footer.
`--raw` is available but defeats the token savings.

## Steer one agent

```bash
herdctl send hcr "Build fails on the rear wheel constraint. Fix it, then run bun run build." --wait
```

- The command refuses while the agent is busy or showing an Allow/Deny menu.
  Use `--force` only when you deliberately want to queue text.
- `--wait` watches for busy, then idle, and returns when the turn is done.
- `--file PATH` sends a longer instruction; `--file -` reads stdin.
- To send Enter without text, use `--no-enter` only when you actually need it.

After a long task, prefer `send ... --wait` over sleeping and polling.

## Watch without burning context

```bash
herdctl watch --interval 5 --jsonl /tmp/herd.jsonl
```

It prints only state transitions, not screens. Run it in the background and
read the log later. `--heartbeat 300` emits a periodic snapshot if nothing
changes.

## Get woken on idle

Use the tmux title hook so there is no polling and no omp restart:

```bash
herdctl hook install
herdctl notify hcr bunny planewar pvz --hook --to "$TMUX_PANE" --debounce 8
```

- The hook appends a pane id only when an omp title becomes idle (`π >`).
  Busy spinner frames are filtered by `if-shell` and spawn nothing.
- `--to` waits until that pane is idle before typing, so it will not interrupt
  an active orchestrator turn. The message is batched across the debounce
  window.
- Without `--hook`, `notify` polls titles every `--interval` seconds.
- `--exec 'cmd'` runs a shell command instead; the message is on stdin and in
  `HERDCTL_MESSAGE`.
- `--once` exits after the first batch; `--initial` includes agents already
  idle at startup; `--dry-run` prints the notice.
- For new sessions started with `--hook`, `hooks/herdctl-idle.ts` emits on a
  terminal `agent_end` into the same spool. Prefer the tmux hook for sessions
  that are already running.
- Keep the message compact. On wake-up, run `digest` for the named agent, not
  for all agents.

## Spawn a new agent

```bash
herdctl spawn reviewer \
  --dir ../project \
  --brief BRIEF.md \
  --group work \
  --model deepseek-chat
```

`--brief` instructs the child to read the file itself, so the brief does not
enter the orchestrator's context. Without `--group`, the session name is the
agent name. Do not reuse a live session name.

For implementation work, start a named tmux-backed omp session with the idle
hook loaded:

```bash
herdctl hook install
herdctl spawn worker --dir ../project --brief BRIEF.md \
  --hook "$PWD/hooks/herdctl-idle.ts"
```

### One-shot work must be ephemeral

Interactive sessions do not close themselves. For delegated work that ends
when the task ends, pass `--ephemeral`:

```bash
herdctl spawn worker --dir ../project --brief BRIEF.md \
  --hook "$PWD/hooks/herdctl-idle.ts" --ephemeral
```

It sets `HERD_AUTO_EXIT=1` and `HERD_AGENT_NAME`, writes a session marker, and
the idle hook exits omp after the terminal turn, so the single-command tmux
session disappears. `--ephemeral` cannot be combined with `--group`. The v1
runner (`HERD_ENGINE=v1`) is already ephemeral and kills the node session
(removing its marker) after `done`, `failed`, `blocked`, or a `max_minutes`
timeout. The default v2 `task run` starts no tmux session at all; its attempts
are supervisor-owned process groups, and recovery kills unowned ones.

Close legacy or manually started idle sessions with:

```bash
herdctl reap --dry-run
herdctl reap --idle-minutes 30 --keep reviewer
herdctl reap --json
```

`reap` never closes the current session and skips multi-window sessions and
`--keep` names. Do not rely on reap for work you spawn: an orchestrator must
use `spawn --ephemeral` or `task run`, not a note to clean up later. `doctor`
prints the idle-session count and points at `reap` when any remain.

## Preferences

`herdctl prefs` is the durable policy store at
`${XDG_CONFIG_HOME:-$HOME/.config}/herdctl/preferences.json`:

```bash
herdctl prefs list
herdctl prefs get games.pages.base
herdctl prefs set games.readme.translations '["zh-CN","ja"]'
herdctl prefs unset games.deploy
herdctl prefs edit
```

Defaults are merged under the user file, `list` shows `default`/`file` sources
and the path, and writes are atomic. `set` parses JSON; bare text is a string.
`unset` reveals the default again. Unknown keys are preserved. Prefer `prefs`
over hand-editing JSON, and do not overwrite the seeded game values blindly.
Preferences are internal plumbing; expose them only when asked.

## Deploy to GitHub Pages

```bash
herdctl pages ../project --repo project --dry-run
herdctl pages ../project --repo project
```

`pages` writes `.github/workflows/pages.yml` for a Bun + Vite project, commits
and pushes it, and enables Pages with `build_type=workflow` through `gh api`.
An existing workflow is kept unless `--force`; `--no-push` skips the push and
Pages API; `--dry-run` changes nothing. It warns when `vite.config.*` lacks a
relative `base: './'` but never edits game code. The directory must be a git
repo with an `origin`.

## Bootstrap a fresh session

If the skill was not loaded, start with:

```bash
herdctl instructions
herdctl instructions --json
```

It prints the delegation/evolution principles, current preferences, and key
commands. It is read-only and makes no model calls.

## Publish a finished project

Do not hand-write license, README, or git commands in a prompt. Use the fixed
workflow:

```bash
herdctl ship ../project --repo project --description "One line" --dry-run
herdctl ship ../project --repo project --description "One line"
```

`ship` adds a missing MIT `LICENSE`, minimal README, and `.gitignore`; never
overwrites existing files; initializes git on `main` when needed; commits; then
creates or pushes `OWNER/NAME` on GitHub. `--no-push` stops after the commit,
`--dry-run` changes nothing, and `--json` is machine-readable. `--force` only
replaces a conflicting `origin` or force-with-lease pushes. Without `--dry-run`
or `--no-push`, `gh` must be authenticated.

## Reflect and evolve

`herdctl reflect` is read-only, makes no model calls, and mutates nothing:

```bash
herdctl reflect
herdctl reflect hcr --json
```

It reports per-agent cost/context/elapsed, duplicate linked panes, hook and
spool health, recent notify events, and shipping readiness (missing LICENSE or
README, no git repo, no origin). Suggestions appear only with evidence.

Use it for the evolution loop:

```text
observe -> reflect on cost/effectiveness -> propose one concrete improvement
        -> user approval -> delegate to a tmux implementation worker
        -> verify -> repeat
```

The orchestrator does not self-edit code or policy. It proposes, asks, delegates
with a written brief, and verifies. Keep the principles short and adaptable;
retire a rule when it stops earning its cost.

## Power distribution

- The orchestrator spends context on routing, briefs, monitoring, and
  verification, not implementation.
- Delegate implementation to a named tmux-backed omp session managed by
  herdctl, with the idle hook loaded. Use `spawn`, `send`, `wait`, and
  `notify`; keep the brief on disk.
- In-process `task` subagents are only for read-only scouting, review, or tiny
  synchronous checks. They are not the implementation path. A lighter path is
  acceptable only when the user explicitly asks or the work is genuinely
  read-only.
- Fixed repetitive workflows live in the CLI: `prefs`, `ship`, `pages`,
  `reflect`, and `instructions`. Do not re-prompt them by hand.
- Never self-edit herdctl, product source, or this policy. Propose the change,
  get approval, and delegate the edit.
- Verify delegated work; do not redo it.

## Working with the user

- The user guides in natural language. Translate that into work and delegation;
  they should not need to read code, config, JSON, diffs, or command lists.
- Report outcomes: what changed, what works, risks, choices, and the next step.
  Surface implementation detail only when asked.
- Challenge assumptions, including the user's, when evidence supports it. Say
  plainly why a plan is risky or wasteful and propose a concrete alternative.
- If the user still chooses, execute without relitigating, flattering, or
  silently complying. Evidence-first pushback is part of the job, not
  disloyalty, but do not become contrarian.
- The system is evolving and flexible. Treat this as defaults to measure and
  revise, not rigid law.
- Preferences and bootstrap details are internal plumbing; expose them only
  when asked or when a decision depends on them.

See `ORCHESTRATION.md` in the repository for the full policy.

## Rules

- Prefer `status --porcelain` and `wait` over raw `tmux capture-pane`.
- Use `digest` and `tail --grep` on transitions or failures, not continuously.
- Respect the busy/approval guard; `--force` can type into the wrong dialog.
- Treat `unknown` as "TUI not ready or changed", not as idle.
- Never kill a tmux session unless the user asked. `herdctl` itself never
  signals processes.
- Never write product code or self-edit the orchestrator. Route implementation
  to a named tmux-backed omp worker with the idle hook, and verify the result.
- Use `prefs` for durable settings instead of rewriting preferences JSON.
- Use `ship` and `pages` for publication and deployment chores instead of
  generating LICENSE/README/git/YAML commands in context.
- Do not delete v1 JSON state after a v2 run: it is the rollback target. Export
  with `db export`; the event log is never deleted by a rollback.
- Run `instructions` in a fresh session when the skill is not available.
- Run `reflect` when cost, context, or health is unclear; act only on the
  evidence it prints.
- Report outcomes, not raw implementation detail, unless the user asks.
- When reporting to the user, quote the compact status line and the one
  failure line, not the full digest.
