/**
 * Serialized merge queue.
 *
 * A clean integration is: resolve the target tip, create an integration
 * worktree on a throwaway branch, `git merge --no-ff` the candidate, run the
 * target checks on the merged tree, ask the approval hook, then move the
 * target ref with a compare-and-swap. Conflicts and red checks block the item
 * and keep the worktree/evidence. Nothing is pushed and no command takes a
 * force flag.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  evidenceDirFor,
  integrationTaskId,
  sha256,
  type EventActor,
  type IntegrationCandidate,
  type IntegrationCheckSpec,
  type IntegrationConflictFile,
  type IntegrationConflictPayload,
  type IntegrationEvent,
  type IntegrationEventPayloads,
  type IntegrationEventType,
  type VerificationCheck,
} from "../../core/src/index";
import { safeSegment } from "../../scheduler/src/index";
import { runChecks, type CheckEvidence, type CheckSpec } from "../../verify/src/index";
import { integrationApprovalTaskId } from "./approval";
import { IntegrationError } from "./errors";
import {
  Git,
  defaultGitRunner,
  quarantinePath,
  readConflictFiles,
} from "./git";
import { KeyedSerialQueue, itemKey, replayQueue } from "./queue";
import type {
  ApprovalHook,
  CandidateInput,
  CheckResult,
  EnqueueInput,
  IntegrationItem,
  IntegrationManagerOptions,
  IntegrationScope,
  PushedCandidate,
  ResolveInput,
  RevertOptions,
  PushOptions,
  IntegrateOptions,
} from "./types";

const DEFAULT_ACTOR: EventActor = { kind: "daemon", id: "integration" };

/** Absent policy means no merge and no push. Never a silent allow. */
export const DENY_ALL_APPROVALS: ApprovalHook = {
  id: "deny-all",
  authorize: () => false,
};

function digest(value: string): string {
  return sha256(value).slice(0, 8);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new IntegrationError("invalid_input", `${label} must be a non-empty string`);
  }
  return value;
}

function normalizeCheck(check: CheckSpec): IntegrationCheckSpec {
  return {
    name: check.name === null ? null : check.name,
    command: check.command,
  };
}

function toVerificationChecks(evidence: readonly CheckEvidence[]): VerificationCheck[] {
  return evidence.map((check) => ({
    name: check.name,
    command: check.command,
    exitCode: check.exitCode,
    evidenceHash: check.evidenceHash,
    timedOut: check.timedOut,
    durationMs: check.durationMs,
    signal: check.signal,
    stdoutPath: check.stdoutPath,
    stderrPath: check.stderrPath,
  }));
}

function cloneItem(item: IntegrationItem): IntegrationItem {
  return structuredClone(item);
}

export class IntegrationManager {
  private readonly store;
  private readonly git: Git;
  private readonly stateDir: string;
  private readonly repoRoot: string;
  private readonly actor: EventActor;
  private readonly options: IntegrationManagerOptions;
  private readonly queue = new KeyedSerialQueue();
  private readonly items: Map<string, IntegrationItem>;

  constructor(options: IntegrationManagerOptions) {
    this.options = options;
    this.store = options.store;
    this.stateDir = options.stateDir;
    this.repoRoot = options.repoRoot;
    this.actor = options.actor ?? DEFAULT_ACTOR;
    this.git = new Git(options.git ?? defaultGitRunner);
    this.items = replayQueue(this.store.readIntegrationEvents());
  }

  /** Enqueue one candidate. Ordering per target is the append order. */
  async enqueue(input: EnqueueInput): Promise<IntegrationItem> {
    const project = requireString(input.project, "project");
    const target = requireString(input.target, "target");
    return this.queue.run(target, async () => {
      const itemId =
        input.itemId === undefined
          ? this.nextItemId(target)
          : requireString(input.itemId, "itemId");
      const existing = this.items.get(itemKey(project, itemId));
      if (existing !== undefined) return cloneItem(existing);

      const targetSha = await this.git.resolveBranch(this.repoRoot, target);
      if (targetSha === null) {
        throw new IntegrationError("target_not_found", `target branch "${target}" does not exist`);
      }
      const baseRef = input.base ?? target;
      const baseSha =
        input.base === undefined
          ? targetSha
          : await this.git.resolve(this.repoRoot, input.base);
      if (baseSha === null) {
        throw new IntegrationError("base_not_found", `base "${baseRef}" does not exist`);
      }
      const candidate = await this.resolveCandidate(
        input.candidate,
        input.attempt ?? 1,
        input.tasks ?? [],
      );
      const attempt = input.attempt ?? 1;
      const checks = (input.checks ?? this.options.checks ?? []).map(normalizeCheck);

      this.append(
        { project, itemId },
        "integration.queued",
        {
          itemId,
          target,
          baseRef,
          baseSha,
          candidate,
          checks,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
        {
          attempt,
          reason: input.reason ?? `enqueue ${candidate.ref} for ${target}`,
          key: this.keyFor(project, itemId, attempt, "queued", candidate.sha),
        },
      );
      const item: IntegrationItem = {
        itemId,
        project,
        target,
        baseRef,
        baseSha,
        candidate,
        checks,
        status: "queued",
        attempt,
        prepared: null,
        integrated: null,
        reverted: null,
        conflict: null,
        checkResult: null,
        pushed: null,
        blockReason: null,
        reason: input.reason ?? "",
      };
      this.items.set(itemKey(project, itemId), item);
      return cloneItem(item);
    });
  }

  /** Build the candidate, run checks and move the target if authorized. */
  async integrate(itemId: string, options: IntegrateOptions = {}): Promise<IntegrationItem> {
    const located = this.locate(itemId, options.project);
    return this.queue.run(located.target, async () => {
      const item = this.require(itemId, located.project);
      // An integrated item is never merged twice, even if a later revert
      // attempt blocked: the target ref still contains this candidate.
      if (item.integrated !== null || item.status === "reverted") return cloneItem(item);
      if (item.conflict !== null) {
        throw new IntegrationError(
          "conflict_unresolved",
          `item "${item.itemId}" is blocked by a merge conflict; resolve it with a new candidate first`,
        );
      }
      if (
        item.status === "prepared" &&
        item.prepared !== null &&
        item.checkResult?.passed === true
      ) {
        // A prepare-only attempt already built the commit and ran the checks;
        // only the policy gate and the ref update are left.
        if (options.prepareOnly === true) return cloneItem(item);
        const prepared = item.prepared;
        return this.finalize(
          item,
          item.attempt,
          prepared.baseSha,
          item.candidate.sha,
          prepared.candidateCommit,
          options,
        );
      }
      const firstAttempt =
        item.prepared === null && item.checkResult === null && item.blockReason === null;
      const attempt = firstAttempt ? item.attempt : item.attempt + 1;
      const checks =
        item.checks.length > 0
          ? item.checks
          : (this.options.checks ?? []).map(normalizeCheck);
      if (checks.length === 0) {
        this.block(item, attempt, "checks", "no_checks_declared");
        return cloneItem(item);
      }

      const targetSha = await this.resolveTarget(item.target);
      const candidateSha = await this.git.resolve(this.repoRoot, item.candidate.sha);
      if (candidateSha === null) {
        this.block(item, attempt, "prepare", "candidate_missing");
        return cloneItem(item);
      }

      const dir = this.attemptDir(item, attempt);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const worktree = join(dir, "wt");
      const quarantined = quarantinePath(worktree, dir);
      if (quarantined !== null) {
        await this.git.run(["worktree", "prune"], this.repoRoot);
      }
      const integrationBranch = this.integrationBranch(item, attempt);
      if ((await this.git.resolveBranch(this.repoRoot, integrationBranch)) !== null) {
        this.block(item, attempt, "prepare", "integration_branch_exists");
        return cloneItem(item);
      }

      const added = await this.git.run(
        ["worktree", "add", "-b", integrationBranch, worktree, targetSha],
        this.repoRoot,
      );
      if (!added.ok) {
        this.block(item, attempt, "prepare", "worktree_add_failed", {
          detail: added.stderr.trim() || `exit ${added.code}`,
        });
        return cloneItem(item);
      }

      const merged = await this.git.run(
        [
          "merge",
          "--no-ff",
          "-m",
          `herd: integrate ${item.itemId} from ${item.candidate.ref} (${candidateSha}) onto ${item.target} (${targetSha})`,
          candidateSha,
        ],
        worktree,
      );
      if (!merged.ok) {
        const files = await readConflictFiles(this.git, worktree);
        if (files.length > 0) {
          this.recordConflict(item, attempt, {
            baseSha: targetSha,
            candidateSha,
            files,
            reason: "merge_conflict",
          });
          return cloneItem(item);
        }
        this.block(item, attempt, "prepare", "merge_failed", {
          detail: merged.stderr.trim() || `exit ${merged.code}`,
        });
        return cloneItem(item);
      }

      const candidateCommit = await this.git.head(worktree);
      if (candidateCommit === null) {
        this.block(item, attempt, "prepare", "merge_commit_missing");
        return cloneItem(item);
      }
      this.append(
        item,
        "integration.prepared",
        {
          itemId: item.itemId,
          target: item.target,
          baseSha: targetSha,
          candidateCommit,
          integrationBranch,
          worktree,
          candidate: item.candidate,
          resolution: "merge",
        },
        {
          attempt,
          reason: `prepared ${candidateCommit.slice(0, 12)} on ${integrationBranch}`,
          key: this.keyFor(item.project, item.itemId, attempt, "prepared", candidateCommit),
        },
      );
      item.status = "prepared";
      item.attempt = attempt;
      item.baseSha = targetSha;
      item.prepared = {
        baseSha: targetSha,
        candidateCommit,
        integrationBranch,
        worktree,
        resolution: "merge",
      };
      item.conflict = null;
      item.blockReason = null;

      const evidenceDir = evidenceDirFor(
        this.stateDir,
        item.project,
        `integration-${item.target}-${item.itemId}`,
        attempt,
      );
      const evidence = await runChecks({
        cwd: worktree,
        checks,
        logDir: evidenceDir,
        identity: {
          taskId: integrationTaskId(item.project, item.itemId),
          attempt,
          worktree,
        },
      });
      const passed = evidence.every((check) => check.exitCode === 0 && !check.timedOut);
      const verified = toVerificationChecks(evidence);
      this.append(
        item,
        "integration.checks",
        {
          itemId: item.itemId,
          target: item.target,
          candidateCommit,
          passed,
          checks: verified,
          evidenceDir,
        },
        {
          attempt,
          reason: `${evidence.length} check(s) ${passed ? "green" : "red"} on ${candidateCommit.slice(0, 12)}`,
          key: this.keyFor(item.project, item.itemId, attempt, "checks", candidateCommit),
        },
      );
      const checkResult: CheckResult = {
        passed,
        checks: verified,
        evidenceDir,
        candidateCommit,
      };
      item.checkResult = checkResult;
      if (!passed) {
        this.block(item, attempt, "checks", "post_merge_checks_failed", {
          candidateCommit,
        });
        return cloneItem(item);
      }
      if (options.prepareOnly === true) return cloneItem(item);

      return this.finalize(item, attempt, targetSha, candidateSha, candidateCommit, options);
    });
  }

  /**
   * Move the target for an item prepared by `integrate({prepareOnly: true})`.
   * The prepared commit and its green checks are reused; approval is still
   * required and the ref update stays a compare-and-swap.
   */
  async apply(itemId: string, options: IntegrateOptions = {}): Promise<IntegrationItem> {
    const located = this.locate(itemId, options.project);
    return this.queue.run(located.target, async () => {
      const item = this.require(itemId, located.project);
      if (item.integrated !== null || item.status === "reverted") return cloneItem(item);
      const prepared = item.prepared;
      if (prepared === null || item.checkResult === null) {
        throw new IntegrationError(
          "not_prepared",
          `item "${item.itemId}" has no prepared candidate; run prepare first`,
        );
      }
      if (!item.checkResult.passed) {
        throw new IntegrationError(
          "checks_failed",
          `item "${item.itemId}" has red post-merge checks; the target stays unchanged`,
        );
      }
      return this.finalize(
        item,
        item.attempt,
        prepared.baseSha,
        item.candidate.sha,
        prepared.candidateCommit,
        options,
      );
    });
  }

  private async finalize(
    item: IntegrationItem,
    attempt: number,
    targetSha: string,
    candidateSha: string,
    candidateCommit: string,
    options: IntegrateOptions,
  ): Promise<IntegrationItem> {
    const before = await this.resolveTarget(item.target);
    if (before !== targetSha) {
      // Never spend a single-use token on a ref that already moved.
      this.block(item, attempt, "integrate", "stale_scope", { candidateCommit });
      return cloneItem(item);
    }
    const approval = options.approval ?? this.options.approval ?? DENY_ALL_APPROVALS;
    const scope: IntegrationScope = {
      action: "merge",
      project: item.project,
      target: item.target,
      itemId: item.itemId,
      baseSha: targetSha,
      expectedTargetSha: targetSha,
      candidateSha,
      candidateCommit,
      attempt,
      reason: item.reason,
    };
    let authorized = false;
    try {
      authorized = await approval.authorize("merge", scope);
    } catch (error) {
      const code = error instanceof IntegrationError ? error.code : "approval_hook_error";
      const message = error instanceof Error ? error.message : String(error);
      this.block(item, attempt, "authorize", code, { candidateCommit, detail: message });
      return cloneItem(item);
    }
    if (!authorized) {
      this.block(item, attempt, "authorize", "approval_denied", { candidateCommit });
      return cloneItem(item);
    }
    const authorizedBy = approval.id ?? "policy";

    const afterApproval = await this.resolveTarget(item.target);
    if (afterApproval !== targetSha) {
      this.block(item, attempt, "integrate", "stale_scope", { candidateCommit });
      return cloneItem(item);
    }
    const dirtyTargets = await this.dirtyTargetWorktrees(item.target);
    if (dirtyTargets.length > 0) {
      this.block(item, attempt, "integrate", "target_checked_out_dirty", {
        candidateCommit,
        detail: dirtyTargets.join("; "),
      });
      return cloneItem(item);
    }
    const updated = await this.git.compareAndSwap(
      this.repoRoot,
      `refs/heads/${item.target}`,
      candidateCommit,
      targetSha,
    );
    if (!updated.ok) {
      const now = await this.resolveTarget(item.target);
      this.block(
        item,
        attempt,
        "integrate",
        now === targetSha ? "update_ref_failed" : "stale_scope",
        { candidateCommit },
      );
      return cloneItem(item);
    }
    await this.syncTargetWorktrees(item.target, candidateCommit);
    this.append(
      item,
      "integration.integrated",
      {
        itemId: item.itemId,
        target: item.target,
        baseSha: targetSha,
        previousTargetSha: targetSha,
        candidateCommit,
        integratedSha: candidateCommit,
        candidate: item.candidate,
        authorizedBy,
      },
      {
        attempt,
        reason: `integrated ${candidateCommit.slice(0, 12)} into ${item.target}`,
        key: this.keyFor(item.project, item.itemId, attempt, "integrated", candidateCommit),
      },
    );
    item.status = "integrated";
    item.attempt = attempt;
    item.integrated = {
      baseSha: targetSha,
      previousTargetSha: targetSha,
      candidateCommit,
      integratedSha: candidateCommit,
      authorizedBy,
    };
    item.blockReason = null;
    return cloneItem(item);
  }

  /**
   * Re-arm a conflicted item with a new candidate. The next `integrate`
   * prepares from the current target and runs every check again.
   */
  async resolve(itemId: string, input: ResolveInput): Promise<IntegrationItem> {
    const located = this.locate(itemId, input.project);
    return this.queue.run(located.target, async () => {
      const item = this.require(itemId, located.project);
      if (item.conflict === null) {
        throw new IntegrationError(
          "not_conflicted",
          `item "${item.itemId}" has no merge conflict to resolve`,
        );
      }
      const targetSha = await this.resolveTarget(item.target);
      const attempt = item.attempt + 1;
      const candidate = await this.resolveCandidate(
        input.candidate,
        input.attempt ?? attempt,
        item.candidate.tasks,
      );
      const checks = (input.checks ?? item.checks).map(normalizeCheck);
      this.append(
        item,
        "integration.queued",
        {
          itemId: item.itemId,
          target: item.target,
          baseRef: item.target,
          baseSha: targetSha,
          candidate,
          checks,
          reason: input.reason,
        },
        {
          attempt,
          reason: `resolve: ${input.reason}`,
          key: this.keyFor(item.project, item.itemId, attempt, "queued", candidate.sha),
        },
      );
      item.status = "queued";
      item.attempt = attempt;
      item.baseRef = item.target;
      item.baseSha = targetSha;
      item.candidate = candidate;
      item.checks = checks;
      item.reason = input.reason;
      item.prepared = null;
      item.conflict = null;
      item.checkResult = null;
      item.blockReason = null;
      return cloneItem(item);
    });
  }

  /** Revert an integrated commit with a new commit and a CAS ref update. */
  async revert(itemId: string, options: RevertOptions): Promise<IntegrationItem> {
    const located = this.locate(itemId, options.project);
    return this.queue.run(located.target, async () => {
      const item = this.require(itemId, located.project);
      const integrated = item.integrated;
      if (integrated === null) {
        throw new IntegrationError(
          "not_integrated",
          `item "${item.itemId}" has no integrated commit to revert`,
        );
      }
      const reason = requireString(options.reason, "reason");
      const targetSha = await this.resolveTarget(item.target);
      if (targetSha !== integrated.integratedSha) {
        throw new IntegrationError(
          "stale_scope",
          `target "${item.target}" moved to ${targetSha.slice(0, 12)}; expected ${integrated.integratedSha.slice(0, 12)}`,
        );
      }

      const approval = options.approval ?? this.options.approval ?? DENY_ALL_APPROVALS;
      const scope: IntegrationScope = {
        action: "merge",
        project: item.project,
        target: item.target,
        itemId: item.itemId,
        baseSha: integrated.baseSha,
        expectedTargetSha: targetSha,
        candidateSha: item.candidate.sha,
        candidateCommit: integrated.integratedSha,
        attempt: item.attempt,
        reason,
      };
      let authorized = false;
      try {
        authorized = await approval.authorize("merge", scope);
      } catch (error) {
        if (error instanceof IntegrationError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new IntegrationError(
          "approval_hook_error",
          `approval hook threw for revert: ${message}`,
        );
      }
      if (!authorized) {
        throw new IntegrationError("approval_denied", "revert requires an allowing approval hook");
      }
      const authorizedBy = approval.id ?? "policy";

      const attempt = item.attempt + 1;
      const dir = this.attemptDir(item, attempt, "revert");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const worktree = join(dir, "wt");
      const quarantined = quarantinePath(worktree, dir);
      if (quarantined !== null) {
        await this.git.run(["worktree", "prune"], this.repoRoot);
      }
      const branch = this.revertBranch(item, attempt);
      if ((await this.git.resolveBranch(this.repoRoot, branch)) !== null) {
        throw new IntegrationError("revert_branch_exists", `revert branch "${branch}" already exists`);
      }
      const added = await this.git.run(
        ["worktree", "add", "-b", branch, worktree, targetSha],
        this.repoRoot,
      );
      if (!added.ok) {
        throw new IntegrationError(
          "revert_worktree_failed",
          `cannot create revert worktree for "${item.itemId}"`,
          added.stderr.trim(),
        );
      }
      const parents = await this.git.parentCount(worktree, targetSha);
      const reverted = await this.git.run(
        parents > 1
          ? ["revert", "--no-edit", "-m", "1", targetSha]
          : ["revert", "--no-edit", targetSha],
        worktree,
      );
      if (!reverted.ok) {
        const files = await readConflictFiles(this.git, worktree);
        this.block(
          item,
          attempt,
          "integrate",
          files.length > 0 ? "revert_conflict" : "revert_failed",
          {
            detail:
              files.length > 0
                ? files.map((file) => file.path).join(", ")
                : reverted.stderr.trim() || `exit ${reverted.code}`,
          },
        );
        return cloneItem(item);
      }
      const revertSha = await this.git.head(worktree);
      if (revertSha === null) {
        throw new IntegrationError("revert_commit_missing", "git revert produced no commit");
      }
      const after = await this.resolveTarget(item.target);
      if (after !== targetSha) {
        throw new IntegrationError("stale_scope", `target "${item.target}" moved during revert`);
      }
      const dirtyTargets = await this.dirtyTargetWorktrees(item.target);
      if (dirtyTargets.length > 0) {
        this.block(item, attempt, "integrate", "target_checked_out_dirty", {
          candidateCommit: revertSha,
          detail: dirtyTargets.join("; "),
        });
        return cloneItem(item);
      }
      const updated = await this.git.compareAndSwap(
        this.repoRoot,
        `refs/heads/${item.target}`,
        revertSha,
        targetSha,
      );
      if (!updated.ok) {
        throw new IntegrationError("stale_scope", `target "${item.target}" moved during revert`);
      }
      await this.syncTargetWorktrees(item.target, revertSha);
      this.append(
        item,
        "integration.reverted",
        {
          itemId: item.itemId,
          target: item.target,
          revertedSha: targetSha,
          previousTargetSha: targetSha,
          newTargetSha: revertSha,
          reason,
          authorizedBy,
        },
        {
          attempt,
          reason: `reverted ${targetSha.slice(0, 12)} with ${revertSha.slice(0, 12)}`,
          key: this.keyFor(item.project, item.itemId, attempt, "reverted", revertSha),
        },
      );
      item.status = "reverted";
      item.attempt = attempt;
      item.reverted = {
        revertedSha: targetSha,
        previousTargetSha: targetSha,
        newTargetSha: revertSha,
        reason,
        authorizedBy,
      };
      item.blockReason = null;
      return cloneItem(item);
    });
  }

  /** Push the integrated target without force, after a separate approval. */
  async push(itemId: string, options: PushOptions): Promise<IntegrationItem> {
    const located = this.locate(itemId, options.project);
    return this.queue.run(located.target, async () => {
      const item = this.require(itemId, located.project);
      if (item.integrated === null) {
        throw new IntegrationError("not_integrated", `item "${item.itemId}" is not integrated`);
      }
      const remote = requireString(options.remote, "remote");
      const localSha = await this.resolveTarget(item.target);
      const expected =
        item.reverted?.newTargetSha ?? item.integrated.integratedSha;
      if (localSha !== expected) {
        throw new IntegrationError(
          "stale_scope",
          `target "${item.target}" is at ${localSha.slice(0, 12)}, not ${expected.slice(0, 12)}`,
        );
      }
      const approval = options.approval ?? this.options.approval ?? DENY_ALL_APPROVALS;
      const scope: IntegrationScope = {
        action: "push",
        project: item.project,
        target: item.target,
        itemId: item.itemId,
        baseSha: localSha,
        expectedTargetSha: localSha,
        candidateSha: item.candidate.sha,
        candidateCommit: localSha,
        attempt: item.attempt,
        reason: options.reason ?? "",
      };
      let authorized = false;
      try {
        authorized = await approval.authorize("push", scope);
      } catch (error) {
        if (error instanceof IntegrationError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new IntegrationError(
          "approval_hook_error",
          `approval hook threw for push: ${message}`,
        );
      }
      if (!authorized) {
        throw new IntegrationError("approval_denied", "push requires an allowing approval hook");
      }
      const authorizedBy = approval.id ?? "policy";
      const after = await this.resolveTarget(item.target);
      if (after !== localSha) {
        throw new IntegrationError("stale_scope", `target "${item.target}" moved before push`);
      }
      const pushed = await this.git.push(this.repoRoot, remote, item.target);
      if (!pushed.ok) {
        throw new IntegrationError(
          "push_rejected",
          `git push to "${remote}" failed`,
          pushed.stderr.trim() || `exit ${pushed.code}`,
        );
      }
      const remoteSha = await this.git.remoteBranch(this.repoRoot, remote, item.target);
      if (remoteSha !== localSha) {
        throw new IntegrationError(
          "push_sha_mismatch",
          `"${remote}" reports ${remoteSha ?? "<missing>"} after pushing ${localSha}`,
        );
      }
      this.append(
        item,
        "integration.pushed",
        {
          itemId: item.itemId,
          target: item.target,
          remote,
          sha: localSha,
          ...(options.reason === undefined ? {} : { reason: options.reason }),
          authorizedBy,
        },
        {
          attempt: item.attempt,
          reason: `pushed ${localSha.slice(0, 12)} to ${remote}`,
          key: this.keyFor(item.project, item.itemId, item.attempt, "pushed", `${remote}:${localSha}`),
        },
      );
      const record: PushedCandidate = { remote, sha: localSha, authorizedBy };
      item.pushed = record;
      return cloneItem(item);
    });
  }

  get(itemId: string, project?: string): IntegrationItem | null {
    const item = this.find(itemId, project);
    return item === null ? null : cloneItem(item);
  }

  /**
   * Resolve an approval subject (the synthetic audit task id) back to its
   * item. Approval events bind to `integrationTaskId(project, item.id)`.
   */
  subjectForTaskId(
    taskId: string,
  ): { taskId: string; project: string; itemId: string; attempt: number } | null {
    for (const item of this.items.values()) {
      if (integrationApprovalTaskId(item.project, item.itemId) !== taskId) continue;
      return {
        taskId,
        project: item.project,
        itemId: item.itemId,
        attempt: item.attempt,
      };
    }
    return null;
  }

  list(filter: { project?: string; target?: string; status?: IntegrationItem["status"] } = {}): IntegrationItem[] {
    return [...this.items.values()]
      .filter((item) => filter.project === undefined || item.project === filter.project)
      .filter((item) => filter.target === undefined || item.target === filter.target)
      .filter((item) => filter.status === undefined || item.status === filter.status)
      .map(cloneItem);
  }

  private find(itemId: string, project?: string): IntegrationItem | null {
    for (const item of this.items.values()) {
      if (item.itemId !== itemId) continue;
      if (project !== undefined && item.project !== project) continue;
      return item;
    }
    return null;
  }

  private locate(itemId: string, project?: string): { project: string; target: string } {
    const matches = [...this.items.values()].filter(
      (item) => item.itemId === itemId && (project === undefined || item.project === project),
    );
    const first = matches[0];
    if (first === undefined) {
      throw new IntegrationError(
        "unknown_item",
        `no integration item "${itemId}"${project === undefined ? "" : ` in project "${project}"`}`,
      );
    }
    if (matches.length > 1) {
      throw new IntegrationError(
        "ambiguous_item",
        `item "${itemId}" exists in ${matches.length} projects; pass project`,
      );
    }
    return { project: first.project, target: first.target };
  }

  private require(itemId: string, project: string): IntegrationItem {
    const item = this.items.get(itemKey(project, itemId));
    if (item === undefined) {
      throw new IntegrationError("unknown_item", `no integration item "${itemId}"`);
    }
    return item;
  }

  private async resolveTarget(target: string): Promise<string> {
    const sha = await this.git.resolveBranch(this.repoRoot, target);
    if (sha === null) {
      throw new IntegrationError("target_not_found", `target branch "${target}" does not exist`);
    }
    return sha;
  }

  /** Dirty worktrees that currently have the target branch checked out. */
  private async dirtyTargetWorktrees(target: string): Promise<string[]> {
    const worktrees = await this.git.listWorktrees(this.repoRoot);
    const dirty: string[] = [];
    for (const entry of worktrees) {
      if (entry.branch !== target) continue;
      const status = await this.git.status(entry.path);
      if (!status.clean) dirty.push(`${entry.path} (${status.paths.join(", ")})`);
    }
    return dirty;
  }

  /** Move checked-out target worktrees to the new tip after the CAS update. */
  private async syncTargetWorktrees(target: string, sha: string): Promise<void> {
    const worktrees = await this.git.listWorktrees(this.repoRoot);
    for (const entry of worktrees) {
      if (entry.branch !== target) continue;
      const reset = await this.git.run(["reset", "--hard", sha], entry.path);
      if (!reset.ok) {
        throw new IntegrationError(
          "worktree_sync_failed",
          `target "${target}" moved but worktree "${entry.path}" could not be synced`,
          reset.stderr.trim() || `exit ${reset.code}`,
        );
      }
    }
  }

  private async resolveCandidate(
    input: string | CandidateInput,
    fallbackAttempt: number,
    defaultTasks: readonly string[],
  ): Promise<IntegrationCandidate> {
    if (typeof input === "string") {
      const ref = requireString(input, "candidate");
      const sha = await this.git.resolve(this.repoRoot, ref);
      if (sha === null) {
        throw new IntegrationError("candidate_not_found", `candidate "${ref}" does not exist`);
      }
      return { ref, sha, attempt: fallbackAttempt, tasks: [...defaultTasks] };
    }

    const attempt = input.attempt ?? fallbackAttempt;
    const tasks = [...(input.tasks ?? defaultTasks)];
    if (input.worktree !== undefined) {
      const worktree = requireString(input.worktree, "candidate.worktree");
      const status = await this.git.status(worktree);
      if (!status.clean) {
        throw new IntegrationError(
          "candidate_dirty",
          `attempt worktree "${worktree}" has uncommitted changes; commit them first`,
          status.paths.join(", "),
        );
      }
      const sha = await this.git.head(worktree);
      if (sha === null) {
        throw new IntegrationError("candidate_not_found", `worktree "${worktree}" has no HEAD`);
      }
      const branch = await this.git.branchName(worktree);
      return { ref: branch ?? sha, sha, attempt, tasks };
    }

    if (input.branch !== undefined) {
      const branch = requireString(input.branch, "candidate.branch");
      const branchSha = await this.git.resolveBranch(this.repoRoot, branch);
      if (branchSha === null) {
        throw new IntegrationError("candidate_not_found", `candidate branch "${branch}" does not exist`);
      }
      const sha =
        input.sha === undefined
          ? branchSha
          : await this.git.resolve(this.repoRoot, input.sha);
      if (sha === null) {
        throw new IntegrationError("candidate_not_found", `candidate commit "${input.sha}" does not exist`);
      }
      return { ref: branch, sha, attempt, tasks };
    }

    if (input.sha !== undefined) {
      const sha = await this.git.resolve(this.repoRoot, input.sha);
      if (sha === null) {
        throw new IntegrationError("candidate_not_found", `candidate commit "${input.sha}" does not exist`);
      }
      return { ref: sha, sha, attempt, tasks };
    }

    throw new IntegrationError(
      "invalid_candidate",
      "candidate needs a branch, a commit or an attempt worktree",
    );
  }

  private recordConflict(
    item: IntegrationItem,
    attempt: number,
    input: {
      baseSha: string;
      candidateSha: string;
      files: IntegrationConflictFile[];
      reason: string;
    },
  ): void {
    const payload: IntegrationConflictPayload = {
      itemId: item.itemId,
      target: item.target,
      baseSha: input.baseSha,
      candidateSha: input.candidateSha,
      files: input.files,
      tasks: [...item.candidate.tasks],
      reason: input.reason,
    };
    this.append(item, "integration.conflict", payload, {
      attempt,
      reason: `${input.reason}: ${input.files.map((file) => file.path).join(", ")}`,
      key: this.keyFor(item.project, item.itemId, attempt, "conflict", input.candidateSha),
    });
    item.status = "blocked";
    item.attempt = attempt;
    item.baseSha = input.baseSha;
    item.conflict = {
      reason: input.reason,
      baseSha: input.baseSha,
      candidateSha: input.candidateSha,
      files: input.files,
      tasks: [...item.candidate.tasks],
    };
    item.blockReason = input.reason;
  }

  private block(
    item: IntegrationItem,
    attempt: number,
    phase: "prepare" | "checks" | "authorize" | "integrate",
    reason: string,
    options: { candidateCommit?: string; detail?: string } = {},
  ): void {
    this.append(
      item,
      "integration.blocked",
      {
        itemId: item.itemId,
        target: item.target,
        phase,
        reason,
        ...(options.candidateCommit === undefined
          ? {}
          : { candidateCommit: options.candidateCommit }),
      },
      {
        attempt,
        reason: options.detail === undefined ? `${phase}: ${reason}` : `${phase}: ${reason}: ${options.detail}`,
        key: this.keyFor(item.project, item.itemId, attempt, `blocked-${phase}`, reason),
      },
    );
    item.status = "blocked";
    item.attempt = attempt;
    item.blockReason = reason;
  }

  private append<T extends IntegrationEventType>(
    item: { project: string; itemId: string },
    type: T,
    payload: IntegrationEventPayloads[T],
    options: { attempt: number; reason: string; key: string },
  ): IntegrationEvent {
    const result = this.store.appendIntegrationEvent({
      type,
      project: item.project,
      itemId: item.itemId,
      attempt: options.attempt,
      actor: this.actor,
      reason: options.reason,
      idempotencyKey: options.key,
      payload,
    });
    return result.event;
  }

  private keyFor(
    project: string,
    itemId: string,
    attempt: number,
    kind: string,
    discriminator: string,
  ): string {
    return `integration:${project}:${itemId}:${attempt}:${kind}:${digest(discriminator)}`;
  }

  private nextItemId(target: string): string {
    return `int-${safeSegment(target)}-${randomUUID().slice(0, 8)}`;
  }

  private attemptDir(item: IntegrationItem, attempt: number, phase = "merge"): string {
    return join(
      this.stateDir,
      "integration",
      safeSegment(item.project),
      safeSegment(item.target),
      safeSegment(item.itemId),
      `${phase}-${attempt}`,
    );
  }

  private integrationBranch(item: IntegrationItem, attempt: number): string {
    return `herd/integration/${safeSegment(item.target)}/${safeSegment(item.itemId)}/${attempt}`;
  }

  private revertBranch(item: IntegrationItem, attempt: number): string {
    return `herd/revert/${safeSegment(item.target)}/${safeSegment(item.itemId)}/${attempt}`;
  }
}
