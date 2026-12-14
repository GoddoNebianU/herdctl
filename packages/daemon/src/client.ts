/**
 * Thin JSON-RPC 2.0 client for the herdctl daemon socket.
 *
 * One client owns one connection and multiplexes numbered requests. Responses
 * are matched by id; a daemon disconnect rejects every outstanding call with
 * `DaemonUnavailableError` so the CLI can tell "no daemon" from "daemon said no".
 */
import {
  DAEMON_API_VERSION,
  DaemonUnavailableError,
  FrameSplitter,
  JSONRPC_VERSION,
  RPC_ERROR_CODES,
  RpcFailure,
  encodeFrame,
  type JsonRpcId,
} from "./protocol";

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ClientState {
  splitter: FrameSplitter;
  pending: Map<string, PendingCall>;
  writeQueue: Uint8Array[];
  encoder: TextEncoder;
  onFrame(frame: string): void;
  onClose(error: Error | null): void;
  onDrain(): void;
}

function pendingKey(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`;
}

export interface CallOptions {
  timeoutMs?: number;
  version?: number;
}

export class RpcClient {
  private closed = false;
  private nextId = 1;

  constructor(
    private readonly socket: Bun.Socket<unknown>,
    private readonly state: ClientState,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  static async dial(socketPath: string, timeoutMs = 2000): Promise<RpcClient> {
    const splitter = new FrameSplitter(MAX_RESPONSE_BYTES);
    const pending = new Map<string, PendingCall>();
    const encoder = new TextEncoder();
    const dialed = Promise.withResolvers<Bun.Socket<unknown>>();
    let settled = false;
    const fail = (code: string, message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      dialed.reject(new DaemonUnavailableError(code, message));
    };
    const timer = setTimeout(
      () => fail("connect_timeout", `timed out connecting to ${socketPath}`),
      timeoutMs,
    );

    const state: ClientState = {
      splitter,
      pending,
      writeQueue: [],
      encoder,
      onFrame(frame) {
        handleFrame(state, frame);
      },
      onClose(error) {
        handleClose(state, error);
      },
      onDrain() {
        // Replaced by the client instance once it exists.
      },
    };

    void Bun.connect({
      unix: socketPath,
      socket: {
        data: (_socket, chunk) => {
          const result = splitter.push(chunk);
          for (const line of result.lines) state.onFrame(line);
          if (result.overflow) {
            state.onClose(
              new DaemonUnavailableError(
                "response_too_large",
                `the daemon response exceeds ${MAX_RESPONSE_BYTES} bytes`,
              ),
            );
          }
        },
        close: () => state.onClose(null),
        error: (_socket, error) => state.onClose(error),
        drain: () => state.onDrain(),
        connectError: (_socket, error) => fail("connect_failed", error.message),
      },
    }).then(
      (socket) => {
        if (settled) {
          try {
            socket.end();
          } catch {
            // already gone
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        dialed.resolve(socket);
      },
      (error: unknown) => {
        fail("connect_failed", error instanceof Error ? error.message : String(error));
      },
    );

    const socket = await dialed.promise;
    const client = new RpcClient(socket, state);
    state.onDrain = () => client.flushWrites();
    return client;
  }

  async call<T = unknown>(method: string, params?: unknown, options: CallOptions = {}): Promise<T> {
    if (this.closed) {
      throw new DaemonUnavailableError("client_closed", "the RPC client is closed");
    }
    const id = this.nextId;
    this.nextId += 1;
    const key = pendingKey(id);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timeout = setTimeout(() => {
      if (!this.state.pending.has(key)) return;
      this.state.pending.delete(key);
      reject(new RpcFailure(RPC_ERROR_CODES.unavailable, `timed out waiting for ${method}`));
    }, options.timeoutMs ?? 5000);
    this.state.pending.set(key, { resolve, reject, timer: timeout });
    const frame: Record<string, unknown> = {
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      version: options.version ?? DAEMON_API_VERSION,
    };
    if (params !== undefined) frame.params = params;
    this.sendFrame(frame);
    const result = await promise;
    return result as T;
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    const frame: Record<string, unknown> = {
      jsonrpc: JSONRPC_VERSION,
      method,
      version: DAEMON_API_VERSION,
    };
    if (params !== undefined) frame.params = params;
    this.sendFrame(frame);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.state.writeQueue.length = 0;
    this.state.onClose(new DaemonUnavailableError("client_closed", "the RPC client was closed"));
    try {
      this.socket.end();
    } catch {
      // already gone
    }
  }

  private sendFrame(value: unknown): void {
    if (this.closed) return;
    this.state.writeQueue.push(this.state.encoder.encode(encodeFrame(value)));
    this.flushWrites();
  }

  /** Drain queued requests in order; a full socket buffer resumes on `drain`. */
  private flushWrites(): void {
    if (this.closed) return;
    while (this.state.writeQueue.length > 0) {
      const bytes = this.state.writeQueue[0]!;
      let written: number;
      try {
        written = this.socket.write(bytes);
      } catch (error) {
        this.failWrite(error instanceof Error ? error.message : String(error));
        return;
      }
      if (written < 0) {
        this.failWrite("the daemon socket refused the request");
        return;
      }
      if (written < bytes.byteLength) {
        this.state.writeQueue[0] = bytes.subarray(written);
        return;
      }
      this.state.writeQueue.shift();
    }
  }

  private failWrite(message: string): void {
    this.closed = true;
    this.state.writeQueue.length = 0;
    failAll(this.state, new DaemonUnavailableError("write_failed", message));
  }
}

function handleFrame(state: ClientState, frame: string): void {
  if (frame.trim().length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    failAll(state, new DaemonUnavailableError("invalid_response", "daemon sent non-JSON data"));
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    failAll(state, new DaemonUnavailableError("invalid_response", "daemon sent a non-object frame"));
    return;
  }
  const record = parsed as Record<string, unknown>;
  if (!("id" in record)) {
    // A server-initiated notification. None are sent; ignore unknown frames.
    return;
  }
  const rawId = record.id;
  const isError = "error" in record && record.error !== undefined;
  if (isError) {
    const error = record.error;
    const failure = readFailure(error);
    if (rawId === null) {
      failAll(state, failure);
      return;
    }
    const pending = state.pending.get(pendingKey(rawId as JsonRpcId));
    if (pending === undefined) return;
    state.pending.delete(pendingKey(rawId as JsonRpcId));
    clearTimeout(pending.timer);
    pending.reject(failure);
    return;
  }
  if (rawId === null) return;
  const pending = state.pending.get(pendingKey(rawId as JsonRpcId));
  if (pending === undefined) return;
  state.pending.delete(pendingKey(rawId as JsonRpcId));
  clearTimeout(pending.timer);
  pending.resolve(record.result);
}

function readFailure(value: unknown): RpcFailure {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return new RpcFailure(RPC_ERROR_CODES.internalError, "daemon returned a malformed error");
  }
  const record = value as Record<string, unknown>;
  const code =
    typeof record.code === "number" && Number.isInteger(record.code)
      ? record.code
      : RPC_ERROR_CODES.internalError;
  const message = typeof record.message === "string" ? record.message : "daemon error";
  return new RpcFailure(code, message, record.data);
}

function handleClose(state: ClientState, error: Error | null): void {
  const failure =
    error instanceof DaemonUnavailableError
      ? error
      : new DaemonUnavailableError(
          "daemon_closed",
          error === null ? "the daemon closed the connection" : error.message,
        );
  failAll(state, failure);
}

function failAll(state: ClientState, error: Error): void {
  for (const pending of state.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  state.pending.clear();
}

/** Open a connection, send one request, close. */
export async function callOnce<T = unknown>(
  socketPath: string,
  method: string,
  params?: unknown,
  options: CallOptions & { connectTimeoutMs?: number } = {},
): Promise<T> {
  const client = await RpcClient.dial(socketPath, options.connectTimeoutMs ?? 2000);
  try {
    return await client.call<T>(method, params, options);
  } finally {
    client.close();
  }
}
