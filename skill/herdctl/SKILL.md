---
name: herdctl
description: Supervise unattended omp plans with resumable dependencies, verified artifact handoffs, independent checks, approvals and a merge queue. Also use for explicit herdctl publishing, Pages and preference operations.
---

# herdctl

Use native omp directly or with `task` agents for routine changes, tests and
reviews. Parallel work alone does not require herdctl. Choose a plan when
the user requests one or when work needs durable scheduling, cross-session
recovery, independent evidence or approvals. A worker executing a node follows
the assigned brief and leaves orchestration to its parent.

## What runs where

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

## Start

```bash
herdctl doctor              # host, daemon, store; exit 3 when no daemon
herdctl status --porcelain  # one line per task from the event log
```

`status` reads the SQLite store directly in read-only mode and works with no
daemon; it never opens the daemon socket. Never assume a node or project name:
use the names printed by `status` or `task list`.

## The loop

```text
plan (JSON, on disk)
  -> herdctl plan validate
  -> herd-run <name> plan.json           (unattended plans)
  -> herdctl status / herdctl wait       (scope both with --project)
  -> herdctl task verify <node> --file plan.json
  -> herdctl approve <node> --yes        (human gates only)
  -> herdctl integrate ...               (merge queue, when the plan lands code)
```

Read commands (`status`, `wait`, `task` reads, `audit`, `stats`) query SQLite
directly in read-only mode and need no daemon; they work with or without one and
while a run is writing the same store. `herdctl up` is only for daemon-backed
mutations: approvals, the merge queue, and `task retry|cancel|cleanup`.
`herdctl run` is self-contained and does not need it, but the scheduler has one
owner: `run` refuses with exit 3 while a daemon is live, so stop it first.

## Limits and drift

Execution limits are settings, not prose. Read them before sizing a plan:

```bash
herdctl instructions --json    # preferences plus the effective limits block
herdctl instructions --check   # drift gate: session contract and this skill
```

The `limits` block is the machine truth: settle budget, default plan budget,
supervisor rule, worktree template and check timeout. A plan or node `budget`
overrides the default plan budget; never copy a limit into a plan, a brief or
this skill. `instructions` reports the merged preferences and effective limits
only.

`--check` compares `AGENTS.md` and this skill with those limits and exits 1
with one line per finding: a restated change policy instead of
`herdctl prefs get change.policy`, a settle or budget number that contradicts
the limits, or a referenced preference key that does not exist. Run it before
sizing or launching a plan. Red means fix the document, never silence the gate.

## Write a plan

Work becomes nodes with a contract. Keep the plan on disk; never paste it into
the conversation.

```json
{
  "version": 1,
  "project": "demo",
  "defaults": { "role": "implement", "gate": "auto", "on_fail": "block" },
  "nodes": [
    {
      "id": "build",
      "title": "Write demo/a.txt",
      "write_scope": ["demo/"],
      "artifacts": ["demo/a.txt"],
      "checks": [{ "name": "a-exists", "run": "test -f demo/a.txt" }]
    }
  ]
}
```

- One writer per worktree; overlapping write scopes without a dependency make
  the plan invalid.
- Every meaningful node gets a `checks` command. A node without checks can only
  finish through an approval.
- Declare handoffs in `artifacts`. A direct dependent reads a verified copy at
  `"$HERD_INPUTS/<producer-id>/<artifact-path>"` in its agent and checks.
  Worktrees start independently. Use the merge queue to integrate code.
- `gate`: `auto` needs green checks; `reviewer` needs a verifier
  (`--verifier agent:reviewer`, different from the producer); `human_approve`
  needs `herdctl approve`.
- `budget` caps turns, minutes and tokens; `on_fail` is `block`, `retry` or
  `skip`.

## Run it

```bash
herdctl plan validate --file plan.json
herdctl run --file plan.json --max-parallel 2 --dry-run   # what would run
herd-run demo plan.json - 2                              # unattended execution
```

`run` registers the plan, leases nodes, creates one worktree per attempt, starts
`omp --mode rpc`, waits for `prompt_result`/`session_settled`, then runs checks,
seals evidence and applies the gate. It exits 0 all green, 2 on a failed node,
3 when a node is blocked or awaits approval. Independent branches finish first.
After interruption or approval, relaunch the same plan from the original
repository with the same project name and state directory. Reserve
an extra attempt in `budget.stop_after` for crash recovery. A changed plan
requires a new project name. Inspect `reasons` and `awaitingApproval` in JSON.
Use `herdctl task verify <node> --file plan.json` to audit stored evidence
without executing checks again. Add `--attempt N` for a historical attempt
(numbering starts at zero). Exit 2 means the evidence could not be verified.
Approval remains a separate decision.

A long plan is launched through the `herd-run` wrapper, never in the
foreground:

```bash
herd-run <name> <plan.json> [minutes] [parallel]
```

It owns the tmux session, the timestamped log and the stall guard that stops a
run whose plan project still has active tasks while the run has no descendant
process for the stall window. `herd-run` ships with the package; it needs tmux
and Bun, and it never adds `--auto-approve` on its own. Watch progress with
`herdctl status`; the guard's log and `tmux capture-pane` show progress, never
completion.

`--executor scripted` is the deterministic seam for tests; `--executor none`
reports without running. `--auto-approve` forwards omp's auto-approve flag;
omp's own approval settings apply otherwise. The default fails closed on an
unhandled permission request.

## Watch cheaply

```bash
herdctl status --project demo --porcelain
herdctl task next --file plan.json
herdctl task show build --file plan.json
herdctl wait --project demo
```

`wait` exits 0 when settled, 2 on timeout or a failed task, 3 when something is
blocked or awaiting approval; it polls the store directly and needs no daemon.
On a non-zero exit, read `task show <node>` and the last error instead of
re-polling.

## Inspect a failure

```bash
herdctl task show build --file plan.json
herdctl task logs build --file plan.json
herdctl audit --task <task-id> --limit 50
herdctl gc --dry-run
```

`task logs` prints the evidence directory, per-check exit codes, check log
names and the recorded failure. Evidence lives at
`<db dir>/evidence/<project>/<node>/<attempt>/` and contains `BRIEF.md`,
`manifest.json` and `checks/*.stdout.log`.

`task retry <node>` reopens a terminal task at the next attempt.
`task cancel <node>` stops a live attempt.
`task cleanup <node>` removes a finished attempt worktree.

## Approvals

```bash
herdctl approve build --yes --by "$USER"
herdctl approve push --yes --action push --scope origin/main --by "$USER"
```

The token is printed once and is bound to task, attempt, action, scope and
identity by direct validation; only its SHA-256 is logged. `--ttl` sets the
expiry. It is single-use and expires. Never reuse one, never widen its scope
after the fact, and never improvise a token.

## Merge queue

```bash
herdctl integrate enqueue --project demo --target main \
  --candidate refs/heads/feature --check "bun test" --reason "land feature"
herdctl integrate prepare i1
herdctl integrate status i1
herdctl integrate approve i1 --for merge --yes --by "$USER"
herdctl integrate apply i1 --token "<token>"
herdctl integrate push i1 --remote origin --token "<token>"
```

The target ref moves only after green post-merge checks and an approval bound to
item, target, candidate commit and action. A conflict is reported with its file
manifest; resolve it with `integrate resolve`, never by hand-editing the target.
A landed item can be reverted under a revert token. No command takes a force
flag. A checked-out clean target worktree is synced to the new tip; a dirty
checked-out target is blocked instead of overwritten.

## Publish and deploy

```bash
herdctl ship ../project --repo project --description "One line" --dry-run
herdctl ship ../project --repo project --description "One line"
herdctl pages ../project --repo project --dry-run
herdctl pages ../project --repo project
```

`ship` adds only missing LICENSE/README/.gitignore, commits and publishes.
`pages` writes the Pages workflow, commits, pushes and enables
`build_type=workflow`. Both change nothing with `--dry-run`, skip the network
with `--no-push`, and never overwrite existing files or edit game code without
`--force`.

## Preferences

```bash
herdctl prefs list
herdctl prefs get games.pages.base
herdctl prefs set games.readme.translations '["zh-CN","ja"]'
herdctl prefs edit
```

Defaults merge under the user file at
`${XDG_CONFIG_HOME:-$HOME/.config}/herdctl/preferences.json`. Writes are atomic
and unknown keys survive. Preferences are internal plumbing; expose them only
when asked.

The change policy is authoritative in the preference: run `herdctl prefs get
change.policy`. Never restate or paraphrase it in a plan, a brief or a
document.

## Bootstrap a fresh session

If the skill was not loaded:

```bash
herdctl instructions
herdctl instructions --json
herdctl instructions --check
```

`instructions` is read-only and reports the merged preferences and the
effective `limits` block only. `--check` fails with one line per drift between
the session contract, this skill and those limits.

## Delegation

- Within a managed plan, the coordinator owns scheduling, failure decisions
  and verification. Workers own implementation within their declared scopes.
- Keep a single owner for each change. Never duplicate a managed node in an
  independent native task while its lease is active.
- Use the CLI for repeated publishing, deployment and preference operations.

## Working with the user

- The user guides in natural language. Translate that into plans and verify the
  result; they should not need to read JSON, diffs or command lists.
- Report outcomes: what changed, what works, risks, choices and the next step.
- Challenge assumptions, including the user's, when evidence supports it; say
  why a plan is risky and propose a concrete alternative.
- If the user still chooses, execute without relitigating or silently
  complying.
- Treat this workflow as defaults to measure and revise, not rigid law.

See `ORCHESTRATION.md` and `docs/ARCHITECTURE.md` in the repository.

## Rules

- Read state from the event store (`status`, `task`), never from a terminal
  pane or a log you guess at.
- Do not claim completion: only checks, evidence and gates finish a node.
- Never reuse an approval token; they are single-use and scope-bound.
- Never move a target ref outside the merge queue.
- Never run two writers in one worktree.
- `--force` exists only on `ship`; the runtime has no force path.
- No OS isolation is applied: checks run as the daemon user with normal
  filesystem access. Treat plans as trusted code.
- `herdctl gc` applies the retention windows; it skips dirty worktrees and
  never deletes events or referenced artifacts.
- Use `prefs` for durable settings instead of rewriting JSON.
- `herdctl instructions --check` must be green before you size or launch a
  plan; fix the contract, never silence it.
- Long runs go through `herd-run`; the stall guard, not a pane, decides when
  one is stuck.
- Quote the compact status line and the one failure line when reporting to the
  user, not whole logs.
