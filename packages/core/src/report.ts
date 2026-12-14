import {
  ProtocolError,
  StaleLeaseError,
  UnsupportedVersionError,
} from "./errors";
import {
  fail,
  isObject,
  readBool,
  readInt,
  readNumber,
  readObject,
  readOptionalInt,
  readOptionalString,
  readString,
  readStringArray,
} from "./validate";

/** Agent report schema, RFC §5.4. Reports are claims, never completions. */
export const REPORT_SCHEMA_VERSION = 1;
export const REPORT_MAX_BYTES = 64 * 1024;

export const REPORT_KINDS = [
  "progress",
  "question",
  "settled",
  "artifact",
  "error",
  "heartbeat",
] as const;

export type ReportKind = (typeof REPORT_KINDS)[number];

export interface ReportEnvelope {
  v: typeof REPORT_SCHEMA_VERSION;
  taskId: string;
  attempt: number;
  leaseEpoch: number;
  idempotencyKey: string;
}

export interface ProgressPayload {
  summary: string;
  percent?: number;
}

export interface QuestionPayload {
  question: string;
  options: string[];
  blocking: boolean;
  timeoutMs?: number;
}

export interface SettledPayload {
  summary: string;
  changedPaths: string[];
  claims: string[];
}

export interface ArtifactPayload {
  path: string;
  mediaType?: string;
}

export interface ErrorPayload {
  message: string;
  retryable: boolean;
}

export interface HeartbeatPayload {
  pid?: number;
  rssBytes?: number;
  tokens?: number;
  costUsd?: number;
}

export interface ProgressReport extends ReportEnvelope {
  kind: "progress";
  payload: ProgressPayload;
}

export interface QuestionReport extends ReportEnvelope {
  kind: "question";
  payload: QuestionPayload;
}

export interface SettledReport extends ReportEnvelope {
  kind: "settled";
  payload: SettledPayload;
}

export interface ArtifactReport extends ReportEnvelope {
  kind: "artifact";
  payload: ArtifactPayload;
}

export interface ErrorReport extends ReportEnvelope {
  kind: "error";
  payload: ErrorPayload;
}

export interface HeartbeatReport extends ReportEnvelope {
  kind: "heartbeat";
  payload: HeartbeatPayload;
}

export type AgentReport =
  | ProgressReport
  | QuestionReport
  | SettledReport
  | ArtifactReport
  | ErrorReport
  | HeartbeatReport;

export interface LeaseRef {
  taskId: string;
  attempt: number;
  leaseEpoch: number;
}

/** Artifact paths are attempt-relative, free of `..` and absolute prefixes. */
export function isSafeArtifactPath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\")) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  return !path.split("/").includes("..");
}

function readPayload(kind: ReportKind, value: unknown): AgentReport["payload"] {
  switch (kind) {
    case "progress": {
      const payload = readObject(value, "progress payload");
      const percent = readOptionalInt(payload.percent, "progress.percent", 0);
      if (percent !== undefined && percent > 100) {
        fail("invalid_report", "progress.percent must be between 0 and 100");
      }
      return {
        summary: readString(payload.summary, "progress.summary"),
        ...(percent === undefined ? {} : { percent }),
      };
    }
    case "question": {
      const payload = readObject(value, "question payload");
      return {
        question: readString(payload.question, "question.question"),
        options: payload.options === undefined ? [] : readStringArray(payload.options, "question.options"),
        blocking: readBool(payload.blocking, "question.blocking"),
        ...(payload.timeoutMs === undefined
          ? {}
          : { timeoutMs: readInt(payload.timeoutMs, "question.timeoutMs", 1) }),
      };
    }
    case "settled": {
      const payload = readObject(value, "settled payload");
      return {
        summary: readString(payload.summary, "settled.summary"),
        changedPaths:
          payload.changedPaths === undefined
            ? []
            : readStringArray(payload.changedPaths, "settled.changedPaths"),
        claims: payload.claims === undefined ? [] : readStringArray(payload.claims, "settled.claims"),
      };
    }
    case "artifact": {
      const payload = readObject(value, "artifact payload");
      const path = readString(payload.path, "artifact.path");
      if (!isSafeArtifactPath(path)) {
        fail("unsafe_artifact_path", `artifact.path "${path}" must be relative and free of ".."`);
      }
      return {
        path,
        ...(payload.mediaType === undefined
          ? {}
          : { mediaType: readOptionalString(payload.mediaType, "artifact.mediaType")! }),
      };
    }
    case "error": {
      const payload = readObject(value, "error payload");
      return {
        message: readString(payload.message, "error.message"),
        retryable: readBool(payload.retryable, "error.retryable"),
      };
    }
    case "heartbeat": {
      const payload = readObject(value, "heartbeat payload");
      return {
        ...(payload.pid === undefined ? {} : { pid: readInt(payload.pid, "heartbeat.pid", 1) }),
        ...(payload.rssBytes === undefined
          ? {}
          : { rssBytes: readInt(payload.rssBytes, "heartbeat.rssBytes", 0) }),
        ...(payload.tokens === undefined
          ? {}
          : { tokens: readInt(payload.tokens, "heartbeat.tokens", 0) }),
        ...(payload.costUsd === undefined
          ? {}
          : { costUsd: readNumber(payload.costUsd, "heartbeat.costUsd", 0) }),
      };
    }
  }
}

/**
 * Validate an untrusted report. Unknown versions and kinds are rejected with
 * a typed error rather than guessed (RFC §5.4 invariant 7).
 */
export function parseAgentReport(value: unknown): AgentReport {
  const raw = readObject(value, "report");
  if (raw.v !== REPORT_SCHEMA_VERSION) {
    throw new UnsupportedVersionError(raw.v, REPORT_SCHEMA_VERSION, "report");
  }
  const kind = raw.kind;
  if (typeof kind !== "string" || !(REPORT_KINDS as readonly string[]).includes(kind)) {
    throw new ProtocolError("unsupported_report_kind", `unsupported report kind "${String(kind)}"`);
  }
  const reportKind = kind as ReportKind;
  if (!isObject(raw.payload)) fail("invalid_report", "report.payload must be an object");
  const envelope: ReportEnvelope = {
    v: REPORT_SCHEMA_VERSION,
    taskId: readString(raw.taskId, "report.taskId"),
    attempt: readInt(raw.attempt, "report.attempt", 0),
    leaseEpoch: readInt(raw.leaseEpoch, "report.leaseEpoch", 0),
    idempotencyKey: readString(raw.idempotencyKey, "report.idempotencyKey"),
  };
  const payload = readPayload(reportKind, raw.payload);
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  if (bytes > REPORT_MAX_BYTES) {
    fail("report_too_large", `report payload is ${bytes} bytes; the cap is ${REPORT_MAX_BYTES}`);
  }
  return { ...envelope, kind: reportKind, payload } as AgentReport;
}

/** RFC §5.4 invariant 1: task, attempt and lease epoch must match a live lease. */
export function assertReportMatchesLease(report: AgentReport, lease: LeaseRef): void {
  if (report.taskId !== lease.taskId) {
    throw new StaleLeaseError(
      `report taskId ${report.taskId} does not match lease ${lease.taskId}`,
    );
  }
  if (report.attempt !== lease.attempt) {
    throw new StaleLeaseError(
      `report attempt ${report.attempt} does not match lease attempt ${lease.attempt}`,
    );
  }
  if (report.leaseEpoch !== lease.leaseEpoch) {
    throw new StaleLeaseError(
      `report lease epoch ${report.leaseEpoch} does not match lease epoch ${lease.leaseEpoch}`,
    );
  }
}

export function isBlockingQuestion(
  report: AgentReport,
): report is AgentReport & { kind: "question"; payload: { blocking: true } } {
  return report.kind === "question" && report.payload.blocking;
}
