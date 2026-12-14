import { EventValidationError } from "./errors";

export type RawObject = Record<string, unknown>;

export function isObject(value: unknown): value is RawObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function fail(code: string, message: string): never {
  throw new EventValidationError(code, message);
}

export function readObject(value: unknown, label: string): RawObject {
  if (!isObject(value)) fail("invalid_event", `${label} must be an object`);
  return value;
}

export function readString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail("invalid_event", `${label} must be a non-empty string`);
  }
  return value;
}

export function readOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return readString(value, label);
}

export function readInt(value: unknown, label: string, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    fail("invalid_event", `${label} must be an integer >= ${min}`);
  }
  return value;
}

export function readOptionalInt(value: unknown, label: string, min: number): number | undefined {
  if (value === undefined) return undefined;
  return readInt(value, label, min);
}

export function readNumber(value: unknown, label: string, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    fail("invalid_event", `${label} must be a number >= ${min}`);
  }
  return value;
}

export function readBool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") fail("invalid_event", `${label} must be a boolean`);
  return value;
}

export function readStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) fail("invalid_event", `${label} must be an array of strings`);
  return value.map((entry, index) => readString(entry, `${label}[${index}]`));
}

export function readIsoTimestamp(value: unknown, label: string): string {
  const text = readString(value, label);
  if (Number.isNaN(Date.parse(text))) fail("invalid_event", `${label} must be an ISO timestamp`);
  return text;
}
