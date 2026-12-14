/**
 * Security audit taxonomy (RFC §4.13, §8).
 *
 * Audit events are ordinary task events in the same hash-chained log, so
 * `verifyChain` detects after-the-fact edits. The store exposes a query that
 * defaults to this type set; `herdctl audit` renders it.
 */
import type { TaskEventType } from "./events";

export const AUDIT_EVENT_TYPES = [
  "capability.granted",
  "capability.denied",
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.used",
  "approval.expired",
  "guard.blocked",
  "scope.violation",
  "sandbox.assessed",
  "secret.accessed",
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

/** Compile-time proof that every audit type is a real task event type. */
const AUDIT_TYPE_SET: Readonly<Record<AuditEventType, TaskEventType>> = {
  "capability.granted": "capability.granted",
  "capability.denied": "capability.denied",
  "approval.requested": "approval.requested",
  "approval.granted": "approval.granted",
  "approval.rejected": "approval.rejected",
  "approval.used": "approval.used",
  "approval.expired": "approval.expired",
  "guard.blocked": "guard.blocked",
  "scope.violation": "scope.violation",
  "sandbox.assessed": "sandbox.assessed",
  "secret.accessed": "secret.accessed",
};

export const AUDIT_QUERY_MAX_LIMIT = 10_000;

export function isAuditEventType(value: unknown): value is AuditEventType {
  return typeof value === "string" && (AUDIT_EVENT_TYPES as readonly string[]).includes(value);
}

