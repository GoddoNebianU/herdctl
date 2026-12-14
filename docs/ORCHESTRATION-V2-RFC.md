# Orchestration Substrate v2 — Request for Comments

Status: **Proposed. Design only. No implementation has started.**
Branch: `orchestration-v2-rfc`
Date: 2026-12-14
Author: architecture working session
Decision requested: approve the target architecture and the migration phases, or
reject them with named constraints.

This document is deliberately blunt about what is wrong with the current
substrate. The goal is not to preserve `herdctl` 0.1.0. The goal is a substrate
that can supervise many agents across many repositories without lying about
completion, losing work, or burning unbounded money.

---

## 0. Executive summary

`herdctl` currently works as a **terminal-attached supervisor**: it spawns omp
inside tmux, reads the pane title and footer, treats the `π >` glyph as "idle",
then runs checks in the same worktree. That design has reached its ceiling. The
screen is not a task protocol; a JSON file rewritten in place is not an event
log; a per-worktree `mkdir` lock is not a lease; and a parsed `max_tokens` field
that nothing enforces is not a budget.

The recommendation is **Option B: replace the orchestration core in
TypeScript/Bun**, not the language. Concretely:

1. A new `core` library owns a typed task lifecycle, a durable SQLite event
   log, leases with fencing epochs, admission control, budgets, artifacts and
   verification. It runs in two hosts: an **embedded foreground host**
   (`herdctl run`, one plan, exits) and an optional **daemon**
   (`herdctl up`, many plans, Unix socket).
2. Managed agents run **headless through omp's own RPC mode** (`omp --mode
   rpc`, JSON lines on stdin/stdout), which exposes `prompt`, `abort`,
   `steer`, `get_state`, `prompt_result`, `session_settled`, usage and a cost
   cap. The tmux TUI becomes a **display/attach option**, never the source of
   task truth.
3. Completion is a **state transition backed by evidence**: an agent settling
   moves the task to `verifying`; only green checks (or an explicit human or
   independent-reviewer approval) move it to `succeeded`. An agent can never
   mark its own task done.
4. The CLI remains the human interface and a thin JSON-RPC client. Existing
   command names, flags and exit codes are preserved through the cutover.
5. Shared game code is **not** solved by a monorepo or a game runtime. It is
   solved by generated templates plus a small, removable contract packages
   layer (`herd-kit`) that shares schemas and validators, not scenes, strings,
   physics or themes.

A Rust rewrite is a real option and is analysed honestly in §3. It is **not
recommended now**: the dominant risk is semantic, not runtime, and a language
rewrite would consume the migration budget before the state machine is fixed.
Rust becomes the right answer under explicit triggers listed in §3.6.

Estimated cost of Option B: **12–16 engineer-weeks** for a single experienced
engineer with AI assistance, plus dogfood time. Option A (incremental patching)
is cheaper but preserves the false completion model. Option C (full Rust) costs
roughly twice as much and does not remove the semantic work.

The three biggest risks are: (1) omp RPC is young and must be pinned and
contract-tested; (2) a daemon adds a lifecycle and a single point of failure;
(3) migration can silently lose the evidence and attempts already recorded in
JSON state. §9 and §7 define the mitigations.

---

## 1. Scope and method

In scope:

- the orchestration substrate: task lifecycle, scheduling, supervision,
  budgets, leases, durable state, verification, integration, approvals,
  observability, CLI, plugin boundary, migration;
- the shared-resource strategy across the game repositories;
- the protocol choices for agent control and tool access.

Out of scope:

- game mechanics, content, UI or build changes;
- a multi-user or remote orchestration service;
- model routing or training;
- a general-purpose workflow engine.

Method:

- read every module in `src/`, the omp plugin, hooks, tests, and the three
  design documents;
- run the baseline suite (`bun test`: **201 pass, 0 fail, 22 files, 1.2 s**);
- inspect the installed omp 19.6.0 CLI and its shipped type declarations for
  the RPC and ACP surfaces;
- measure the game repositories directly (file hashes, line counts, remotes,
  worktrees);
- consult the ACP, A2A and MCP specifications.

Claims marked `[measured]` were executed in this session. Claims marked
`[source]` come from a cited file. Claims marked `[inference]` are design
judgements, not observations.

---

## 2. Current state: evidence

### 2.1 What exists

- A plan schema (`src/plan.ts`, 905 lines) with dependency graphs, cycle
  detection, write-scope conflict detection, gates, budgets, roles and retry
  policy. This is the strongest part of the current system and should be
  preserved as a format, not thrown away.
- A runner (`src/runner.ts`, 777 lines) that creates git worktrees, spawns an
  ephemeral tmux+omp session, waits for the pane to look idle, executes checks,
  writes an evidence directory, and records status.
- A JSON state store (`src/state.ts`, 224 lines) with atomic rename.
- Directory locks (`src/locks.ts`, 157 lines) with TTL and dead-pid reclaim.
- Screen parsing (`src/omp.ts`, `src/agents.ts`) for title/footer state, cost,
  context and attention prompts.
- A CLI (`src/cli.ts`, 2,107 lines) with a broad command surface.
- An omp plugin (`plugins/omp/ext/`, 1,658 lines) that injects policy, exposes
  `herd_*` tools by shelling out to the CLI, guards file writes, and emits idle
  events.
- Documentation: `ORCHESTRATION.md` (6.7 kB), `README.md` (22 kB),
  `README.zh-CN.md` (22 kB), `TASK-DISPATCHER.md` (36.8 kB),
  `PLUGIN-DESIGN.md` (47.2 kB).
- 22 test files, 201 tests, 2,969 test lines, green in 1.2 s `[measured]`.
- CI runs typecheck, tests and a compiled build (`.github/workflows/ci.yml`).

### 2.2 Problem-by-problem evidence

| # | Problem | Evidence | Consequence today |
|---|---------|----------|-------------------|
| 1 | Completion truth | `src/omp.ts:35-50` parses `π >` as idle; `src/agents.ts:196-207` copies that state; `src/runner.ts:213-238` (`defaultWaitIdle`) waits for it; `src/runner.ts:616-630` proceeds to checks after idle | An agent that stops to ask a question, hits a provider error, or yields mid-thought is indistinguishable from a finished task. With checks declared, a half-done change can pass if the checks happen to be green; without checks the runner fails with "completion is not verifiable" only after the fact. |
| 2 | Budgets and timeouts | `max_turns`/`max_tokens` are declared (`src/plan.ts:26-29`), parsed (`:312-334`), merged (`:385-394`) and printed (`src/cli.ts:1971-1974`), but `grep` finds no enforcement. `max_minutes` is checked only between checks (`src/runner.ts:337-352`), and one check can run forever because `defaultRunCheck` uses `Bun.spawnSync` with no timeout (`src/runner.ts:240-254`). `maxParallel` is a CLI integer with no global admission (`src/runner.ts:482-493`). omp's own `--max-cost` and `--max-time` are unused. | A hung `bun test` or `vite build` blocks the whole batch forever. Cost and token caps are decorative. Parallel width is limited only by how many nodes the caller passes. |
| 3 | Scheduling and resources | `src/runner.ts:480-525` repeatedly evaluates ready nodes and starts a batch; `src/locks.ts:98-140` grants a per-worktree directory lock with a 4-hour TTL (`:7`). There is no queue, no heartbeat, no lease epoch, no crash recovery. A crash leaves the node `running` forever because `runNode` writes `running` before spawning (`src/runner.ts:554-560`). | Parallel runs are opportunistic, not admitted. Two supervisors can race on the same state file. A dead process looks alive until a TTL expires; a stale worker can overwrite a newer attempt. |
| 4 | Collaboration | The only handoff is a markdown brief (`src/runner.ts:293-333`); questions appear only as screen text; artifacts are paths checked with `existsSync` (`src/runner.ts:397-398`); idle notifications are a pane-id spool (`src/spool.ts`, `hooks/herdctl-idle.ts`). | Agents cannot ask a typed question, claim a resource, hand off a partial result, or attach a hash-verified artifact. Integration and merge conflicts live in prose briefs, so they are neither observable nor enforceable. |
| 5 | Verification | Checks run in the worker's own worktree with the daemon's environment (`src/runner.ts:240-254`, `:337-400`). No git SHA, dirty-tree hash, env hash, timeout or isolation is recorded. `verifyNode` re-runs the same checks (`src/runner.ts:672-750`) but does not run them in a clean or independent context. `gate: reviewer` merely marks `blocked` (`src/runner.ts:648-656`). | A worker can claim success and the evidence does not prove what code was tested. A reviewer gate is a dead end, not an independent verdict. |
| 6 | Shared resources | 12 directories under `~/Code/FOSS/Games`; three (`very-bad-piggies`, `-devices`, `-salvage2`) are **git worktrees of one repository** (`git worktree list` shows one common repo) `[measured]`. All eleven directories with a `src/` tree carry `src/i18n.ts` (nine distinct games, because three directories are one repository); every hash differs (180–607 lines) `[measured]`. Every `src/audio.ts` hash differs. `ui.ts`/`save.ts` differ per game. Eleven CI workflow files across ten directories have eight distinct contents; `bingqi` and `bad-piggies` have none `[measured]`. | Copy-paste drift: fixes to CI, tsconfig, i18n validation or save migration must be repeated per game, while the games' engines (Phaser, Pixi, canvas, a Rust backend) make naive code sharing expensive. |
| 7 | Observability and recovery | `writeState` serialises the entire state object and renames it (`src/state.ts:121-140`); `readState` silently drops node entries that fail a loose shape check (`src/state.ts:148-207`); there is no event history, no replay, no `updatedAt` invariant, and no way to reconstruct why a status changed. | State is a snapshot without causation. A corrupt or concurrently written file loses node history. Debugging "why did this node go green" means reading panes and logs after the fact. |
| 8 | Safety | Every runner task is spawned with `autoApprove: true` (`src/runner.ts:196-211`); omp's default approval mode is yolo (`PLUGIN-DESIGN.md` §8.1); the plugin guard explicitly says it is "not a security boundary" (`plugins/omp/ext/guard.ts:4`) and only blocks obvious file-tool writes. `send` refuses when a pane shows an Allow/Deny or y/n prompt (`src/cli.ts:535-537`), which is a text heuristic. | A worker can run destructive commands, push, or read secrets with no per-role capability model, no approval record, and no audit trail beyond a pane. |
| 9 | Maintainability | `src/` is 7,087 lines; `src/cli.ts` alone is 2,107. `TASK-DISPATCHER.md` (36.8 kB) and `PLUGIN-DESIGN.md` (47.2 kB) overlap with `README` and each other. The plugin re-implements CLI access by spawning the CLI (`plugins/omp/ext/shared.ts:140`) and has a second tool surface (`plugins/omp/ext/tools.ts:27`, `:517-627`). | Every new capability needs changes in the CLI, the runner, the state schema, the plugin tool list and the docs. The "shit mountain" risk is real: five places to change one concept. |
| 10 | Migration | There is no dual-run, no engine flag, no export/import, no rollback. `STATE_VERSION = 1` rejects anything else (`src/state.ts:181-189`); the whole plan is hashed and any edit invalidates all state (`src/runner.ts:442-472`). | A rewrite cannot be introduced safely without freezing the old engine and migrating existing runs, so the current design actively discourages replacement. |

### 2.3 What works and must be preserved

1. **Plan schema and validation.** Dependency cycles, duplicate ids, unknown
   dependencies, scope syntax, and write conflicts are already checked
   (`src/plan.ts:547-700`). v2 should keep the JSON shape and most validation.
2. **Evidence directories.** `runs/<project>/<node>/<attempt>/` with stdout,
   stderr, `checks.json` and `failure.md` is the right idea
   (`src/runner.ts:337-400`). v2 makes manifests and hashes first-class.
3. **Verification is not self-certification.** The runner refuses to mark a
   task done without checks or artifacts (`src/runner.ts:641-647`), and
   `task verify` re-runs checks before `--mark-done` (`:672-750`). Keep that
   invariant and strengthen it.
4. **Attention guard for `send`.** It is heuristic, but refusing to type into a
   confirmation dialog prevents real accidents (`src/cli.ts:535-537`).
5. **Atomic file replacement.** The temp-file-plus-rename pattern
   (`src/state.ts:121-140`) is correct for a single file; v2 replaces the
   file with SQLite transactions, not with a naive write.
6. **Fixed workflows in code.** `ship`, `pages`, `prefs`, `reflect`,
   `instructions` keep the orchestrator out of repetitive shell work. Preserve
   their CLI contracts.
7. **The plugin policy/guard idea.** Injecting the task contract, write roots
   and role policy into the worker is valuable (`plugins/omp/ext/policy.ts`,
   `guard.ts`). v2 keeps it as a defence-in-depth layer, but stops calling it a
   security boundary.
8. **The test suite.** 201 tests in 1.2 s is a cheap regression harness. They
   become the characterization suite for the migration.

---

## 3. Options

### 3.1 Framing

Three questions are often conflated:

- **Language**: TypeScript/Bun versus Rust versus another runtime.
- **Core semantics**: screen polling + snapshot JSON versus typed lifecycle +
  durable log + scheduler.
- **Surface**: tmux/TUI versus headless process protocol.

The evidence says the fatal defects are in **core semantics** and **surface**,
not in the language. A Rust port of the current design would still treat
`π >` as completion and still rewrite a JSON file. Conversely, a TypeScript
core rewrite can remove those defects. The options below separate the axes.

### 3.2 Options matrix

Scores are 1–5, higher is better. Weights reflect this user's constraints:
correctness and migration risk dominate; raw throughput does not.

| Criterion (weight) | A. Evolve TS | B. Core rewrite, TS/Bun | C. Full rewrite, Rust | D. Hybrid Rust daemon + TS CLI |
|---|---|---|---|---|
| Correctness/concurrency (25%) | 2 | 4 | 5 | 5 |
| Migration/rollback risk (20%) | 2 | 4 | 2 | 3 |
| Ecosystem/agent fit (15%) | 5 | 5 | 3 | 3 |
| Maintenance/bus factor (15%) | 2 | 4 | 3 | 2 |
| Performance headroom (10%) | 3 | 4 | 5 | 5 |
| Distribution (10%) | 3 | 4 | 5 | 4 |
| Fit with existing skills/tests (5%) | 5 | 5 | 2 | 3 |
| **Weighted score** | **2.8** | **4.2** | **3.6** | **3.6** |

The scores do not show the whole tradeoff, so the cost and risk envelope is
separate:

| Option | Effort | Migration risk | Runtime/ops risk | Main risk | Reversible |
|---|---|---|---|---|---|
| A. Evolve TS | 2–3 wk | Low | Low | Keeps the false completion model and the lost-update store | Yes, but buys little |
| B. Core rewrite, TS/Bun | 12–16 wk | Medium | Medium | omp RPC coupling; daemon lifecycle | Yes: dual engine + DB export |
| C. Full Rust | 20–28 wk | High | Medium | Test rewrite removes the safety net; two systems during migration | Yes, but very expensive |
| D. Hybrid Rust daemon | 16–22 wk | High | High | Two toolchains, two version streams | Yes, but very expensive |

All four meet the latency targets in §14; performance is not a
differentiator at this scale. The differentiators are semantic correctness,
migration safety, and how many systems must be maintained at once.

### 3.3 Option A — evolve the TypeScript system incrementally

What it means: add a timeout to checks, enforce `max_turns`/`max_tokens` by
watching the footer, add a per-node state transition, keep tmux and the JSON
file.

Why it is rejected:

- It preserves the false completion model. `session_settled` exists in omp;
  continuing to infer completion from a screen glyph is an unnecessary lie.
- It preserves the lost-update and crash-recovery problems. A JSON file plus a
  4-hour TTL lock cannot express a lease epoch, a heartbeat, or a fence.
- It preserves the five-copies maintenance problem: any new field still needs
  CLI, runner, state, plugin and docs changes.
- It cannot provide a safe cutover because there is no event history to
  migrate or replay.

It is the cheapest option (roughly 2–3 engineer-weeks) and would make the
current system less dangerous. It is not the refactor the user asked for and
does not solve problems 1, 3, 4, 5, 7, 8 or 10.

### 3.4 Option C — full rewrite in Rust

What it means: new Rust workspace with `herdcore` (daemon), `herdctl` (CLI),
`herd-mcp` (tool server), SQLite via `rusqlite`, process supervision via
`tokio`, JSON via `serde`, and a small TypeScript plugin for omp hooks.

Honest strengths:

- Strong types for the state machine; exhaustive transition matching.
- `tokio` process supervision, signals and timers are excellent.
- Single static binary, no Bun requirement, easy distribution.
- Memory safety and predictable performance under many agents.
- Cargo's test and property-test ecosystem (proptest, insta) is strong.

Honest costs and risks:

- 7,087 lines of `src/` plus 1,658 lines of plugin plus 2,969 lines of tests
  must be re-expressed. Porting tests is not free; characterization tests are
  the migration safety net and rewriting them in the same step removes the net.
- The omp plugin and hooks are TypeScript by nature; the Rust rewrite would
  either keep a TS plugin (two toolchains) or drop the plugin and lose the
  in-session guard/policy integration.
- omp's RPC and hook APIs are moving targets. TS shares the same runtime and
  type ecosystem; Rust must re-declare every frame shape and track changes
  manually.
- SQLite, Unix sockets, process groups, tmux and JSON schema are all available
  in Bun today with first-party APIs; Rust adds build and cross-compilation
  work for no measured bottleneck.
- Migration risk is highest: while the Rust core is built, the old system must
  keep running, and the old system is the one with the broken completion model.
- Estimated 20–28 engineer-weeks plus a longer dogfood period. The risk of
  ending with two half-maintained systems is material.

Verdict: technically viable, but it spends the budget on a language change
before fixing the semantics. Defer, with explicit triggers (§3.6). Option C and
Option D tie on the weighted score; both lose to Option B because they add a
second toolchain and a test rewrite without removing the semantic work.

### 3.5 Option D — hybrid: Rust daemon, TypeScript CLI/plugin

What it means: keep the CLI and plugin in TypeScript; write only the daemon,
scheduler and store in Rust, communicating over JSON-RPC.

Why it is rejected now: it has most of the Rust migration cost (a second
toolchain, build, packaging, type duplication) while the bottleneck remains
semantic. The daemon and CLI would also be versioned separately, which adds a
compatibility matrix for a single-user tool.

Reconsider if: the daemon must run on machines without Bun, must be embedded in
another Rust service, or must supervise hundreds of agents with strict CPU
isolation.

### 3.6 Rust trigger criteria (falsifiable)

Adopt Rust for the core if **any** of these becomes true:

1. `herdctl` must run on a host without Bun/Node and a static binary is a
   requirement (not a preference).
2. A measured workload sustains >100 concurrent agent processes or >1,000,000
   stored events/day on one machine, and Bun's event loop or SQLite write path
   is the proven bottleneck in a profile.
3. The daemon must serve untrusted remote users, requiring an in-process
   authorization boundary and OS sandbox integration that is materially easier
   in Rust.
4. The project needs to embed the core as a library in a non-JS host.

Until then, "Rust is faster" is not evidence for this workload: the cost is
dominated by model latency and subprocess lifetime, not by JSON or SQLite.

### 3.7 Recommendation

**Option B.** Rewrite the core in TypeScript/Bun, preserve the CLI surface,
move managed agents to omp RPC, store events in SQLite, and delete the
screen-derived control path. This is a hardcore refactor of the substrate: new
domain model, new store, new scheduler, new supervisor, new verification
pipeline, new protocol boundary. It is not a language rewrite.

Why this is not "incremental hardening":

- the unit of state changes from a whole-file snapshot to an append-only event
  log with projections;
- the unit of execution changes from "spawn TUI, wait for glyph" to "lease a
  process, consume typed events, verify evidence";
- the unit of coordination changes from a directory lock to a fenced lease
  with heartbeats;
- the unit of extension changes from shelling out to the CLI to a JSON-RPC/MCP
  boundary;
- the migration is dual-run with a shadow engine, not a flag on the old runner.

---

## 4. Target architecture

### 4.1 Design principles

1. **The screen is a view, never a source of truth.** Managed agents speak a
   typed protocol. Human-facing TUI panes may still be parsed for display, but
   no scheduling or completion decision may depend on them.
2. **Every state change is an event.** The event log is the source of truth;
   the current task table is a projection that can be rebuilt.
3. **One writer, one lease, one epoch.** A task has at most one live lease. A
   lease has a monotonically increasing epoch. Reports from older epochs are
   rejected.
4. **Completion requires evidence.** An agent settling is not success. Checks,
   artifacts, and an independent gate decide.
5. **Budgets are enforced, not documented.** Wall clock, cost, tokens, turns
   and check time have hard stops at the supervisor.
6. **Fail closed on ambiguity.** Corrupt state, missing evidence, unknown
   protocol version, or a conflicting writer stops the task and preserves the
   worktree. Never guess "probably done".
7. **Delete aggressively.** Every retained concept must own a distinct
   responsibility. No second state store, no second protocol, no duplicate docs.

### 4.2 Process and component layout

```mermaid
flowchart LR
  subgraph clients [Clients]
    CLI["herdctl CLI"]
    MCP["herdctl mcp (stdio)"]
    ORCH["orchestrator omp session"]
    HUMAN["human"]
  end

  CLI -->|"JSON-RPC 2.0 / Unix socket"| DAEMON["herdcored"]
  MCP -->|"JSON-RPC 2.0 / Unix socket"| DAEMON
  ORCH -->|"MCP tools"| MCP
  HUMAN --> CLI

  DAEMON --> STORE[("SQLite WAL: events, tasks, leases, artifacts")]
  DAEMON --> SCHED["scheduler + recovery"]
  DAEMON --> SUP["agent supervisor"]
  DAEMON --> VER["check + verification runner"]
  DAEMON --> NOTIFY["notifier adapters"]

  SUP -->|"JSONL stdin/stdout"| A1["omp --mode rpc (task A)"]
  SUP -->|"JSONL stdin/stdout"| A2["omp --mode rpc (task B)"]
  A1 --> WT1["attempt worktree A/1"]
  A2 --> WT2["attempt worktree B/1"]
  VER --> WT1
  VER --> WT2
  NOTIFY --> SPOOL["legacy pane spool adapter"]
  NOTIFY --> IM["optional IM/webhook"]
```

Two hosts share the same core library and the same SQLite file:

- **Embedded host** (`herdctl run --file plan.json`): loads the core, acquires
  the single-supervisor lock, schedules one plan until it has no runnable work
  or `--stop-after` is reached, then exits. This preserves the current
  one-command mental model and works in CI.
- **Daemon host** (`herdctl up`): owns many plans, stays alive, serves JSON-RPC
  over a Unix socket, handles notifications and recovery. `herdctl down`
  gracefully drains; `SIGTERM` marks leases and exits.

Only one active supervisor per state root. A lock file with pid, process start
time and boot id plus an advisory `flock` prevents split brain. Read-only CLI
commands open the SQLite file directly (WAL readers do not block the writer).

### 4.3 Agent supervision

**Managed transport: omp RPC.** omp 19.6.0 supports `--mode rpc`, documented in
the shipped types as "Commands are sent as JSON lines on stdin. Responses and
events are emitted as JSON lines on stdout"
(`.../dist/types/modes/rpc/rpc-types.d.ts:1-6`) `[source]`. It exposes exactly
what the scheduler needs:

- `prompt`, `steer`, `follow_up`, `abort` (`rpc-types.d.ts:42-67`);
- `get_state` with `isStreaming`, `isSettled`, `hasPendingAsyncWork`,
  `contextUsage`, `usageLimit` and token speed (`:99`, `:363-424`);
- `prompt_result` with `status: completed|aborted|error`, `retryable`, and
  `code: "cost_cap"` (`:445-476`);
- `session_settled`, a terminal frame emitted when the session goes quiet and
  no background work remains (`:485-486`), distinct from one turn's
  `agent_end`;
- subagent listing, steering and cancellation (`:150-210`);
- model switching, thinking level, todo phases, session entries.

Supervision rules:

- spawn `omp --mode rpc --auto-approve` only when the task's policy allows
  it; otherwise pass `--approval-mode` and route permission requests;
- pass `--max-cost` and `--max-time` from the task budget so omp enforces a
  hard stop even if the supervisor is wedged; map exit code 3 (print-mode cost
  cap) and `prompt_result.code == "cost_cap"` to a budget failure;
- spawn in its own process group (`setsid`), capture stdout/stderr to
  attempt logs, and keep stdin open for commands;
- kill with `SIGTERM` to the group, wait a grace period (default 10 s), then
  `SIGKILL`; never kill by name or broad pattern;
- heartbeat: a `get_state` every 5 s when no frame has arrived, plus a
  process-liveness check (pid + `/proc/<pid>/stat` start time) to detect a
  wedged child;
- mark settled only on `session_settled` (or process exit), never on one
  `agent_end`. The supervisor also waits for the MCP `report(settled)` if the
  task contract requires it, but does not trust it as completion.

**Legacy transport: tmux + hook.** Keep `spawnAgent` and the pane-title hook
for unmanaged, human-owned sessions and for plans that explicitly request
`transport: "tmux"`. The legacy transport emits `agent.settled` from the
`agent_end` hook, not from title parsing. It is a compatibility adapter, not
the default.

**Human attach.** `herdctl attach <task>` opens a tmux window that follows the
attempt's log (`tail -F`) and accepts `herdctl say`; a full TUI attach is
possible only for `transport: tmux`. The headless default intentionally gives
up live keyboard chat in exchange for typed state. This tradeoff is explicit
because it is the main UX regression.

### 4.4 Task lifecycle

```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> queued: admit
  proposed --> canceled: cancel
  queued --> leased: capacity + lease
  queued --> blocked: dependency failed
  queued --> canceled: cancel
  blocked --> queued: reopened
  leased --> running: agent ready
  leased --> failed: spawn failed / lease expired
  running --> awaiting_input: typed question
  awaiting_input --> running: answer
  awaiting_input --> failed: answer timeout
  running --> verifying: settled or exit
  running --> failed: crash / budget
  running --> canceled: cancel
  verifying --> queued: retry (attempt < stop_after)
  verifying --> awaiting_approval: gate
  verifying --> succeeded: checks green + gate satisfied
  verifying --> failed: check red, attempts exhausted
  awaiting_approval --> succeeded: approved
  awaiting_approval --> failed: rejected
  awaiting_approval --> queued: reopen
  queued --> skipped: optional branch skipped
  verifying --> skipped: on_fail = skip
  succeeded --> [*]
  failed --> [*]
  canceled --> [*]
  skipped --> [*]
```

States and invariants:

| State | Meaning | Entry condition | Exit rules |
|---|---|---|---|
| `proposed` | Node admitted to the run but not scheduled | Plan registered, spec validated, spec hash recorded | `queued`, `canceled` |
| `queued` | Waiting for dependencies or capacity | All `needs` succeeded and admission permits | `leased`, `blocked`, `canceled` |
| `leased` | A lease exists, process not yet confirmed running | Lease committed in a transaction | `running`, `failed` |
| `running` | Agent process live | Transport reports ready (first frame or pid alive) | `awaiting_input`, `verifying`, `failed`, `canceled` |
| `awaiting_input` | Agent asked a blocking question | Typed `report(kind=question)` | `running` on answer, `failed` on timeout |
| `verifying` | Agent settled; checks/evidence being evaluated | `session_settled`, process exit, or explicit settle | `queued` (retry), `awaiting_approval`, `succeeded`, `failed` |
| `awaiting_approval` | Evidence complete, gate not satisfied | `gate: human_approve` or `reviewer` | `succeeded`, `failed`, `queued` |
| `succeeded` | Evidence-backed success | Checks green and gate satisfied | Terminal; only a new attempt via explicit reopen |
| `failed` | Attempt exhausted or irrecoverable | Check red, crash, budget, bad evidence | Terminal unless retry policy reopens |
| `blocked` | Cannot proceed because a dependency failed or a resource is unavailable | Dependency state or conflict | `queued` after recovery; terminal until then |
| `skipped` | Deliberately not run | Plan policy after a failed dependency | Terminal |
| `canceled` | Human or plan canceled | `task.cancel` | Terminal |

Hard invariants:

1. At most one non-terminal lease per task.
2. `succeeded` **requires** a `verification.completed` event whose payload
   names at least one check with exit 0 and a matching evidence hash, **or** an
   `approval.granted` event from a human/reviewer identity that is not the
   worker identity.
3. An agent identity may never produce `approval.granted` for its own task.
4. Terminal states are immutable. Reopening appends a new attempt and a
   `task.reopened` event; history is never edited.
5. Every transition records `actor`, `attempt`, `lease_epoch`, `reason`,
   `idempotency_key`, and the triggering event sequence.
6. `verifying` with zero checks and zero artifacts cannot become `succeeded`
   under `gate: auto`; it must go to `awaiting_approval` or fail.

### 4.5 Durable state and event log

**SQLite (WAL) replaces the JSON snapshot.** Bun ships `bun:sqlite`, so this
adds no runtime dependency `[inference from Bun 1.4.5]`. The schema is small
and strict:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;      -- durability over throughput for control events
PRAGMA foreign_keys = ON;

CREATE TABLE events (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              TEXT NOT NULL,
  type            TEXT NOT NULL,
  project         TEXT,
  task_id         TEXT,
  attempt         INTEGER,
  actor_kind      TEXT NOT NULL,       -- human | agent | daemon | plugin
  actor_id        TEXT NOT NULL,
  lease_epoch     INTEGER,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload         TEXT NOT NULL,       -- canonical JSON
  prev_hash       TEXT,
  hash            TEXT NOT NULL
) STRICT;

CREATE TABLE tasks (
  id              TEXT PRIMARY KEY,    -- <project>/<node>
  project         TEXT NOT NULL,
  node_id         TEXT NOT NULL,
  state           TEXT NOT NULL,
  attempt         INTEGER NOT NULL DEFAULT 0,
  spec_hash       TEXT NOT NULL,
  priority        INTEGER NOT NULL DEFAULT 0,
  version         INTEGER NOT NULL DEFAULT 0,  -- optimistic concurrency
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT;

CREATE TABLE leases (
  task_id         TEXT PRIMARY KEY REFERENCES tasks(id),
  epoch           INTEGER NOT NULL,
  owner           TEXT NOT NULL,       -- supervisor instance id
  pid             INTEGER,
  pgid            INTEGER,
  host            TEXT NOT NULL,
  boot_id         TEXT,
  started_at      TEXT NOT NULL,
  heartbeat_at    TEXT NOT NULL,
  expires_at      TEXT NOT NULL
) STRICT;

CREATE TABLE attempts (
  task_id         TEXT NOT NULL REFERENCES tasks(id),
  attempt         INTEGER NOT NULL,
  state           TEXT NOT NULL,
  worktree        TEXT,
  branch          TEXT,
  base_sha        TEXT,
  head_sha        TEXT,
  started_at      TEXT,
  ended_at        TEXT,
  failure         TEXT,
  PRIMARY KEY (task_id, attempt)
) STRICT;

CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,    -- sha256
  task_id         TEXT NOT NULL,
  attempt         INTEGER NOT NULL,
  path            TEXT NOT NULL,       -- original repo-relative path
  media_type      TEXT,
  bytes           INTEGER NOT NULL,
  producer        TEXT NOT NULL,
  created_at      TEXT NOT NULL
) STRICT;

CREATE TABLE checks (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  attempt         INTEGER NOT NULL,
  name            TEXT,
  command         TEXT NOT NULL,
  cwd             TEXT NOT NULL,
  exit_code       INTEGER,
  signal          TEXT,
  timed_out       INTEGER NOT NULL DEFAULT 0,
  started_at      TEXT NOT NULL,
  ended_at        TEXT,
  duration_ms     INTEGER,
  stdout_path     TEXT,
  stderr_path     TEXT,
  head_sha        TEXT,
  dirty_hash      TEXT,
  env_hash        TEXT
) STRICT;

CREATE TABLE approvals (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  attempt         INTEGER NOT NULL,
  action          TEXT NOT NULL,       -- complete | push | merge | delete
  requested_by    TEXT NOT NULL,
  decided_by      TEXT,
  decision        TEXT,                -- approved | rejected
  reason          TEXT,
  created_at      TEXT NOT NULL,
  decided_at      TEXT
) STRICT;
```

Rules:

- A transition is a transaction: append the event, update the projection,
  update the lease, bump `version`. If the event insert conflicts on
  `idempotency_key`, the command is a no-op and returns the existing result.
- `hash = sha256(prev_hash || canonical_json(event_without_hash))` makes the
  log tamper-evident without a blockchain. `doctor` verifies the chain.
- Projections (`tasks`, `leases`, `attempts`) are rebuilt by replaying events.
  `herdctl replay --verify` must produce byte-identical projections.
- Retention: keep all control events forever by default; evidence logs and
  attempt worktrees are pruned by policy (default 30 days for worktrees, 90
  days for stdout/stderr, hashes and manifests forever).
- Compatibility: schema migrations are append-only `schema_migrations` rows;
  a downgrade is a dump to the v1 JSON exporter, never an in-place down
  migration.

Why not a message queue (Redis, NATS, Kafka): single-user, single-host, no
throughput need, and those introduce a second stateful service. Why not a
library like Temporal: it would replace this project's reason to exist and add
a server. SQLite is the boring, sufficient choice.

### 4.6 Scheduler and admission control

The scheduler is event-driven, with a 1 s safety timer. On every relevant event
(`task.succeeded`, `task.failed`, `lease.expired`, `slot.freed`, `plan.changed`)
it recomputes the ready set:

1. Evaluate the plan graph against projections (same semantics as
   `evaluatePlan` today): pending nodes whose dependencies are all succeeded
   are ready; failed/blocked/skipped propagate.
2. Filter by capacity:
   - global `max_agents` (default 4, configurable);
   - `max_agents_per_project`;
   - `max_agents_per_model` (provider concurrency);
   - one **repo writer** at a time for operations that touch the repo's shared
     state (install, push, merge); worktree writers may run in parallel only
     when their scopes do not overlap and their resolved git common dirs are
     different, or when the plan declares `allow_concurrent_worktrees`;
   - `max_cost_per_hour` and plan cost cap.
3. Sort ready nodes by (priority, critical-path depth, FIFO age). Aging
   prevents starvation. Reserve one slot for human/interactive tasks if
   configured.
4. For each selected node, in one transaction: increment the attempt, create a
   lease with `epoch = previous + 1`, write `task.leased`, and commit.
5. Spawn the agent. On spawn failure, append `agent.spawn_failed`, delete the
   lease, and either retry or fail according to policy.
6. Emit `task.started` only when the transport confirms readiness.

The scheduler never spawns from a read-only projection without a lease, and
never spawns more than the configured width. Admission is a persisted decision,
not a local variable, so a daemon restart resumes the same queue.

### 4.7 Leases, heartbeats and fencing

A lease is a row with an epoch, owner, pid, pgid, host, boot id, heartbeat and
expiry. Acquisition is a single transaction on a single writer (the daemon or
the embedded supervisor lock).

- Heartbeat interval: 5 s. Lease expiry: 30 s without heartbeat, or 3 missed
  intervals, whichever is longer. A process liveness check (pid + start time)
  is authoritative over a stale row.
- Reattachment is honest about its limits: an RPC child's stdin/stdout belongs
  to the supervisor that spawned it. If that supervisor dies, the pipe is gone
  and the child is expected to exit. Recovery therefore **kills and requeues**
  an unreachable RPC child; it does not pretend to reattach. Reattachment is
  supported only for the legacy tmux transport, whose pane outlives the CLI.
  Attempt worktrees and branches survive either way, so no committed work is
  lost; the next attempt can read the previous diff as an artifact.
- On expiry: append `lease.expired`, mark the attempt failed with
  `reason=lease_expired`, then requeue if `attempt < stop_after`, else fail.
- Fencing: every report includes `lease_epoch`. The store rejects reports with
  an epoch lower than the task's current lease epoch (a `stale_report` event,
  not a crash). This is the fencing-token pattern: a paused old worker cannot
  mutate the new attempt's state even if its writes arrive late
  ([Kleppmann 2016](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)).
- Attempt isolation: each attempt gets its own git worktree and branch
  (`runs/<project>/<node>/<attempt>/wt`, branch `herd/<project>/<node>/<attempt>`).
  A stale worker may still write files in its old worktree, but that worktree
  is never merged and can be deleted after evidence export. This is deliberate:
  OS-level write prevention is not reliable across all agent tools, so the
  design makes stale writes harmless rather than pretending to block them.

Crash recovery runs before any scheduling:

```mermaid
flowchart TD
  START["supervisor start"] --> LOCK["acquire state-root lock"]
  LOCK -->|held by live supervisor| REFUSE["refuse write mode; read-only allowed"]
  LOCK -->|acquired| INTEG["PRAGMA integrity_check + hash chain"]
  INTEG -->|fail| REFUSE["refuse to run; print recovery command"]
  INTEG -->|ok| LEASES["scan leases: pid alive? heartbeat fresh?"]
  LEASES -->|dead or expired| EXPIRE["append lease.expired; fail/requeue by policy"]
  LEASES -->|alive| KEEP["keep task; reattach supervisor"]
  EXPIRE --> WT["scan attempt worktrees; record dirty state"]
  KEEP --> WT
  WT --> ORPHAN["kill orphaned process groups owned by this state root"]
  ORPHAN --> EMIT["append recovery.completed"]
  EMIT --> SCHEDULE["start scheduler"]
```

### 4.8 Budgets and timeouts

All budgets are per attempt. `stop_after` limits attempts.

| Budget | Enforcement point | Default | On breach |
|---|---|---|---|
| `max_wall_ms` | supervisor timer + omp `--max-time` | plan default 60 min | terminate group, `failed` with `budget=wall` |
| `max_cost_usd` | omp `--max-cost` + RPC usage | plan default $5 | omp stops; supervisor records `budget=cost` |
| `max_tokens` | usage frames + supervisor counter | none | `abort`, `failed` |
| `max_turns` | count `prompt_result`/turn frames | none | `abort`, `failed` |
| `check_timeout_ms` | check runner timer | 15 min (install 30 min) | `SIGTERM` group, 10 s grace, `SIGKILL`; `timed_out=1` |
| `max_checks` | check runner count | none | stop remaining checks, `failed` |
| `stop_after` | attempt counter | 1 | terminal `failed` or `skipped` per `on_fail` |
| plan cost cap | scheduler admission | optional | no new spawns; running tasks allowed to finish or abort |

Two independent layers: omp's native caps protect against supervisor bugs; the
supervisor's caps protect against omp bugs. A breach is never retried silently;
retry requires a fresh attempt with a budget reset recorded in the event log.

Check execution:

- asynchronous spawn with a supervisor timer, not `spawnSync`;
- `cwd` is the attempt worktree;
- env is an allowlist: `PATH`, `HOME` (read-only view if sandboxed),
  `CI=true`, task identity, and check-declared vars; no daemon socket, no
  secrets unless the check declares `secrets: [...]` and the policy grants it;
- output is streamed to bounded log files (default 10 MB per stream, then
  truncate with a marker);
- record `exit_code`, `signal`, `timed_out`, `duration`, `head_sha`,
  `dirty_hash` (sha256 of `git status --porcelain=v2` plus unstaged diff),
  `env_hash`, stdout/stderr paths.

### 4.9 Artifacts

An artifact is a content-addressed blob plus metadata, not an arbitrary path.

- `artifact.put` validates the declared path is inside the attempt worktree,
  hashes the bytes (sha256), copies or hardlinks into
  `artifacts/sha256/<prefix>/<hash>`, and appends `artifact.registered` with
  task, attempt, producer and media type.
- Plan nodes declare required artifacts by path (and optionally kind). A task
  cannot enter `verifying` successfully until every required artifact is
  registered with a hash.
- Handoff between nodes uses artifact ids and immutable metadata; a downstream
  node reads content by id or through a materialized path in its worktree.
- Retention: blobs referenced by a succeeded task are kept; unreferenced blobs
  are garbage-collected after a grace period. A blob is never overwritten.
- Cross-repo artifacts (e.g. a design report from a game repo to a shared
  package repo) use the same store; paths are metadata, not identity.

### 4.10 Verification

Verification is a separate phase owned by the supervisor, not the worker.

1. On settle/exit, the supervisor snapshots the attempt: head SHA, dirty hash,
   list of changed paths, artifact hashes, log paths.
2. It runs every check in the attempt worktree with the timeout/isolation rules
   above. The check command is the plan's command; the daemon supplies the
   environment.
3. It compares the changed paths against the node's `write_scope`. A violation
   is an evidence failure even if checks are green.
4. If the node declares artifacts, it verifies each registered blob hash
   against the bytes in the attempt.
5. Gate handling:
   - `auto`: if at least one check exists and all are green and scope/artifacts
     are clean, `succeeded`; otherwise `awaiting_approval` (never silent
     success).
   - `reviewer`: spawn a **separate** verify task (role `verify`, read-only,
     fresh context) with the diff, artifact hashes, check logs and the node
     contract. The verifier must return a structured verdict; its identity
     differs from the worker. Its verdict is an `approval` row.
   - `human_approve`: wait for `herdctl approve <task> --yes --reason ...`.
     The approval is recorded with the human identity and cannot be forged by
     an agent tool.
6. Append `verification.completed` with the full manifest; projection moves the
   task.

What counts as proof:

- green check in the attempt worktree at the recorded head/dirty hash;
- required artifacts present with matching hashes;
- write-scope compliance;
- gate satisfied by a non-worker identity.

What does not count: the agent's prose summary, a green pane footer, an
`agent_end` event, a check that ran in another directory, or a manually edited
state file.

### 4.11 Integration and merge

- `integrate` nodes declare `merges: [{branch, base}]` and depend on the
  branches they integrate.
- The daemon serialises integration per repository (repo resource lease),
  fetches the base, creates an integration worktree and branch, and merges
  each branch with `--no-ff`.
- On conflict: append `merge.conflict` with the conflicted file list and a diff
  artifact, move the node to `blocked`, and notify. It never force-resolves.
- Resolution is a new attempt: a human or an `integrate` agent works in the
  integration worktree, commits, and re-enters verification. Checks run on the
  merged result.
- Push is a distinct action with its own approval (`action=push`), a pre-push
  SHA check, and no force. A push after a rejected approval is impossible
  because the approval row is required by the push command.
- Cross-repo integration (e.g. a shared package release consumed by a game) is
  not automatic in v2. The shared-resource strategy (§6) uses versioned
  packages, so integration is a version bump plus a consumer update, not a
  merge of unrelated histories.

### 4.12 Observability

- `events` is the API: `herdctl events --follow --json` streams typed events;
  filters by project, task, type.
- `status` renders a projection; `status --porcelain` keeps one line per agent
  or task.
- `replay` rebuilds projections from events and verifies the hash chain.
- `doctor` checks invariants: orphan leases, duplicate writers, stale
  heartbeats, dangling artifact refs, hash-chain breaks, schema drift, worktree
  leaks, process groups owned by dead tasks.
- `stats` aggregates cost, tokens, wall time, attempts, failure reasons and
  queue depth per project/node.
- Optional OpenTelemetry export: one span per task plus one per check, no
  per-token spans. This is off by default to keep the local footprint small.
- Logs are per attempt, bounded, and addressable by `task logs <id> --attempt
  N --follow`.

The event log makes "why" answerable: every status has a sequence number, an
actor, a reason, and the preceding event.

### 4.13 Approvals and security

Trust model:

- The daemon is trusted.
- Agent processes and check commands are semi-trusted: they can execute
  arbitrary code in the repository by design.
- The repository content is semi-trusted (agents can write it).
- Secrets are trusted and must not enter agent context by default.

Capabilities are compiled from the plan role and node scope:

| Capability | Orchestrator | Implement | Verify | Integrate | Human |
|---|---|---|---|---|---|
| read repo | yes | yes | yes | yes | yes |
| write worktree | no (except state root) | scoped | no | integration worktree | yes |
| run checks | yes | yes | yes | yes | yes |
| push | via approval | no | no | via approval | yes |
| merge | no | no | no | yes, in integration worktree | yes |
| spawn child agent | yes | no | no | no | yes |
| approve completion | no (self) | no | yes (other task) | no | yes |
| use secrets | explicit grant | explicit grant | no | explicit grant | yes |

Enforcement layers:

1. **Transport flags**: `--tools`, `--no-extensions`, `--approval-mode`,
   `--max-cost`, `--max-time`, `--add-dir`/cwd.
2. **In-session plugin**: the guard and policy blocks (keep them, but call them
   defence in depth, not a boundary).
3. **OS sandbox** where available: `bwrap` with a read-only root and a writable
   worktree; probe at startup; if unavailable, warn and downgrade explicitly
   (never silently claim isolation).
4. **Supervisor**: refuses to run a task whose plan violates scope or lacks a
   required capability; validates every artifact path; strips daemon control
   from check env.
5. **Approval records**: destructive actions (`push`, `merge`, `delete`,
   `force`) require an `approvals` row written by a human identity or a
   distinct verifier. The row is single-use and bound to task, attempt and
   action hash.

Secrets:

- Prefer `omp secrets`/provider auth, inherited by the agent process, never
  printed.
- If a task needs a secret, inject it by name from a 0600 file into the child
  environment; never in argv (visible in `ps`), never in the brief, never in
  logs. Redact known secret values from captured stdout/stderr before writing
  evidence.
- Checks get no secrets unless declared; the default is none.

Audit: approvals, pushes, merges, cancellations, policy changes and secret
access are events. `herdctl audit --task <id>` prints the chain.

### 4.14 CLI and UX

Compatibility is a requirement. Existing commands keep their names, primary
flags and exit codes (0 ok, 1 usage/validation, 2 node failed, 3 blocked/lock).
New commands are additive.

| Command | v2 behavior |
|---|---|
| `herdctl up` / `down` | start/stop the daemon; `up --foreground` runs the embedded host |
| `herdctl run --file plan.json` | embedded host for one plan (no daemon required) |
| `herdctl status [--porcelain] [--json]` | agents and tasks from projections; unmanaged tmux agents still shown |
| `herdctl task submit/list/show/wait/logs/cancel/retry` | task lifecycle over RPC |
| `herdctl events [--follow] [--json]` | event stream |
| `herdctl approve <task> --yes|--no --reason` | human approval |
| `herdctl artifact list|get` | content-addressed artifacts |
| `herdctl say <task> <text>` | RPC `steer`/`follow_up` to a managed task |
| `herdctl attach <task>` | log-follow window; TUI only for legacy transport |
| `herdctl replay --verify` | rebuild and compare projections |
| `herdctl doctor [--bench] [--compare]` | invariants, baseline metrics, legacy parity |
| `herdctl spawn/send/wait/watch/reap` | unchanged for unmanaged tmux sessions; managed paths delegate to the daemon |
| `herdctl plan validate/graph` | unchanged, plus v2 fields |
| `herdctl ship/pages/prefs/reflect/instructions` | unchanged contracts |
| `herdctl mcp` | stdio MCP server for agent tools |

JSON output gets a schema discriminator (`"schema": "herd.v2.task"`, etc.) so
scripts can detect the version. Human output stays compact and one-line-per-
agent/task where it already is.

Briefs remain: `task submit` writes a `BRIEF.md` compiled from the contract.
The difference is that completion no longer depends on the brief's prose; the
brief tells the agent what to do, the daemon decides whether it did it.

### 4.15 Plugin and extension model

Three planes, each with a narrow purpose:

1. **omp plugin (TypeScript, in-session)**: hooks for policy injection, write
   guard, idle/settled fallback, and registration of the MCP server. It may
   shell out only for diagnostics; normal tool calls go through MCP to the
   daemon.
2. **MCP server (`herdctl mcp`, stdio)**: exposes the task-scoped tool surface
   to any MCP-capable agent, not just omp. Tools: `herd_status`, `herd_next`,
   `herd_report`, `herd_ask`, `herd_artifact_put`, `herd_artifact_get`,
   `herd_wait`, `herd_prefs`, `herd_plan`. It reads a capability token from the
   environment and refuses tools outside the task's role.
3. **Daemon extension interfaces (compile-time)**: `Transport` (omp-rpc,
   tmux-hook), `CheckRunner` (process, container), `Notifier` (spool, webhook,
   IM), `Policy` (capabilities, approvals). These are TypeScript interfaces
   selected by config; there is no dynamic third-party plugin ABI in v2.
   Dynamic loading is a security and compatibility surface that the current
   single-user scale does not justify.

The plugin's `herd_*` tools that spawn the CLI (`plugins/omp/ext/tools.ts`) are
replaced by MCP tools. This removes a process per tool call and one duplicate
tool schema.

---

## 5. Protocols

### 5.1 Candidates

| Protocol | What it actually is | Fit for this problem | Cost |
|---|---|---|---|
| **omp RPC** (`--mode rpc`) | JSON lines over stdin/stdout; commands and events for one omp session | Direct control and state for managed agents; already implemented and versioned with the binary | Low; pin and contract-test |
| **ACP** | JSON-RPC 2.0 over stdio for editor/client ↔ agent; `initialize`, `session/new`, `session/prompt`, `session/update`, `session/cancel`, permission requests, fs/terminal client methods ([spec](https://agentclientprotocol.com/protocol/v1/overview)) | Standard agent interface; omp already ships `omp acp` (`src/commands/acp.ts`); useful for editor interoperability and non-omp agents | Medium; adapter, not core |
| **A2A** | HTTP(S) agent-to-agent protocol; Agent Cards, tasks, messages, artifacts, streaming/push ([spec](https://a2a-protocol.org/latest/topics/key-concepts/)) | Overkill for one host and one user; its task vocabulary is useful, its transport and discovery are not | High; adds a network service/auth model |
| **MCP** | JSON-RPC 2.0; tools/resources/prompts between hosts and servers ([spec](https://modelcontextprotocol.io/specification/2025-06-18)) | Exactly right for exposing herdctl tools to agents; omp is an MCP host | Low; server implementation |
| **JSON-RPC 2.0** | Request/response + notifications over a transport | Right wire format for the local daemon API | Low |
| **Custom new protocol** | A bespoke wire format | Not justified | High |

### 5.2 Decisions

**Adopt:**

1. **omp RPC as the managed-agent transport.** It is the only interface that
   exposes `session_settled`, `prompt_result`, `get_state`, usage and
   cancellation without parsing a TUI. Wrapped behind an `AgentTransport`
   interface so a future ACP adapter is possible.
2. **JSON-RPC 2.0 over a Unix domain socket for the daemon API.** Same envelope
   as MCP/ACP, no new framing invention, easy clients in TS/Python/shell.
3. **MCP over stdio for the agent tool surface.** It replaces the plugin's
   shell-out tools and works with any MCP-capable agent.
4. **ACP as an optional adapter** (not the core). It is valuable when an editor
   or a non-omp agent needs to drive or observe a task. It is not a scheduler
   bus: ACP has sessions and prompts, not leases, admission or evidence.
5. **A2A vocabulary, not transport.** Use `submitted`, `working`,
   `input-required`, `completed`, `failed`, `canceled` as inspiration for the
   task states, but do not run an HTTP agent network for a single-user local
   orchestrator.
6. **A small typed domain message for agent reports** (§5.4). It is built, not
   adopted, because ACP/A2A/MCP do not define attempts, lease epochs, evidence
   hashes or a supervisor-owned completion gate. It travels inside JSON-RPC,
   so no new wire format is introduced.

**Refuse:**

- a new wire protocol: JSON-RPC covers commands/notifications, and the domain
  schema is payload, not framing;
- an "agent bus" built on ACP: the STATUS file already records the scout
  finding that ACP is editor-facing with no discovery, broadcast or cross-
  session routing; nothing in the current evidence contradicts that;
- A2A HTTP federation in v2;
- a message queue or external workflow server;
- dynamic third-party daemon plugins in v2.

### 5.3 Daemon API (JSON-RPC 2.0)

Methods (subject to the schema version):

```
daemon.ping            -> {version, pid, startedAt, lock}
daemon.status          -> {tasks, agents, queue, budgets}
plan.register          -> {planId, hash, nodes}
plan.validate          -> {errors, warnings}
task.list              -> [Task]
task.get               -> Task
task.submit            -> {taskId, state}
task.cancel            -> {taskId, state}
task.retry             -> {taskId, attempt}
task.answer            -> {taskId, state}          # answer an awaiting_input
task.report            -> {accepted, seq}           # agent → daemon
artifact.put           -> {id, sha256, bytes}
artifact.get           -> {path, mediaType, bytes}
approval.request       -> {approvalId}
approval.list          -> [Approval]
approval.decide        -> {approvalId, decision}
agent.list             -> [Agent]
agent.steer            -> {accepted}
agent.stop             -> {accepted}
event.subscribe        -> stream of Event
event.replay           -> {from, to, count}
doctor.run             -> {checks, ok}
stats.query            -> {cost, tokens, wallMs, attempts}
```

Authentication: Unix socket mode 0600 in `$XDG_RUNTIME_DIR/herdctl/`, plus a
capability token file for agent subprocesses. Same-UID access is the boundary;
the token prevents accidental cross-task tools, not a hostile same-user
attacker. This is stated honestly rather than pretending to be a security
sandbox.

### 5.4 Agent report schema and invariants

`task.report` payload is a discriminated union:

```jsonc
{
  "v": 1,
  "taskId": "game/terrain",
  "attempt": 2,
  "leaseEpoch": 7,
  "idempotencyKey": "game/terrain:2:settled:2026-12-14T10:00:00Z",
  "kind": "progress" | "question" | "settled" | "artifact" | "error" | "heartbeat",
  "payload": {}
}
```

Variants:

```jsonc
{"kind":"progress","summary":"...","percent":40}
{"kind":"question","question":"...","options":["a","b"],"blocking":true,"timeoutMs":900000}
{"kind":"settled","summary":"...","changedPaths":["src/x.ts"],"claims":[]}
{"kind":"artifact","path":"reports/design.md","mediaType":"text/markdown"}
{"kind":"error","message":"...","retryable":true}
{"kind":"heartbeat","pid":1234,"rssBytes":123456,"tokens":1234,"costUsd":0.12}
```

Invariants:

1. `taskId`, `attempt`, `leaseEpoch` must match a live lease; otherwise the
   report is rejected with `stale_lease` (recorded, not fatal to the daemon).
2. `idempotencyKey` is unique; duplicates return the original sequence, never
   a second transition.
3. `settled` is a **claim**, not a completion. It moves the task to
   `verifying`; it cannot move it to `succeeded`.
4. `question` with `blocking: true` moves to `awaiting_input`; the agent turn
   may block until answered or timeout. A question never means done.
5. Artifact paths must be relative, inside the attempt worktree, and free of
   `..`; the daemon resolves and hashes them server-side.
6. Payloads are capped at 64 KiB; artifacts carry bytes by reference.
7. Unknown `v` or `kind` is rejected with a typed error; the supervisor records
   `protocol.unsupported` and fails the task rather than guessing.
8. The daemon never accepts `state=succeeded` from an agent; there is no such
   field in the report.

This schema is domain-specific on purpose. ACP and A2A do not define leases,
attempts, evidence hashes, or a supervisor-owned completion gate. The schema is
carried over JSON-RPC, so it is not a new wire protocol.

### 5.5 ACP interoperability, concretely

If an ACP adapter is built, it maps:

- `session/new` → a task attempt with a fixed cwd (the attempt worktree);
- `session/prompt` → `AgentTransport.prompt`;
- `session/update` → `task.report(progress)` and logs;
- `session/cancel` → `AgentTransport.abort`;
- `session/request_permission` → `approval.request` for the matching action;
- `session/set_mode` → policy mode (read-only vs write).

ACP does not decide completion. The adapter still calls the verifier; a
`session/prompt` response with `stopReason=end_turn` is the same claim as
`settled`.

---

## 6. Shared resources across the game repositories

### 6.1 Measured evidence

- 12 directories under `~/Code/FOSS/Games`. Three
  (`very-bad-piggies`, `very-bad-piggies-devices`,
  `very-bad-piggies-salvage2`) are **worktrees of the same repository**, not
  independent projects `[measured: git worktree list]`. There are 10 distinct
  games plus 2 extra worktrees of one.
- Independent games: bad-piggies (6,428 TS lines), ball-fighting (11,962),
  bingqi (plain JS), bunny-shooter (5,818), hill-climb-racing (5,304), jetman
  (3,842), plane-war (6,556), plants-vs-zombies (5,336), very-angry-birds
  (4,909), very-bad-piggies (7,998) `[measured]`.
- All eleven directories with a `src/` tree have `src/i18n.ts` (nine distinct
  games); line counts range 180–607; **all hashes differ** `[measured]`.
  Copy-paste divergence, not identical duplication.
- `src/audio.ts` exists in 9; all hashes differ. `ui.ts` exists in 3; all
  differ. `save.ts` exists in 2; both differ.
- Eleven CI workflow files across ten directories, **eight distinct
  contents**; `bingqi` and `bad-piggies` have none. The three
  `very-bad-piggies` worktrees share one remote and one workflow.
- Toolchains differ: Phaser, Pixi, plain canvas/JS, and a Rust backend
  (`ball-fighting/backend`).

Interpretation: the duplication is mostly **shape and boilerplate with
divergence**, not byte-identical code. A naive shared runtime would force
coupling across divergent engines; a monorepo would merge independent release
histories. The savings are real but concentrated in schemas, validation and
generated config.

### 6.2 Options

| Option | Coupling | Release cost | Migration cost | Fit |
|---|---|---|---|---|
| A. Monorepo for all games | High (one build graph, one CI) | High (every game moves together) | High (history, remotes, Pages) | Poor: different engines and 3 worktrees |
| B. Versioned shared packages | Medium (semver, consumer updates) | Medium (publish + bump) | Medium | Good only for pure contracts |
| C. Generated templates + drift check | Low (files are copied, then owned) | Low (regenerate on demand) | Low | Strong for CI/tsconfig/i18n scaffolding |
| D. Build service | Low runtime coupling | High (new service) | High | Poor: no scale need |

### 6.3 Recommendation

**C now, B later for two narrow contracts, never A or D.**

1. `herd-kit` (separate repository, not inside herdctl):
   - `@herd/scaffold`: template generator and drift checker for
     `.github/workflows/ci.yml`, `tsconfig.json`, `vite.config.ts` base,
     README skeleton, `.gitignore`, and Pages workflow. `herdctl`/`herd-kit`
     can *call* it, but the templates live in one repository.
   - Adoption is explicit: `herd-kit scaffold check <repo>` reports drift;
     `update` writes only files that match the last generated hash or shows a
     diff for review. Games remain independent git repositories.
2. `@herd/i18n-contract` (after the scaffold): TypeScript types, locale key
   extraction, a validator that fails CI on missing/extra keys, and a
   `defineMessages` helper. **It does not own the strings.** Each game keeps
   its own `i18n.ts`/locale data. This removes the validation drift without
   coupling copy.
3. `@herd/save-contract`: a versioned envelope type plus a migration registry
   (`v1 -> v2 -> v3`) with pure functions. Games provide reducers and tests.
   It does not own game state fields.
4. `@herd/audio-contract`: manifest and loader interface types only; each
   engine supplies its own adapter (Phaser/WebAudio/canvas).
5. Reusable CI: if the repositories can use a public reusable workflow (or are
   under one owner), publish `.github/workflows/game-ci.yml` with
   `workflow_call` and let each game call it with inputs. Otherwise the
   scaffold template is the fallback. Either way, one source of truth.

Adoption rule for every package: **removable in under a day**. A game must be
able to delete the import and the adapter without rewriting game logic. If a
package fails that test, it is too coupled and must not be shared.

### 6.4 What should never be shared

- UI scenes, components, themes and renderers (Phaser vs Pixi vs canvas).
- Physics, mechanics, level data, balance, strings and copy.
- Game-specific build configuration that depends on an engine plugin.
- Deploy workflows beyond a template, credentials, repository secrets.
- Backend services (ball-fighting's Rust server) with frontend packages.
- The three `very-bad-piggies` worktrees: they are branches of one project, and
  treating them as separate consumers would corrupt version history.

### 6.5 Release and coupling analysis

- Versioning: `0.x` until three consumers are green, then `1.0`; breaking
  changes require a codemod and a migration note. No transitive runtime
  dependencies; `peerDependencies` only for the engine adapter.
- Distribution: npm (public or GitHub Packages) if the games may add
  dependencies; otherwise a git URL pinned by commit. Vendoring is a last
  resort, because it recreates the drift problem.
- Rollout: one game at a time, with a `herd-kit check` CI job. A failed
  adoption is reverted by deleting the dependency; the game keeps working.
- Coupling budget: each package must have <300 lines of runtime code and a
  single responsibility. A "game framework" package is explicitly refused.

---

## 7. Failure model

### 7.1 Failure catalogue

| Failure | Detection | State impact | Recovery | Idempotency rule |
|---|---|---|---|---|
| Daemon crashes (SIGKILL) | Socket EOF; systemd/foreground restart | Leases remain; RPC children lose stdin and exit | On start: expire stale leases, kill unreachable groups, requeue/fail; only legacy tmux panes can be reattached | Event inserts are transactional; replay is safe |
| Agent process crashes | Child exit with signal/non-zero | `running -> failed` | Retry if attempts remain, else terminal | Attempt is unique; old attempt's branch is never merged |
| Agent hangs | No heartbeat/usage for 30 s; pid alive but no frames | `running -> failed` | Kill group, record, retry/fail | Same |
| Agent exits without settling | Process exit before `session_settled` | `verifying` with partial evidence | Run checks; if no checks, `awaiting_approval` or fail | Settle is a claim; verification is authoritative |
| Duplicate execution (lease expired, old worker wakes) | Report epoch < current epoch | Old report rejected | Current attempt continues | Epoch fencing; attempt-scoped worktree |
| Partial DB write | SQLite transaction rollback | None | Retry the command | `idempotency_key` unique |
| Corrupt DB | `PRAGMA integrity_check`, hash-chain verify | Refuse to schedule | Restore last backup; export/import | Backups are pre-migration and daily |
| Disk full | `SQLITE_FULL`, write errors | Refuse admissions; keep last good state | Free space; retry | No partial event; fail closed |
| Network loss / provider outage | `prompt_result.error.retryable` | `running -> failed` after bounded retries | Retry with backoff, then fail | Retry budget is explicit |
| Conflicting writers | Lease + repo resource + write-scope diff | Task `blocked`/`failed` | Serialize or reject | One writer per worktree/repo action |
| Clock skew | Heartbeat monotonic counter + wall clock | None | Use local monotonic time for deadlines; never compare across hosts (single host) | N/A |
| Corrupt state version | `schema_migrations` mismatch | Refuse to start | Run migration or restore backup | Additive migrations only |
| Orphaned process | Process registry by pgid/start time | None | Kill on recovery; record | Pid reuse checked by start time |
| Oversized logs | Byte counter during capture | None | Truncate with marker; preserve tail | Deterministic marker |
| Plan edited mid-run | Per-node `spec_hash` mismatch | Only that task is invalidated | Requeue with new spec; keep old attempt evidence | Old events keep old hash |
| Secret leak in logs | Redaction pass + secret access audit | `failed`, `incident=secret_leak` | Redact in place, rotate the secret, incident event | Never log raw secret; redact on write |

### 7.2 Recovery algorithm

1. Acquire the state-root lock. If held by a live supervisor, refuse to start a
   second one (read-only mode is allowed).
2. `PRAGMA integrity_check`; verify the event hash chain. On failure, refuse to
   schedule and print `herdctl db restore` guidance.
3. Load leases. For each:
   - if the transport is legacy tmux, the pane exists, `pid` is alive and its
     `/proc` start time matches, and the heartbeat is fresh, keep the task and
     reattach;
   - otherwise append `lease.expired`, kill the process group if it still
     exists, mark the attempt `lost_lease`, and apply retry policy. An RPC child
     cannot be reattached after its supervisor dies; this is expected, not a
     bug.
4. Scan attempt worktrees. Record dirty files as an artifact manifest; never
   delete uncommitted work automatically.
5. Kill orphaned process groups recorded in the agent table whose task is
   terminal or whose lease is gone.
6. Append `recovery.completed` with a summary; start the scheduler.
7. If a task was `running` with no lease and no process, it is `failed` with
   `reason=lost_lease`; retry if policy allows.

### 7.3 Idempotency rules

- Every command carries an idempotency key. Derived keys:
  - `task:<id>:attempt:<n>:lease` for lease creation;
  - `task:<id>:attempt:<n>:report:<kind>:<hash(payload)>` for agent reports;
  - `task:<id>:attempt:<n>:check:<index>:<startedAt>` for check results;
  - `approval:<task>:<attempt>:<action>` for approvals.
- Duplicate keys return the stored result and append no new event.
- External side effects (`git push`, `merge`, `delete`) are executed only by a
  command handler that first records an intent event, then performs the action,
  then records the outcome with before/after SHAs. A crash between intent and
  outcome is resolved by checking the remote SHA, not by blind retry.
- Artifacts are content-addressed, so re-uploading the same bytes is a no-op.

---

## 8. Security and approval model

- **Who can run what**: humans can do everything; the orchestrator can plan,
  spawn, steer and approve other tasks but not its own; implementers can edit
  their scope and run checks; verifiers are read-only; integrators can merge in
  the integration worktree. Child spawning is a capability, not a default.
- **Destructive actions**: push, merge, delete worktree, force operations, and
  changes outside the state root require an approval row. A command classifier
  blocks obvious catastrophes even with approval (`rm -rf /`, `git push
  --force`, `git reset --hard` outside the worktree) and records the attempt.
- **Secrets**: provider auth via omp's store; task secrets by name from a 0600
  file; never in argv/briefs/logs; redaction before evidence write; access is
  an event.
- **Sandbox**: best-effort `bwrap` for checks and, where possible, agents
  (read-only root, writable worktree, no network unless declared). The design
  never claims a hard security boundary for arbitrary hostile code on a
  developer machine. If a real boundary is required, that is the Rust trigger
  §3.6(3).
- **Audit**: every approval, push, merge, cancel and secret access is an event
  with actor and reason; `herdctl audit` prints the chain. The event hash chain
  makes after-the-fact edits detectable.
- **Approval UX**: `herdctl approve` prompts with the action, diff summary,
  check results, and reason field. The notifier can forward the request to an
  IM channel, but the decision still writes an approval row; a chat "ok" is not
  an approval unless a bridge authenticates the sender.

---

## 9. Migration and cutover

### 9.1 Principles

- No big bang. The old engine stays runnable until the new one has survived a
  dogfood period and a rollback drill.
- One state root, one active supervisor. The shadow engine never mutates state.
- Every phase has an exit check that is observable and reversible.
- CLI compatibility is preserved; new behavior is additive behind flags.

### 9.2 Phases

```mermaid
flowchart LR
  P0["0. Baseline + RFC"] --> P1["1. Domain core + tests"]
  P1 --> P2["2. SQLite store + importer"]
  P2 --> P3["3. Daemon + RPC + CLI client"]
  P3 --> P4["4. omp RPC supervisor"]
  P3 --> P5["5. Scheduler + leases + recovery"]
  P4 --> P6["6. Checks + evidence + artifacts"]
  P4 --> P7["7. Capabilities + approvals"]
  P5 --> P8["8. Integration + merge queue"]
  P2 --> P9["9. Events + replay + doctor"]
  P6 --> P10["10. Shadow + dual-run"]
  P7 --> P10
  P8 --> P10
  P9 --> P10
  P10 --> P11["11. Default v2 + decommission legacy"]
```

**Phase 0 — Baseline and guardrails (week 0).**
Tag `main`; record 201 tests, omp 19.6.0, Bun version; add this RFC; define
`HERD_ENGINE=legacy|v2`; add a `doctor --compare` harness. Exit: RFC approved,
baseline recorded, no source behavior changes.

**Phase 1 — Domain core (weeks 1–2).**
Extract `packages/core`: plan types and validation (moved, not rewritten),
task states/transitions as pure functions, event payload schemas, invariants.
Add table-driven and property tests (valid transitions, terminal immutability,
epoch monotonicity, idempotency). Exit: 100% transition coverage; invalid
transitions throw typed errors; the existing 201 tests still pass.

**Phase 2 — Durable store (weeks 2–3).**
SQLite schema, migrations, event append with hash chain, projections, importer
from `state/*.json`, exporter back to v1 JSON. Exit: import a real run's state
with attempts/evidence preserved; append 10k events and rebuild projections
byte-identically; `kill -9` during writes leaves a recoverable DB.

**Phase 3 — Daemon and CLI client (weeks 3–5).**
Unix socket, JSON-RPC, token file, CLI client, read commands first
(`status`, `task list/show`, `events`). Keep the old CLI for writes behind
`--engine legacy`. Exit: two concurrent clients; daemon restart preserves
tasks; `status --porcelain` output is compatible; read-only mode works without
a daemon.

**Phase 4 — omp RPC supervisor (weeks 4–6).**
`AgentTransport` implementation for `omp --mode rpc`; process groups;
`session_settled`; `get_state` usage; budget flags; kill/grace; fake-omp test
fixture; one real omp smoke (seconds). Exit: a one-node plan completes through
RPC with evidence; killing the agent mid-run yields one retry and no duplicate
state; a hanging prompt is aborted at the wall cap; `cost_cap` maps to a budget
failure.

**Phase 5 — Scheduler, leases, recovery (weeks 5–7).**
Admission caps, lease epochs, heartbeats, attempt worktrees, crash recovery,
single-supervisor lock. Chaos tests: kill the daemon at random points, kill
agents, expire leases, replay. Exit: no duplicate completion in 100 random
kills; stale reports are rejected; max width is never exceeded; recovery
summary is emitted.

**Phase 6 — Checks, evidence, artifacts (weeks 6–7).**
Async check runner with timeout, env allowlist, git/dirty/env hashes,
content-addressed artifacts, write-scope diff, independent verifier, gates.
Exit: a hanging check is killed at the timeout; a red check fails the task; an
artifact hash mismatch fails; a verifier cannot write; `gate: auto` with no
checks goes to approval, not success.

**Phase 7 — Capabilities and approvals (weeks 7–8).**
Role capabilities, omp flags, guard integration, bwrap probe, approval rows,
destructive-action classifier, audit command. Exit: a worker cannot write
outside its scope or push without approval; an approval is single-use and
task-bound; the audit chain contains the decision.

**Phase 8 — Integration and merge (weeks 8–9).**
Merge queue per repo, conflict manifest, post-merge checks, push approval.
Exit: two conflicting branches produce a blocked task with a file list;
resolution re-enters verification; no force push path exists.

**Phase 9 — Observability (weeks 8–9, parallel).**
Event streaming, replay-verify, doctor invariants, stats, bounded logs.
Exit: replay rebuilds identical projections; doctor detects injected orphan
leases and dangling artifacts; logs stay under the cap.

**Phase 10 — Shadow and dual-run (weeks 9–11).**
`herdctl doctor --compare` runs the v2 decision engine against the legacy
runner for real plans without mutating. New plans default to v2; legacy plans
use `--engine legacy`. A dual-run window records disagreements and false
completions. Exit: two weeks of dogfood with no lost tasks, no duplicate
completion, and no unexplained disagreement; rollback drill passes.

**Phase 11 — Default v2 and decommission (weeks 11–12).**
`v2` is the default; `legacy` is read-only and removed after one minor release;
delete the screen-derived control path and duplicate docs; update README,
skill and instructions. Exit: `bun test` green; CI builds a single binary;
`herdctl status` parity on unmanaged tmux sessions; the delete list is empty.

### 9.3 Data migration

- Import `state/<project>.json` into `tasks`, `attempts`, `checks`,
  `artifacts` and an initial `imported` event per task. Preserve attempts,
  timestamps, evidence paths and last error.
- Derive `spec_hash` per node (canonical node JSON), not the whole plan, so
  editing one node does not invalidate every task.
- Unknown or malformed nodes are imported as `blocked` with
  `reason=legacy_corrupt`; they are never silently dropped (fixing the current
  `readState` behavior).
- Keep the JSON exporter for one release; `herdctl db export --format v1`
  writes the old shape for rollback and for external scripts.

### 9.4 Rollback

- Before migration: `VACUUM INTO` a timestamped backup; verify it opens.
- Rollback = stop daemon → `db export --format v1` → restore `state/*.json` →
  start `herdctl` with `--engine legacy`. The legacy engine reads the exported
  state; evidence directories are unchanged.
- The DB stays on disk for forensics; it is never deleted by rollback.
- A failed phase is reverted by code revert, not by down-migrating the DB.

### 9.5 CLI compatibility

- Keep command names, flags, exit codes and the compact output.
- Add `--json` schema discriminators and deprecation warnings, not breaking
  changes.
- `send`/`wait`/`watch` keep working for unmanaged tmux sessions; managed
  sessions route to the daemon and return the same human-readable shape.
- `task run` remains as an alias for the embedded host; `--engine` selects the
  implementation during the transition.
- The omp skill and `instructions` are updated in the same release as the
  default switch, so a fresh orchestrator does not learn dead commands.

---

## 10. Work packages

Each package is bounded, independently reviewable, and has an acceptance
check that a reviewer can run. Sizes are rough engineer-days for one engineer
with AI assistance.

| WP | Scope | Depends | Size | Acceptance |
|---|---|---|---|---|
| WP-0 | Baseline, flags, RFC, `doctor --compare` skeleton | — | 2 | 201 tests green; baseline recorded; no behavior change |
| WP-1 | `packages/core`: plan move, task FSM, event schemas, property tests | WP-0 | 6 | Transition table complete; terminal immutability; invalid transitions throw |
| WP-2 | SQLite store, migrations, importer/exporter, hash chain | WP-1 | 7 | 10k-event rebuild identical; kill -9 recovery; real state import |
| WP-3 | Daemon, Unix socket JSON-RPC, CLI client, read commands | WP-2 | 8 | Concurrent clients; restart preserves tasks; porcelain parity |
| WP-4 | omp RPC transport, process groups, budgets, settle handling | WP-3 | 9 | One-node real smoke; kill/retry once; wall/cost caps enforced |
| WP-5 | Scheduler, admission, leases, epochs, recovery, attempt worktrees | WP-3 | 9 | 100-kill chaos suite; no duplicate completion; width cap |
| WP-6 | Check runner, evidence manifest, artifacts, verifier, gates | WP-4 | 8 | Timeout kill; red check fails; hash mismatch fails; verifier read-only |
| WP-7 | Capabilities, approvals, guard, bwrap probe, audit | WP-4 | 7 | Scope violation blocked; push needs approval; single-use token |
| WP-8 | Integration/merge queue, conflict manifest, post-merge checks | WP-5, WP-6 | 6 | Conflict blocked with files; resolution verifies; no force push |
| WP-9 | Events stream, replay-verify, doctor invariants, stats, log caps | WP-2 | 5 | Replay identical; injected faults detected; logs bounded |
| WP-10 | `herd-kit` scaffold + i18n/save contracts (separate repo) | WP-0 | 8 | 3 games adopt without code changes; drift check reports 8 CI variants |
| WP-11 | Shadow/dual-run, default switch, decommission, docs/skill | WP-5..9 | 8 | Two-week dogfood; rollback drill; delete list empty |

Parallelism: WP-1 → WP-2 → WP-3 is the spine. WP-4 and WP-5 can run in
parallel after WP-3. WP-6 and WP-7 can run in parallel after WP-4. WP-8
depends on both WP-5 and WP-6. WP-9 can start after WP-2. WP-10 is independent
and can start immediately. WP-11 is last.

Critical path: WP-0 → WP-1 → WP-2 → WP-3 → WP-4 → WP-6 → WP-8 → WP-11
(about 14–16 weeks). WP-5 can overlap; WP-7 and WP-9 overlap.

---

## 11. Delete list

Delete or replace, with the reason:

1. `src/state.ts` JSON snapshot and `applyState` overlay → SQLite projections
   plus a read-only v1 exporter. The current `readState` silently drops
   malformed nodes (`:148-207`); the new importer records `blocked`.
2. `src/locks.ts` directory locks → lease rows with epochs. The 4-hour TTL
   (`:7`) is not a heartbeat.
3. `src/session.ts` session markers and `HERD_AUTO_EXIT` as the primary
   lifecycle → agent registry and supervisor-owned process groups. Keep the
   marker only for the legacy tmux adapter.
4. `src/wait.ts` idle polling from the control path → transport events. Keep
   the function only for unmanaged tmux display, if needed.
5. `src/runner.ts` `defaultWaitIdle`, `defaultRunCheck`, `runNode` → supervisor
   + check runner. The `Bun.spawnSync` check (`:240-254`) and `autoApprove`
   default (`:196-211`) must not survive into v2.
6. `src/omp.ts` title/footer parsing and `src/agents.ts` state derivation from
   the control path → a display-only module (or delete). `parseTitle`'s `π >`
   rule (`src/omp.ts:35-50`) is the root of problem 1.
7. `src/reap.ts` → daemon orphan/process reaper. Keep the CLI for unmanaged
   sessions only.
8. `src/spool.ts` and the pane-title hook as a completion source → event
   subscription. Keep the spool as an adapter for legacy notifications.
9. `plugins/omp/ext/tools.ts` shell-out tool surface → MCP server tools. One
   tool schema, no subprocess per call.
10. Whole-plan `planHash` invalidation → per-node `spec_hash`. Editing one node
    should not invalidate every task (`src/runner.ts:442-472`).
11. `TASK-DISPATCHER.md` and `PLUGIN-DESIGN.md` as separate overlapping design
    docs → fold the durable decisions into `docs/` (this RFC plus a short
    architecture reference) and delete or archive the originals. Their useful
    evidence is cited here.
12. Any "second state" pattern: session markers, state JSON, lock dirs, spool
    offsets and pane titles all encode overlapping truths today. v2 permits
    exactly one durable truth (the event log) plus read-only adapters.
13. The `max_turns`/`max_tokens` fields as decoration: either enforce them in
    the supervisor (preferred) or remove them from the schema. No third state.

---

## 12. Non-goals

- A multi-user, multi-tenant or remote orchestration service.
- An HTTP agent network or A2A federation.
- A web UI, a dashboard, or a Kubernetes operator.
- A general-purpose DAG/workflow engine (Temporal, Airflow). Herdctl is a local
  coding-agent supervisor, not a data pipeline.
- Model routing, fine-tuning, evaluation or training.
- Game code, assets, content or deployment changes.
- A monorepo migration of the game repositories.
- A hard security boundary against hostile code on a developer machine.
- Automatic merge without checks or approval.
- Replacing tmux as a human terminal multiplexer. tmux remains for human
  sessions; it is just no longer the supervisor.

---

## 13. Open questions for the user

These need a decision before or during WP-7/WP-11. Each has a recommended
default.

1. **Daemon lifecycle.** Is an always-on user service acceptable, or must every
   invocation be foreground? Recommendation: foreground embedded host by
   default, optional `herdctl up` daemon (systemd user unit is a one-line
   install), because most runs are short and a daemon should be opt-in.
2. **SQLite.** Is adding `bun:sqlite` (built-in, no new dependency) acceptable?
   Recommendation: yes. If not, the fallback is an append-only JSONL log plus
   an index, which is strictly worse for queries and recovery.
3. **TUI loss.** Managed agents will not have a live TUI. Is `herdctl say` +
   `task logs --follow` + `attach` enough, or do you require interactive tmux
   for some tasks? Recommendation: headless default; `transport: tmux` for
   human-in-the-loop tasks.
4. **Budget source.** Is omp's provider-reported cost good enough for hard
   caps, and what are the defaults per plan/node? Recommendation: use it as
   the primary signal, default $5/task and $50/wave, with explicit overrides.
5. **Retention.** How long should events, evidence logs and attempt worktrees
   live? Recommendation: events forever, logs 90 days, worktrees 30 days,
   artifacts while referenced.
6. **Shared package distribution.** npm public, GitHub Packages, or pinned git
   dependencies? Are games allowed to add dependencies? Recommendation:
   GitHub Packages or git URL; keep runtime dependencies at zero.
7. **Platform scope.** Is Linux-only (bwrap, tmux, `/proc`) acceptable, or must
   macOS/Windows work? Recommendation: Linux-first, with explicit degradation
   and no false isolation claims elsewhere.
8. **Approval channel.** CLI only, or also an IM bridge (Feishu/OpenClaw)? If a
   bridge, how is the sender authenticated? Recommendation: CLI first; bridge
   only with an authenticated identity mapping.
9. **Gate defaults.** Should `role: implement` with `gate: auto` require at
   least one check? Recommendation: yes, it is a validation error in v2.
10. **Scope of `herd-kit`.** Separate repository or a `tools/` directory in
    herdctl? Recommendation: separate, because the games must consume it
    without depending on the orchestrator's release cadence.

---

## 14. Performance and resource targets

Targets are for the daemon on the reference machine (Linux x64, 8 GB RAM,
local SSD), with 20 tasks and 4 concurrent agents.

| Metric | Target | Measurement |
|---|---|---|
| Daemon cold start to accepting RPC | < 300 ms | `hyperfine 'herdctl up --foreground'` with a trivial plan |
| Idle RSS | < 100 MB | `/usr/bin/time -v`, `ps -o rss` over 10 min |
| Idle CPU | < 1% of one core | `pidstat -p <pid> 1 60` |
| Event append p99 | < 5 ms | microbench: 10k sequential transactions |
| `status --json` p95, 1k tasks | < 50 ms | seeded DB query bench |
| Scheduler decision, 1k tasks | < 10 ms | load 1k nodes, measure `schedule()` |
| Crash detection | < 15 s | kill -9 an agent, measure to `failed`/retry event |
| Lease expiry false positive | 0 in a 1-hour soak with 4 agents | soak test |
| Check timeout kill | within 1 s of the deadline | fake check that sleeps |
| Log write overhead | < 2% of check wall time | compare a CPU-bound check with and without capture |
| DB size, 100k events | < 200 MB | `du -h` after the append bench |
| CLI cold start | < 150 ms | compiled binary, `hyperfine` |
| Duplicate completion rate | 0 in the 100-kill chaos suite | fault injection |
| Lost-task rate on daemon kill | 0 committed-task loss | kill -9 loop with fsync |

How to measure:

- `bun:test` microbench for store and scheduler, run in CI with a generous
  threshold to catch regressions, not to benchmark hardware.
- `herdctl doctor --bench` for end-to-end numbers on the local machine.
- `sqlite3 herd.db 'EXPLAIN QUERY PLAN ...'` for every hot query; no query may
  do a full scan of `events` for status.
- `hyperfine` for CLI/daemon startup.
- A soak harness with the fake transport: 20 tasks, 4 agents, random kills,
  1 hour; assert invariants and zero duplicates.
- For the legacy path, no performance target: it is frozen and removed.

Rust triggers (§3.6) use these measurements: a Rust claim must show a Bun
profile where the event loop or SQLite write path is the bottleneck, not a
synthetic benchmark.

---

## Appendix A — Current-state references

- Plan schema, budgets, validation: `src/plan.ts:26-29`, `:312-334`,
  `:385-394`, `:547-700`, `:689-699`, `:773-875`.
- State snapshot: `src/state.ts:121-140`, `:148-207`, `:181-189`, `:210-224`.
- Runner: `src/runner.ts:147-194` (worktree), `:196-211` (auto-approve spawn),
  `:213-238` (idle wait), `:240-254` (unbounded check), `:293-333` (brief),
  `:337-400` (evidence), `:401-407` (retry), `:437-525` (loop),
  `:543-660` (node run), `:641-647` (no-checks refusal), `:648-656` (gate),
  `:672-750` (verify).
- Locks: `src/locks.ts:7`, `:98-140`.
- Idle detection: `src/omp.ts:35-50`, `src/agents.ts:196-207`,
  `src/wait.ts:25-72`.
- CLI: `src/cli.ts:511-577` (send), `:535-537` (attention guard),
  `:579-622` (wait), `:1574-1680` (task), `:1986-2035` (doctor).
- Plugin: `plugins/omp/ext/guard.ts:4`, `:199-232`;
  `plugins/omp/ext/shared.ts:140`; `plugins/omp/ext/tools.ts:27`, `:517-627`.
- CI: `.github/workflows/ci.yml:1-16`.
- Docs sizes: `PLUGIN-DESIGN.md` 47,238 B; `TASK-DISPATCHER.md` 36,823 B;
  `README.md` 22,287 B; `README.zh-CN.md` 21,938 B.
- Baseline: `bun test` → 201 pass, 0 fail, 22 files, 1.2 s; `omp --version` →
  `omp/19.6.0`; Bun 1.4.5 `[measured]`.

## Appendix B — Protocol and system references

- Agent Client Protocol, overview and communication model (JSON-RPC 2.0,
  `session/new`, `session/prompt`, `session/update`, `session/cancel`,
  permission requests): <https://agentclientprotocol.com/protocol/v1/overview>
- ACP schema: <https://agentclientprotocol.com/protocol/v1/schema>
- omp ACP server: `omp acp`; implementation
  `@oh-my-pi/pi-coding-agent/src/commands/acp.ts`; ACP agent methods
  `dist/types/modes/acp/acp-agent.d.ts`.
- omp RPC mode: `omp --mode rpc`; types
  `dist/types/modes/rpc/rpc-types.d.ts:1-6` (JSON lines), `:42-67` (prompt,
  steer, abort), `:99` (`get_state`), `:363-424` (state/usage), `:445-476`
  (`prompt_result`, `cost_cap`), `:485-486` (`session_settled`).
- omp CLI budget/sandbox flags: `omp --help` (`--max-cost`, `--max-time`,
  `--approval-mode`, `--tools`, `--output-schema`, `-p`).
- A2A Protocol, core concepts (Agent Card, Task, Message, Artifact, HTTP/SSE):
  <https://a2a-protocol.org/latest/topics/key-concepts/>
- A2A specification: <https://a2a-protocol.org/latest/specification/>
- Model Context Protocol, specification 2025-06-18 (JSON-RPC 2.0, tools,
  resources, prompts): <https://modelcontextprotocol.io/specification/2025-06-18>
- JSON-RPC 2.0: <https://www.jsonrpc.org/specification>
- Fencing tokens and lease safety:
  <https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html>
- SQLite WAL and `PRAGMA integrity_check`:
  <https://www.sqlite.org/wal.html>, <https://www.sqlite.org/pragma.html>

## Appendix C — Invariant checklist for review

A reviewer should be able to answer "yes" to every item before WP-6 is
considered done:

- [ ] No scheduling or completion decision reads a tmux pane.
- [ ] Every task state is derived from events, and replay rebuilds it exactly.
- [ ] A task has at most one live lease; every report carries an epoch.
- [ ] A stale epoch cannot mutate the current attempt's state.
- [ ] Each attempt has its own worktree and branch; stale work is never merged.
- [ ] Every check has a hard timeout and its own evidence files.
- [ ] Evidence records head SHA, dirty hash, env hash, exit, signal, duration.
- [ ] A task cannot become `succeeded` without a check or a non-worker
      approval.
- [ ] A worker cannot approve its own completion or push without approval.
- [ ] Artifacts are content-addressed and path-validated.
- [ ] Budgets are enforced at two layers (omp and supervisor).
- [ ] Admission caps are persisted and survive a restart.
- [ ] Recovery emits a summary and never deletes uncommitted work.
- [ ] The event hash chain verifies; corrupt state refuses to schedule.
- [ ] The v1 JSON importer preserves attempts and never silently drops a node.
- [ ] The legacy engine is still runnable until Phase 11.
- [ ] `herdctl status --porcelain`, exit codes and the compact human output are
      compatible.
- [ ] The plugin guard is documented as defence in depth, not a security
      boundary.
- [ ] The shared-resource work is in `herd-kit`, not in herdctl, and every
      package is removable in under a day.
