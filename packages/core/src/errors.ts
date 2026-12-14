/**
 * Typed core errors. No I/O: every failure is a plain Error subclass with a
 * stable `code` so callers and the event log can branch without string
 * matching.
 */
export class CoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class UnknownStateError extends CoreError {
  constructor(state: string) {
    super("unknown_state", `unknown task state "${state}"`);
  }
}

export class IllegalTransitionError extends CoreError {
  constructor(
    public readonly from: string,
    public readonly to: string,
    public readonly eventType: string,
  ) {
    super("illegal_transition", `event ${eventType} cannot move ${from} -> ${to}`);
  }
}

export class TerminalStateError extends CoreError {
  constructor(
    public readonly state: string,
    public readonly eventType: string,
  ) {
    super(
      "terminal_state",
      `state "${state}" is terminal; ${eventType} cannot leave it (use task.reopened)`,
    );
  }
}

export class StaleAttemptError extends CoreError {
  constructor(
    public readonly eventAttempt: number,
    public readonly currentAttempt: number,
  ) {
    super(
      "stale_attempt",
      `event attempt ${eventAttempt} is older than current attempt ${currentAttempt}`,
    );
  }
}

export class StaleEpochError extends CoreError {
  constructor(
    public readonly eventEpoch: number,
    public readonly currentEpoch: number,
  ) {
    super(
      "stale_epoch",
      `event lease epoch ${eventEpoch} is older than current epoch ${currentEpoch}`,
    );
  }
}

export class StaleLeaseError extends CoreError {
  constructor(detail: string) {
    super("stale_lease", detail);
  }
}

export class EventValidationError extends CoreError {
  constructor(
    code: string,
    message: string,
  ) {
    super(code, message);
  }
}

export class UnsupportedVersionError extends CoreError {
  constructor(
    public readonly found: unknown,
    public readonly expected: number,
    label: string,
  ) {
    super("unsupported_version", `${label} version ${String(found)} is not supported (expected ${expected})`);
  }
}

export class ProtocolError extends CoreError {
  constructor(
    code: string,
    message: string,
  ) {
    super(code, message);
  }
}

/** A capability the manifest does not grant, or a resource outside its scope. */
export class CapabilityError extends CoreError {
  constructor(
    public readonly capability: string,
    reason: string,
  ) {
    super("capability_denied", `capability "${capability}" denied: ${reason}`);
  }
}

/** An approval that is missing, expired, already used or bound elsewhere. */
export class ApprovalError extends CoreError {
  constructor(
    code: string,
    message: string,
  ) {
    super(code, message);
  }
}
