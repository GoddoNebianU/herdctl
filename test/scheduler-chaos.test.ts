import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "../packages/store/src/index";
import { tempDir } from "./support/scheduler-fixture";

const WORKER = join(import.meta.dir, "support", "scheduler-worker.ts");
const TERMINAL = ["succeeded", "failed", "canceled", "skipped"];
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

interface Worker {
  pid: number;
  exited: Promise<number>;
  exitCode(): number | null;
  stderr: ReadableStream<Uint8Array> | undefined;
}

function spawnWorker(args: string[]): Worker {
  const child = Bun.spawn([process.execPath, WORKER, ...args], {
    cwd: import.meta.dir,
    stdout: "ignore",
    stderr: "pipe",
  });
  let code: number | null = null;
  const exited = child.exited.then((value) => {
    code = value;
    return value;
  });
  return {
    pid: child.pid,
    exited,
    exitCode: () => code,
    stderr: child.stderr as ReadableStream<Uint8Array>,
  };
}

async function waitReady(stateDir: string, worker: Worker, timeoutMs = 5000): Promise<void> {
  const readyPath = join(stateDir, "ready");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // Real time is the subject of this suite: a worker signals readiness by
    // writing the file, and the parent must not race a fake clock against it.
    if (worker.exitCode() !== null) {
      const stderr = worker.stderr === undefined ? "" : await Bun.readableStreamToText(worker.stderr);
      throw new Error(`worker exited before ready (exit ${worker.exitCode()}): ${stderr}`);
    }
    try {
      readFileSync(readyPath);
      return;
    } catch {
      // not ready yet
    }
    if (Date.now() >= deadline) throw new Error("worker did not become ready");
    await Bun.sleep(3);
  }
}

function assertConsistent(dbPath: string, project: string): { retried: boolean } {
  const store = openStore(dbPath);
  try {
    expect(store.verifyChain().ok).toBe(true);
    const leases = store.listLeases();
    expect(leases).toHaveLength(0);
    const projections = store
      .listProjectionEntries()
      .filter((entry) => entry.projection.project === project);
    expect(projections).toHaveLength(2);
    let retried = false;
    for (const entry of projections) {
      const taskId = entry.projection.taskId;
      expect(TERMINAL).toContain(entry.projection.state);
      expect(entry.projection.state).toBe("succeeded");
      const events = store.readEvents({ taskId });
      const succeededByAttempt = new Map<number, number>();
      let seenTerminal = false;
      for (const event of events) {
        if (["task.succeeded", "task.failed", "task.canceled", "task.skipped"].includes(event.type)) {
          seenTerminal = true;
          if (event.type === "task.succeeded") {
            succeededByAttempt.set(event.attempt, (succeededByAttempt.get(event.attempt) ?? 0) + 1);
          }
          continue;
        }
        if (seenTerminal) {
          expect(event.type).toBe("task.reopened");
          seenTerminal = false;
        }
      }
      for (const [attempt, count] of succeededByAttempt) {
        expect({ attempt, count }).toEqual({ attempt, count: 1 });
      }
      for (const attempt of store.listAttempts(taskId)) {
        expect(["succeeded", "failed"]).toContain(attempt.state);
        if (attempt.attempt > 0) retried = true;
      }
    }
    return { retried };
  } finally {
    store.close();
  }
}

describe("100-kill chaos", () => {
  test(
    "SIGKILL at scheduler and lease boundaries never loses or double-completes a task",
    async () => {
      const base = tempDir("herdctl-chaos-");
      cleanup.push(() => rmSync(base, { recursive: true, force: true }));
      let killed = 0;
      let retriedRuns = 0;
      const iterations = 100;
      for (let index = 0; index < iterations; index += 1) {
        const dir = join(base, `run-${index}`);
        const stateDir = join(dir, "state");
        mkdirSync(stateDir, { recursive: true });
        const socketPath = join(dir, "d.sock");
        const dbPath = join(dir, "events.db");
        const project = "chaos";
        const common = [
          "--mode",
          "chaos",
          "--db",
          dbPath,
          "--state",
          stateDir,
          "--socket",
          socketPath,
          "--project",
          project,
          "--width",
          "2",
          "--delay",
          "60",
          "--stop-after",
          "4",
        ];

        rmSync(join(stateDir, "ready"), { force: true });
        const first = spawnWorker(common);
        await waitReady(stateDir, first);
        await Bun.sleep(Math.floor(Math.random() * 45));
        let wasKilled = false;
        try {
          process.kill(first.pid, "SIGKILL");
          wasKilled = true;
        } catch {
          // It settled before the signal landed; still a valid recovery case.
        }
        await first.exited;
        if (wasKilled) killed += 1;

        rmSync(join(stateDir, "ready"), { force: true });
        const second = spawnWorker(common);
        await waitReady(stateDir, second);
        const watchdog = setTimeout(() => {
          try {
            process.kill(second.pid, "SIGKILL");
          } catch {
            // already gone
          }
        }, 8000);
        watchdog.unref?.();
        const code = await second.exited;
        clearTimeout(watchdog);
        expect(code).toBe(0);
        const result = assertConsistent(dbPath, project);
        if (result.retried) retriedRuns += 1;
      }
      expect(killed).toBeGreaterThanOrEqual(90);
      expect(retriedRuns).toBeGreaterThanOrEqual(80);
      console.log(
        `chaos: ${iterations} kills, ${killed} signalled mid-run, ${retriedRuns} runs recovered at attempt >0`,
      );
    },
    240_000,
  );
});
