# Orchestration v2 — cutover, decommission and rollback (WP-11)

Status: implemented on `orchestration-v2-wp11`, based on the integrated
`orchestration-v2` branch (WP-8 merge queue included). Not merged to
`orchestration-v2` or `main`; the branch is for review.

## Behavior before and after

Before WP-11, `HERD_ENGINE` unset meant v1 everywhere. `herdctl run` and
`task run` under v2 refused because no executor was wired.

After WP-11 there are two deliberate defaults:

| Path | `HERD_ENGINE` unset | `HERD_ENGINE=v1` | `HERD_ENGINE=v2` |
|---|---|---|---|
| `herdctl run` | v2 embedded host | legacy runner | v2 embedded host |
| `herdctl task run` | v2 embedded host | legacy runner | v2 embedded host |
| `task next/list/show/status/logs` | v1 state | v1 state | daemon projections |
| `task verify/report/mark` | v1 state | v1 state | refuse (use RPC/approve) |
| `up`, `down` | v2 daemon | v2 daemon | v2 daemon |
| `integrate ...` | v2 daemon | v2 daemon | v2 daemon |
| `spawn`, `status`, `wait`, `notify`, `reap` | v1 tmux adapters | v1 tmux adapters | v1 tmux adapters |

`--engine v1|v2` overrides `HERD_ENGINE` per command. An unknown
`HERD_ENGINE` still falls back to v1 and is reported by `doctor --compare`
instead of being applied silently.

### Managed execution (v2 default)

```bash
herdctl run --file plan.json --max-parallel 2
herdctl task run --file plan.json --max-parallel 2
```

1. The embedded host opens one SQLite event log and takes the supervisor lock.
2. The scheduler seeds `task.created`/`task.admitted`, enforces width, project,
   writer and queue caps, acquires a fenced lease and creates the attempt
   worktree.
3. `OmpAttemptExecutor` starts `omp --mode rpc`, writes the node brief under
   `evidence/`, sends the prompt, and waits for the transport's terminal
   outcome. The managed default is **fail closed**: `--auto-approve` is not
   passed, and an unhandled permission request fails the attempt with
   `permission_denied`. Opt in per run with `--auto-approve` or
   `HERD_AUTO_APPROVE=1`. The v1 runner (`HERD_ENGINE=v1`) keeps the legacy
   auto-approve behavior for this release.
4. `runVerification` runs the node checks in the attempt worktree under a hard
   timeout, snapshots the revision, hashes artifacts into the content store,
   seals `manifest.json`, enforces the write scope and applies the gate.
5. A green auto gate records `task.succeeded`. `human_approve` stops at
   `awaiting_approval`; `herdctl approve <task> --yes` appends the approval and
   the completion in one step. `reviewer` needs `HERD_VERIFIER=kind:id`.
6. A kill mid-run is recovered on the next open: unowned attempts fail once and
   are requeued by `stop_after`; a terminal task is never completed twice.

The embedded host takes the same state-root lock as `herdctl up`; stop the
daemon before a managed run against the same store.

Escape hatches for diagnostics and tests: `--executor scripted` (deterministic,
no model) and `--executor none` (validate only, refuses a real run with exit 3).
`--dry-run` never creates state.

### Integration queue (WP-8 + WP-7)

```bash
herdctl up
herdctl integrate enqueue --project app --target main --candidate feat/x --check "bun test"
herdctl integrate prepare <item>        # merge + checks, no ref update
herdctl integrate status <item>         # conflict manifest and approval scopes
herdctl integrate approve <item> --for merge --yes   # prints a single-use token
herdctl integrate apply <item> --token <token>
herdctl integrate approve <item> --for revert --yes
herdctl integrate revert <item> --token <token> --reason "drill"
herdctl integrate list --project app
```

The queue is a daemon surface: `integration.enqueue`, `prepare`, `apply`,
`revert`, `push`, `resolve`, `status`, `list`. Every target update runs after
green post-merge checks
and a WP-7 approval token (`PolicyService.authorize`, capabilities `merge` or
`git.push`) bound to project, target, item, candidate commit and action. Tokens
are single-use and expire; replay, wrong scope and wrong identity are refused.
The item's approval rows bind to an audit-only task projection
(`<project>/integration:<item>`); `task.list`, daemon status and stats hide it
and the scheduler never runs it. The ref update is a compare-and-swap; no
command accepts a force flag.

### State locations

| Data | Path |
|---|---|
| Event log (truth for v2) | `$HERD_DB` or `<state root>/events.db` |
| v1 JSON state (fallback) | `<state root>/state/<project>.json` |
| Attempt worktrees | `<db dir>/runs/<project>/<node>/<attempt>/wt` |
| Evidence | `<db dir>/evidence/<project>/<node>/<attempt>/` |
| Artifacts | `<db dir>/artifacts/sha256/<prefix>/<hash>` |
| Daemon socket | `--socket`, `$HERD_SOCKET`, `$XDG_RUNTIME_DIR/herdctl/<hash>.sock` |
| Supervisor lock | `<db>.supervisor.lock` |

State root: `$HERD_STATE_DIR` or
`${XDG_DATA_HOME:-~/.local/share}/herdctl/orchestration`. With `HERD_DB` set,
the db directory replaces the state root for worktrees, evidence and artifacts
so a custom store stays self-contained.

## Dual-run report

```bash
herdctl doctor --dual-run --file plan.json --state state/plan.json
herdctl doctor --dual-run --file plan.json --state state/plan.json --json
```

The harness imports the raw v1 JSON into a temporary store, exports it back to
the v1 shape, and compares node status, attempts, timestamps, checks, evidence,
worktree/branch/commit/session and last error. It evaluates readiness on both
views, then runs the scheduler's own DAG evaluator over the imported task
projections as the shadow decision. Nothing in the source state root is
written, no tick/lease/executor runs and no check command runs.

Every difference carries a reason. `expected` means a documented adapter rule;
`divergence` means an unexplained disagreement and the command exits 2.
`doctor --dual-run` on the repository fixture (`test/fixtures/`) reports
`ok`, zero unexplained divergences, a valid hash chain, and these expected
differences:

- the empty node id exists in the v1 file but cannot become a task;
- malformed `broken`/`ghost` nodes are retained by v2 as `blocked`
  (`legacy_corrupt`) while v1 `readState` silently drops them.

## Rollback drill

Preconditions: the v2 daemon is stopped. The event log is never deleted.

```bash
# 1. Export the v2 projection to the v1 shape.
herdctl db export --project "project name" \
  --store "$XDG_DATA_HOME/herdctl/orchestration/events.db" \
  --out "$XDG_DATA_HOME/herdctl/orchestration/state/project-name.json"

# 2. Run the legacy engine against the restored state.
HERD_ENGINE=v1 herdctl task status --file plan.json
HERD_ENGINE=v1 herdctl task next --file plan.json
HERD_ENGINE=v1 herdctl task run --file plan.json
```

`db export` preserves status, attempts, timestamps, checks, evidence paths,
worktree/branch/commit/session and last error for every node the v1 reader
accepts; malformed nodes stay in the export as `blocked` instead of vanishing.
The single exception is an empty node id: it cannot become a task, is recorded
as a diagnostic and is not runnable state. Every other key round-trips.
`test/wp11-dualrun.test.ts` executes this drill end to end against the fixture
and then reads the restored state through `task status`/`task next` under
`HERD_ENGINE=v1`.

Reverse direction:

```bash
herdctl db import --state state/project-name.json --plan plan.json
```

Import is idempotent for the same source hash and fails closed when changed
state would collide with an existing task.

## Delete-list disposition

| # | Item | Disposition | Reason / evidence |
|---|---|---|---|
| 1 | `src/state.ts` JSON snapshot and `applyState` | retained for the v1 fallback; v2 authoritative | Managed execution reads the event log only. The v1 shape remains the one-release fallback and the `db export` target. Removing it now would break rollback. |
| 2 | `src/locks.ts` directory locks | retained for the v1 fallback | v2 uses lease rows with epochs and fencing (`scheduler-lease/chaos`). The v1 runner still needs its directory locks while it is selectable. |
| 3 | `src/session.ts` markers / `HERD_AUTO_EXIT` | retained as a legacy tmux adapter | Only `spawn --ephemeral` and the v1 runner use markers. v2 attempts are supervisor-owned process groups; recovery never reads a marker. |
| 4 | `src/wait.ts` idle polling | retained for unmanaged tmux | v2 completion comes from transport events/`settle()`. `wait` remains a human/display command and is not on the v2 control path. |
| 5 | `src/runner.ts` defaultWaitIdle/runNode | retained for the v1 fallback only | The v2 path does not call `runNode`, `Bun.spawnSync` checks or `autoApprove` defaults; it uses the transport and `runVerification`. |
| 6 | `src/omp.ts` title/footer parsing, `src/agents.ts` | retained as display-only | `status`/`digest`/`reflect` still need pane text. v2 reads task projections, and `parseTitle` never drives completion. |
| 7 | `src/reap.ts` | retained for unmanaged sessions | v2 recovery handles managed leases and process groups. `reap` is explicitly scoped to unmanaged tmux sessions. |
| 8 | `src/spool.ts` and pane-title hook | retained as a legacy notify adapter | v2 has no spool dependency; completion is transport-driven. The hook is still how humans get idle notices. |
| 9 | `plugins/omp/ext/tools.ts` shell-out surface | removed | The `plugins/` tree is empty on this branch; the plugin lives on its own branch/history. Nothing to delete here. |
| 10 | Whole-plan `planHash` invalidation | resolved in v2 | The scheduler hashes each node (`nodeSpecHash`) into `task.created.specHash`; editing one node does not invalidate others. v1 keeps its whole-plan hash behind the fallback. |
| 11 | `TASK-DISPATCHER.md`, `PLUGIN-DESIGN.md` | archived, not deleted | Both now carry a non-authoritative banner. Their durable decisions are folded into this page and the RFC; keeping the files avoids breaking cited evidence and external links. |
| 12 | Overlapping "second state" truths | retained only in v1; v2 has one truth | In v2 the event log plus its projection is the only durable state; session markers, locks, spool offsets and pane titles are not consulted for managed execution. |
| 13 | `max_turns`/`max_tokens` as decoration | resolved | The transport maps `max_turns`/`max_tokens`/`max_minutes` to hard budget flags and fails closed on a breach (`transport-omp`, scheduler smoke). |

Deletion of items 1–8 is deferred to the release after the v1 fallback is
removed. The live orchestrator depends on `spawn/status/wait/notify/reap`, and
`HERD_ENGINE=v1` is the tested rollback, so removing them in the same release
would remove the rollback path.

## Verification evidence

- `bun test`: full suite green — 484 pass, 1 skip, 0 fail across 65 files
  (464 pre-WP-11 passes plus 20 WP-11/cutover/follow-up tests).
- `bunx tsc --noEmit`, `bun run build`: green.
- `doctor --invariants`, `stats`: green on the v2 store.
- `doctor --dual-run` on the fixture: `ok`, 0 unexplained divergences.
- Dogfood: `test/wp11-dogfood.test.ts` runs a two-node plan through the
  transport/verification path with sealed evidence and content-addressed
  artifacts, and proves merge queue clean/conflict/revert.
- Kill/restart: `test/wp11-resilience.test.ts` SIGKILLs the daemon mid-run,
  restarts it, and asserts one terminal state and one `task.succeeded` per task.
- Approval: the same file proves a human gate reaches `succeeded` exactly once
  after `approval.decide`.
- CLI: `herdctl run` defaults to v2 and executes; `HERD_ENGINE=v1` dry-runs the
  legacy runner on the same fixture.
- Integration: `test/integrate-cli.test.ts` runs a real daemon and the CLI
  against two temp branches (clean + conflict): prepare, conflict manifest,
  approval token, integrate, revert, then `doctor --invariants` and `stats`
  are green and count the integration events.
- Approval: `test/integration-daemon.test.ts` proves the token is required,
  consumed once, and rejects replay, expiry, wrong scope and wrong identity;
  a rejected token leaves the target unchanged. `test/auto-approve.test.ts`
  proves managed runs omit `--auto-approve` by default, opt in explicitly, and
  fail closed on a permission request.
- Real transport: `HERD_OMP_RPC_SMOKE=1 bun test test/omp-rpc-smoke.test.ts`
  spawns omp 19.6.1, sends a one-turn bounded prompt, observes settle/usage/exit
  and proves no orphaned process group. It is skipped in the default suite.

## Residual risks

- **Reviewer gate needs an external identity.** Without `HERD_VERIFIER` the
  attempt fails closed with `verifier_required`; there is no automatic
  second-agent review.
- **Human approval is async.** An embedded `herdctl run` exits with the task in
  `awaiting_approval`; approve through `herdctl up` + `herdctl approve`.
- **v1 fallback is not maintained long-term.** It is exercised by tests but
  will be removed after one release; new plans should use v2 semantics. Until
  then it retains its legacy auto-approve default; only managed v2 execution
  is fail closed.
- **Linux-first.** Process-group supervision and lease recovery assume `/proc`;
  other platforms degrade without a false isolation claim.
