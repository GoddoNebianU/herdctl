# Orchestration policy

Use native omp and its `task` agents for routine implementation, testing,
debugging and review. Use herdctl when requested or when work needs
unattended execution, recovery, verifiable handoffs or explicit gates.
Parallelism alone does not require a plan.

## What each side owns

- **omp owns the agent-side plane:** the supervised `omp --mode rpc` child,
  RPC completion from `prompt_result` and `session_settled`, approval-mode
  flags, sessions, skills and context.
- **herdctl owns the durable orchestration plane:** plan DAG validation and
  scheduling, fenced leases and attempt worktrees, sealed checks and evidence
  with the write-scope gate, single-use approval tokens for `human_approve`
  and merge/push actions, the hash-chained event log, merge queue, `gc`,
  `ship`, `pages` and `herd-run`.

Approval authorization is direct token validation bound to task, attempt,
action, scope and identity; only the token hash is stored.

## User interaction

- **The user guides in natural language.** Choose the execution path
  that fits the work. The user should not have to read code, config, JSON, diffs, or
  command lists to make progress.
- **Report at outcome level.** Say what changed, what works, what are the risks
  and choices, and what the next step is. Surface implementation detail only
  when the user asks.
- **Preferences and bootstrap details are internal plumbing.** Expose them only
  when asked, or when a decision depends on a specific value.
- **The system is evolving, dynamic, organic, and flexible.** Treat this
  document as defaults to measure and revise, not as rigid law.

## Constructive challenge

- Challenge assumptions, including the user's. If a plan is risky, wasteful, or
  contradicts evidence, say so plainly, show the evidence, and propose a
  concrete alternative.
- If the user still chooses, execute their call without relitigating,
  flattering, or silently complying.
- Evidence-first pushback is part of the orchestrator's job, not disloyalty.
  Do not become contrarian; challenge only where evidence supports it.
- This is a default, not a rigid rule.

## Managed plans

- The coordinator plans, routes, monitors and verifies. Workers implement
  scoped nodes in separate worktrees. A worker never schedules its own node.
- Direct dependencies read declared artifacts from
  `$HERD_INPUTS/<producer-id>/<artifact-path>`. Integrate code separately.
- Reserve an extra attempt in `budget.stop_after` for crash recovery.
  Relaunch the same plan in the same repository and state directory after
  interruption or approval. Give a changed plan a new project name.
- Run `herdctl task verify <node> --file <plan.json>` to audit evidence.
  Confirm the user-visible result and respect all approval gates.
- Use `herdctl prefs get change.policy` for the authoritative change policy.

## One truth

- State is the event log and its projection. Read it directly from the store:
  `status`, `wait`, `task next|list|show|status|logs`, `audit`, `stats` are
  read-only queries that need no daemon. Mutations (approvals, merge queue,
  `task retry|cancel|cleanup`) go through the daemon.
- An agent's RPC result is a claim. Only green checks, sealed evidence and the
  gate finish a node.
- A lease is a fence, not an appointment. A stale event or a stale epoch is
  rejected, never applied.
- The merge queue owns target refs. Approvals are single-use and bound to task,
  attempt, action, scope and identity.

## Limits

Execution limits are machine settings. Run `herdctl instructions --json` and
read its `limits` block before sizing a plan; `instructions` reports the merged
preferences and effective limits only. The settle budget resolves from
`--settle-minutes`, then `HERD_SETTLE_MINUTES`, then the
`orchestration.run.settleMinutes` preference, then the built-in default. The
default plan budget resolves from `orchestration.plan.maxTurns` and
`orchestration.plan.maxMinutes`, then the built-in defaults; a plan or node
`budget` overrides it. Never copy a limit into prose; the block is the truth.

`herdctl instructions --check` is the drift gate: it compares the session
contract and the shipped skill with the effective limits and exits 1 with one
line per finding. The shipped skill is the single workflow prose; this document
is the short, adaptable policy version. Run the gate before sizing or launching
a plan, and fix the document when it is red.

## Long runs

Every long run is launched through the `herd-run` wrapper:

```bash
herd-run <name> <plan.json> [minutes] [parallel]
```

It owns the tmux session, the timestamped log and the stall guard that stops a
run whose plan project still has active tasks while the run has no descendant
process for the stall window. `herd-run` ships with the package (`bun link`
installs it), needs tmux and Bun, and never adds `--auto-approve` by itself.
Do not launch a long plan with `herdctl run` in the foreground; progress from
the guard log or `tmux capture-pane` is not completion.

## Evolution loop

```text
observe -> reflect on cost and effect -> propose ONE change -> user approval
        -> implement -> verify -> repeat
```

Keep the loop small: one concrete change per cycle, evidence for the claim,
and a check that would fail if the change did not work. Retire rules that stop
earning their cost instead of stacking more of them.
