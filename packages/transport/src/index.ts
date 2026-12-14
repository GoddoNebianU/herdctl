/**
 * Managed-agent transport: one supervised omp child per attempt.
 *
 * The scheduler consumes {@link AgentTransport}; completion comes from the
 * transport and the checks, never from a pane title.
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
