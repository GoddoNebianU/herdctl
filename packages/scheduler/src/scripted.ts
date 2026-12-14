/**
 * Deterministic executor for scheduler, recovery and smoke tests. It is not a
 * transport: no agent runs. It waits, then returns the kind of result WP-4/WP-6
 * will produce, so the scheduler's state machine is exercised end to end.
 */
import type { AttemptContext, AttemptExecutor, AttemptLaunch, AttemptResult } from "./types";
import { sha256 } from "../../store/src/index";

export interface ScriptedExecutorOptions {
  name?: string;
  /** Time between start and settle. */
  delayMs?: number;
  /** Return a failure instead of settling. */
  fail?: (context: AttemptContext) => { code: string; message: string; retryable: boolean } | null;
  /** Never settle; only kill() completes the attempt. */
  stall?: boolean;
  /** Throwing here simulates a spawn failure. */
  failStart?: (context: AttemptContext) => Error | null;
  now?: () => number;
}

interface Handle {
  context: AttemptContext;
  launch: AttemptLaunch;
  resolve(result: AttemptResult): void;
}

export class ScriptedExecutor implements AttemptExecutor {
  readonly name: string;
  private readonly handles = new Map<string, Handle>();
  private readonly delayMs: number;
  private readonly stall: boolean;
  private readonly now: () => number;
  private readonly fail: ScriptedExecutorOptions["fail"];
  private readonly failStart: ScriptedExecutorOptions["failStart"];

  constructor(options: ScriptedExecutorOptions = {}) {
    this.name = options.name ?? "scripted";
    this.delayMs = options.delayMs ?? 10;
    this.stall = options.stall ?? false;
    this.now = options.now ?? (() => Date.now());
    this.fail = options.fail;
    this.failStart = options.failStart;
  }

  async start(context: AttemptContext): Promise<AttemptLaunch> {
    const startError = this.failStart?.(context) ?? null;
    if (startError !== null) throw startError;
    const deferred = Promise.withResolvers<AttemptResult>();
    const handle: Handle = {
      context,
      launch: { done: deferred.promise },
      resolve: deferred.resolve,
    };
    this.handles.set(context.taskId, handle);
    if (!this.stall) {
      const timer = setTimeout(() => this.finish(context), this.delayMs);
      timer.unref?.();
    }
    context.signal.addEventListener(
      "abort",
      () => {
        handle.resolve({ kind: "failed", code: "aborted", message: "attempt aborted", retryable: true });
      },
      { once: true },
    );
    return handle.launch;
  }

  kill(lease: { taskId: string }): void {
    const handle = this.handles.get(lease.taskId);
    if (handle === undefined) return;
    this.handles.delete(lease.taskId);
    handle.resolve({ kind: "failed", code: "killed", message: "attempt killed", retryable: true });
  }

  /** Live handles, for assertions in tests. */
  active(): string[] {
    return [...this.handles.keys()];
  }

  private finish(context: AttemptContext): void {
    const handle = this.handles.get(context.taskId);
    if (handle === undefined) return;
    this.handles.delete(context.taskId);
    const failure = this.fail?.(context) ?? null;
    if (failure !== null) {
      handle.resolve({ kind: "failed", ...failure });
      return;
    }
    handle.resolve({
      kind: "settled",
      summary: `scripted attempt ${context.attempt} settled at ${new Date(this.now()).toISOString()}`,
      verification: {
        gate: context.node.gate,
        checks: context.node.checks.map((check) => ({
          name: check.name,
          command: check.run,
          exitCode: 0,
          evidenceHash: sha256(`${context.taskId}:${context.attempt}:${check.run}`),
        })),
        artifacts: context.node.artifacts.map((path) => ({
          path,
          sha256: sha256(`${context.taskId}:${context.attempt}:${path}`),
          verified: true,
        })),
        scopeClean: true,
        changedPaths: [],
      },
    });
  }
}
