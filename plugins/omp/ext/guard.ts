/**
 * Heuristic write guard (default off).
 *
 * This is not a security boundary. It blocks obvious file-tool writes outside
 * HERD_WRITE_ROOTS and obvious bash redirection/commands that target those
 * paths. `sh -c`, `python -c`, package scripts, symlinks and plugin disable all
 * bypass it. Real isolation comes from worktrees, OS users or bwrap.
 */
import { realpathLoose, resolveUserPath, findMarker, isWithin, writeRootsFor, type OmpContext, type OmpExtensionAPI, type OmpToolCallEvent, type OmpToolCallResult } from "./shared";

const PATH_KEYS: Record<string, true> = {
  path: true,
  file: true,
  file_path: true,
  filePath: true,
  filename: true,
  target: true,
  destination: true,
  dst: true,
  source: true,
  src: true,
  from: true,
  to: true,
};

const WRITE_COMMANDS =
  /\b(rm|rmdir|mv|cp|install|mkdir|touch|truncate|shred|ln|chmod|chown|chgrp|tee)\b([^;&|]*)/gu;

const GIT_WRITE: Record<string, true> = {
  add: true,
  commit: true,
  push: true,
  pull: true,
  fetch: true,
  checkout: true,
  switch: true,
  reset: true,
  clean: true,
  merge: true,
  rebase: true,
  stash: true,
  apply: true,
  am: true,
  rm: true,
  mv: true,
  init: true,
  clone: true,
  config: true,
  branch: true,
  tag: true,
  "cherry-pick": true,
  revert: true,
};

function unquote(token: string): string {
  const trimmed = token.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function looksLikePath(token: string): boolean {
  const value = unquote(token);
  return (
    value.startsWith("/") ||
    value.startsWith("~/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.includes("/")
  );
}

function addTarget(targets: string[], token: string | undefined, cwd: string, anyName = false): void {
  if (!token) return;
  const value = unquote(token);
  if (value.length === 0 || value === "/dev/null" || value.startsWith("&")) return;
  if (!anyName && !looksLikePath(value)) return;
  targets.push(resolveUserPath(value, cwd));
}

/** Any shell construct that writes, even to a bare relative name. */
export function bashHasWriteIntent(command: string): boolean {
  const withoutNull = command.replace(/(?:>>?|&>)\s*\/dev\/null/gu, "");
  return (
    /(?:^|[^0-9&<])>>?\s*\S/u.test(withoutNull) ||
    /\b(rm|rmdir|mv|cp|install|mkdir|touch|truncate|shred|ln|chmod|chown|chgrp|tee)\b/u.test(withoutNull) ||
    /\bsed\b[^;&|]*(?:-i|--in-place)/u.test(withoutNull) ||
    /\bfind\b[^;&|]*-delete/u.test(withoutNull) ||
    /\bgit\b[^;&|]*\b(add|commit|push|pull|checkout|switch|reset|clean|merge|rebase|stash|apply|rm|mv|init|clone|config|branch|tag|revert)\b/u.test(
      withoutNull,
    )
  );
}

/** Absolute write targets an obvious shell write would touch. */
export function bashWriteTargets(command: string, cwd: string): string[] {
  const targets: string[] = [];

  for (const match of command.matchAll(/(?:^|[^0-9&<])(?:>>?|&>)\s*("([^"]+)"|'([^']+)'|([^\s;&|()]+))/gu)) {
    addTarget(targets, match[2] ?? match[3] ?? match[4], cwd, true);
  }

  for (const match of command.matchAll(WRITE_COMMANDS)) {
    const args = match[2] ?? "";
    for (const token of args.split(/\s+/u)) {
      if (token.startsWith("-")) continue;
      addTarget(targets, token, cwd);
    }
  }

  for (const match of command.matchAll(/\bdd\b([^;&|]*)/gu)) {
    const of = /\bof=("[^"]+"|'[^']+'|\S+)/u.exec(match[1] ?? "");
    if (of) addTarget(targets, of[1], cwd);
  }

  for (const match of command.matchAll(/\bsed\b([^;&|]*)/gu)) {
    const args = match[1] ?? "";
    if (!/(?:^|\s)(?:-i|--in-place)(?:\s|=|$)/u.test(args)) continue;
    let seenScript = false;
    for (const token of args.split(/\s+/u)) {
      if (token.startsWith("-")) continue;
      if (!seenScript) {
        seenScript = true;
        continue;
      }
      addTarget(targets, token, cwd);
    }
  }

  for (const match of command.matchAll(/\bgit\b([^;&|]*)/gu)) {
    const args = (match[1] ?? "").trim().split(/\s+/u);
    let dir: string | undefined;
    const positionals: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const token = args[index]!;
      if (token === "-C" && args[index + 1]) {
        dir = args[index + 1];
        index += 1;
        continue;
      }
      if (!token.startsWith("-")) positionals.push(token);
    }
    const subcommand = positionals[0];
    if (dir && subcommand && subcommand in GIT_WRITE) addTarget(targets, dir, cwd);
  }

  for (const match of command.matchAll(/\bfind\b([^;&|]*)/gu)) {
    const args = match[1] ?? "";
    if (!/(?:-delete|-exec\s+rm)\b/u.test(args)) continue;
    const first = args.trim().split(/\s+/u)[0];
    addTarget(targets, first, cwd);
  }

  return [...new Set(targets)];
}

/** Collect path-like values from a file tool's arguments. */
export function collectPathArgs(value: unknown, depth = 0): string[] {
  if (depth > 4 || !value || typeof value !== "object") return [];
  const paths: string[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) paths.push(...collectPathArgs(entry, depth + 1));
    return paths;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key in PATH_KEYS && typeof entry === "string" && entry.trim().length > 0) {
      paths.push(entry.trim());
    } else if (typeof entry === "object") {
      paths.push(...collectPathArgs(entry, depth + 1));
    }
  }
  return paths;
}

export interface GuardDecision {
  block: true;
  reason: string;
}

const WRITE_TOOLS: Record<string, true> = {
  write: true,
  edit: true,
  ast_edit: true,
  apply_patch: true,
};

export function evaluateToolCall(
  toolName: string,
  input: Record<string, unknown>,
  roots: readonly string[],
  readOnly: boolean,
  cwd: string,
): GuardDecision | undefined {
  const rootText = roots.length > 0 ? roots.join(":") : "(none: read-only)";

  if (toolName in WRITE_TOOLS) {
    if (readOnly) {
      return { block: true, reason: `herd guard: ${toolName} refused (HERD_READONLY=1)` };
    }
    const paths = collectPathArgs(input);
    if (toolName === "write" && paths.length === 0) {
      return { block: true, reason: "herd guard: write without a path argument" };
    }
    for (const raw of paths) {
      const target = realpathLoose(resolveUserPath(raw, cwd));
      if (!roots.some((root) => isWithin(root, target))) {
        return {
          block: true,
          reason: `herd guard: ${raw} is outside HERD_WRITE_ROOTS (${rootText})`,
        };
      }
    }
    return undefined;
  }

  if (toolName === "bash") {
    const command = typeof input.command === "string" ? input.command : "";
    if (!command) return undefined;
    const targets = bashWriteTargets(command, cwd);
    if (readOnly && (targets.length > 0 || bashHasWriteIntent(command))) {
      return {
        block: true,
        reason: `herd guard: write command refused (HERD_READONLY=1): ${targets[0] ?? command.slice(0, 80)}`,
      };
    }
    for (const raw of targets) {
      const target = realpathLoose(raw);
      if (!roots.some((root) => isWithin(root, target))) {
        return {
          block: true,
          reason: `herd guard: bash write target ${raw} is outside HERD_WRITE_ROOTS (${rootText})`,
        };
      }
    }
  }

  return undefined;
}

function guardActive(cwd: string): boolean {
  return (
    process.env.HERD_READONLY === "1" ||
    process.env.HERD_WRITE_ROOTS !== undefined ||
    Boolean(process.env.HERD_AGENT_NAME?.trim()) ||
    Boolean(findMarker(cwd, [".herd"]))
  );
}

export default function herdGuard(pi: OmpExtensionAPI): void {
  pi.on("tool_call", (event: OmpToolCallEvent, ctx: OmpContext): OmpToolCallResult | undefined => {
    if (!guardActive(ctx.cwd)) return undefined;
    const roots = writeRootsFor(process.env, ctx.cwd);
    const readOnly = process.env.HERD_READONLY === "1";
    const decision = evaluateToolCall(event.toolName, event.input, roots, readOnly, ctx.cwd);
    if (!decision) return undefined;
    pi.logger.warn("herdctl guard blocked a tool call", { tool: event.toolName, reason: decision.reason });
    return decision;
  });
}
