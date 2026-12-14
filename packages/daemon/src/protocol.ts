/**
 * JSON-RPC 2.0 envelope for the herdctl daemon API.
 *
 * Frames are newline-delimited JSON over a Unix domain socket. Every request
 * carries the standard `jsonrpc`, `id`, `method` and `params` members plus an
 * optional `version` field for the herdctl API version. Unknown versions are
 * rejected with a structured error instead of being guessed.
 */
export const JSONRPC_VERSION = "2.0" as const;

/** Current daemon API version. Bump only with a compatible, documented change. */
export const DAEMON_API_VERSION = 1;

/** Largest accepted request frame, including the trailing newline. */
export const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;

export const RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  unsupportedVersion: -32001,
  requestTooLarge: -32002,
  notFound: -32004,
  invalidState: -32005,
  domain: -32010,
  unavailable: -32020,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export class RpcFailure extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcFailure";
  }

  toObject(): JsonRpcErrorObject {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

/** A client-side failure that means the daemon is absent or went away. */
export class DaemonUnavailableError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DaemonUnavailableError";
  }
}

export function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number";
}

export function encodeFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

const NEWLINE = 0x0a;

/**
 * Splits a byte stream into newline-delimited frames while enforcing a hard
 * byte cap. A single unterminated line larger than the cap is reported as an
 * overflow; complete frames that precede it are still returned.
 */
export class FrameSplitter {
  private buffer = new Uint8Array(4096);
  private length = 0;
  private scanned = 0;
  private readonly decoder = new TextDecoder();

  constructor(private readonly maxBytes: number) {}

  push(chunk: Uint8Array): { lines: string[]; overflow: boolean } {
    this.append(chunk);
    const lines: string[] = [];
    let start = 0;
    let oversized = false;
    for (let index = this.scanned; index < this.length; index += 1) {
      if (this.buffer[index] !== NEWLINE) continue;
      const size = index - start;
      if (size > this.maxBytes) {
        oversized = true;
      } else {
        lines.push(this.decoder.decode(this.buffer.subarray(start, index)));
      }
      start = index + 1;
    }
    if (start > 0) {
      this.buffer.copyWithin(0, start, this.length);
      this.length -= start;
    }
    this.scanned = this.length;
    return { lines, overflow: oversized || this.length > this.maxBytes };
  }

  /** Bytes still waiting for a newline. */
  pendingBytes(): number {
    return this.length;
  }

  private append(chunk: Uint8Array): void {
    if (this.length + chunk.byteLength > this.buffer.byteLength) {
      let capacity = this.buffer.byteLength * 2;
      while (capacity < this.length + chunk.byteLength) capacity *= 2;
      const grown = new Uint8Array(capacity);
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer = grown;
    }
    this.buffer.set(chunk, this.length);
    this.length += chunk.byteLength;
  }
}

export function errorResponse(id: JsonRpcId, error: RpcFailure): JsonRpcFailure {
  return { jsonrpc: JSONRPC_VERSION, id, error: error.toObject() };
}

export function successResponse(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: JSONRPC_VERSION, id, result };
}
