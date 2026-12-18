# Architecture

One daemon, one event log, one CLI. `herdctl` owns the durable orchestration
plane; `omp` owns the agent-side plane. Every herdctl state change is an event;
every read command is a projection of that log. Read-only queries open the
SQLite store directly in read-only mode; mutations go through the daemon
socket.

## Split with omp

- **omp owns the agent-side plane:** the supervised `omp --mode rpc` child per
  attempt, RPC completion from `prompt_result` and `session_settled`, approval
  mode and auto-approve flags, sessions, skills and context.
- **herdctl owns the durable orchestration plane:** plan DAG validation and
  scheduling, fenced leases, attempt worktrees, sealed checks/evidence and the
  write-scope gate, single-use approval tokens for `human_approve` and
  merge/push actions, the hash-chained event log, merge queue, `gc`, `ship`,
  `pages` and `herd-run`.

Approval authorization is direct token validation bound to task, attempt,
action, scope and identity; only the token hash is stored. An agent RPC result
is a claim: only the node's checks, sealed evidence and gate finish a task.

```mermaid
flowchart LR
  CLI[herdctl CLI] -->|read-only queries| S[(SQLite event log)]
  CLI -->|JSON-RPC over a Unix socket| D[daemon]
  CLI -->|embedded host for `run`| D
  D --> S
  D --> SCH[scheduler]
  D --> AP[approval tokens]
  SCH -->|lease, fence| T[omp RPC transport]
  T -->|worktree + prompt| O[omp agent]
  T --> V[verification]
  V -->|checks, artifacts, scope| S
  D --> I[merge queue]
  AP --> V
  AP --> I
  I --> G[git]
```

## Packages

| Package | Responsibility |
| --- | --- |
| `packages/core` | Plans, events, the reducer, task states, approval tokens, scope checks |
| `packages/store` | SQLite event log, hash chain, migrations, projection, doctor, stats |
| `packages/scheduler` | Admission, leases, attempt worktrees, recovery, the executor seam |
| `packages/transport` | One supervised `omp --mode rpc` child per attempt, budgets, codec |
| `packages/verify` | Checks, sealed evidence manifests, content-addressed artifacts, reviewer verdicts |
| `packages/integration` | Merge queue, conflict manifest, post-merge checks, revert |
| `packages/daemon` | JSON-RPC server, handlers, client, embedded host |
| `src/` | CLI, read-only store queries, managed run host, executor adapter, preferences, ship/pages |

## Event log

The store is a single SQLite file. `events` is append-only and hash-chained:
each row hashes its canonical record and the previous hash, so editing history
breaks `doctor --invariants`. `tasks` is the projection, rebuilt from events at
open when `verifyProjection` runs and compared against the stored rows.

Schema tables:

| Table | Contents |
| --- | --- |
| `events` | offset, task, seq, type, payload, prev_hash, hash, canonical record |
| `tasks` | one projection row per task: state, attempt, epoch, seq, evidence, approval, failure |
| `store_meta` | chain head offset/hash and event count |
| `plans` | registered plan documents (the DAG survives a restart) |
| `leases` | one fenced lease per task: owner, epoch, pid/pgid, expiry |
| `attempts` | worktree, branch, base/head SHA, terminal outcome per attempt |

Migrations are forward-only and each runs in a transaction; a failed migration
leaves the database unchanged. The baseline schema is frozen for tests.

Event types cover the task lifecycle (`task.created` … `task.succeeded`),
verification (`verification.completed`), approvals
(`approval.requested|granted|rejected|used|expired`), transport observation
(`agent.transport`), and the merge
queue (`integration.queued|prepared|conflict|checks|integrated|blocked|reverted|pushed`).

## Reducer and task states

`packages/core/src/reduce.ts` is the only place task state advances. Every
event carries `attempt` and `leaseEpoch`; an event from an older fence is
rejected, so a slow process cannot resurrect a task.

```text
proposed -> queued -> leased -> running -> verifying -> succeeded
                                   |  \-> awaiting_approval -> succeeded
                                   \-> failed
       canceled / blocked / skipped are terminal without success
```

`task.reopened` moves a terminal task back to `queued` at attempt + 1. An omp
RPC settle (`prompt_result` with `session_settled`) moves `running` to
`verifying`; an unhandled permission request or protocol error fails the
attempt closed. Only verification or an approved human gate writes `succeeded`.

## Daemon

`herdctl up` starts the daemon: one socket, one store, one scheduler instance
guarded by a supervisor lock. The socket directory is `0700`, the socket file
`0600`, and requests are newline-delimited JSON-RPC 2.0 frames with a request
size cap. `daemon.shutdown` drains in-flight requests.

Methods: `daemon.ping|status|shutdown`, `plan.register|validate`,
`task.list|get|submit|retry|cancel|verify`, `scheduler.status`,
`schedule.start|stop|tick`, `event.replay`, `doctor.run`, `stats.query`,
`audit.query`, `integration.enqueue|prepare|apply|revert|push|resolve|status|list`,
`approval.request|decide|use|list|expire`.

`herdctl run` uses the same handlers through `EmbeddedHost`, so the CLI and the
daemon cannot drift apart. Read-only CLI commands (`status`, `wait`, `task`
reads, `audit`, `stats`) open the store directly in read-only mode, share the
daemon's projection helpers, never open the socket, never acquire the
supervisor lock, and work while a run is writing the same store.

## Scheduler

- **Admission** refuses submissions past `maxQueue` and caps live leases at
  `maxAgents` (and `maxAgentsPerProject`).
- **Leases** are fenced rows with an owner, epoch, pid/pgid and expiry. Starting
  an attempt appends `task.leased` + `task.started` and writes the attempt row
  in the same decision.
- **Worktrees** live at `<stateDir>/runs/<project>/<node>/<attempt>/wt`; a path
  is never reused. Verification snapshots the worktree before and after checks
  and rejects changed paths outside the node's write scope.
- **Recovery** on open reattaches a lease whose process is alive, expires a dead
  lease, quarantines its worktree, and requeues or fails the attempt once. A
  terminal task is never duplicated.

## Transport

`OmpRpcTransport` spawns one supervised `omp --mode rpc` child per attempt in
the attempt worktree and speaks its newline JSON protocol. It sends one prompt
and observes completion through `prompt_result` plus the `session_settled`
frame; an early exit or protocol error without a settle fails the attempt.
Budgets are hard stops: wall time, cost, tokens, turns and check time.
Approval behavior comes from omp's own approval settings; `--auto-approve` (or
`HERD_AUTO_APPROVE=1`) forwards omp's auto-approve flag. By default an
unhandled permission request fails the attempt closed. Sessions, skills and
context stay owned by omp.

## Project recovery and handoffs

The embedded runner validates the project and plan hash under the supervisor
lock before reconciling leases. Its scheduler scopes queue capacity, recovery,
worktree quarantine and admission to that project. An idle scheduling pass
with no admissions ends the run. Dependency holds stay in the DAG so a later
approval or retry can release them. The socket daemon retains its global view.

Each attempt sends one prompt. Verification requires its matching completed
RPC result and a settled session, indicated inline or by a later frame. A
clean exit alone fails. Session steering and transcript management live in omp.

A consumer receives copies of the verified artifacts of successful direct
dependencies under `HERD_INPUTS/<node>/<path>`. Copies are checked before
dispatch and around verification. The sealed manifest records the producing
node, attempt, path and digest. The read-only CLI `task verify` checks this
record against the event chain and stored bytes. The daemon RPC `task.verify`
runs checks and records a new verdict.

## Verification

When the attempt settles, the task moves to `verifying` and verification runs:

1. **Checks**: each command in the worktree with a timeout; stdout/stderr land
   in the evidence directory.
2. **Artifacts**: declared files are hashed, stored by content in the artifact
   store, and verified after the checks.
3. **Scope**: changed paths from snapshots before and after checks are compared
   with the node's write scope, so check-time writes are covered too.
4. **Manifest**: a canonical JSON manifest is sealed with its hash and anchored
   by a `verification.completed` event.
5. **Gate**: `auto` succeeds on green; `reviewer` needs a distinct verifier
   verdict; `human_approve` stops at `awaiting_approval` for a token.

A red check, timeout, missing or mismatched artifact, or scope violation writes
`task.failed` with a code and message, never a success.

## Approvals

Approval authorization is direct token validation: a single-use token bound to
task, attempt, action, scope and identity with an expiry, validated against its
stored SHA-256 hash. `approval.use` consumes the token atomically, so replay,
scope mismatch, identity mismatch and expiry are refused. Human approval gates
and merge, push and revert actions use the same token model.

## Merge queue

Items are their own event subject. `prepare` merges the candidate into a
detached worktree, runs the post-merge checks and records a conflict manifest
when the merge fails. `apply` requires a token bound to project, target, item,
candidate commit and `merge`; the target ref then advances by ref update, never
by force. A clean worktree that has the target checked out is reset to the new
tip after the CAS; a dirty checked-out target blocks the item. `revert` records
the pre-merge commit and needs its own token. `push` needs a `push` token.
Every transition is an event.

## Failure modes

| Symptom | Where to look |
| --- | --- |
| A task stuck in `verifying` | `task logs`, scheduler status, `doctor --invariants` |
| Disk growth from old attempts | `herdctl gc --dry-run`, then `herdctl gc` |
| `no daemon` on approvals, merge queue or task mutations | `herdctl up`; check `HERD_SOCKET` |
| `store invariant check failed` | `doctor --invariants --json` prints the failing invariant |
| Refused admission | `scheduler.pendingRefusals` in `daemon.status` |
| Agent produced nothing | evidence `BRIEF.md`, transport `agent.transport` events |
| Approval or merge token refused | `approve --json` or `integrate status`; tokens are single-use and binding-checked |
