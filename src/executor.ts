/**
 * Managed-attempt executor for the v2 scheduler (WP-11 cutover).
 *
 * WP-4's `OmpRpcTransport` supervises the child; WP-6's `runVerification` runs
 * the node checks, seals evidence and applies the gate. This adapter is the
 * only thing that connects them: it never records task events itself (the
 * scheduler owns the event log and the lease fence) and it never invents a
 * success. A failed start, a non-settling agent, an empty auto gate or a red
 * check all become failures.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  compileCapabilityManifest,
  type CapabilityManifest,
  type PlanNode,
} from "../packages/core/src/index";
import type {
  AttemptContext,
  AttemptExecutor,
  AttemptLaunch,
  AttemptResult,
} from "../packages/scheduler/src/index";
import type { LeaseRecord } from "../packages/store/src/index";
import {
  NOOP_SINK,
  OmpRpcTransport,
  type AgentStartSpec,
  type AgentTransport,
  type BudgetLimits,
  type ManagedAgent,
} from "../packages/transport/src/index";
import {
  ArtifactStore,
  runVerification,
  toManifestInput,
  type Reviewer,
  type VerificationIdentity,
} from "../packages/verify/src/index";

export interface OmpExecutorOptions {
  /** Root for evidence, artifacts and briefs; normally the state root. */
  stateDir: string;
  /** Repository root used to resolve capability roots and worktrees. */
  repoRoot?: string;
  transport?: AgentTransport;
  /** omp binary for the default RPC transport. */
  ompBin?: string;
  model?: string;
  /**
   * Pass `--auto-approve` to omp. Defaults to false: an unhandled permission
   * request fails the attempt instead of hanging or self-granting.
   */
  autoApprove?: boolean;
  /** Hard per-attempt wall cap when the node declares none. */
  defaultWallMs?: number;
  checkTimeoutMs?: number;
  /** A reviewer-gate verifier. Absent means a reviewer gate fails closed. */
  verifier?: VerificationIdentity;
  reviewer?: Reviewer;
  /** Skip verification entirely (tests only; leaves the task verifying). */
  verify?: boolean;
  /** Prompt override for adapters and tests. */
  promptFor?: (context: AttemptContext, briefPath: string) => string;
  now?: () => string;
}

function budgetFor(node: PlanNode, defaultWallMs: number | undefined): BudgetLimits {
  const budget: BudgetLimits = {};
  const wallMs =
    node.budget.maxMinutes === undefined
      ? defaultWallMs
      : Math.max(1, Math.round(node.budget.maxMinutes * 60_000));
  if (wallMs !== undefined) budget.maxWallMs = wallMs;
  if (node.budget.maxTokens !== undefined) budget.maxTokens = node.budget.maxTokens;
  if (node.budget.maxTurns !== undefined) budget.maxTurns = node.budget.maxTurns;
  return budget;
}

function briefText(
  context: AttemptContext,
  worktree: string,
  evidenceDir: string,
  artifactsRoot: string,
): string {
  const { node } = context;
  const lines = [
    `# Node ${node.id}: ${node.title}`,
    "",
    `Plan: ${context.project}`,
    `Task: ${context.taskId}`,
    `Attempt: ${context.attempt}`,
    `Role: ${node.role}`,
    `Gate: ${node.gate}`,
    `Worktree: ${worktree}`,
    "",
    "## Write only",
    ...(node.writeScope.length > 0
      ? node.writeScope.map((scope) => `- ${scope}`)
      : ["- (read-only node; do not edit files)"]),
    "",
    "## Read scope",
    ...(node.readScope.length > 0
      ? node.readScope.map((scope) => `- ${scope}`)
      : ["- (unrestricted)"]),
    "",
    "## Required artifacts",
    ...(node.artifacts.length > 0
      ? node.artifacts.map((artifact) => `- ${artifact}`)
      : ["- (none declared)"]),
    "",
    "## Checks that decide completion",
    ...(node.checks.length > 0
      ? node.checks.map((check) =>
          check.name === null ? `- ${check.run}` : `- ${check.name}: ${check.run}`,
        )
      : ["- (none declared; only an explicit approval can complete this node)"]),
    "",
    "## Stop conditions",
    "- Stop when the node deliverable is complete and the checks above pass.",
    "- The supervisor, not the model, records done after it runs the checks.",
    "- Do not edit the plan file or state files.",
    `- Evidence directory: ${evidenceDir}`,
    `- Artifact store: ${artifactsRoot}`,
    "",
  ];
  return `${lines.join("\n")}\n`;
}

function defaultPrompt(_context: AttemptContext, briefPath: string): string {
  return (
    `Read ${briefPath} and execute this node end to end. ` +
    "Work autonomously: do not ask questions, make reasonable decisions, and do not stop " +
    "until the deliverable is complete. Do not claim completion; the supervisor runs the checks."
  );
}

interface LiveHandle {
  agent: ManagedAgent;
}

export class OmpAttemptExecutor implements AttemptExecutor {
  readonly name = "omp-rpc";
  private readonly live = new Map<string, LiveHandle>();
  private readonly transport: AgentTransport;
  private readonly now: () => string;

  constructor(private readonly options: OmpExecutorOptions) {
    this.transport =
      options.transport ??
      new OmpRpcTransport(options.ompBin === undefined ? {} : { ompBin: options.ompBin });
    this.now = options.now ?? (() => new Date().toISOString());
  }

  active(): string[] {
    return [...this.live.keys()];
  }

  async start(context: AttemptContext): Promise<AttemptLaunch> {
    const evidenceDir = this.evidenceDir(context);
    const artifactsRoot = join(this.options.stateDir, "artifacts");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    const briefPath = join(evidenceDir, "BRIEF.md");
    writeFileSync(briefPath, briefText(context, context.worktree.path, evidenceDir, artifactsRoot));

    const capabilities = this.capabilitiesFor(context);
    const spec: AgentStartSpec = {
      ref: {
        project: context.project,
        taskId: context.taskId,
        attempt: context.attempt,
        leaseEpoch: context.leaseEpoch,
      },
      cwd: context.worktree.path,
      budget: budgetFor(context.node, this.options.defaultWallMs),
      policy: {
        autoApprove: this.options.autoApprove === true,
        ...(this.options.model === undefined ? {} : { model: this.options.model }),
      },
      ...(capabilities === null ? {} : { capabilities }),
      sink: NOOP_SINK,
    };
    const agent = await this.transport.start(spec);
    this.live.set(context.taskId, { agent });
    const prompt = (this.options.promptFor ?? defaultPrompt)(context, briefPath);
    const done = this.runAttempt(context, agent, prompt, evidenceDir).finally(() => {
      this.live.delete(context.taskId);
    });
    return { pid: agent.pid, pgid: agent.pgid, done };
  }

  kill(lease: LeaseRecord): void {
    const handle = this.live.get(lease.taskId);
    if (handle === undefined) return;
    void handle.agent.stop("executor killed the attempt").catch(() => {
      // Completion still reports the terminal outcome through settle().
    });
  }

  private capabilitiesFor(context: AttemptContext): CapabilityManifest | null {
    try {
      return compileCapabilityManifest({
        subject: context.node.role,
        taskId: context.taskId,
        attempt: context.attempt,
        baseDir: this.options.repoRoot ?? context.worktree.path,
        worktree: context.worktree.path,
        readScope: context.node.readScope,
        writeScope: context.node.writeScope,
      });
    } catch {
      return null;
    }
  }

  private evidenceDir(context: AttemptContext): string {
    const segment = (value: string): string => value.replace(/[^A-Za-z0-9._-]+/g, "_");
    return join(
      this.options.stateDir,
      "evidence",
      segment(context.project),
      segment(context.nodeId),
      String(context.attempt),
    );
  }

  private async runAttempt(
    context: AttemptContext,
    agent: ManagedAgent,
    prompt: string,
    evidenceDir: string,
  ): Promise<AttemptResult> {
    try {
      await agent.prompt(prompt);
    } catch (error) {
      // The transport still resolves settle() with the terminal outcome.
      void error;
    }
    const outcome = await agent.settle();
    if (outcome.status !== "verifying") {
      const failure = outcome.failure;
      return {
        kind: "failed",
        code: failure?.code ?? outcome.status,
        message: failure?.message ?? outcome.reason ?? `agent ${outcome.status}`,
        retryable: failure?.retryable ?? false,
      };
    }
    if (this.options.verify === false) {
      return { kind: "settled", summary: outcome.reason || "agent settled" };
    }
    if (context.node.gate === "reviewer" && this.options.verifier === undefined) {
      return {
        kind: "failed",
        code: "verifier_required",
        message:
          "reviewer gate needs an independent verifier; set HERD_VERIFIER=kind:id or use --gate auto",
        retryable: false,
      };
    }
    const artifactsRoot = join(this.options.stateDir, "artifacts");
    try {
      const run = await runVerification({
        project: context.project,
        taskId: context.taskId,
        attempt: context.attempt,
        leaseEpoch: context.leaseEpoch,
        worktree: context.worktree.path,
        writeScope: context.node.writeScope,
        gate: context.node.gate,
        checks: context.node.checks.map((check) => ({
          name: check.name,
          command: check.run,
        })),
        artifacts: context.node.artifacts,
        evidenceDir,
        artifactStore: new ArtifactStore(artifactsRoot),
        producer: { kind: "agent", id: `agent:${context.taskId}` },
        ...(this.options.verifier === undefined ? {} : { verifier: this.options.verifier }),
        ...(this.options.reviewer === undefined ? {} : { reviewer: this.options.reviewer }),
        ...(this.options.checkTimeoutMs === undefined
          ? {}
          : { checkTimeoutMs: this.options.checkTimeoutMs }),
        now: this.now,
      });
      if (run.status === "failed" && run.failure !== null) {
        return {
          kind: "failed",
          code: run.failure.code,
          message: run.failure.message,
          retryable: run.failure.retryable,
        };
      }
      return {
        kind: "settled",
        summary: `${outcome.reason || "agent settled"}; verification ${run.status}`,
        verification: toManifestInput(run),
      };
    } catch (error) {
      return {
        kind: "failed",
        code: "verification_error",
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      };
    }
  }
}
