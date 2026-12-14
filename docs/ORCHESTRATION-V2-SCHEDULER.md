# Orchestration v2 — scheduler, admission, leases and recovery (WP-5)

Status: implemented on branch `orchestration-v2`. Opt-in: v1 remains the
default. This package owns `packages/scheduler` and the task/schedule daemon
handlers. The omp transport (WP-4) and check runner (WP-6) live in
`packages/transport` and `packages/verify`; the merge queue (WP-8) lives in
`packages/integration` and consumes an approval hook owned by WP-7. A settle
that carries a verification manifest succeeds only when the auto gate is green;
the `task.verify` RPC records the same manifest for a task that settled without
one.

## Model

The scheduler is event-driven with a safety timer (default 1 s). Every tick:

1. reaps expired leases (fail once, retry by policy);
2. heartbeats leases owned by this supervisor;
3. seeds registered plans into `task.created` + `task.admitted`;
4. evaluates the DAG from persisted task projections;
5. admits ready tasks under the width, project, writer and queue rules;
6. acquires a lease, prepares an attempt worktree and starts the executor.

Task state truth is the event log and its `tasks` projection. The `plans`,
`leases` and `attempts` tables are WP-5 scheduling tables; they never override
a task transition, and every scheduling transition commits with its event in
one SQLite transaction.

## Admission

| Rule | Config | Default | Refusal reason |
|---|---|---|---|
| Global concurrent leases | `maxAgents` | 4 | `capacity` |
| Per-project leases | `maxAgentsPerProject` | 4 | `project_capacity` |
| Waiting tasks | `maxQueue` | 1024 | `queue_full` |
| Writers per declared worktree | `oneWriterPerWorktree` | true | `writer_conflict` |
| Parallel writers in one worktree | `allowConcurrentWorktrees` | false | `writer_conflict` when scopes overlap |
| Stale plan spec | per-node hash | — | `spec_changed` |

Widths are finite positive integers. `--max-parallel 0`, `1.5`, `Infinity` and
a TTL shorter than the heartbeat are refused, never clamped. Ready tasks are
ordered by priority (desc), critical-path depth (desc), FIFO creation offset,
then task id; the same inputs always produce the same order. A plan larger
than the queue cap seeds up to the cap and continues on later ticks.

Not modelled: `max_agents_per_model` (the plan has no model field) and cost
caps (no cost data before WP-4/WP-6). Both are reported as integration items,
not silently accepted.

## Leases and fencing

- One live lease per task, epoch strictly increasing from the projection and
  the previous lease.
- `task.report` carries `attempt` and `leaseEpoch`; a report that does not match
  the live lease is rejected (`stale_lease`) and recorded as a diagnostic.
  The event is never appended.
- Heartbeats run each tick; a lease expires after `leaseTtlMs` without one.
  Expiry kills the process group, fails the attempt once and reopens attempt
  `n+1` when `stop_after` allows; it never duplicates the task.
- Recovery treats a new supervisor as the owner of nothing. An RPC child whose
  supervisor died is killed and requeued; only an executor that declares
  `reattach` can be adopted (left for the legacy tmux transport).
- A supervisor lock on `<db>.supervisor.lock` is reclaimed only when the
  recorded pid and `/proc` start time prove the owner dead.

## Attempt worktrees

Each attempt gets `<state>/runs/<project>/<node>/<attempt>/wt` and branch
`herd/<project>/<node>/<attempt>`, created with `git worktree add` from the
repo's `HEAD`. A retry uses a new attempt number and therefore a new path and
branch. Existing or deleted worktrees are never reused: a dirty or broken one
is renamed to `wt.quarantine-<n>` with a marker; a clean one stays as evidence.
Cleanup is explicit (`Scheduler.cleanupWorktree`) and refuses a live attempt.

## Recovery

At host open, before any scheduling:

1. every lease is classified (reattach, kill+requeue, or fail);
2. attempts left `leased`/`running` without a lease become `lost`;
3. tasks in `leased`/`running`/`awaiting_input`/`verifying` without a lease are
   failed once and requeued by `stop_after`;
4. failed/lost attempts with dirty worktrees are quarantined;
5. `scheduler.status().recovery` reports the counts.

Queued tasks are untouched, terminal tasks are never re-completed, and a crash
between "failed" and "reopened" is impossible because both commit together.

## Interface

`packages/scheduler` exports `Scheduler`, `WorktreeManager`, fenced lease and
attempt types, `ScriptedExecutor` (tests only) and the `AttemptExecutor` seam:

```ts
interface AttemptExecutor {
  readonly name: string;
  start(context: AttemptContext): Promise<AttemptLaunch>; // {pid?, pgid?, done}
  kill(lease: LeaseRecord): void | Promise<void>;
  reattach?(lease: LeaseRecord): boolean; // legacy tmux only
}
```

`AttemptContext` carries the task, attempt, epoch, plan node, attempt worktree
and an abort signal. `done` resolves with a settle (optional verification
manifest) or a failure. WP-4 implements `start`/`kill`; WP-6 produces the
manifest.

Daemon methods (task/schedule handlers, additive):

| Method | Behavior |
|---|---|
| `task.report` | fenced agent report; `accepted:false` for stale epochs |
| `scheduler.status` | config, queue, active attempts, leases, refusals, recovery |
| `schedule.start` | reconcile + seed + tick; refuses without an executor |
| `schedule.stop {drainMs}` | stop admitting, drain, then fail/requeue |
| `schedule.tick` | one manual tick (tests and operators) |

Host options (`startDaemon`, `EmbeddedHost`, `runPlanV2`): `executor`,
`schedulerConfig`, `stateDir`, `repoRoot`, `autoStartScheduler`, `worktrees`.
`herdctl up --max-parallel/--max-queue` and `HERD_MAX_AGENTS`,
`HERD_MAX_QUEUE`, `HERD_MAX_AGENTS_PER_PROJECT` configure the daemon.

## Verification

- `test/scheduler-admission.test.ts`: width, writer rules, queue refusal and
  drain, deterministic order.
- `test/scheduler-lease.test.ts`: epochs, stale reports, heartbeat, expiry,
  requeue, drain.
- `test/scheduler-worktree.test.ts`: isolation, quarantine, branch reuse
  refusal, retry path, explicit cleanup.
- `test/scheduler-recovery.test.ts`: lock reclaim, orphan lease/attempt
  handling, transaction rollback, no double completion.
- `test/scheduler-chaos.test.ts`: 100 real SIGKILLs at scheduler/lease
  boundaries, every task ends in one terminal state.
- `test/scheduler-smoke.test.ts`: real daemon, width 2, four nodes, SIGKILL
  mid-run, restart, every task succeeded once with a recorded worktree.

## Left for later packages

- WP-4: inject the omp RPC executor; pass real pid/pgid; implement `kill`;
  decide the executor cwd for plans whose `worktree` is a monorepo subdirectory.
  The transport package is present; the `AttemptExecutor` adapter is not wired.
- WP-6: produce `verification` manifests; consume `v2 runs/...` worktrees.
  `task.verify` does this on demand; an executor that runs checks after the
  agent settles is still missing.
- WP-7: approvals for `awaiting_approval`.
- WP-9: rebuild/verify `leases` and `attempts` in `replay --verify`; add lease
  and worktree invariants to `doctor`.
- Integration: budgets (`max_agents_per_model`, cost caps) and `task.answer`
  delivery for blocking questions.
