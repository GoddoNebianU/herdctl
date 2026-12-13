# Orchestration policy

`herdctl` exists so one orchestrating agent can supervise several coding agents
without spending its own context on implementation. The orchestrator routes,
plans, monitors, and verifies. It does not write product code.

This is a default, not a doctrine. Keep the principles short, measure them, and
change them when another arrangement is cheaper or more effective.

## Division of power

- **Orchestrator context is for decisions.** Scope, routing, briefs, status,
  failures, and verification. Do not pull source files or long panes into it.
- **Delegate every concrete change.** Product code, tests, refactors, and bug
  fixes go to a `task` subagent or a tmux omp worker. The orchestrator reviews
  results and steers with `herdctl send ... --wait`.
- **Keep briefs on disk.** Write a `BRIEF.md`, then spawn with
  `herdctl spawn <name> --dir DIR --brief BRIEF.md`. The brief stays out of the
  orchestrator's context.
- **Fixed repetitive workflows belong in the CLI.** License, README scaffold,
  git init/commit, GitHub create/push, and status reporting are code paths, not
  prompts. Use `herdctl ship` for publication.
- **The orchestrator never self-edits.** It does not patch herdctl, product
  source, or its own policy. It proposes a change, gets approval, and delegates
  the edit to a coding agent.
- **Verify, do not redo.** Run the delegated agent's checks or inspect the
  result. Do not repeat the implementation because it is faster to type it.

## Routing work

1. Restate the deliverable and its verification in one or two lines.
2. Choose the cheapest capable worker: a `task` subagent for focused edits in
   the current workspace, a tmux omp worker for long autonomous runs.
3. Put the full brief in a file and point the worker at it.
4. Monitor with `herdctl status --porcelain`, `wait`, and `notify`. Read
   `digest` or `tail --grep` only on transitions or failures.
5. Check the result. If it is wrong, send one concrete correction and wait.

## Publishing

`herdctl ship` owns the fixed publication path:

```bash
herdctl ship ../project --repo project --description "One line" --dry-run
herdctl ship ../project --repo project --description "One line"
```

It adds a missing MIT `LICENSE`, README scaffold, and `.gitignore`, never
overwrites existing files, initializes git when needed, commits changes, and
then creates or pushes the GitHub repository. Use `--no-push` for a local-only
commit. Use `--force` only to replace a conflicting `origin` or force-with-lease
push. The orchestrator should not hand-write these files in a prompt.

## Evolution loop

The architecture is a living system. Improve it in small, approved steps:

```text
observe -> reflect on cost/effectiveness -> propose one concrete improvement
        -> user approval -> delegate to a coding agent/subagent -> verify -> repeat
```

1. **Observe.** Use `status`, `digest`, `wait`, `notify`, and watch failures and
   spending. `herdctl reflect` gives a read-only snapshot: per-agent cost and
   context, duplicate panes, hook/spool health, notify events, and shipping
   readiness.
2. **Reflect.** Compare cost and effectiveness against the current workflow.
   Look for concrete evidence, not vibes: stale hook, missing README, idle agent
   holding context, repeated manual step.
3. **Propose one change.** Name the bottleneck, the change, and the expected
   effect. Keep it reversible.
4. **Ask the user.** Policy, scope, and tooling changes need approval.
5. **Delegate.** A coding agent or tmux worker implements it with a written
   brief. The orchestrator does not apply the edit itself.
6. **Verify and repeat.** Run the checks, then `herdctl reflect` again to see
   whether the change earned its cost. Remove rules that no longer help.

Do not turn this document into a rigid rulebook. Update it when the loop
produces a better default, and keep the orchestrator focused on routing rather
than implementation.
