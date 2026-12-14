# Orchestration v2 — merge queue, conflict manifest and post-merge checks (WP-8)

Status: implemented on `orchestration-v2-wp8`. Code lives in
`packages/integration`; the existing store, hash chain and event queries carry
its events. v1 remains the default and the scheduler/task projection are
unchanged. Push and merge still require WP-7's approval gate; this package only
defines the hook it consumes.

## Queue model

An item is one candidate for one target branch. Items are ordered by append
order and serialized per target branch (a keyed in-process chain plus
compare-and-swap ref updates, so a second process can only lose with
`stale_scope`, never race a ref update).

```
IntegrationItem
  itemId, project, target
  baseRef, baseSha            recorded when enqueued
  candidate {ref, sha, attempt, tasks}
  checks [{name, command}]    target checks run on the merged tree
  attempt                     monotonic per preparation
  status                      queued | prepared | blocked | integrated | reverted
  prepared {baseSha, candidateCommit, integrationBranch, worktree, resolution}
  integrated {previousTargetSha, integratedSha, candidateCommit, authorizedBy}
  reverted {revertedSha, newTargetSha, reason, authorizedBy}
  conflict {files, hunks, stages, tasks, reason}
  checkResult {passed, checks, evidenceDir}
  pushed {remote, sha, authorizedBy}
```

A candidate is named by branch, commit, or a completed attempt worktree. A
worktree candidate must be clean; uncommitted work is never merged silently.
At preparation the queue resolves the *current* target tip and records it as
the base; the enqueue-time base stays in the queued event.

## Events

Integration events are ordinary rows in the existing store and hash chain, with
`taskId = integrationTaskId(project, itemId)`. They never touch the `tasks`
projection; `doctor` replay verifies their envelope and skips projection.

| Event | Meaning |
|---|---|
| `integration.queued` | item accepted: target/base, candidate, checks |
| `integration.prepared` | integration worktree/branch and merge commit created |
| `integration.conflict` | unmerged files, index stages and hunk line ranges |
| `integration.checks` | post-merge evidence: passed/failed, hashes, log paths |
| `integration.integrated` | target ref compare-and-swapped to the merge commit |
| `integration.blocked` | precise phase and reason (prepare/checks/authorize/integrate) |
| `integration.reverted` | new revert commit replaced the integrated commit |
| `integration.pushed` | remote ref pushed without force, with the verified SHA |

`stats` counts them by type/project; `readIntegrationEvents({project,itemId})`
returns them in order; `doctor` still passes.

## Conflict manifest

Git's unmerged index supplies the exact file list and stages
(`base`/`ours`/`theirs`). Each file's conflict-marker ranges are recorded as
1-based `startLine`/`endLine` with the marker labels. Binary or delete/modify
conflicts keep the file and stages with an empty hunk list.

A conflict blocks the item with `reason=merge_conflict`, leaves the target
untouched and keeps the conflicted worktree for inspection. Integrating again
fails with `conflict_unresolved`; resolution requires `resolve(itemId,
{candidate, reason})` with a new branch/commit. The next `integrate` prepares
from the current target and runs every check again. There is no automatic
merge or conflict resolution.

## Checks, integration and revert

1. Create `<state>/integration/<project>/<target>/<item>/merge-<attempt>/wt`
   on a throwaway branch from the target tip.
2. `git merge --no-ff` the candidate.
3. Run the item's checks (fallback: manager `checks`) in the worktree, with
   logs and sealed hashes under `evidence/`; the event records the exact
   candidate commit and each check's evidence hash. No checks at all blocks
   with `no_checks_declared`; an unchecked merge is never silently allowed.
4. A red or timed-out check blocks with `post_merge_checks_failed`, preserves
   the worktree and evidence, and never moves the target.
5. Ask `authorize("merge", scope)`; deny (the default) blocks with
   `approval_denied`. After approval the target tip is re-read and must still
   equal the authorized `expectedTargetSha`.
6. `git update-ref refs/heads/<target> <candidateCommit> <previousTip>` — a
   compare-and-swap, no force.
7. Revert creates a fresh worktree, `git revert` (with `-m 1` for the merge
   commit), then CAS-updates the target to the revert commit. The event holds
   the reverted SHA, new SHA and reason. No push or force is involved.

Push is a separate call: it requires `authorize("push", scope)`, re-checks the
local target, pushes only
`refs/heads/<target>:refs/heads/<target>` (no force flag is accepted anywhere),
and verifies the remote SHA with `ls-remote` before recording
`integration.pushed`.

## Approval hook

```ts
interface ApprovalHook {
  readonly id?: string;
  authorize(
    action: "merge" | "push",
    scope: IntegrationScope,
  ): boolean | Promise<boolean>;
}
```

`scope` carries project, target, item, base, expected target SHA, candidate
SHA, commit, attempt and reason. No hook = deny; a throwing hook blocks with
its typed code (or `approval_hook_error`). A hook that authorizes a stale SHA
still loses: the queue re-reads the target and refuses with `stale_scope`.

`PolicyApprovalHook` (`packages/integration/src/approval.ts`) backs the hook
with WP-7 `PolicyService.authorize`:

- capability `merge` (forced to `approval` mode for the queue) or `git.push`;
- one approval scope per action: `action`, `project`, `target`, `item`,
  `candidate` commit;
- a single-use token bound to that scope and an identity; replay, expiry,
  wrong scope and wrong identity keep their WP-7 codes as `blockReason`.

Approval rows are ordinary task events, so an item owns one audit-only task
projection (`<project>/integration:<item>`, node id `integration:<item>`).
`task.list`, daemon status and stats hide it; the scheduler never sees it.

## Tests

`test/integration-merge.test.ts` covers clean merge and events, conflict
manifest and new-candidate resolution, missing checks failing closed (and a
target check-list retry), red checks with preserved evidence, worktree
candidates, replay after reopen, serialized concurrent candidates,
revert/no-force audit, approval (deny, allow, wrong scope, stale target), push
approval and remote SHA verification, and a real two-branch smoke (clean
integrates, conflicting blocks, revert restores).

## WP-11 disposition

- **Proven:** clean integration, conflict manifest and revert on a throwaway
  repository (`test/wp11-dogfood.test.ts`), plus a real daemon/CLI drill
  (`test/integrate-cli.test.ts`).
- **Implemented:** daemon handlers `integration.enqueue`, `prepare`, `apply`,
  `revert`, `push`, `resolve`, `status`, `list` and `herdctl integrate ...`;
  the CLI keeps one command table and talks only to the daemon. `prepare` stops
  after the merge and checks; `apply` reuses that commit and only runs the
  approval gate and compare-and-swap.
- **Implemented:** the WP-7 `ApprovalHook` adapter over an audit-only item
  projection, so tokens are project/target/candidate/action bound and
  single-use without the scheduler owning the item.
- **Deferred, with reason:** wiring queue items to scheduler `integrate` nodes.
  It is additive and needs a product decision on whether an integration node
  can queue a second item; the CLI already covers the operator path.
- **Deferred, with reason:** retention/cleanup policy. Events are never
  deleted; worktrees and evidence are left for inspection after a conflict or
  revert. A retention command needs a product decision from RFC §13.
