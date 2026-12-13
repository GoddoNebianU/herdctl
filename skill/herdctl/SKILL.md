---
name: herdctl
description: Orchestrate multiple omp agents running in tmux with token-frugal status, digests, tails, sends, waits, and spawns. Use when supervising parallel omp sessions, checking whether an agent is busy or idle, sending a correction, waiting for a turn to finish, publishing a finished project, or reflecting on cost and health.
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
        -> user approval -> delegate to a coding agent/subagent -> verify -> repeat
```

The orchestrator does not self-edit code or policy. It proposes, asks, delegates
with a written brief, and verifies. Keep the principles short and adaptable;
retire a rule when it stops earning its cost.

## Power distribution

- The orchestrator spends context on routing, briefs, monitoring, and
  verification, not implementation.
- Delegate all concrete code and tests to a `task` subagent or a tmux omp
  worker. Keep the brief on disk and spawn with `--brief`.
- Fixed repetitive workflows live in the CLI: `status`, `wait`, `notify`, and
  `ship`. Do not re-prompt them by hand.
- Never self-edit herdctl, product source, or this policy. Propose the change,
  get approval, and delegate the edit.
- Verify delegated work; do not redo it.

See `ORCHESTRATION.md` in the repository for the full policy.

## Rules

- Prefer `status --porcelain` and `wait` over raw `tmux capture-pane`.
- Use `digest` and `tail --grep` on transitions or failures, not continuously.
- Respect the busy/approval guard; `--force` can type into the wrong dialog.
- Treat `unknown` as "TUI not ready or changed", not as idle.
- Never kill a tmux session unless the user asked. `herdctl` itself never
  signals processes.
- Never write product code or self-edit the orchestrator. Route implementation
  to a subagent or tmux worker and verify the result.
- Use `ship` for publication chores instead of generating LICENSE/README/git
  commands in the orchestrator's context.
- Run `reflect` when cost, context, or health is unclear; act only on the
  evidence it prints.
- When reporting to the user, quote the compact status line and the one
  failure line, not the full digest.
