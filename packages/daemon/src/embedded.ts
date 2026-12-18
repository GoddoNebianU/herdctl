/**
 * Foreground host for a single plan: the same request handlers as the daemon,
 * no socket. Used by `herdctl run` and by tests that need handler parity
 * without process or socket lifecycle. It holds the same state-root lock and
 * the same crash reconciliation as the socket daemon.
 */
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { openStore, type EventStore } from "../../store/src/index";
import {
  acquireSupervisorLock,
  type AttemptExecutor,
  type Scheduler,
  type SchedulerConfig,
  type SupervisorLock,
} from "../../scheduler/src/index";
import { DaemonCore } from "./handlers";

export interface EmbeddedHostOptions {
  dbPath: string;
  version?: string;
  pid?: number;
  startedAt?: string;
  now?: () => string;
  /** Skip event-store chain/projection verification (tests only). */
  verifyStore?: boolean;
  executor?: AttemptExecutor;
  schedulerConfig?: Partial<SchedulerConfig>;
  stateDir?: string;
  repoRoot?: string;
  /** Limit scheduling and crash recovery to one embedded run. */
  runProject?: string;
  autoStartScheduler?: boolean;
  worktrees?: boolean;
}

export class EmbeddedHost {
  private closed = false;

  private constructor(
    private readonly core: DaemonCore,
    private readonly store: EventStore,
    private readonly supervisorLock: SupervisorLock,
  ) {}

  static open(options: EmbeddedHostOptions): EmbeddedHost {
    const now = options.now;
    mkdirSync(dirname(options.dbPath), { recursive: true, mode: 0o700 });
    const supervisorLock = acquireSupervisorLock({
      path: `${options.dbPath}.supervisor.lock`,
      host: hostname(),
      bootId: null,
      startedAt: options.startedAt ?? new Date().toISOString(),
      pid: options.pid ?? process.pid,
    });
    let store: EventStore;
    try {
      store = openStore(options.dbPath, {
        verifyChain: options.verifyStore !== false,
        verifyProjection: options.verifyStore !== false,
        ...(now === undefined ? {} : { now }),
      });
    } catch (error) {
      supervisorLock.release();
      throw error;
    }
    try {
      const core = new DaemonCore({
        store,
        dbPath: options.dbPath,
        socketPath: null,
        lockPath: null,
        version: options.version ?? "0.1.0",
        pid: options.pid ?? process.pid,
        startedAt: options.startedAt ?? new Date().toISOString(),
        ...(now === undefined ? {} : { now }),
        ...(options.executor === undefined ? {} : { executor: options.executor }),
        ...(options.schedulerConfig === undefined ? {} : { schedulerConfig: options.schedulerConfig }),
        ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
        runProject: options.runProject,
        // Validate the resume contract under the supervisor lock before touching stale leases.
        reconcileOnOpen: options.runProject === undefined,
        ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
        ...(options.autoStartScheduler === undefined
          ? {}
          : { autoStartScheduler: options.autoStartScheduler }),
        ...(options.worktrees === undefined ? {} : { worktrees: options.worktrees }),
      });
      return new EmbeddedHost(core, store, supervisorLock);
    } catch (error) {
      store.close();
      supervisorLock.release();
      throw error;
    }
  }

  get dbPath(): string {
    return this.store.path;
  }

  get scheduler(): Scheduler {
    return this.core.scheduler;
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.core.call(method, params) as Promise<T>;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.core.stopScheduler();
    } finally {
      this.store.close();
      this.supervisorLock.release();
    }
  }
}
