/**
 * Security audit taxonomy.
 *
 * Audit events are ordinary task events in the same hash-chained log, so
 * `verifyChain` detects after-the-fact edits. The store exposes a query that
 * defaults to this type set; `herdctl audit` renders it.
 */
import type { TaskEventType } from "./events";

export const AUDIT_EVENT_TYPES = [
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.used",
  "approval.expired",
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

/** Compile-time proof that every audit type is a real task event type. */
const AUDIT_TYPE_SET: Readonly<Record<AuditEventType, TaskEventType>> = {
  "approval.requested": "approval.requested",
  "approval.granted": "approval.granted",
  "approval.rejected": "approval.rejected",
  "approval.used": "approval.used",
  "approval.expired": "approval.expired",
};

export const AUDIT_QUERY_MAX_LIMIT = 10_000;

export function isAuditEventType(value: unknown): value is AuditEventType {
  return typeof value === "string" && (AUDIT_EVENT_TYPES as readonly string[]).includes(value);
}

