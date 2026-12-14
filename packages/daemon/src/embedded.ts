/**
 * Foreground host for a single plan: the same request handlers as the daemon,
 * no socket and no background scheduling. Used by `herdctl run` and by tests
 * that need handler parity without process or socket lifecycle.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SandboxAssessment } from "../../core/src/index";
import { openStore, type EventStore } from "../../store/src/index";
import { DaemonCore } from "./handlers";

export interface EmbeddedHostOptions {
  dbPath: string;
  version?: string;
  pid?: number;
  startedAt?: string;
  now?: () => string;
  /** Skip event-store chain/projection verification (tests only). */
  verifyStore?: boolean;
  /** Probe result; omitted means probe the host when the core starts. */
  sandbox?: SandboxAssessment;
}

export class EmbeddedHost {
  private closed = false;

  private constructor(
    private readonly core: DaemonCore,
    private readonly store: EventStore,
  ) {}

  static open(options: EmbeddedHostOptions): EmbeddedHost {
    const now = options.now;
    mkdirSync(dirname(options.dbPath), { recursive: true, mode: 0o700 });
    const store = openStore(options.dbPath, {
      verifyChain: options.verifyStore !== false,
      verifyProjection: options.verifyStore !== false,
      ...(now === undefined ? {} : { now }),
    });
    const core = new DaemonCore({
      store,
      dbPath: options.dbPath,
      socketPath: null,
      lockPath: null,
      version: options.version ?? "0.1.0",
      pid: options.pid ?? process.pid,
      startedAt: options.startedAt ?? new Date().toISOString(),
      ...(now === undefined ? {} : { now }),
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    });
    return new EmbeddedHost(core, store);
  }

  get dbPath(): string {
    return this.store.path;
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.core.call(method, params) as Promise<T>;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.store.close();
  }
}
