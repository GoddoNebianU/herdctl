# Orchestration v2 — daemon, RPC, scheduler and CLI client (WP-3/4/5/6)

Status: implemented on branch `orchestration-v2`. WP-3 serves the event store
and read commands; WP-5 adds the scheduler, fenced leases, admission, attempt
worktrees and recovery (see `ORCHESTRATION-V2-SCHEDULER.md`); WP-4 adds the omp
RPC transport; WP-6 adds `task.verify`: bounded check execution, sealed
evidence, content-addressed artifacts and gate verdicts. Approvals remain WP-7.

## Hosts

| Host | Entry | Socket | Store | Lifetime |
|---|---|---|---|---|
| Daemon | `herdctl up` | Unix socket | one `EventStore` | until `herdctl down` / SIGTERM |
| Embedded | `herdctl run`, `EmbeddedHost` | none | one `EventStore` | one command |

Both hosts construct the same `DaemonCore` request handlers, so a request has
identical behavior over the socket and in-process. Since WP-11, `herdctl run`
and `task run` inject `OmpAttemptExecutor` (transport + verification); the
daemon started by `herdctl up` still has no executor, so `schedule.start` over
RPC refuses with `executor_unavailable`. `--executor none` reproduces that
refusal for the embedded host.

## Paths

| Value | Order |
|---|---|
| Socket | `--socket PATH` → `HERD_SOCKET` → `$XDG_RUNTIME_DIR/herdctl/<hash(state root)>.sock` → `/tmp/herdctl-<uid>/herdctl/<hash>.sock` |
| Store | `--db PATH` → `HERD_DB` → `<state root>/events.db` |
| Lock | `<socket>.lock` (JSON: pid, startedAt, socket, version, apiVersion) |

The state-root hash keeps two `HERD_STATE_DIR` roots on separate sockets. Paths
longer than 100 bytes fall back to `/tmp/herdctl/<hash>.sock` (Unix socket limit).

## Lifecycle rules

1. `up` probes an existing socket by connecting. A live listener means a
   second daemon is refused (`DaemonConflictError`, exit 3); the first is never
   replaced.
2. A socket file with no listener, or a regular-file leftover from a crash, is
   unlinked before bind. `keepSocket` on `stop()` recreates that stale marker
   for crash tests.
3. The socket directory is `0700`; the socket and lock file are `0600`.
   Same-UID access is the security boundary.
4. `up` detaches by default by re-execing `up --foreground`; `--foreground`
   stays attached. The detached parent waits for `daemon.ping` (5 s).
5. `SIGTERM`/`SIGINT` and `daemon.shutdown` stop accepting, wait up to 2 s for
   in-flight requests, close every connection, remove the socket/lock, close
   the store, then exit. `down` waits for the socket to stop answering and
   falls back to `SIGTERM` by the recorded PID.
6. Restart opens the same SQLite file. Tasks, projections, the hash chain and
   imported v1 evidence survive; an RPC child cannot be reattached (WP-4 owns
   that recovery).

## Wire format

Newline-delimited JSON-RPC 2.0 over the Unix socket. Every request:

```json
{"jsonrpc":"2.0","id":1,"method":"task.list","params":{"project":"demo"},"version":1}
```

`version` is the herdctl API version (currently `1`) and is optional for local
debugging. `daemon.ping` reports `apiVersion`. Frames over 1 MiB are rejected
with `-32002` and the connection closes. A notification (no `id`) gets no
response. Unknown methods, bad versions, malformed JSON, invalid params and
domain errors are structured `error` objects; none crash the daemon.

| Code | Meaning |
|---|---|
| `-32700` | parse error |
| `-32600` | invalid request envelope / id |
| `-32601` | unknown method |
| `-32602` | invalid params or invalid plan |
| `-32603` | internal error |
| `-32001` | unsupported API version |
| `-32002` | request too large |
| `-32004` | unknown task/plan/node |
| `-32005` | invalid state for the command |
| `-32010` | domain error (core/store), with `data.code` |

## Methods (WP-3 subset)

| Method | Params | Result |
|---|---|---|
| `daemon.ping` | — | name, version, apiVersion, pid, startedAt, socket, db, lock |
| `daemon.status` | — | task counts, queue counts, agents `[]`, budgets (not enforced), store stats |
| `daemon.shutdown` | — | `{stopping}` then drains |
| `plan.register` | `plan` (raw plan document), `path?` | `planId`, hash, project, node ids |
| `plan.validate` | `plan` | `{ok, errors, warnings}` |
| `task.list` | `project?` | `TaskView[]` (`schema:"herd.v2.task"`, optional `legacy` view) |
| `task.get` | `taskId` | `TaskView` |
| `task.submit` | `planId` or `project`+`nodeId`, `specHash?`, `priority?`, `actor?`, `idempotencyKey?` | `{taskId,state,attempt,duplicate}` |
| `task.cancel` | `taskId`, `reason?`, `idempotencyKey?` | `{taskId,state,duplicate}` |
| `task.retry` | `taskId`, `reason?`, `idempotencyKey?` | `{taskId,state,attempt,duplicate}` |
| `task.verify` | `taskId`, `worktree`, `verifier?`, `expectedArtifacts?`, `checkTimeoutMs?`, `evidenceDir?`, `artifactRoot?` | `{schema:"herd.v2.verification", status, failure, manifest}` |
| `event.replay` | `afterOffset?`, `limit?` (≤10000), `taskId?`, `project?` | `{from,count,events}` |
| `doctor.run` | — | chain/projection checks + store stats |
| `stats.query` | — | events, tasks, attempts, cost/tokens `0`, wallMs, `budgetsEnforced:false` |

Writes append events through `@herdctl/store`, so the hash chain, projection,
seq numbers and idempotency keys are the store's, not the daemon's. `submit`
uses `<key>:created` and `<key>:admitted`; repeating it returns the current
projection without appending. `cancel` accepts the transition table's allowed
states; `retry` reopens terminal tasks at `attempt + 1` (`task.reopened`).

Registered plans are persisted in the store (`plans` table) by WP-5, together
with leases and attempt history. The v2 CLI still re-registers on every read;
a client may submit by project + node after a restart without re-registering.

## Verification (WP-6)

`task.verify` accepts a task in `verifying` and the attempt worktree. If the
plan is registered, its gate, checks, write scope and artifacts are used;
otherwise `gate`, `checks`, `writeScope` and `artifacts` must be supplied.

Check execution runs `/bin/sh -c` in the worktree with an allowlist environment
(`PATH`, `HOME`, locale, `CI=true`, task identity, check-declared vars). Each
check has a hard timeout; expiry sends `SIGTERM` to the process group, then
`SIGKILL` and a group sweep. Stdout/stderr are bounded and tail-preserving.

Evidence lives under `<state>/evidence/<project>/<node>/<attempt>/`:

- `manifest.json` — sealed with `manifestHash = sha256(canonical body)`;
- `checks/<NN>-<name>.{stdout,stderr}.log` — bounded logs, hashed in the manifest.

The manifest records the worktree branch, head SHA, dirty hash (porcelain v2 +
unstaged diff), env hash, changed paths, check results and artifact hashes. The
`verification.completed` event carries the same summary plus `manifestHash`, so
the event chain is the tamper anchor.

Artifacts are copied to `<state>/artifacts/sha256/<prefix>/<hash>`; paths are
validated against the worktree, including symlink resolution. Missing files,
hash mismatches, write-scope violations and timeouts fail the attempt. A green
`auto` gate or an approved `reviewer` gate records `task.succeeded`; a reviewer
verdict is an `approval.granted` row from a different identity. `human_approve`
stops at `awaiting_approval`; the human approval itself belongs to WP-7.

## CLI under `HERD_ENGINE=v2`

- `herdctl up|down|run` are additive.
- `herdctl task list|status|show|next|logs --file PLAN [--socket PATH]` reads
  plan + task projections from the daemon and maps them back to the v1
  `RunState` shape. Rendering stays in `src/cli.ts`, so porcelain/text output
  is byte-identical to v1 for the same plan/state (parity suite).
- `task verify|report|mark` still write v1 JSON and refuse under v2; v2
  verification is the `task.verify` RPC or the executor's post-settle run.
  `task run` and `run` default to v2 and execute through `OmpAttemptExecutor`
  (`--executor omp`); `--executor scripted|none` are diagnostic seams.
  `--max-parallel` and `--max-queue` are validated, never clamped.
- Managed execution defaults to v2; `HERD_ENGINE=v1`/`--engine v1` is the
  one-release fallback. Read commands keep the v1 default unless v2 is
  selected. `status` (tmux agents) is untouched. See
  `ORCHESTRATION-V2-CUTOVER.md`.

## Verification

`test/daemon-rpc.test.ts`: 16 concurrent clients, id matching, duplicate
submits, malformed JSON, unknown method, bad version, oversized request, client
disconnect, permissions, lifecycle commands.

`test/daemon-lifecycle.test.ts`: restart preserves tasks, stale socket recovery,
second daemon refused, graceful shutdown, embedded/daemon handler parity.

`test/scheduler-*.test.ts`: admission and width caps, queue refusal, fencing,
expiry, worktree quarantine, crash recovery, the 100-kill chaos suite and a
real daemon SIGKILL/restart smoke at width 2. See
`ORCHESTRATION-V2-SCHEDULER.md`.

`test/daemon-cli-parity.test.ts`: v1 import into SQLite, then `task list`,
`status`, `show`, `next`, `logs` (text and JSON) compared byte-for-byte between
v1 and `HERD_ENGINE=v2`; v1 default output unchanged; `status --porcelain`
unchanged.
