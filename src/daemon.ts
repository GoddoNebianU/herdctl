/**
 * CLI-side glue for the herdctl daemon.
 *
 * The daemon owns the SQLite event store and the JSON-RPC socket. This module
 * derives the paths, starts and stops the daemon, and maps RPC failures onto
 * `HerdError` exit codes for the CLI.
 */
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  DaemonConflictError,
  RpcClient,
  RpcFailure,
  DaemonUnavailableError,
  isSocketAlive,
  startDaemon,
  type Daemon,
} from "../packages/daemon/src/index";
import { sha256 } from "../packages/store/src/index";
import {
  SupervisorLockError,
  type SchedulerConfig,
} from "../packages/scheduler/src/index";
import { HerdError } from "./errors";
import { storePath } from "./observability";
import { stateRoot } from "./plan";

function runtimeBase(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg !== undefined && xdg.trim().length > 0) return xdg;
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `herdctl-${uid}`);
}

/**
 * Socket derivation order:
 * 1. `HERD_SOCKET`,
 * 2. `$XDG_RUNTIME_DIR/herdctl/<hash-of-state-root>.sock`,
 * 3. `/tmp/herdctl-<uid>/herdctl/<hash>.sock`.
 *
 * The state-root hash keeps two `HERD_STATE_DIR` roots from sharing a socket.
 */
export function daemonSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HERD_SOCKET;
  if (explicit !== undefined && explicit.trim().length > 0) return resolve(explicit);
  const digest = sha256(stateRoot(env)).slice(0, 16);
  const candidate = join(runtimeBase(env), "herdctl", `${digest}.sock`);
  if (Buffer.byteLength(candidate, "utf8") <= 100) return candidate;
  return join(tmpdir(), "herdctl", `${digest}.sock`);
}

export function daemonPaths(env: NodeJS.ProcessEnv = process.env): {
  socketPath: string;
  dbPath: string;
  lockPath: string;
} {
  const socketPath = daemonSocketPath(env);
  return { socketPath, dbPath: storePath(env), lockPath: `${socketPath}.lock` };
}

export function dialOrThrow(socketPath: string): Promise<RpcClient> {
  return RpcClient.dial(socketPath).catch((error: unknown) => {
    throw rpcHerdError(socketPath, error);
  });
}

/** One request on its own connection; the CLI has no long-lived sockets. */
export async function callDaemon<T>(
  socketPath: string,
  method: string,
  params?: unknown,
  timeoutMs?: number,
): Promise<T> {
  const client = await dialOrThrow(socketPath);
  try {
    return await client.call<T>(method, params, timeoutMs === undefined ? {} : { timeoutMs });
  } catch (error) {
    throw rpcHerdError(socketPath, error);
  } finally {
    client.close();
  }
}

export function rpcHerdError(socketPath: string, error: unknown): HerdError {
  if (error instanceof HerdError) return error;
  if (error instanceof DaemonUnavailableError) {
    return new HerdError(
      `no daemon at ${socketPath}; start it with \`herdctl up\` (${error.message})`,
      3,
    );
  }
  if (error instanceof RpcFailure) {
    const detail = error.data === undefined ? "" : ` (${JSON.stringify(error.data)})`;
    return new HerdError(`daemon request failed: ${error.message}${detail}`, 1);
  }
  return new HerdError(error instanceof Error ? error.message : String(error), 1);
}

export async function daemonPing(
  socketPath: string,
  timeoutMs = 2000,
): Promise<{ pid: number; version: string; apiVersion: number; startedAt: string } | null> {
  let client: RpcClient | null = null;
  try {
    client = await RpcClient.dial(socketPath, timeoutMs);
    return await client.call("daemon.ping", undefined, { timeoutMs });
  } catch {
    return null;
  } finally {
    client?.close();
  }
}

export interface ForegroundStart {
  socketPath: string;
  dbPath: string;
  lockPath: string;
  version: string;
  schedulerConfig?: Partial<SchedulerConfig>;
}

export async function startForegroundDaemon(options: ForegroundStart): Promise<Daemon> {
  try {
    return await startDaemon({
      socketPath: options.socketPath,
      dbPath: options.dbPath,
      lockPath: options.lockPath,
      version: options.version,
      ...(options.schedulerConfig === undefined ? {} : { schedulerConfig: options.schedulerConfig }),
    });
  } catch (error) {
    if (error instanceof DaemonConflictError || error instanceof SupervisorLockError) {
      throw new HerdError(error.message, 3);
    }
    throw error;
  }
}

/** Wait until a daemon answers `daemon.ping` or the deadline passes. */
export async function waitForDaemon(socketPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isSocketAlive(socketPath)) {
      const ping = await daemonPing(socketPath, 500);
      if (ping !== null) return true;
    }
    await Bun.sleep(25);
  }
  return false;
}

/** Wait until no daemon answers on the socket. */
export async function waitForDaemonStop(socketPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await daemonPing(socketPath, 300)) === null) return true;
    await Bun.sleep(25);
  }
  return (await daemonPing(socketPath, 300)) === null;
}

export function cliInvocation(args: string[]): string[] {
  const entry = process.argv[1];
  if (process.versions.bun !== undefined && entry !== undefined && basename(entry).endsWith(".ts")) {
    return [process.execPath, "run", entry, ...args];
  }
  return [process.execPath, ...args];
}
