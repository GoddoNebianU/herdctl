/**
 * In-memory registry of live managed agents, owned by the daemon host. It is
 * the shutdown path: SIGTERM, `daemon.shutdown` and test teardown stop every
 * process group instead of leaving omp children behind (RFC §4.3, §7).
 */
import type { AttemptRef } from "./types";

export interface RegisteredAgentInfo {
  pid: number;
  pgid: number;
  pidStart: number | null;
  ref: AttemptRef;
}

export interface RegisteredAgent extends RegisteredAgentInfo {
  stop(reason: string): Promise<void>;
}

export interface StopAllResult {
  stopped: number;
  errors: string[];
}

export class AgentRegistry {
  private readonly entries = new Map<number, RegisteredAgent>();

  register(entry: RegisteredAgent): () => void {
    this.entries.set(entry.pid, entry);
    return () => {
      this.entries.delete(entry.pid);
    };
  }

  unregister(pid: number): void {
    this.entries.delete(pid);
  }

  list(): RegisteredAgentInfo[] {
    return [...this.entries.values()].map((entry) => ({
      pid: entry.pid,
      pgid: entry.pgid,
      pidStart: entry.pidStart,
      ref: entry.ref,
    }));
  }

  get size(): number {
    return this.entries.size;
  }

  async stopAll(reason = "daemon_shutdown"): Promise<StopAllResult> {
    const entries = [...this.entries.values()];
    const errors: string[] = [];
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await entry.stop(reason);
        } catch (error) {
          errors.push(`${entry.pid}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          this.entries.delete(entry.pid);
        }
      }),
    );
    return { stopped: entries.length - errors.length, errors };
  }
}
