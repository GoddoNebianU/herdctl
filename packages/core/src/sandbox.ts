/**
 * OS sandbox assessment.
 *
 * A sandbox is either proven usable by a real probe or reported absent. There
 * is no "assumed isolated" state: callers must render `mode: "none"` honestly
 * and mark the attempt unsandboxed.
 */
export const SANDBOX_SCHEMA_VERSION = 1;

export const SANDBOX_MODES = ["bwrap", "none"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export const SANDBOX_ISOLATION = ["os", "none"] as const;
export type SandboxIsolation = (typeof SANDBOX_ISOLATION)[number];

export interface SandboxAssessment {
  v: typeof SANDBOX_SCHEMA_VERSION;
  mode: SandboxMode;
  available: boolean;
  isolation: SandboxIsolation;
  bwrapPath: string | null;
  /** `null` when the host exposes no probe for unprivileged user namespaces. */
  userNamespaces: boolean | null;
  reasons: string[];
  checkedAt: string;
}

export function isSandboxMode(value: unknown): value is SandboxMode {
  return typeof value === "string" && (SANDBOX_MODES as readonly string[]).includes(value);
}

export function noSandboxAssessment(reason: string, checkedAt: string): SandboxAssessment {
  return {
    v: SANDBOX_SCHEMA_VERSION,
    mode: "none",
    available: false,
    isolation: "none",
    bwrapPath: null,
    userNamespaces: null,
    reasons: [reason],
    checkedAt,
  };
}

/** One line for status output; never implies isolation for `none`. */
export function sandboxSummary(assessment: SandboxAssessment): string {
  if (assessment.mode === "bwrap" && assessment.available) {
    return `unsandboxed: bwrap is available (${assessment.bwrapPath ?? "bwrap"}) but attempts and checks do not run under it`;
  }
  return `unsandboxed: ${assessment.reasons[0] ?? "no OS sandbox available"}`;
}
