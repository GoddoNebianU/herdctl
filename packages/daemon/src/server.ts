/**
 * Unix-socket JSON-RPC server for the herdctl daemon.
 *
 * Lifecycle rules implemented here:
 * - one listener per socket; a second daemon is refused (live probe or
 *   `EADDRINUSE`), never silently replacing the first;
 * - a stale socket file (no listener) is unlinked before bind;
 * - the socket directory is 0700 and the socket itself 0600;
 * - `stop()` stops accepting, drains in-flight requests, closes connections,
 *   removes the socket/lock (unless `keepSocket` is set for crash simulation)
 *   and closes the store.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { openStore, type EventStore } from "../../store/src/index";
import {
  acquireSupervisorLock,
  type AttemptExecutor,
  type SchedulerConfig,
  type SupervisorLock,
} from "../../scheduler/src/index";
import { DaemonCore, type DaemonCoreOptions } from "./handlers";
import type { SandboxAssessment } from "../../core/src/index";
import {
  DAEMON_API_VERSION,
  DEFAULT_MAX_REQUEST_BYTES,
  FrameSplitter,
  JSONRPC_VERSION,
  RPC_ERROR_CODES,
  RpcFailure,
  encodeFrame,
  errorResponse,
  isValidId,
  successResponse,
  type JsonRpcId,
} from "./protocol";

export class DaemonConflictError extends Error {
  constructor(
    public readonly socketPath: string,
    detail: string,
  ) {
    super(`cannot start the herdctl daemon on ${socketPath}: ${detail}`);
    this.name = "DaemonConflictError";
  }
}

export interface StartDaemonOptions {
  socketPath: string;
  dbPath: string;
  lockPath?: string | null;
  version?: string;
  pid?: number;
  startedAt?: string;
  now?: () => string;
  maxRequestBytes?: number;
  /** Skip the event-store chain/projection verification (tests only). */
  verifyStore?: boolean;
  /** Probe result; omitted means probe the host when the core starts. */
  sandbox?: SandboxAssessment;
  /**
   * Runs during `stop()` after connections drain and before the store closes.
   * The daemon host uses it to kill managed agent process groups.
   */
  onStop?: () => Promise<void> | void;
  executor?: AttemptExecutor;
  schedulerConfig?: Partial<SchedulerConfig>;
  stateDir?: string;
  repoRoot?: string;
  autoStartScheduler?: boolean;
  worktrees?: boolean;
}

type ResolvedStartOptions = StartDaemonOptions & {
  version: string;
  pid: number;
  startedAt: string;
};

export interface StopDaemonOptions {
  /** Leave the socket and lock files behind; simulates SIGKILL recovery. */
  keepSocket?: boolean;
  drainMs?: number;
}

interface Connection {
  readonly id: number;
  readonly socket: Bun.Socket<unknown>;
  readonly splitter: FrameSplitter;
  readonly encoder: TextEncoder;
  pending: Uint8Array[];
  closed: boolean;
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    chmodSync(path, 0o700);
  } catch {
    // Best effort: a shared parent may refuse chmod, the socket file is 0600.
  }
}

const PROBE_TIMEOUT_MS = 300;

/** True when something accepts connections on the Unix socket path. */
export async function isSocketAlive(socketPath: string): Promise<boolean> {
  try {
    lstatSync(socketPath);
  } catch {
    return false;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let settled = false;
  const finish = (alive: boolean): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(alive);
  };
  const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
  void Bun.connect({
    unix: socketPath,
    socket: {
      data: () => {},
      open: (socket) => {
        finish(true);
        try {
          socket.end();
        } catch {
          // already closed
        }
      },
      connectError: () => finish(false),
      error: () => finish(false),
      close: () => finish(false),
    },
  }).catch(() => finish(false));
  return await promise;
}

export class Daemon {
  readonly core: DaemonCore;
  readonly socketPath: string;
  readonly dbPath: string;
  readonly pid: number;
  readonly startedAt: string;

  private readonly connections = new Set<Connection>();
  private readonly bySocket = new Map<Bun.Socket<unknown>, Connection>();
  private readonly pendingRequests = new Set<Promise<void>>();
  private readonly stoppedDeferred = Promise.withResolvers<void>();
  private readonly lockPath: string | null;
  private readonly onStop: (() => Promise<void> | void) | null;
  private connectionSeq = 0;
  private closing = false;
  private stopped = false;

  constructor(
    private readonly listener: Bun.UnixSocketListener<unknown>,
    private readonly store: EventStore,
    options: ResolvedStartOptions,
    lockPath: string | null,
    private readonly maxRequestBytes: number,
    private readonly supervisorLock: SupervisorLock,
  ) {
    this.socketPath = options.socketPath;
    this.dbPath = options.dbPath;
    this.pid = options.pid;
    this.startedAt = options.startedAt;
    this.lockPath = lockPath;
    this.onStop = options.onStop ?? null;
    const coreOptions: DaemonCoreOptions = {
      store,
      dbPath: options.dbPath,
      socketPath: options.socketPath,
      lockPath,
      version: options.version,
      pid: options.pid,
      startedAt: options.startedAt,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.executor === undefined ? {} : { executor: options.executor }),
      ...(options.schedulerConfig === undefined ? {} : { schedulerConfig: options.schedulerConfig }),
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
      ...(options.autoStartScheduler === undefined
        ? {}
        : { autoStartScheduler: options.autoStartScheduler }),
      ...(options.worktrees === undefined ? {} : { worktrees: options.worktrees }),
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
      onShutdown: () => {
        setTimeout(() => {
          void this.stop();
        }, 25);
      },
    };
    this.core = new DaemonCore(coreOptions);
  }

  /** Dispatch a request in-process, exactly like the socket path does. */
  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.core.call(method, params) as Promise<T>;
  }

  /** Resolves once `stop()` has closed the socket and the store. */
  waitStopped(): Promise<void> {
    return this.stoppedDeferred.promise;
  }

  async stop(options: StopDaemonOptions = {}): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.closing = true;
    this.listener.stop(false);

    const deadline = Date.now() + (options.drainMs ?? 2000);
    while (this.pendingRequests.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.pendingRequests]),
        Bun.sleep(10),
      ]);
    }
    for (const connection of [...this.connections]) {
      connection.closed = true;
      try {
        connection.socket.end();
      } catch {
        // already gone
      }
    }
    this.connections.clear();
    this.bySocket.clear();
    this.listener.stop(true);
    try {
      await this.core.stopScheduler();
      if (this.onStop !== null) {
        try {
          await this.onStop();
        } catch {
          // Shutdown proceeds even when an agent refuses to stop cleanly.
        }
      }
    } finally {
      this.store.close();
      this.supervisorLock.release();
    }

    if (options.keepSocket === true) {
      // Bun removes the socket when its listener stops; recreate the stale
      // marker so crash-recovery tests exercise the same path as SIGKILL.
      if (!existsSync(this.socketPath)) {
        writeFileSync(this.socketPath, "", { mode: 0o600 });
      }
    } else {
      unlinkQuiet(this.socketPath);
      if (this.lockPath !== null) this.removeOwnLock();
    }
    this.stoppedDeferred.resolve();
  }

  findConnection(socket: Bun.Socket<unknown>): Connection | null {
    return this.bySocket.get(socket) ?? null;
  }

  /** Registered by the listener's `open` handler. */
  createConnection(socket: Bun.Socket<unknown>): Connection {
    const connection: Connection = {
      id: ++this.connectionSeq,
      socket,
      splitter: new FrameSplitter(this.maxRequestBytes),
      encoder: new TextEncoder(),
      pending: [],
      closed: false,
    };
    this.connections.add(connection);
    this.bySocket.set(socket, connection);
    return connection;
  }

  handleData(connection: Connection, chunk: Uint8Array): void {
    if (connection.closed || this.closing) return;
    const result = connection.splitter.push(chunk);
    for (const line of result.lines) this.enqueue(connection, line);
    if (result.overflow) {
      this.write(
        connection,
        errorResponse(
          null,
          new RpcFailure(
            RPC_ERROR_CODES.requestTooLarge,
            `request exceeds ${this.maxRequestBytes} bytes`,
          ),
        ),
      );
      connection.closed = true;
      this.connections.delete(connection);
      this.bySocket.delete(connection.socket);
      try {
        connection.socket.end();
      } catch {
        // already gone
      }
    }
  }

  handleClose(connection: Connection): void {
    connection.closed = true;
    this.connections.delete(connection);
    this.bySocket.delete(connection.socket);
  }

  handleDrain(connection: Connection): void {
    if (connection.closed || connection.pending.length === 0) return;
    this.flush(connection);
  }

  private enqueue(connection: Connection, line: string): void {
    if (this.closing || connection.closed) return;
    const request = this.dispatch(connection, line).finally(() => {
      this.pendingRequests.delete(request);
    });
    this.pendingRequests.add(request);
  }

  private async dispatch(connection: Connection, line: string): Promise<void> {
    if (line.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.write(
        connection,
        errorResponse(null, new RpcFailure(RPC_ERROR_CODES.parseError, "parse error: invalid JSON")),
      );
      return;
    }

    const envelope = this.readEnvelope(parsed);
    let id: JsonRpcId | undefined;
    if (envelope.id !== undefined) {
      if (!isValidId(envelope.id)) {
        this.write(
          connection,
          errorResponse(null, new RpcFailure(RPC_ERROR_CODES.invalidRequest, "invalid request id")),
        );
        return;
      }
      id = envelope.id;
    }
    const reply = (error: RpcFailure): void => {
      if (id === undefined) return;
      this.write(connection, errorResponse(id, error));
    };

    if (envelope.problem !== null) {
      reply(envelope.problem);
      return;
    }
    if (envelope.method === undefined) {
      reply(new RpcFailure(RPC_ERROR_CODES.invalidRequest, "method is required"));
      return;
    }

    try {
      const result = await this.core.call(envelope.method, envelope.params, {
        connectionId: String(connection.id),
      });
      if (id !== undefined && !connection.closed) this.write(connection, successResponse(id, result));
    } catch (error) {
      const failure =
        error instanceof RpcFailure
          ? error
          : new RpcFailure(
              RPC_ERROR_CODES.internalError,
              error instanceof Error ? error.message : String(error),
            );
      reply(failure);
    }
  }

  private readEnvelope(value: unknown): {
    id?: unknown;
    method?: string;
    params?: unknown;
    problem: RpcFailure | null;
  } {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { problem: new RpcFailure(RPC_ERROR_CODES.invalidRequest, "request must be an object") };
    }
    const record = value as Record<string, unknown>;
    if (record.jsonrpc !== JSONRPC_VERSION) {
      return {
        id: record.id,
        problem: new RpcFailure(RPC_ERROR_CODES.invalidRequest, 'jsonrpc must be "2.0"'),
      };
    }
    if (record.version !== undefined) {
      if (
        typeof record.version !== "number" ||
        !Number.isInteger(record.version) ||
        record.version !== DAEMON_API_VERSION
      ) {
        return {
          id: record.id,
          problem: new RpcFailure(
            RPC_ERROR_CODES.unsupportedVersion,
            `unsupported daemon API version ${String(record.version)}; expected ${DAEMON_API_VERSION}`,
            { expected: DAEMON_API_VERSION, found: record.version },
          ),
        };
      }
    }
    const method = record.method;
    if (typeof method !== "string" || method.trim().length === 0) {
      return {
        id: record.id,
        problem: new RpcFailure(RPC_ERROR_CODES.invalidRequest, "method must be a non-empty string"),
      };
    }
    const params = record.params;
    if (params !== undefined && (typeof params !== "object" || params === null || Array.isArray(params))) {
      return {
        id: record.id,
        method,
        problem: new RpcFailure(RPC_ERROR_CODES.invalidParams, "params must be an object"),
      };
    }
    return { id: record.id, method, params, problem: null };
  }

  private write(connection: Connection, value: unknown): void {
    if (connection.closed) return;
    this.writeBytes(connection, connection.encoder.encode(encodeFrame(value)));
  }

  private writeBytes(connection: Connection, bytes: Uint8Array): void {
    if (connection.closed) return;
    connection.pending.push(bytes);
    this.flush(connection);
  }

  /** Drain queued frames in order; a full socket buffer resumes on `drain`. */
  private flush(connection: Connection): void {
    while (!connection.closed && connection.pending.length > 0) {
      const bytes = connection.pending[0]!;
      let written: number;
      try {
        written = connection.socket.write(bytes);
      } catch {
        connection.closed = true;
        connection.pending.length = 0;
        this.connections.delete(connection);
        this.bySocket.delete(connection.socket);
        return;
      }
      if (written < 0) {
        connection.closed = true;
        connection.pending.length = 0;
        this.connections.delete(connection);
        this.bySocket.delete(connection.socket);
        return;
      }
      if (written < bytes.byteLength) {
        connection.pending[0] = bytes.subarray(written);
        return;
      }
      connection.pending.shift();
    }
  }

  private removeOwnLock(): void {
    if (this.lockPath === null) return;
    try {
      const text = readFileSync(this.lockPath, "utf8");
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        "pid" in parsed &&
        parsed.pid === this.pid
      ) {
        unlinkQuiet(this.lockPath);
      }
    } catch {
      // A malformed or missing lock is not ours to repair here.
    }
  }
}

export async function startDaemon(options: StartDaemonOptions): Promise<Daemon> {
  const lockPath = options.lockPath === undefined ? `${options.socketPath}.lock` : options.lockPath;
  const version = options.version ?? "0.1.0";
  const pid = options.pid ?? process.pid;
  const startedAt = options.startedAt ?? new Date().toISOString();
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;

  ensurePrivateDir(dirname(options.dbPath));
  ensurePrivateDir(dirname(options.socketPath));

  try {
    const stat = lstatSync(options.socketPath);
    if (stat.isSocket() || stat.isFile()) {
      if (await isSocketAlive(options.socketPath)) {
        throw new DaemonConflictError(
          options.socketPath,
          "a daemon is already listening (pid probe succeeded)",
        );
      }
      unlinkQuiet(options.socketPath);
    } else {
      throw new DaemonConflictError(options.socketPath, "path exists and is not a socket");
    }
  } catch (error) {
    if (error instanceof DaemonConflictError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const supervisorLock = acquireSupervisorLock({
    path: `${options.dbPath}.supervisor.lock`,
    host: hostname(),
    bootId: null,
    startedAt,
    pid,
  });
  let store: EventStore;
  try {
    store = openStore(options.dbPath, {
      verifyChain: options.verifyStore !== false,
      verifyProjection: options.verifyStore !== false,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  } catch (error) {
    supervisorLock.release();
    throw error;
  }

  let daemon: Daemon | null = null;
  const earlySockets: Bun.Socket<unknown>[] = [];
  let listener: Bun.UnixSocketListener<unknown>;
  try {
    listener = Bun.listen<unknown>({
      unix: options.socketPath,
      socket: {
        open: (socket) => {
          if (daemon === null) {
            earlySockets.push(socket);
            return;
          }
          daemon.createConnection(socket);
        },
        data: (socket, chunk) => {
          if (daemon === null) return;
          const connection = daemon.findConnection(socket);
          if (connection === null) return;
          daemon.handleData(connection, chunk);
        },
        close: (socket) => {
          if (daemon === null) return;
          const connection = daemon.findConnection(socket);
          if (connection !== null) daemon.handleClose(connection);
        },
        drain: (socket) => {
          if (daemon === null) return;
          const connection = daemon.findConnection(socket);
          if (connection !== null) daemon.handleDrain(connection);
        },
        error: () => {
          // A per-connection error is contained; the listener keeps serving.
        },
      },
    });
  } catch (error) {
    store.close();
    supervisorLock.release();
    const detail = error instanceof Error ? error.message : String(error);
    throw new DaemonConflictError(options.socketPath, detail);
  }

  try {
    chmodSync(options.socketPath, 0o600);
    if (lockPath !== null) {
      writeFileSync(
        lockPath,
        JSON.stringify({ pid, startedAt, socket: options.socketPath, version, apiVersion: DAEMON_API_VERSION }),
        { mode: 0o600 },
      );
      chmodSync(lockPath, 0o600);
    }
  } catch (error) {
    listener.stop(true);
    unlinkQuiet(options.socketPath);
    store.close();
    supervisorLock.release();
    throw error;
  }

  try {
    daemon = new Daemon(
      listener,
      store,
      { ...options, version, pid, startedAt },
      lockPath,
      maxRequestBytes,
      supervisorLock,
    );
  } catch (error) {
    listener.stop(true);
    unlinkQuiet(options.socketPath);
    store.close();
    supervisorLock.release();
    if (lockPath !== null) unlinkQuiet(lockPath);
    throw error;
  }
  for (const socket of earlySockets) daemon.createConnection(socket);
  return daemon;
}
