import { IllegalTransitionError, TerminalStateError, UnknownStateError } from "./errors";

/**
 * Canonical task states. `proposed` is the admission state; every
 * later state is either on the main path or a terminal one.
 */
export const TASK_STATES = [
  "proposed",
  "queued",
  "leased",
  "running",
  "verifying",
  "awaiting_approval",
  "succeeded",
  "failed",
  "blocked",
  "skipped",
  "canceled",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_TASK_STATES = [
  "succeeded",
  "failed",
  "canceled",
  "skipped",
] as const;

export type TerminalTaskState = (typeof TERMINAL_TASK_STATES)[number];

const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_TASK_STATES);

/**
 * Complete state-level transition table. Terminal states have no outgoing
 * ordinary edge; reopening is a separate, attempt-bumping operation.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  proposed: ["queued", "canceled"],
  queued: ["leased", "blocked", "canceled", "skipped"],
  leased: ["running", "failed"],
  running: ["verifying", "failed", "canceled"],
  verifying: ["queued", "awaiting_approval", "succeeded", "failed", "skipped"],
  awaiting_approval: ["succeeded", "failed", "queued"],
  blocked: ["queued"],
  succeeded: [],
  failed: [],
  skipped: [],
  canceled: [],
};

export function isTaskState(value: unknown): value is TaskState {
  return typeof value === "string" && (TASK_STATES as readonly string[]).includes(value);
}

export function isTerminalState(state: TaskState): state is TerminalTaskState {
  return TERMINAL.has(state);
}

/** Work that still needs the run loop; an approval is a settled stop. */
export function isUnsettledState(state: TaskState): boolean {
  return state === "proposed" ||
    state === "queued" ||
    state === "leased" ||
    state === "running" ||
    state === "verifying";
}

export function assertTaskState(value: unknown): asserts value is TaskState {
  if (!isTaskState(value)) throw new UnknownStateError(String(value));
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  assertTaskState(from);
  assertTaskState(to);
  return TASK_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskState, to: TaskState, eventType: string): void {
  assertTaskState(from);
  assertTaskState(to);
  if (isTerminalState(from)) throw new TerminalStateError(from, eventType);
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to, eventType);
}

/**
 * Reopening is the only way out of a terminal state and must start a new
 * attempt. It always lands in `queued`.
 */
export function canReopen(state: TaskState, attempt: number, nextAttempt: number): boolean {
  return isTerminalState(state) && nextAttempt === attempt + 1;
}

export function assertReopen(
  state: TaskState,
  attempt: number,
  nextAttempt: number,
  eventType: string,
): void {
  if (!isTerminalState(state)) {
    throw new IllegalTransitionError(state, "queued", eventType);
  }
  if (nextAttempt !== attempt + 1) {
    throw new IllegalTransitionError(
      state,
      `queued@attempt=${nextAttempt}`,
      `${eventType} (expected attempt ${attempt + 1})`,
    );
  }
}
