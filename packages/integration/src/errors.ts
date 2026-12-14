/** Typed merge-queue failures. Codes are stable; messages carry the detail. */
export class IntegrationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "IntegrationError";
  }
}
