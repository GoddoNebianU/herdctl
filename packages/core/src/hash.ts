import { canonicalJson } from "./events";
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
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

export function hashJson(value: unknown): string {
  return sha256(canonicalJson(value));
}
