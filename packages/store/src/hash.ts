import { createHash } from "node:crypto";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Chain link: `sha256(prev_hash || "\n" || canonical record)`. The record is
 * the canonical JSON event envelope, so any change to any field, column or
 * ordering breaks verification.
 */
export function eventHash(prevHash: string | null, record: string): string {
  return createHash("sha256")
    .update(prevHash ?? "", "utf8")
    .update("\n", "utf8")
    .update(record, "utf8")
    .digest("hex");
}
