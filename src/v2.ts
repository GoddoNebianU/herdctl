/**
 * CLI-side glue for the orchestration v2 daemon (WP-3).
 *
 * The daemon owns the SQLite store and the JSON-RPC socket. This module only
 * derives paths, starts/stops the daemon, and maps task projections back onto
 * the existing v1 `RunState` shape so read commands render through the same
 * code as v1 (the parity requirement).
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
  type TaskView,
} from "../packages/daemon/src/index";
import { sha256 } from "../packages/store/src/index";
import {
  SupervisorLockError,
  type SchedulerConfig,
} from "../packages/scheduler/src/index";
import { HerdError } from "./errors";
import { planHash, statePathFor, type NodeState, type RunState } from "./state";
import { stateRoot, type Plan, type PlanStatus } from "./plan";

export interface DaemonPaths {
  socketPath: string;
  dbPath: string;
  lockPath: string;
}

function runtimeBase(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg !== undefined && xdg.trim().length > 0) return xdg;
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `herdctl-${uid}`);
}

/**
 * Socket derivation order:
 * 1. explicit `--socket` (handled by callers through `HERD_SOCKET`),
 * 2. `HERD_SOCKET`,
 * 3. `$XDG_RUNTIME_DIR/herdctl/<hash-of-state-root>.sock`,
 * 4. `/tmp/herdctl-<uid>/herdctl/<hash>.sock`.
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

export function daemonDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HERD_DB;
  if (explicit !== undefined && explicit.trim().length > 0) return resolve(explicit);
  return join(stateRoot(env), "events.db");
}

export function daemonPaths(env: NodeJS.ProcessEnv = process.env): DaemonPaths {
  const socketPath = daemonSocketPath(env);
  return { socketPath, dbPath: daemonDbPath(env), lockPath: `${socketPath}.lock` };
}

/** The raw plan document the daemon validator accepts. */
export function planDocument(plan: Plan): unknown {
  return {
    version: plan.version,
    project: plan.project,
    nodes: plan.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      role: node.role,
      needs: [...node.needs],
      write_scope: [...node.writeScope],
      read_scope: [...node.readScope],
      worktree: node.worktree,
      ...(node.branch === null ? {} : { branch: node.branch }),
      artifacts: [...node.artifacts],
      checks: node.checks.map((check) =>
        check.name === null ? { run: check.run } : { name: check.name, run: check.run },
      ),
      budget: {
        ...(node.budget.maxTurns === undefined ? {} : { max_turns: node.budget.maxTurns }),
        ...(node.budget.maxMinutes === undefined ? {} : { max_minutes: node.budget.maxMinutes }),
        ...(node.budget.maxTokens === undefined ? {} : { max_tokens: node.budget.maxTokens }),
        ...(node.budget.stopAfter === undefined ? {} : { stop_after: node.budget.stopAfter }),
      },
      gate: node.gate,
      ...(node.parallelGroup === null ? {} : { parallel_group: node.parallelGroup }),
      on_fail: node.onFail,
      status: node.status,
    })),
  };
}

export function planStatusForTask(state: TaskView["state"]): PlanStatus {
  switch (state) {
    case "succeeded":
      return "done";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    case "skipped":
    case "canceled":
      return "skipped";
    case "running":
    case "awaiting_input":
    case "verifying":
    case "awaiting_approval":
      return "running";
    case "proposed":
    case "queued":
    case "leased":
      return "pending";
  }
}

export interface RuntimeStateView {
  root: string;
  path: string;
  state: RunState | null;
  error: string | null;
}

/**
 * Fetch the plan's task projections from the daemon and express them as the v1
 * `RunState` the read commands already render. No v1 file is read on this path.
 */
export async function loadRuntimeStateV2(
  plan: Plan,
  planFile: string,
  options: { root?: string; socketPath?: string; timeoutMs?: number } = {},
): Promise<RuntimeStateView> {
  const root = options.root ?? stateRoot();
  const path = statePathFor(root, plan);
  const socketPath = options.socketPath ?? daemonSocketPath();
  const client = await dialOrThrow(socketPath);
  try {
    await client.call("plan.register", { plan: planDocument(plan), path: planFile }, { timeoutMs: options.timeoutMs });
    const tasks = await client.call<TaskView[]>(
      "task.list",
      { project: plan.project },
      { timeoutMs: options.timeoutMs },
    );
    return { root, path, state: runtimeStateFromTasks(plan, planFile, tasks), error: null };
  } catch (error) {
    throw rpcHerdError(socketPath, error);
  } finally {
    client.close();
  }
}

export function runtimeStateFromTasks(
  plan: Plan,
  planFile: string,
  tasks: readonly TaskView[],
): RunState {
  const nodes: Record<string, NodeState> = {};
  let updatedAt = "";
  for (const task of tasks) {
    if (task.project !== plan.project) continue;
    if (task.updatedAt > updatedAt) updatedAt = task.updatedAt;
    const legacy = task.legacy;
    nodes[task.nodeId] = {
      status: planStatusForTask(task.state),
      attempts: legacy?.attempts ?? task.attempt,
      startedAt: legacy?.startedAt ?? null,
      endedAt: legacy?.endedAt ?? null,
      checks: (legacy?.checks ?? []).map((check) => ({
        name: check.name,
        run: check.run,
        exitCode: check.exitCode,
        startedAt: check.startedAt,
        durationMs: check.durationMs,
        log: check.log,
      })),
      evidenceDir: legacy?.evidenceDir ?? null,
      lastError: legacy?.lastError ?? task.failure?.message ?? null,
      worktree: legacy?.worktree ?? null,
      branch: legacy?.branch ?? null,
      commit: legacy?.commit ?? null,
      session: legacy?.session ?? null,
    };
  }
  const now = new Date().toISOString();
  return {
    version: 1,
    project: plan.project,
    planFile,
    planHash: planHash(plan),
    createdAt: updatedAt || now,
    updatedAt: updatedAt || now,
    nodes,
  };
}

export function dialOrThrow(socketPath: string): Promise<RpcClient> {
  return RpcClient.dial(socketPath).catch((error: unknown) => {
    throw rpcHerdError(socketPath, error);
  });
}

export function rpcHerdError(socketPath: string, error: unknown): HerdError {
  if (error instanceof HerdError) return error;
  if (error instanceof DaemonUnavailableError) {
    return new HerdError(
      `HERD_ENGINE=v2 needs the daemon at ${socketPath}; start it with \`herdctl up\` (${error.message})`,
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
