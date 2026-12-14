# Architecture

One daemon, one event log, one CLI. Every state change is an event; every read
command is a projection of that log. Read-only queries open the SQLite store
directly in read-only mode; mutations go through the daemon socket.

```mermaid
flowchart LR
  CLI[herdctl CLI] -->|read-only queries| S[(SQLite event log)]
  CLI -->|JSON-RPC over a Unix socket| D[daemon]
  CLI -->|embedded host for `run`| D
  D --> S
  D --> SCH[scheduler]
  SCH -->|lease, fence| T[omp transport]
  T -->|worktree + prompt| A[omp agent]
  T --> V[verification]
  V -->|checks, artifacts, scope| S
  D --> P[policy + approvals]
  D --> I[merge queue]
  I --> G[git]
```

## Packages

| Package | Responsibility |
| --- | --- |
| `packages/core` | Plans, events, the reducer, reports, capabilities, scope checks, the command guard |
| `packages/store` | SQLite event log, hash chain, migrations, projection, doctor, stats |
| `packages/scheduler` | Admission, leases, attempt worktrees, recovery, the executor seam |
| `packages/transport` | One supervised `omp --mode rpc` child per attempt, budgets, codec, process recovery |
| `packages/verify` | Checks, sealed evidence manifests, content-addressed artifacts, reviewer verdicts |
| `packages/integration` | Merge queue, conflict manifest, post-merge checks, revert |
| `packages/daemon` | JSON-RPC server, handlers, policy service, sandbox probe, embedded host |
| `src/` | CLI, daemon client, read-only store queries, managed run host, executor adapter, preferences, ship/pages |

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
| `diagnostics` | rejected reports; audit only, never state |
| `plans` | registered plan documents (the DAG survives a restart) |
| `leases` | one fenced lease per task: owner, epoch, pid/pgid, expiry |
| `attempts` | worktree, branch, base/head SHA, terminal outcome per attempt |

Migrations are forward-only and each runs in a transaction; a failed migration
leaves the database unchanged. The baseline schema is frozen for tests.

Event types cover the task lifecycle (`task.created` … `task.succeeded`),
approvals (`approval.requested|granted|rejected|used|expired`), policy
(`capability.granted|denied`, `guard.blocked`, `scope.violation`,
`sandbox.assessed`, `secret.accessed`), and the merge queue
(`integration.queued|prepared|conflict|checks|integrated|blocked|reverted`).

## Reducer and task states

`packages/core/src/reduce.ts` is the only place task state advances. Every
event carries `attempt` and `leaseEpoch`; an event from an older fence is
rejected, so a slow agent cannot resurrect a task.

```text
proposed -> queued -> leased -> running -> verifying -> succeeded
                                   |  \-> awaiting_approval -> succeeded
                                   \-> failed
       canceled / blocked / skipped are terminal without success
```

`task.reopened` moves a terminal task back to `queued` at attempt + 1. Reports
never change state; they are recorded and may move `running` to
`awaiting_input`.

## Daemon

`herdctl up` starts the daemon: one socket, one store, one scheduler instance
guarded by a supervisor lock. The socket directory is `0700`, the socket file
`0600`, and requests are newline-delimited JSON-RPC 2.0 frames with a request
size cap. `daemon.shutdown` drains in-flight requests.

Methods: `daemon.ping|status|shutdown`, `plan.register|validate`,
`task.list|get|submit|retry|cancel|verify|report`,
`scheduler.status`, `schedule.start|stop|tick`, `event.replay`,
`doctor.run`, `stats.query`, `policy.manifest|check|grant|authorize`,
`integration.enqueue|prepare|apply|revert|push|resolve|status|list`,
`approval.request|decide|use|list|expire`, `guard.check`, `secret.access`,
`audit.query`, `sandbox.status|assess`.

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
  is never reused. Node write scopes are merged by the executor's capability
  manifest.
- **Recovery** on open reattaches a lease whose process is alive, expires a dead
  lease, quarantines its worktree, and requeues or fails the attempt once. A
  terminal task is never duplicated.

## Transport

`OmpRpcTransport` spawns `omp --mode rpc` in the attempt worktree, speaks its
newline JSON protocol, sends one prompt, and waits for the session to settle.
Budgets are hard stops: wall time, cost, tokens, turns and check time. A
protocol error, an early exit, or a permission request without a routing path
fails the attempt rather than hanging.

## Verification

When the agent settles, the attempt moves to `verifying` and verification runs:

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

## Policy and approvals

`PolicyService` compiles a capability manifest per attempt (read/write scopes,
action capabilities), records grants and denials, and owns the guard's bypass
token. Approvals are single-use tokens bound to task, attempt, action, scope and
identity with an expiry; only the SHA-256 is stored. `approval.use` consumes the
token atomically, so replay fails.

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
| A rejected report | `diagnostics` row; `audit --type task.reported` |
| Refused admission | `scheduler.pendingRefusals` in `daemon.status` |
| Agent produced nothing | evidence `BRIEF.md`, transport `agent.transport` events |
