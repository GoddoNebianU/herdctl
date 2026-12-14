/**
 * Managed-agent transport for the orchestration v2 substrate (WP-4).
 *
 * The scheduler consumes {@link AgentTransport}; tmux remains a display-only
 * v1 adapter and is never used for completion here.
 */
export * from "./types";
export * from "./budgets";
export * from "./codec";
export * from "./proc";
export * from "./recorder";
export * from "./registry";
export * from "./retry";
export * from "./recovery";
export * from "./transport";
