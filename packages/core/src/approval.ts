/**
 * Approval lifecycle (RFC §4.13, §8).
 *
 * An approval is bound to one task, attempt, action, scope and subject
 * identity, expires, and carries a single-use token. The token itself is never
 * stored: the event log keeps only its digest. These helpers are pure; the
 * daemon owns token generation and the event writes.
 */
import { ApprovalError } from "./errors";
import { APPROVAL_ACTIONS, canonicalJson, type ApprovalAction } from "./events";

export const APPROVAL_SCHEMA_VERSION = 1;
export const APPROVAL_DEFAULT_TTL_MS = 15 * 60 * 1000;
export const APPROVAL_MAX_TTL_MS = 24 * 60 * 60 * 1000;

export interface ApprovalBinding {
  taskId: string;
  attempt: number;
  action: ApprovalAction;
  scope: string[];
  identity: string;
}

export interface ApprovalRequestRecord extends ApprovalBinding {
  approvalId: string;
  requestedBy: string;
  requestedAt: string;
  expiresAt: string;
  requestHash: string;
  reason: string | null;
}

export interface ApprovalGrantRecord extends ApprovalBinding {
  approvalId: string;
  tokenHash: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
}

export interface ApprovalUseAttempt {
  tokenHash: string;
  taskId: string;
  attempt: number;
  action: ApprovalAction;
  scope: string[];
  identity: string;
  now: string;
  used: boolean;
}

export type ApprovalUseCheck =
  | { ok: true }
  | { ok: false; code: string; message: string };

export function isValidApprovalAction(value: unknown): value is ApprovalAction {
  return typeof value === "string" && (APPROVAL_ACTIONS as readonly string[]).includes(value);
}

/** Deduplicated, sorted so equal grants compare byte-for-byte. */
export function normalizeApprovalScope(scope: readonly string[] | undefined): string[] {
  return [...new Set((scope ?? []).map((entry) => entry.trim()).filter((entry) => entry.length > 0))].sort();
}

export function approvalRequestHash(binding: ApprovalBinding): string {
  return canonicalJson({
    taskId: binding.taskId,
    attempt: binding.attempt,
    action: binding.action,
    scope: normalizeApprovalScope(binding.scope),
    identity: binding.identity,
  });
}

export function approvalExpiresAt(now: string, ttlMs = APPROVAL_DEFAULT_TTL_MS): string {
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new ApprovalError("approval_invalid_time", `invalid time "${now}"`);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new ApprovalError("approval_invalid_ttl", "approval ttl must be positive");
  }
  if (ttlMs > APPROVAL_MAX_TTL_MS) {
    throw new ApprovalError(
      "approval_invalid_ttl",
      `approval ttl ${ttlMs}ms exceeds the ${APPROVAL_MAX_TTL_MS}ms maximum`,
    );
  }
  return new Date(nowMs + ttlMs).toISOString();
}

function scopeEquals(left: readonly string[], right: readonly string[]): boolean {
  const a = normalizeApprovalScope(left);
  const b = normalizeApprovalScope(right);
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

/**
 * Validate a token use against its grant. Returns a typed reason instead of
 * throwing so callers can audit the refusal or map it to an RPC error.
 */
export function checkApprovalUse(
  grant: ApprovalGrantRecord,
  use: ApprovalUseAttempt,
): ApprovalUseCheck {
  if (grant.tokenHash !== use.tokenHash) {
    return { ok: false, code: "approval_token_invalid", message: "token does not match the grant" };
  }
  if (grant.taskId !== use.taskId) {
    return {
      ok: false,
      code: "approval_task_mismatch",
      message: `approval is bound to task "${grant.taskId}"`,
    };
  }
  if (grant.attempt !== use.attempt) {
    return {
      ok: false,
      code: "approval_attempt_mismatch",
      message: `approval is bound to attempt ${grant.attempt}`,
    };
  }
  if (grant.action !== use.action) {
    return {
      ok: false,
      code: "approval_action_mismatch",
      message: `approval is for action "${grant.action}", not "${use.action}"`,
    };
  }
  if (!scopeEquals(grant.scope, use.scope)) {
    return { ok: false, code: "approval_scope_mismatch", message: "approval scope does not match" };
  }
  if (grant.identity !== use.identity) {
    return {
      ok: false,
      code: "approval_identity_mismatch",
      message: `approval is bound to identity "${grant.identity}"`,
    };
  }
  if (use.used) {
    return { ok: false, code: "approval_replayed", message: "approval token was already used" };
  }
  const nowMs = Date.parse(use.now);
  if (Number.isNaN(nowMs)) {
    return { ok: false, code: "approval_invalid_time", message: `invalid time "${use.now}"` };
  }
  if (nowMs > Date.parse(grant.expiresAt)) {
    return { ok: false, code: "approval_expired", message: `approval expired at ${grant.expiresAt}` };
  }
  return { ok: true };
}

/** Throwing wrapper for supervisor paths that must stop on refusal. */
export function assertApprovalUsable(grant: ApprovalGrantRecord, use: ApprovalUseAttempt): void {
  const check = checkApprovalUse(grant, use);
  if (!check.ok) throw new ApprovalError(check.code, check.message);
}

