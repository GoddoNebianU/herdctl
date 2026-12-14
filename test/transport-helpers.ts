/**
 * Shared fixtures for the managed transport suites.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentStartSpec,
  AttemptFailure,
  AttemptRef,
  SettleEvidence,
  StartEvidence,
  SupervisionSink,
  TransportEvent,
} from "../packages/transport/src/index";
import { isPidAlive } from "../packages/transport/src/index";

export const FIXTURE = join(import.meta.dir, "fixtures", "fake-omp-rpc.ts");

export const REF: AttemptRef = {
  project: "transport",
  taskId: "transport/node",
  attempt: 1,
  leaseEpoch: 1,
};

export interface MemorySink extends SupervisionSink {
  starts: StartEvidence[];
  events: TransportEvent[];
  settles: SettleEvidence[];
  failures: AttemptFailure[];
}

export function memorySink(): MemorySink {
  const starts: StartEvidence[] = [];
  const events: TransportEvent[] = [];
  const settles: SettleEvidence[] = [];
  const failures: AttemptFailure[] = [];
  return {
    starts,
    events,
    settles,
    failures,
    started: (evidence) => starts.push(evidence),
    transport: (event) => events.push(event),
    settled: (evidence) => settles.push(evidence),
    failed: (failure) => failures.push(failure),
  };
}

const dirs: string[] = [];

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-transport-"));
  dirs.push(dir);
  return dir;
}

export function cleanupDirs(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export interface SpecOptions {
  scenario: string;
  budget?: AgentStartSpec["budget"];
  env?: Record<string, string>;
  startTimeoutMs?: number;
  ref?: AttemptRef;
  logsDir?: string;
}

export function fakeSpec(dir: string, options: SpecOptions): AgentStartSpec {
  const sink = memorySink();
  return {
    ref: options.ref ?? REF,
    cwd: dir,
    command: [process.execPath, FIXTURE, options.scenario],
    budget: options.budget,
    env: options.env,
    sink,
    startTimeoutMs: options.startTimeoutMs ?? 5000,
    logsDir: options.logsDir ?? join(dir, "logs"),
  };
}

export async function waitUntilDead(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await Bun.sleep(10);
  }
  return !isPidAlive(pid);
}
