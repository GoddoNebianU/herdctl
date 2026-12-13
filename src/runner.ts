import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { collectAgents } from "./agents";
import { runCommand } from "./exec";
import { acquireLock, lockPathFor, releaseLock, type LockHandle } from "./locks";
import {
  evaluatePlan,
  stateRoot,
  type Plan,
  type PlanCheck,
  type PlanNode,
  type PlanStatus,
} from "./plan";
import { removeSessionMarker } from "./session";
import { spawnAgent } from "./spawn";
import {
  applyState,
  evidenceDirFor,
  newState,
  nodeStateOf,
  planHash,
  readState,
  runsRoot,
  statePathFor,
  writeState,
  type CheckSummary,
  type NodeState,
  type RunState,
} from "./state";
import { hasSession, tmux } from "./tmux";
import { waitForAgents } from "./wait";

export interface WorktreeOutcome {
  path: string;
  branch: string | null;
  created: boolean;
  reused: boolean;
  error?: string;
}

export interface CheckOutcome {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface RunnerDeps {
  now: () => number;
  ensureWorktree: (plan: Plan, node: PlanNode, cwd: string, base: string) => Promise<WorktreeOutcome>;
  spawn: (
    node: PlanNode,
    context: { session: string; dir: string; briefPath: string },
  ) => Promise<{ session: string; target: string }>;
  sessionExists: (session: string) => boolean;
  killSession: (session: string) => void;
  waitIdle: (session: string, target: string, timeoutMs: number) => Promise<"idle" | "timeout">;
  runCheck: (check: PlanCheck, cwd: string) => Promise<CheckOutcome>;
  exists: (path: string) => boolean;
}

export interface RunOptions {
  planFile: string;
  root?: string;
  cwd?: string;
  base?: string;
  maxParallel?: number;
  stopAfter?: number;
  resetState?: boolean;
  dryRun?: boolean;
  lockTtlMs?: number;
  deps?: Partial<RunnerDeps>;
  onEvent?: (line: string) => void;
}

export interface RunAction {
  node: string;
  role: string;
  worktree: string;
  worktreePath: string;
  session: string;
  brief: string;
  checks: number;
  artifacts: string[];
}

export interface RunSummary {
  dryRun: boolean;
  project: string;
  planFile: string;
  statePath: string;
  actions: RunAction[];
  completed: Array<{ id: string; status: PlanStatus; attempts: number }>;
  failed: string[];
  blocked: string[];
  lockConflicts: string[];
  error: string | null;
  exitCode: number;
}

export interface VerifyOptions {
  planFile: string;
  root?: string;
  cwd?: string;
  markDone?: boolean;
  deps?: Partial<RunnerDeps>;
}

export interface VerifySummary {
  node: string;
  ok: boolean;
  checks: CheckSummary[];
  missingArtifacts: string[];
  evidenceDir: string;
  statePath: string;
  status: PlanStatus;
  markedDone: boolean;
  error: string | null;
  exitCode: number;
}

export function sessionNameFor(plan: Plan, nodeId: string): string {
  const project = plan.project
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);
  const name = `hctl-${project || "plan"}-${nodeId}`.replace(/[^A-Za-z0-9._-]+/g, "-");
  return name.slice(0, 48);
}

export function defaultBranch(plan: Plan, node: PlanNode): string {
  if (node.branch) return node.branch;
  const project = plan.project
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return `herd/${project || "plan"}/${node.id}`;
}

export function resolveWorktreePath(cwd: string, worktree: string): string {
  if (worktree === "." || worktree === "./") return resolve(cwd);
  return isAbsolute(worktree) ? worktree : resolve(cwd, worktree);
}

function defaultEnsureWorktree(
  plan: Plan,
  node: PlanNode,
  cwd: string,
  base: string,
): Promise<WorktreeOutcome> {
  const path = resolveWorktreePath(cwd, node.worktree);
  const branch = defaultBranch(plan, node);
  if (path === resolve(cwd) || node.worktree === ".") {
    return Promise.resolve({ path, branch, created: false, reused: true });
  }
  if (existsSync(path)) {
    if (!statSync(path).isDirectory()) {
      return Promise.resolve({
        path,
        branch,
        created: false,
        reused: false,
        error: `worktree path exists and is not a directory: ${path}`,
      });
    }
    return Promise.resolve({ path, branch, created: false, reused: true });
  }

  mkdirSync(dirname(path), { recursive: true });
  const repo = runCommand(["git", "rev-parse", "--show-toplevel"], cwd);
  if (repo.code !== 0) {
    return Promise.resolve({
      path,
      branch,
      created: false,
      reused: false,
      error: `cannot create worktree: ${cwd} is not a git repository (${repo.stderr.trim() || `exit ${repo.code}`})`,
    });
  }
  const root = repo.stdout.trim() || cwd;
  const first = runCommand(["git", "worktree", "add", "-b", branch, path, base], root);
  if (first.code === 0) return Promise.resolve({ path, branch, created: true, reused: false });

  const second = runCommand(["git", "worktree", "add", path, branch], root);
  if (second.code === 0) return Promise.resolve({ path, branch, created: true, reused: false });
  const detail = (first.stderr.trim() || first.stdout.trim() || `exit ${first.code}`).split("\n")[0];
  return Promise.resolve({
    path,
    branch,
    created: false,
    reused: false,
    error: `git worktree add failed: ${detail}`,
  });
}

function defaultSpawn(
  node: PlanNode,
  context: { session: string; dir: string; briefPath: string },
): Promise<{ session: string; target: string }> {
  const result = spawnAgent({
    name: context.session,
    dir: context.dir,
    brief: context.briefPath,
    autoApprove: true,
    ephemeral: true,
  });
  return Promise.resolve({ session: context.session, target: result.target });
}

function defaultWaitIdle(
  session: string,
  target: string,
  timeoutMs: number,
): Promise<"idle" | "timeout"> {
  return (async () => {
    if (timeoutMs <= 0) return "timeout" as const;
    let agent;
    try {
      agent = collectAgents({ query: [session] })[0] ?? collectAgents({ query: [target] })[0];
    } catch {
      return "timeout" as const;
    }
    if (!agent) return "timeout" as const;
    try {
      await waitForAgents([agent], {
        mode: "idle",
        timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
        intervalSeconds: 1,
        settle: 1,
      });
      return "idle" as const;
    } catch {
      return "timeout" as const;
    }
  })();
}

function defaultRunCheck(check: PlanCheck, cwd: string): Promise<CheckOutcome> {
  const started = Date.now();
  const result = Bun.spawnSync(["sh", "-c", check.run], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.resolve({
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    durationMs: Date.now() - started,
  });
}

function resolveDeps(overrides: Partial<RunnerDeps> | undefined): RunnerDeps {
  return {
    now: overrides?.now ?? (() => Date.now()),
    ensureWorktree: overrides?.ensureWorktree ?? defaultEnsureWorktree,
    spawn: overrides?.spawn ?? defaultSpawn,
    sessionExists: overrides?.sessionExists ?? hasSession,
    killSession:
      overrides?.killSession ??
      ((session: string) => {
        tmux(["kill-session", "-t", session]);
        removeSessionMarker(session);
      }),
    waitIdle: overrides?.waitIdle ?? defaultWaitIdle,
    runCheck: overrides?.runCheck ?? defaultRunCheck,
    exists: overrides?.exists ?? ((path: string) => existsSync(path)),
  };
}

function iso(now: number): string {
  return new Date(now).toISOString();
}

function checkLabel(check: PlanCheck, index: number): string {
  if (check.name) return check.name;
  const slug = check.run.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return slug || `check-${index + 1}`;
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60) || "check";
}

function writeEvidence(evidenceDir: string, name: string, text: string): string {
  const path = join(evidenceDir, name);
  writeFileSync(path, text);
  return path;
}

function briefText(
  plan: Plan,
  node: PlanNode,
  worktreePath: string,
  evidenceDir: string,
  session: string,
): string {
  const lines = [
    `# Node ${node.id}: ${node.title}`,
    "",
    `Plan: ${plan.project}`,
    `Role: ${node.role}`,
    `Gate: ${node.gate}`,
    `Worktree: ${worktreePath}`,
    `Session: ${session}`,
    "",
    "## Write only",
    ...(node.writeScope.length > 0 ? node.writeScope.map((scope) => `- ${scope}`) : ["- (read-only node; do not edit files)"]),
    "",
    "## Read scope",
    ...(node.readScope.length > 0 ? node.readScope.map((scope) => `- ${scope}`) : ["- (unrestricted)"]),
    "",
    "## Required artifacts",
    ...(node.artifacts.length > 0 ? node.artifacts.map((artifact) => `- ${artifact}`) : ["- (none declared)"]),
    "",
    "## Checks that decide completion",
    ...(node.checks.length > 0
      ? node.checks.map((check) => (check.name ? `- ${check.name}: ${check.run}` : `- ${check.run}`))
      : ["- (none declared; only a human task mark can complete this node)"]),
    "",
    "## Stop conditions",
    `- Stop when the node deliverable is complete and the checks above pass.`,
    `- The dispatcher, not the model, records done after it runs the checks.`,
    `- Do not edit the plan file or state files.`,
    `- Evidence directory: ${evidenceDir}`,
    "",
  ];
  return `${lines.join("\n")}\n`;
}

function artifactPath(worktreePath: string, artifact: string): string {
  return isAbsolute(artifact) ? artifact : join(worktreePath, artifact);
}

async function executeChecks(
  node: PlanNode,
  worktreePath: string,
  evidenceDir: string,
  deps: RunnerDeps,
  deadline: number,
): Promise<{ checks: CheckSummary[]; timedOut: boolean }> {
  mkdirSync(evidenceDir, { recursive: true });
  const checks: CheckSummary[] = [];
  for (const [index, check] of node.checks.entries()) {
    if (deps.now() > deadline) return { checks, timedOut: true };
    const label = checkLabel(check, index);
    const startedAt = iso(deps.now());
    const outcome = await deps.runCheck(check, worktreePath);
    const stdoutPath = writeEvidence(
      evidenceDir,
      `${String(index + 1).padStart(2, "0")}-${safeName(label)}.stdout.log`,
      outcome.stdout,
    );
    const stderrPath = writeEvidence(
      evidenceDir,
      `${String(index + 1).padStart(2, "0")}-${safeName(label)}.stderr.log`,
      outcome.stderr,
    );
    checks.push({
      name: check.name,
      run: check.run,
      exitCode: outcome.code,
      startedAt,
      durationMs: outcome.durationMs,
      log: join(evidenceDir, `${String(index + 1).padStart(2, "0")}-${safeName(label)}`),
    });
    if (outcome.code !== 0) {
      writeFileSync(join(evidenceDir, "checks.json"), `${JSON.stringify(checks, null, 2)}\n`);
      writeEvidence(
        evidenceDir,
        "failure.md",
        [
          `# Node ${node.id} failed`,
          "",
          `Check: ${label}`,
          `Command: ${check.run}`,
          `Exit: ${outcome.code}`,
          `stdout: ${stdoutPath}`,
          `stderr: ${stderrPath}`,
          "",
          "## stderr",
          "```",
          outcome.stderr.trim() || "(empty)",
          "```",
          "",
        ].join("\n"),
      );
      return { checks, timedOut: false };
    }
  }
  writeFileSync(join(evidenceDir, "checks.json"), `${JSON.stringify(checks, null, 2)}\n`);
  return { checks, timedOut: deps.now() > deadline };
}

function missingArtifacts(node: PlanNode, worktreePath: string, deps: RunnerDeps): string[] {
  return node.artifacts.filter((artifact) => !deps.exists(artifactPath(worktreePath, artifact)));
}

function retryStatus(node: PlanNode, attempts: number, message: string): PlanStatus {
  if (node.onFail === "retry" && attempts < (node.budget.stopAfter ?? 1)) return "pending";
  if (node.onFail === "skip") return "skipped";
  return node.status === "blocked" ? "blocked" : "failed";
}

interface BatchItem {
  node: PlanNode;
  lock: LockHandle;
}

export function dryRunActions(
  plan: Plan,
  ready: PlanNode[],
  options: RunOptions,
  root: string,
): RunAction[] {
  const cwd = options.cwd ?? process.cwd();
  return ready
    .map((node) => {
      const worktreePath = resolveWorktreePath(cwd, node.worktree);
      const attempt = 1;
      const evidenceDir = evidenceDirFor(root, plan, node.id, attempt);
      return {
        node: node.id,
        role: node.role,
        worktree: node.worktree,
        worktreePath,
        session: sessionNameFor(plan, node.id),
        brief: join(evidenceDir, "BRIEF.md"),
        checks: node.checks.length,
        artifacts: [...node.artifacts],
      };
    });
}

export async function runPlan(plan: Plan, options: RunOptions): Promise<RunSummary> {
  const root = options.root ?? stateRoot();
  const cwd = options.cwd ?? process.cwd();
  const deps = resolveDeps(options.deps);
  const statePath = statePathFor(root, plan);
  const hash = planHash(plan);
  const summary: RunSummary = {
    dryRun: Boolean(options.dryRun),
    project: plan.project,
    planFile: options.planFile,
    statePath,
    actions: [],
    completed: [],
    failed: [],
    blocked: [],
    lockConflicts: [],
    error: null,
    exitCode: 0,
  };

  const read = readState(statePath);
  let state: RunState;
  if (read.error && !options.resetState) {
    summary.error = read.error;
    summary.exitCode = 1;
    return summary;
  }
  if (read.state && read.state.planHash !== hash && !options.resetState) {
    summary.error =
      `plan changed since state was written (${statePath}); ` +
      `plan hash ${hash.slice(0, 12)} != state hash ${read.state.planHash.slice(0, 12)}. ` +
      `Pass --reset-state to discard node status and attempts.`;
    summary.exitCode = 1;
    return summary;
  }
  state = read.state && read.state.planHash === hash ? read.state : newState(plan, options.planFile, iso(deps.now()));

  if (options.dryRun) {
    const evaluation = evaluatePlan(applyState(plan, state));
    summary.actions = dryRunActions(plan, evaluation.ready, options, root);
    return summary;
  }

  writeState(statePath, state);

  const maxParallel = Math.max(1, options.maxParallel ?? 1);
  const stopAfter = options.stopAfter && options.stopAfter > 0 ? options.stopAfter : Number.POSITIVE_INFINITY;
  let finished = 0;

  for (;;) {
    const evaluation = evaluatePlan(applyState(plan, state));
    if (evaluation.ready.length === 0) break;

    const batch: BatchItem[] = [];
    const batchWorktrees = new Set<string>();
    for (const node of evaluation.ready) {
      if (batch.length >= maxParallel) break;
      if (batchWorktrees.has(node.worktree)) continue;
      const handle = acquireLock(root, node.worktree, node.id, {
        ttlMs: options.lockTtlMs,
        now: deps.now(),
      });
      if (!handle) {
        summary.lockConflicts.push(`${node.id} (${node.worktree})`);
        continue;
      }
      batch.push({ node, lock: handle });
      batchWorktrees.add(node.worktree);
    }

    if (batch.length === 0) {
      if (summary.lockConflicts.length > 0) summary.exitCode = 3;
      break;
    }

    const results = await Promise.all(
      batch.map((item) => runNode(plan, item.node, state, statePath, root, cwd, options, deps, item.lock)),
    );
    for (const result of results.sort((left, right) => left.id.localeCompare(right.id))) {
      finished += 1;
      summary.completed.push({ id: result.id, status: result.status, attempts: result.attempts });
      if (result.status === "failed") summary.failed.push(result.id);
      if (result.status === "blocked") summary.blocked.push(result.id);
    }
    if (finished >= stopAfter) break;
  }

  summary.exitCode =
    summary.failed.length > 0 ? 2 : summary.blocked.length > 0 || summary.lockConflicts.length > 0 ? 3 : 0;
  return summary;
}

interface NodeResult {
  id: string;
  status: PlanStatus;
  attempts: number;
}

function closeSession(deps: RunnerDeps, session: string): void {
  try {
    deps.killSession(session);
  } catch {
    // session may already be gone (ephemeral workers exit on their own)
  }
}

async function runNode(
  plan: Plan,
  node: PlanNode,
  state: RunState,
  statePath: string,
  root: string,
  cwd: string,
  options: RunOptions,
  deps: RunnerDeps,
  lock: LockHandle,
): Promise<NodeResult> {
  const stored = (state.nodes[node.id] ??= nodeStateOf(state, node));
  stored.status = "running";
  stored.attempts += 1;
  stored.startedAt = iso(deps.now());
  stored.endedAt = null;
  stored.lastError = null;
  writeState(statePath, state);
  const attempt = stored.attempts;
  const evidenceDir = evidenceDirFor(root, plan, node.id, attempt);
  stored.evidenceDir = evidenceDir;
  mkdirSync(evidenceDir, { recursive: true });
  const session = sessionNameFor(plan, node.id);

  const fail = (message: string, extra?: { kill?: boolean }): NodeResult => {
    stored.lastError = message;
    stored.endedAt = iso(deps.now());
    const status = retryStatus(node, stored.attempts, message);
    stored.status = status;
    writeEvidence(evidenceDir, "failure.md", `# Node ${node.id} failed\n\n${message}\n`);
    if (extra?.kill) {
      try {
        deps.killSession(session);
      } catch {
        // session may already be gone
      }
    }
    writeState(statePath, state);
    if (status === "failed" || status === "skipped") {
      releaseLock(lock);
      return { id: node.id, status, attempts: stored.attempts };
    }
    releaseLock(lock);
    return { id: node.id, status, attempts: stored.attempts };
  };

  try {
    const worktree = await deps.ensureWorktree(plan, node, cwd, options.base ?? "HEAD");
    stored.worktree = worktree.path;
    stored.branch = worktree.branch;
    writeState(statePath, state);
    if (worktree.error) return fail(worktree.error);

    const briefPath = join(evidenceDir, "BRIEF.md");
    writeFileSync(briefPath, briefText(plan, node, worktree.path, evidenceDir, session));

    if (deps.sessionExists(session)) {
      if (stored.session === session) {
        deps.killSession(session);
      } else {
        return fail(`tmux session "${session}" already exists but was not spawned by this node`);
      }
    }
    const spawned = await deps.spawn(node, { session, dir: worktree.path, briefPath });
    stored.session = spawned.session;
    writeState(statePath, state);

    const maxMinutes = node.budget.maxMinutes;
    const deadline =
      maxMinutes === undefined
        ? Number.POSITIVE_INFINITY
        : deps.now() + Math.max(1, maxMinutes) * 60_000;
    const remaining = deadline === Number.POSITIVE_INFINITY ? 0 : deadline - deps.now();
    const waited = await deps.waitIdle(
      spawned.session,
      spawned.target,
      remaining > 0 ? remaining : 0,
    );
    if (waited === "timeout") {
      return fail(
        maxMinutes === undefined
          ? "waiting for the agent to go idle failed"
          : `node exceeded max_minutes=${maxMinutes}`,
        { kill: true },
      );
    }

    const { checks, timedOut } = await executeChecks(node, worktree.path, evidenceDir, deps, deadline);
    stored.checks = checks;
    writeState(statePath, state);
    if (timedOut) return fail(`node exceeded max_minutes=${maxMinutes ?? "?"}`);

    const failedCheck = checks.find((check) => check.exitCode !== 0);
    if (failedCheck) {
      return fail(`check "${failedCheck.name ?? failedCheck.run}" exited ${failedCheck.exitCode}`);
    }

    const missing = missingArtifacts(node, worktree.path, deps);
    if (missing.length > 0) return fail(`missing artifacts: ${missing.join(", ")}`);

    if (node.checks.length === 0 && node.artifacts.length === 0) {
      return fail(
        "no checks or artifacts: completion is not verifiable; use `herdctl task mark` after review",
      );
    }
    if (node.gate !== "auto") {
      const status: PlanStatus = "blocked";
      stored.status = status;
      stored.lastError = `gate ${node.gate} requires an independent verifier or human; use task mark`;
      stored.endedAt = iso(deps.now());
      writeState(statePath, state);
      closeSession(deps, session);
      releaseLock(lock);
      return { id: node.id, status, attempts: stored.attempts };
    }

    stored.status = "done";
    stored.endedAt = iso(deps.now());
    stored.lastError = null;
    writeState(statePath, state);
    closeSession(deps, session);
    releaseLock(lock);
    return { id: node.id, status: "done", attempts: stored.attempts };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(message, { kill: true });
  }
}

export async function verifyNode(
  plan: Plan,
  nodeId: string,
  options: VerifyOptions,
): Promise<VerifySummary> {
  const root = options.root ?? stateRoot();
  const cwd = options.cwd ?? process.cwd();
  const deps = resolveDeps(options.deps);
  const statePath = statePathFor(root, plan);
  const node = plan.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) throw new Error(`unknown node "${nodeId}"`);
  const base: VerifySummary = {
    node: nodeId,
    ok: false,
    checks: [],
    missingArtifacts: [],
    evidenceDir: "",
    statePath,
    status: node.status,
    markedDone: false,
    error: null,
    exitCode: 2,
  };

  const read = readState(statePath);
  if (read.error) return { ...base, error: read.error, exitCode: 1 };
  if (read.state && read.state.planHash !== planHash(plan)) {
    return {
      ...base,
      error: `plan changed since state was written (${statePath}); pass --reset-state on task run`,
      exitCode: 1,
    };
  }
  const state = read.state ?? newState(plan, options.planFile, iso(deps.now()));
  const stored = (state.nodes[node.id] ??= nodeStateOf(state, node));
  const worktreePath = resolveWorktreePath(cwd, node.worktree);
  if (!deps.exists(worktreePath) || !statSync(worktreePath).isDirectory()) {
    return {
      ...base,
      status: stored.status,
      error: `worktree does not exist: ${worktreePath}`,
      exitCode: 3,
    };
  }

  const attempt = Math.max(1, stored.attempts);
  const evidenceDir = join(evidenceDirFor(root, plan, node.id, attempt), "verify");
  const { checks } = await executeChecks(node, worktreePath, evidenceDir, deps, Number.POSITIVE_INFINITY);
  const missing = missingArtifacts(node, worktreePath, deps);
  const failedCheck = checks.find((check) => check.exitCode !== 0);
  const ok = node.checks.length > 0 && !failedCheck && missing.length === 0;
  stored.checks = checks;
  stored.evidenceDir = evidenceDir;
  stored.lastError = ok
    ? null
    : failedCheck
      ? `check "${failedCheck.name ?? failedCheck.run}" exited ${failedCheck.exitCode}`
      : node.checks.length === 0
        ? "no checks declared; completion is not verifiable"
        : `missing artifacts: ${missing.join(", ")}`;
  if (ok && options.markDone) {
    stored.status = "done";
    stored.endedAt = iso(deps.now());
  }
  writeState(statePath, state);

  return {
    node: nodeId,
    ok,
    checks,
    missingArtifacts: missing,
    evidenceDir,
    statePath,
    status: stored.status,
    markedDone: ok && Boolean(options.markDone),
    error: ok ? null : stored.lastError,
    exitCode: ok ? 0 : 2,
  };
}

export function summaryText(summary: RunSummary): string {
  const lines: string[] = [];
  if (summary.dryRun) {
    lines.push(`dry-run: ${summary.actions.length} ready node(s), plan "${summary.project}"`);
  } else {
    lines.push(`plan "${summary.project}": ${summary.completed.length} node(s) processed`);
  }
  lines.push(`state: ${summary.statePath}`);
  for (const action of summary.actions) {
    lines.push(`  ${action.node} ${action.role} worktree ${action.worktree} (${action.worktreePath})`);
    lines.push(`    session ${action.session}`);
    lines.push(`    brief ${action.brief}`);
    lines.push(`    checks ${action.checks}, artifacts ${action.artifacts.length}`);
  }
  for (const entry of summary.completed) {
    lines.push(`  ${entry.id}: ${entry.status} (attempt ${entry.attempts})`);
  }
  if (summary.failed.length) lines.push(`failed: ${summary.failed.join(", ")}`);
  if (summary.blocked.length) lines.push(`blocked: ${summary.blocked.join(", ")}`);
  if (summary.lockConflicts.length) lines.push(`locked: ${summary.lockConflicts.join(", ")}`);
  if (summary.error) lines.push(`error: ${summary.error}`);
  return lines.join("\n");
}

export { runsRoot, statePathFor, lockPathFor, evidenceDirFor, nodeStateOf };
export type { NodeState, RunState };
