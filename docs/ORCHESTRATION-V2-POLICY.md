# Orchestration v2 — capabilities, approvals, guard and audit (WP-7)

This page is the operator and implementer reference for `packages/core` policy
modules, the daemon's policy service and the v2 CLI commands added by WP-7.
The design rationale is RFC §4.13 and §8.

## Capability manifests

A manifest is compiled per task attempt from the plan role and node scope:

```json
{
  "v": 1,
  "subject": "implement",
  "taskId": "game/terrain",
  "attempt": 0,
  "baseDir": "/repo",
  "filesystem": { "read": ["/repo"], "write": ["/repo/src"] },
  "network": "deny",
  "processSpawn": "deny",
  "tools": ["read", "grep", "glob", "find", "bash", "write", "edit", "ast_edit", "apply_patch"],
  "actions": {
    "push": "deny", "deploy": "deny", "merge": "deny",
    "delete": "deny", "spawn": "deny", "approve": "deny"
  },
  "secrets": [],
  "sandbox": "none",
  "grants": ["repo.read", "worktree.write", "checks.run", "tools.use"]
}
```

Rules:

- Unknown capabilities are denied. `isCapabilityName` is the only admission
  gate; there is no allow-all fallback.
- `approval` means the action is possible only with a single-use approval;
  `deny` means no approval can unlock it.
- Filesystem checks require an explicit path. Roots are directory prefixes;
  `*`, `?` and `**` are honoured. Symlinks are not resolved, so lexical
  containment is not a hard boundary.
- A write outside the granted roots is denied. `policy.authorize` may escalate
  it with an explicit `scope` approval, but only for a role that already has
  write roots; verifiers and researchers cannot escalate into writing.
- Task and attempt are bound into the manifest. A capability compiled for
  attempt 0 cannot authorize attempt 1 or another task.
- `secrets` defaults to empty. A secret requires both an explicit grant and an
  approval.

Role defaults (least privilege):

| Subject | write | checks | push | deploy | merge | spawn | approve | secrets |
|---|---|---|---|---|---|---|---|---|
| orchestrator | no | yes | approval | approval | deny | allow | allow (not self) | explicit |
| research/design | no | yes | deny | deny | deny | deny | deny | explicit |
| implement | scoped | yes | deny | deny | deny | deny | deny | explicit |
| verify/review | no | yes | deny | deny | deny | deny | allow | deny |
| integrate | worktree | yes | approval | approval | allow | deny | deny | explicit |
| human | worktree | yes | allow | allow | allow | allow | allow | explicit |

`policy.manifest`, `policy.check` and `policy.authorize` compile from the
registered plan; the caller cannot supply a role. `policy.authorize` denies a
capability that needs approval unless a valid token is supplied, and consumes
the token exactly once.

## Approval lifecycle

1. `approval.request` records `approval.requested` with an approval id, the
   subject identity, action, scope, expiry and request hash.
2. `approval.decide` (human; a distinct verifier may decide `complete`)
   appends `approval.granted` with a SHA-256 token digest, or
   `approval.rejected`. The raw token is returned once.
3. `approval.use` verifies token digest, task, attempt, action, scope,
   identity and expiry, then appends `approval.used`. Replays, expiry, wrong
   identity, wrong scope and wrong attempt all fail without consuming a valid
   token.
4. `approval.expire` (or a failed use after expiry) appends
   `approval.expired`.

The log stores only `tokenHash`. Supported actions are `complete`, `push`,
`merge`, `delete`, `deploy`, `secret`, `scope` and `guard.bypass`. Actions
other than `complete` are audit records: they do not move the task state.
`herdctl approve <task> --yes|--no` creates and decides a request in one step
and prints the token once.

## Command guard

`analyzeCommand` returns `allow`, `approval_required` or `block`.

- `block` is never waivable: recursive deletion of `/`, home or outside the
  workspace; deleting `.git`; force push; system permission changes; device
  writes and disk formatting; credential reads; host shutdown; fork bombs;
  unresolved destructive targets.
- `approval_required` is waivable by a single-use `guard.bypass` approval
  bound to the SHA-256 of the command: ordinary `git push`, recursive delete
  inside the workspace, `git reset --hard`, `git clean -f`, deploy commands,
  `sudo`, secret-file reads, `curl | sh`, audit-evasion commands.
- Writes outside the writable roots and writes to system paths are blocked.

The classifier tokenises rather than matching one regex. It unwraps `sudo`,
`env`, `timeout`, `nice`, `xargs`, `sh -c`/`bash -lc`, `eval`, command
substitution and backticks, and tracks `cd` between `;`/`&&` segments.

Limits, deliberately documented rather than hidden:

- aliases, shell functions, variable indirection and obfuscation
  (`r''m -rf /`) bypass it;
- `python -c`, `node -e`, `./deploy.sh` and other binaries can do anything;
- symlinks are not resolved;
- heredocs and complex subshells are only partially segmented;
- a gate that can be closed on the dev machine is not a security boundary.

The guard is defence in depth. Only the OS sandbox is an isolation boundary,
and even that is best-effort.

## Sandbox probe

`sandbox.status` runs a real `bwrap --unshare-user --ro-bind / / --dev /dev
--proc /proc true` probe (2 s timeout), with a fallback without
`--unshare-user`. If `bwrap` is absent or cannot create a namespace, the
assessment is `mode: "none"`, `available: false`, `isolation: "none"`, with
the reason. `sandbox.assess` writes `sandbox.assessed` for a task attempt, so
the attempt is explicitly marked unsandboxed; `task.get` exposes the last
mode as `sandbox`. The probe never infers isolation from a path lookup.

## Audit schema

Security events are ordinary task events in the hash-chained log:

| Type | Payload fields |
|---|---|
| `capability.granted` / `capability.denied` | capability, decision, scope, detail, manifestHash |
| `approval.requested` | approvalId, action, scope, identity, requestedBy, expiresAt, requestHash, reason |
| `approval.granted` / `approval.rejected` | action, reason, approvalId, tokenHash, scope, identity, expiresAt, grantedBy |
| `approval.used` | approvalId, tokenHash, action, scope, identity, usedAt |
| `approval.expired` | approvalId, action, expiresAt |
| `guard.blocked` | decision, rule, rules, commandPreview, commandHash, cwd, detail |
| `scope.violation` | path, roots, capability, detail |
| `sandbox.assessed` | mode, available, detail, bwrapPath |
| `secret.accessed` | name, detail, approvalId |

`EventStore.auditEvents` returns these types by default in append order;
`herdctl audit` renders them, and `herdctl doctor --invariants` detects edits
through the existing hash chain. Capability, approval and guard records advance
the projection without changing task state.

## Integration notes (WP-6 / WP-8 / WP-11)

- `AgentStartSpec` gained optional `capabilities` and `sandbox` fields; the
  transport must pass them through and must not claim isolation when
  `sandbox.mode` is `none`.
- WP-6 should call `policy.authorize` before running a check or writing
  evidence, and `guard.check` before executing an agent-supplied command.
- WP-8 must treat `merge` and `push` as separately approved actions and should
  call `policy.authorize` with the function's token; force push is blocked by
  the guard regardless of approval.
- The event envelope version stays 1; the new event types are additive. An
  older reader fails closed on an unknown type, so upgrade readers before
  writing WP-7 logs into a shared store.
