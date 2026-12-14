/**
 * Capability manifests.
 *
 * A manifest is compiled from the plan role and node scope for one task
 * attempt. Defaults are least privilege: read the repo, run checks, no write,
 * no network, no push, no secrets, no child spawning. An unknown capability is
 * denied, never allowed. Attempts are bound into the manifest so a capability
 * compiled for one attempt cannot authorize another.
 */
import { resolve as resolvePath } from "node:path";
import type { ApprovalAction } from "./events";
import { CapabilityError } from "./errors";
import type { SandboxMode } from "./sandbox";
import { normalizeScope, scopeContainsPath } from "./scope";

export const CAPABILITY_VERSION = 1;

/** Subjects include plan roles plus the two non-plan identities from §4.13. */
export const CAPABILITY_SUBJECTS = [
  "orchestrator",
  "research",
  "design",
  "implement",
  "verify",
  "review",
  "integrate",
  "human",
] as const;
export type CapabilitySubject = (typeof CAPABILITY_SUBJECTS)[number];

export const CAPABILITY_NAMES = [
  "repo.read",
  "worktree.write",
  "checks.run",
  "worktree.delete",
  "git.push",
  "deploy",
  "merge",
  "agent.spawn",
  "approval.complete",
  "tools.use",
  "secrets.use",
  "network",
  "process.spawn",
] as const;
export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

/** `approval` means the action is allowed only with a single-use approval. */
export const CAPABILITY_MODES = ["deny", "approval", "allow"] as const;
export type CapabilityMode = (typeof CAPABILITY_MODES)[number];

export interface CapabilityActions {
  push: CapabilityMode;
  deploy: CapabilityMode;
  merge: CapabilityMode;
  delete: CapabilityMode;
  spawn: CapabilityMode;
  approve: CapabilityMode;
}

export interface CapabilityManifest {
  v: typeof CAPABILITY_VERSION;
  subject: CapabilitySubject;
  taskId: string;
  attempt: number;
  /** Absolute base all filesystem roots were resolved against. */
  baseDir: string;
  filesystem: {
    read: string[];
    write: string[];
  };
  network: CapabilityMode;
  processSpawn: CapabilityMode;
  tools: string[];
  actions: CapabilityActions;
  /** Secret names injected by the supervisor; empty by default. */
  secrets: string[];
  sandbox: SandboxMode;
  /** Explicit capability set, derived from the role and resources above. */
  grants: CapabilityName[];
}

export interface CompileCapabilityInput {
  subject: CapabilitySubject;
  taskId: string;
  attempt: number;
  /** Repository root or attempt worktree parent. Relative roots resolve here. */
  baseDir: string;
  worktree?: string;
  readScope?: readonly string[];
  writeScope?: readonly string[];
  sandbox?: SandboxMode;
  network?: boolean;
  secrets?: readonly string[];
  tools?: readonly string[];
}

export interface CapabilityRequest {
  capability: string;
  taskId?: string;
  attempt?: number;
  path?: string;
  secret?: string;
  tool?: string;
}

export interface CapabilityDecision {
  capability: string;
  decision: CapabilityMode;
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
}

const READ_TOOLS = ["read", "grep", "glob", "find", "bash"];
const WRITE_TOOLS = [...READ_TOOLS, "write", "edit", "ast_edit", "apply_patch"];
const HUMAN_TOOLS = [...WRITE_TOOLS, "task", "web_search"];

const TOOLS_BY_SUBJECT: Readonly<Record<CapabilitySubject, readonly string[]>> = {
  orchestrator: ["read", "grep", "glob", "find", "bash", "web_search"],
  research: READ_TOOLS,
  design: READ_TOOLS,
  implement: WRITE_TOOLS,
  verify: READ_TOOLS,
  review: READ_TOOLS,
  integrate: WRITE_TOOLS,
  human: HUMAN_TOOLS,
};

const ACTIONS_BY_SUBJECT: Readonly<Record<CapabilitySubject, CapabilityActions>> = {
  // The orchestrator plans and spawns, but does not write product code or merge.
  orchestrator: {
    push: "approval",
    deploy: "approval",
    merge: "deny",
    delete: "approval",
    spawn: "allow",
    approve: "allow",
  },
  research: {
    push: "deny",
    deploy: "deny",
    merge: "deny",
    delete: "deny",
    spawn: "deny",
    approve: "deny",
  },
  design: {
    push: "deny",
    deploy: "deny",
    merge: "deny",
    delete: "deny",
    spawn: "deny",
    approve: "deny",
  },
  implement: {
    push: "deny",
    deploy: "deny",
    merge: "deny",
    delete: "deny",
    spawn: "deny",
    approve: "deny",
  },
  verify: {
    push: "deny",
    deploy: "deny",
    merge: "deny",
    delete: "deny",
    spawn: "deny",
    approve: "allow",
  },
  review: {
    push: "deny",
    deploy: "deny",
    merge: "deny",
    delete: "deny",
    spawn: "deny",
    approve: "allow",
  },
  integrate: {
    push: "approval",
    deploy: "approval",
    merge: "allow",
    delete: "approval",
    spawn: "deny",
    approve: "deny",
  },
  human: {
    push: "allow",
    deploy: "allow",
    merge: "allow",
    delete: "allow",
    spawn: "allow",
    approve: "allow",
  },
};

/** Roles that may write at all; the scope still decides where. */
const WRITE_ROLES: Readonly<Record<CapabilitySubject, boolean>> = {
  orchestrator: false,
  research: false,
  design: false,
  implement: true,
  verify: false,
  review: false,
  integrate: true,
  human: true,
};

export function isCapabilityName(value: unknown): value is CapabilityName {
  return typeof value === "string" && (CAPABILITY_NAMES as readonly string[]).includes(value);
}

export function isCapabilitySubject(value: unknown): value is CapabilitySubject {
  return typeof value === "string" && (CAPABILITY_SUBJECTS as readonly string[]).includes(value);
}

function absRoots(baseDir: string, scopes: readonly string[], fallback: string | null): string[] {
  const source = scopes.length > 0 ? scopes : fallback === null ? [] : [fallback];
  const roots = source
    .map((scope) => normalizeScope(scope))
    .filter((scope) => scope.length > 0)
    .map((scope) => resolvePath(baseDir, scope));
  return [...new Set(roots)];
}

function deriveGrants(
  filesystem: CapabilityManifest["filesystem"],
  actions: CapabilityActions,
  network: CapabilityMode,
  processSpawn: CapabilityMode,
  secrets: readonly string[],
  tools: readonly string[],
): CapabilityName[] {
  const grants: CapabilityName[] = [];
  if (filesystem.read.length > 0) grants.push("repo.read");
  if (filesystem.write.length > 0) grants.push("worktree.write");
  grants.push("checks.run");
  if (actions.push !== "deny") grants.push("git.push");
  if (actions.deploy !== "deny") grants.push("deploy");
  if (actions.merge !== "deny") grants.push("merge");
  if (actions.delete !== "deny") grants.push("worktree.delete");
  if (actions.spawn !== "deny") grants.push("agent.spawn");
  if (actions.approve !== "deny") grants.push("approval.complete");
  if (tools.length > 0) grants.push("tools.use");
  if (secrets.length > 0) grants.push("secrets.use");
  if (network === "allow") grants.push("network");
  if (processSpawn !== "deny") grants.push("process.spawn");
  return grants;
}

export function compileCapabilityManifest(input: CompileCapabilityInput): CapabilityManifest {
  if (!isCapabilitySubject(input.subject)) {
    throw new CapabilityError("*", `unknown subject "${String(input.subject)}"`);
  }
  if (input.taskId.trim().length === 0) {
    throw new CapabilityError("*", "taskId is required");
  }
  if (!Number.isInteger(input.attempt) || input.attempt < 0) {
    throw new CapabilityError("*", "attempt must be an integer >= 0");
  }

  const baseDir = resolvePath(input.baseDir);
  const worktree = input.worktree === undefined ? "." : input.worktree;
  const read = absRoots(baseDir, input.readScope ?? [], worktree);
  const write = WRITE_ROLES[input.subject]
    ? absRoots(baseDir, input.writeScope ?? [], worktree)
    : [];
  // Per-manifest copy: callers adjust one role's actions for one attempt
  // (integration turns merge into an approval) without editing the table.
  const actions: CapabilityActions = { ...ACTIONS_BY_SUBJECT[input.subject] };
  const network: CapabilityMode = input.network === true ? "allow" : "deny";
  const processSpawn = actions.spawn;
  const secrets = [...new Set(input.secrets ?? [])].filter((name) => name.trim().length > 0);
  const tools = [...new Set(input.tools ?? TOOLS_BY_SUBJECT[input.subject])];

  return {
    v: CAPABILITY_VERSION,
    subject: input.subject,
    taskId: input.taskId,
    attempt: input.attempt,
    baseDir,
    filesystem: { read, write },
    network,
    processSpawn,
    tools,
    actions,
    secrets,
    sandbox: input.sandbox ?? "none",
    grants: deriveGrants({ read, write }, actions, network, processSpawn, secrets, tools),
  };
}

export function hasCapability(manifest: CapabilityManifest, capability: string): boolean {
  return isCapabilityName(capability) && manifest.grants.includes(capability);
}

/** The mode for a capability, ignoring task/attempt binding and resources. */
export function capabilityModeOf(
  manifest: CapabilityManifest,
  capability: string,
): CapabilityMode {
  if (!isCapabilityName(capability)) return "deny";
  switch (capability) {
    case "repo.read":
      return manifest.filesystem.read.length > 0 ? "allow" : "deny";
    case "worktree.write":
      return manifest.filesystem.write.length > 0 ? "allow" : "deny";
    case "checks.run":
      return manifest.grants.includes("checks.run") ? "allow" : "deny";
    case "worktree.delete":
      return manifest.actions.delete;
    case "git.push":
      return manifest.actions.push;
    case "deploy":
      return manifest.actions.deploy;
    case "merge":
      return manifest.actions.merge;
    case "agent.spawn":
      return manifest.actions.spawn;
    case "approval.complete":
      return manifest.actions.approve;
    case "tools.use":
      return manifest.tools.length > 0 ? "allow" : "deny";
    case "secrets.use":
      return manifest.secrets.length > 0 ? "approval" : "deny";
    case "network":
      return manifest.network;
    case "process.spawn":
      return manifest.processSpawn;
  }
}

/**
 * Check one capability request. Filesystem capabilities require a path: a
 * capability without a verified target is not an authorization. Action
 * capabilities return `approval`, which callers must satisfy with a grant.
 */
export function capabilityDecision(
  manifest: CapabilityManifest,
  request: CapabilityRequest,
): CapabilityDecision {
  const deny = (reason: string): CapabilityDecision => ({
    capability: request.capability,
    decision: "deny",
    allowed: false,
    requiresApproval: false,
    reason,
  });

  if (!isCapabilityName(request.capability)) {
    return deny(`unknown capability "${request.capability}"`);
  }
  if (request.taskId !== undefined && request.taskId !== manifest.taskId) {
    return deny(`capability is bound to task "${manifest.taskId}"`);
  }
  if (request.attempt !== undefined && request.attempt !== manifest.attempt) {
    return deny(`capability is bound to attempt ${manifest.attempt}`);
  }

  const mode = capabilityModeOf(manifest, request.capability);

  if (request.capability === "repo.read" || request.capability === "worktree.write") {
    if (request.path === undefined || request.path.trim().length === 0) {
      return deny(`${request.capability} needs an explicit path`);
    }
    const roots =
      request.capability === "repo.read" ? manifest.filesystem.read : manifest.filesystem.write;
    if (roots.length === 0) return deny(`role "${manifest.subject}" has no ${request.capability} roots`);
    const target = request.path.startsWith("/")
      ? request.path
      : resolvePath(manifest.baseDir, request.path);
    if (
      !roots.some((root) =>
        scopeContainsPath(/[*?]/.test(root) ? root : `${root}/**`, target),
      )
    ) {
      return deny(`"${request.path}" is outside ${request.capability} roots (${roots.join(":")})`);
    }
    return {
      capability: request.capability,
      decision: "allow",
      allowed: true,
      requiresApproval: false,
      reason: "path is inside the granted scope",
    };
  }

  if (request.capability === "tools.use") {
    if (request.tool === undefined || request.tool.trim().length === 0) {
      return deny("tools.use needs an explicit tool name");
    }
    if (!manifest.tools.includes(request.tool)) {
      return deny(`tool "${request.tool}" is not granted to role ${manifest.subject}`);
    }
    return {
      capability: request.capability,
      decision: "allow",
      allowed: true,
      requiresApproval: false,
      reason: `tool "${request.tool}" is granted`,
    };
  }

  if (request.capability === "secrets.use") {
    if (request.secret === undefined || request.secret.trim().length === 0) {
      return deny("secrets.use needs an explicit secret name");
    }
    if (!manifest.secrets.includes(request.secret)) {
      return deny(`secret "${request.secret}" is not granted to this attempt`);
    }
    return {
      capability: request.capability,
      decision: "approval",
      allowed: false,
      requiresApproval: true,
      reason: `secret "${request.secret}" needs an approval`,
    };
  }

  if (request.capability === "checks.run" || request.capability === "network" || request.capability === "process.spawn") {
    return {
      capability: request.capability,
      decision: mode,
      allowed: mode === "allow",
      requiresApproval: mode === "approval",
      reason: mode === "allow" ? "granted" : `${request.capability} is ${mode}`,
    };
  }

  if (request.capability === "agent.spawn" || request.capability === "approval.complete") {
    return {
      capability: request.capability,
      decision: mode,
      allowed: mode === "allow",
      requiresApproval: mode === "approval",
      reason: mode === "allow" ? "granted" : `${request.capability} is ${mode}`,
    };
  }

  // Action capabilities: push, deploy, merge, worktree.delete.
  return {
    capability: request.capability,
    decision: mode,
    allowed: mode === "allow",
    requiresApproval: mode === "approval",
    reason:
      mode === "allow"
        ? "granted"
        : mode === "approval"
          ? `${request.capability} needs an approval`
          : `${request.capability} is denied for role ${manifest.subject}`,
  };
}

/** Throwing wrapper used by supervisor code; returns the decision on success. */
export function assertCapability(
  manifest: CapabilityManifest,
  request: CapabilityRequest,
): CapabilityDecision {
  const decision = capabilityDecision(manifest, request);
  if (!decision.allowed) {
    throw new CapabilityError(request.capability, decision.reason);
  }
  return decision;
}

/** Approval action that satisfies a capability; null when none can. */
export function approvalActionForCapability(capability: string): ApprovalAction | null {
  switch (capability) {
    case "git.push":
      return "push";
    case "deploy":
      return "deploy";
    case "merge":
      return "merge";
    case "worktree.delete":
      return "delete";
    case "secrets.use":
      return "secret";
    case "worktree.write":
      return "scope";
    default:
      return null;
  }
}

export function capabilitySummary(manifest: CapabilityManifest): string {
  const parts = [
    `role=${manifest.subject}`,
    `read=${manifest.filesystem.read.length}`,
    `write=${manifest.filesystem.write.length}`,
    `push=${manifest.actions.push}`,
    `deploy=${manifest.actions.deploy}`,
    `merge=${manifest.actions.merge}`,
    `secrets=${manifest.secrets.length}`,
    `sandbox=${manifest.sandbox}`,
  ];
  return parts.join(" ");
}

