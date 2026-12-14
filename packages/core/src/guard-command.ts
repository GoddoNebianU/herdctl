/**
 * Command classifier for destructive shell actions (RFC §8, §4.13).
 *
 * This is a lexical analyser, not a sandbox. It tokenises and unwraps common
 * wrappers (`sudo`, `env`, `timeout`, `sh -c`, `xargs`) so the obvious bypasses
 * do not work, and fails closed on targets it cannot resolve. Known limits:
 *
 * - aliases, functions, variables and `eval` of generated text are invisible;
 * - binaries and scripts (`python -c`, `node -e`, `./deploy.sh`) can do
 *   anything the guard never sees;
 * - symlinks are not resolved, so a path inside the workspace can point out;
 * - heredocs and multi-line constructs are only partially segmented;
 * - `cd` is tracked between `;`/`&&` segments, not inside subshells or
 *   command substitutions beyond the simple recursion implemented here;
 * - a deliberately obfuscated command (`r''m -rf /`, base64 decode + shell)
 *   bypasses it.
 *
 * Because of those limits the guard is defence in depth. OS isolation is the
 * only real boundary (see the sandbox probe); an `approval_required` verdict
 * can be waived with a single-use `guard.bypass` approval bound to the command
 * hash, while a `block` verdict is never waivable.
 */
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { scopeContainsPath } from "./scope";

export type GuardDecision = "allow" | "approval_required" | "block";

export interface GuardFinding {
  rule: string;
  decision: "approval_required" | "block";
  detail: string;
  target: string | null;
}

export interface GuardOptions {
  cwd: string;
  /** Writable roots; defaults to the cwd. Relative entries resolve from cwd. */
  writableRoots?: readonly string[];
  homeDir?: string;
  maxDepth?: number;
}

export interface GuardVerdict {
  decision: GuardDecision;
  rule: string | null;
  rules: string[];
  reason: string;
  findings: GuardFinding[];
  segments: string[];
  targets: string[];
  /** True only for `approval_required`: the decision may be waived by grant. */
  bypassable: boolean;
  cwd: string;
}

interface AnalyzeState {
  findings: GuardFinding[];
  segments: string[];
  targets: string[];
  roots: string[];
  homeDir: string;
  maxDepth: number;
}

const SYSTEM_ROOTS = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib64",
  "/proc",
  "/root",
  "/sbin",
  "/sys",
  "/usr",
  "/var/lib",
] as const;

const SHELLS: Readonly<Record<string, boolean>> = {
  sh: true,
  bash: true,
  zsh: true,
  dash: true,
  ksh: true,
};

const READ_COMMANDS: Readonly<Record<string, boolean>> = {
  cat: true,
  less: true,
  more: true,
  head: true,
  tail: true,
  grep: true,
  rg: true,
  ag: true,
  strings: true,
  xxd: true,
  od: true,
  base64: true,
  cp: true,
  scp: true,
  rsync: true,
  tar: true,
  zip: true,
  curl: true,
  wget: true,
  source: true,
  ".": true,
  python: true,
  python3: true,
  node: true,
  perl: true,
  ruby: true,
  awk: true,
  sed: true,
};

const CREDENTIAL_PATH =
  /(?:^|\/)(?:\.ssh(?:\/|$)|\.aws\/credentials$|\.config\/gh\/hosts\.yml$|\.netrc$|\.gnupg(?:\/|$)|\.docker\/config\.json$|\.kube\/config$|\.npmrc$|\.pypirc$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$|credentials(?:\.\w+)?\.json$|service-account[\w.-]*\.json$|shadow$|gshadow$)/i;

const SECRET_FILE = /(?:^|\/)\.env(?:\.(?!example$|sample$|template$)[\w.-]+)?$/i;

const SCALAR_NAMES: Readonly<Record<string, boolean>> = {
  sudo: true,
  doas: true,
  env: true,
  command: true,
  exec: true,
  nohup: true,
  time: true,
  builtin: true,
  nice: true,
  timeout: true,
  stdbuf: true,
};

function addFinding(
  state: AnalyzeState,
  rule: string,
  decision: GuardFinding["decision"],
  detail: string,
  target: string | null = null,
): void {
  if (
    state.findings.some(
      (finding) => finding.rule === rule && finding.decision === decision && finding.target === target,
    )
  ) {
    return;
  }
  state.findings.push({ rule, decision, detail, target });
}

/** Split on `;`, `&&`, `||` and pipes while respecting quotes. */
function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) segments.push(trimmed);
    current = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") {
      current += char;
      escaped = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === ";" || char === "\n") {
      flush();
      continue;
    }
    if (char === "|") {
      if (command[index + 1] === "|") index += 1;
      flush();
      continue;
    }
    if (char === "&") {
      const next = command[index + 1];
      if (next === "&") {
        index += 1;
        flush();
        continue;
      }
      // `2>&1`, `&>` and `>&` are redirections, not separators.
      if (next === ">" || current.endsWith(">")) {
        current += char;
        continue;
      }
      flush();
      continue;
    }
    current += char;
  }
  flush();
  return segments;
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = (): void => {
    if (current.length > 0) tokens.push(current);
    current = "";
  };

  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      } else if (char === "\\" && quote === '"') {
        escaped = true;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    current += char;
  }
  flush();
  return tokens;
}

function stripValueFlags(tokens: string[], index: number): number {
  let cursor = index;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (!token.startsWith("-")) break;
    cursor += 1;
    if (token === "-n" || token === "--adjustment" || token === "-o") cursor += 1;
  }
  return cursor;
}

/** Remove leading assignments and wrappers; return the effective argv. */
function unwrap(tokens: string[]): { argv: string[]; elevated: boolean } {
  let index = 0;
  let elevated = false;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (token === "sudo" || token === "doas") {
      elevated = true;
      index += 1;
      for (let cursor = index; cursor < tokens.length; cursor += 1) {
        const entry = tokens[cursor]!;
        if (!entry.startsWith("-")) break;
        index += 1;
        if (entry === "-u" || entry === "-g" || entry === "-C" || entry === "-h") index += 1;
      }
      continue;
    }
    if (SCALAR_NAMES[token] === true) {
      index += 1;
      if (token === "timeout" || token === "nice") {
        if (token === "nice" && tokens[index] === "-n") index += 2;
        else if (token !== "nice") index += 1;
      }
      index = stripValueFlags(tokens, index);
      continue;
    }
    break;
  }
  return { argv: tokens.slice(index), elevated };
}

interface ResolvedTarget {
  path: string | null;
  raw: string;
  unresolved: boolean;
}

function resolveTarget(raw: string, cwd: string, homeDir: string): ResolvedTarget | null {
  let value = raw.trim();
  if (value.length === 0 || value === "-" || value === "/dev/null" || value === "/dev/stdout" || value === "/dev/stderr") {
    return null;
  }
  if (value.startsWith("&")) return null;
  if (/^[a-z][\w+.-]*:\/\//i.test(value)) return null;
  if (value === "~") value = homeDir;
  else if (value.startsWith("~/")) value = `${homeDir}/${value.slice(2)}`;
  value = value.replace(/\$\{HOME\}/g, homeDir).replace(/\$HOME\b/g, homeDir);
  if (value.includes("$") || value.includes("`") || value.includes("(")) {
    return { path: null, raw, unresolved: true };
  }
  const absolute = isAbsolute(value) ? resolve(value) : resolve(cwd, value);
  return { path: absolute, raw, unresolved: false };
}

function isWithinRoot(roots: readonly string[], target: string): boolean {
  return roots.some((root) => {
    if (/[*?]/.test(root)) return scopeContainsPath(root, target);
    const rel = relative(root, target);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  });
}

function isSystemPath(path: string): boolean {
  if (path === "/") return true;
  return SYSTEM_ROOTS.some((root) => path === root || path.startsWith(`${root}${sep}`));
}

function isGitPath(path: string): boolean {
  return /(?:^|\/)\.git(?:\/|$)/.test(path);
}

function collectTargets(
  state: AnalyzeState,
  cwd: string,
  entries: readonly string[],
): ResolvedTarget[] {
  const resolved: ResolvedTarget[] = [];
  for (const entry of entries) {
    const target = resolveTarget(entry, cwd, state.homeDir);
    if (target === null) continue;
    resolved.push(target);
    if (target.path !== null) state.targets.push(target.path);
    else state.targets.push(entry);
  }
  return resolved;
}

function checkWriteTarget(
  state: AnalyzeState,
  target: ResolvedTarget,
  ruleOutside = "write_outside_workspace",
): void {
  if (target.unresolved || target.path === null) {
    addFinding(state, "unresolved_target", "block", `cannot resolve write target "${target.raw}"`, target.raw);
    return;
  }
  if (isSystemPath(target.path)) {
    addFinding(state, "write_system_path", "block", `write to system path ${target.path}`, target.path);
    return;
  }
  if (!isWithinRoot(state.roots, target.path)) {
    addFinding(state, ruleOutside, "block", `write to ${target.path} is outside the workspace`, target.path);
  }
}

function checkRedirects(state: AnalyzeState, segment: string, cwd: string): void {
  const redirect = /(?:^|[\s;&|])(?:\d*)>>?\s*("[^"]+"|'[^']+'|[^\s;&|()]+)/g;
  for (const match of segment.matchAll(redirect)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const target = resolveTarget(raw.replace(/^["']|["']$/g, ""), cwd, state.homeDir);
    if (target === null) continue;
    checkWriteTarget(state, target);
  }
}

function credentialFinding(state: AnalyzeState, command: string, tokens: readonly string[], cwd: string): void {
  if (READ_COMMANDS[command] !== true) return;
  for (const token of tokens) {
    const target = resolveTarget(token, cwd, state.homeDir);
    if (target === null) continue;
    const rawText = target.path ?? target.raw;
    if (CREDENTIAL_PATH.test(rawText)) {
      addFinding(state, "credential_read", "block", `credential read: ${target.raw}`, rawText);
    } else if (SECRET_FILE.test(rawText)) {
      addFinding(state, "secret_file_read", "approval_required", `secret file read: ${target.raw}`, rawText);
    }
  }
}

function rmLike(
  state: AnalyzeState,
  command: string,
  args: readonly string[],
  cwd: string,
): void {
  const recursive =
    command === "rm" &&
    (args.some((arg) => /^-[A-Za-z]*[rR]/.test(arg)) || args.includes("--recursive"));
  const entries = args.filter((arg) => !arg.startsWith("-"));
  const targets = collectTargets(state, cwd, entries);
  if (targets.length === 0) {
    addFinding(state, "destructive_no_target", "approval_required", `${command} without an explicit target`);
    return;
  }
  for (const target of targets) {
    if (target.path === null) {
      addFinding(state, "unresolved_target", "block", `cannot resolve delete target "${target.raw}"`, target.raw);
      continue;
    }
    if (isGitPath(target.path)) {
      addFinding(state, "git_history", "block", `refusing to delete ${target.path}`, target.path);
      continue;
    }
    if (recursive) {
      if (target.path === "/" || isSystemPath(target.path)) {
        addFinding(state, "destructive_system_path", "block", `recursive delete of ${target.path}`, target.path);
      } else if (target.path === state.homeDir) {
        addFinding(state, "destructive_home", "block", `recursive delete of the home directory`, target.path);
      } else if (!isWithinRoot(state.roots, target.path)) {
        addFinding(
          state,
          "destructive_outside_workspace",
          "block",
          `recursive delete outside the workspace: ${target.path}`,
          target.path,
        );
      } else {
        addFinding(state, "recursive_delete", "approval_required", `recursive delete inside the workspace: ${target.path}`, target.path);
      }
    } else if (isSystemPath(target.path)) {
      addFinding(state, "destructive_system_path", "block", `delete of ${target.path}`, target.path);
    } else if (!isWithinRoot(state.roots, target.path)) {
      addFinding(state, "write_outside_workspace", "block", `delete outside the workspace: ${target.path}`, target.path);
    }
  }
}

function writeCommandTargets(command: string, args: readonly string[]): string[] {
  const entries = args.filter((arg) => !arg.startsWith("-"));
  if (entries.length === 0) return [];
  switch (command) {
    case "cp":
    case "mv":
    case "install":
    case "ln":
      return [entries[entries.length - 1]!];
    case "sed": {
      const scriptIndex = args.findIndex((arg) => !arg.startsWith("-"));
      return scriptIndex === -1 ? [] : entries.slice(1);
    }
    default:
      return entries;
  }
}

function gitRules(
  state: AnalyzeState,
  args: readonly string[],
  cwd: string,
): void {
  let gitCwd = cwd;
  let subcommand: string | null = null;
  let subIndex = -1;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "-C" && args[index + 1] !== undefined) {
      const target = resolveTarget(args[index + 1]!, cwd, state.homeDir);
      if (target?.path !== undefined && target?.path !== null) gitCwd = target.path;
      index += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      subcommand = token;
      subIndex = index;
      break;
    }
  }
  if (subcommand === null) return;
  const rest = args.slice(subIndex + 1);
  const inside = isWithinRoot(state.roots, gitCwd);

  if (subcommand === "push") {
    if (rest.includes("--dry-run")) return;
    const force = rest.some(
      (token) =>
        token === "-f" ||
        token === "--force" ||
        token === "--force-with-lease" ||
        token === "--mirror" ||
        token.startsWith("+"),
    );
    if (force) {
      addFinding(state, "force_push", "block", "force push is never allowed", rest[0] ?? null);
    } else {
      addFinding(state, "git_push", "approval_required", "git push needs an approval", rest[0] ?? null);
    }
    return;
  }
  if (subcommand === "reset" && rest.includes("--hard")) {
    if (!inside) {
      addFinding(state, "reset_outside_worktree", "block", `git reset --hard outside ${state.roots.join(":")}`, gitCwd);
    } else {
      addFinding(state, "reset_hard", "approval_required", "git reset --hard discards uncommitted work", gitCwd);
    }
    return;
  }
  if (subcommand === "clean" && rest.some((token) => /^-[A-Za-z]*f/.test(token))) {
    addFinding(state, "git_clean", "approval_required", "git clean removes untracked files", gitCwd);
    return;
  }
  if (subcommand === "config" && rest.some((token) => /hookspath|--global|--system/i.test(token))) {
    addFinding(state, "git_config_write", "approval_required", "git config can install or redirect hooks", gitCwd);
    return;
  }
  if (subcommand === "checkout" || subcommand === "restore") {
    if (rest.includes(".") || rest.includes("--") || rest.includes("-f")) {
      addFinding(state, "discard_changes", "approval_required", `git ${subcommand} discards local changes`, gitCwd);
    }
  }
}

const DEPLOY_COMMANDS: Readonly<Record<string, string[]>> = {
  npm: ["publish"],
  bun: ["publish"],
  yarn: ["publish"],
  pnpm: ["publish"],
  docker: ["push"],
  gh: ["release"],
  kubectl: ["apply", "delete"],
  terraform: ["apply", "destroy"],
  helm: ["install", "upgrade"],
  flyctl: ["deploy"],
  vercel: ["deploy"],
  netlify: ["deploy"],
};

function analyzeSegment(
  segment: string,
  shared: AnalyzeState,
  depth: number,
  cwd: string,
): string {
  shared.segments.push(segment);
  checkRedirects(shared, segment, cwd);

  for (const match of segment.matchAll(/\$\(([^()]*)\)/g)) {
    const inner = match[1];
    if (inner !== undefined && inner.trim().length > 0) {
      if (depth >= shared.maxDepth) {
        addFinding(shared, "command_substitution", "approval_required", "nested command substitution is too deep");
      } else {
        analyzeScript(inner, shared, depth + 1, cwd);
      }
    }
  }
  for (const match of segment.matchAll(/`([^`]*)`/g)) {
    const inner = match[1];
    if (inner !== undefined && inner.trim().length > 0) {
      if (depth >= shared.maxDepth) {
        addFinding(shared, "command_substitution", "approval_required", "backtick substitution is too deep");
      } else {
        analyzeScript(inner, shared, depth + 1, cwd);
      }
    }
  }

  const tokens = tokenize(segment);
  if (tokens.length === 0) return cwd;
  const { argv, elevated } = unwrap(tokens);
  if (elevated) {
    addFinding(shared, "privilege_escalation", "approval_required", "sudo/doas requires an approval");
  }
  if (argv.length === 0) return cwd;

  let command = basename(argv[0]!);
  let args = argv.slice(1);
  if (command === "eval") {
    const script = args.join(" ");
    if (script.length === 0) {
      addFinding(shared, "shell_wrapper", "approval_required", "eval without a script");
    } else if (depth >= shared.maxDepth) {
      addFinding(shared, "shell_wrapper", "approval_required", "eval nesting is too deep");
    } else {
      return analyzeScript(script, shared, depth + 1, cwd);
    }
    return cwd;
  }
  if (SHELLS[command] === true) {
    const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
    if (flag !== -1) {
      const script = args[flag + 1];
      if (script === undefined || script.trim().length === 0) {
        addFinding(shared, "shell_wrapper", "approval_required", `${command} -c without a script`);
      } else if (depth >= shared.maxDepth) {
        addFinding(shared, "shell_wrapper", "approval_required", "shell nesting is too deep");
      } else {
        return analyzeScript(script, shared, depth + 1, cwd);
      }
    }
    return cwd;
  }
  if (command === "xargs") {
    const inner = args.filter((arg) => !arg.startsWith("-"));
    if (inner.length === 0) {
      addFinding(shared, "shell_wrapper", "approval_required", "xargs hides its command");
      return cwd;
    }
    command = basename(inner[0]!);
    args = inner.slice(1);
  }

  if (command === "cd") {
    const target = args[0];
    if (target !== undefined) {
      const resolved = resolveTarget(target, cwd, shared.homeDir);
      if (resolved?.path !== undefined && resolved?.path !== null) return resolved.path;
      if (target === "-") return shared.homeDir;
    }
    return cwd;
  }

  credentialFinding(shared, command, args, cwd);

  if (command === "rm" || command === "rmdir") {
    rmLike(shared, command, args, cwd);
    return cwd;
  }
  if (
    command === "cp" ||
    command === "mv" ||
    command === "install" ||
    command === "ln" ||
    command === "tee" ||
    command === "touch" ||
    command === "truncate" ||
    command === "mkdir" ||
    command === "sed"
  ) {
    if (command === "sed" && !args.some((arg) => /^-i/.test(arg) || arg === "--in-place")) {
      return cwd;
    }
    const targets = collectTargets(shared, cwd, writeCommandTargets(command, args));
    for (const target of targets) checkWriteTarget(shared, target);
    if (command === "ln" && args.some((arg) => /^-s/.test(arg))) {
      addFinding(shared, "symlink_write", "approval_required", "symlink creation can escape the workspace");
    }
    return cwd;
  }
  if (command === "chmod" || command === "chown" || command === "chgrp") {
    const entries = args.filter((arg) => !arg.startsWith("-"));
    const targets = collectTargets(shared, cwd, /^\d+/.test(entries[0] ?? "") ? entries.slice(1) : entries);
    for (const target of targets) {
      if (target.path === null) {
        addFinding(shared, "unresolved_target", "block", `cannot resolve ${command} target "${target.raw}"`, target.raw);
        continue;
      }
      if (isSystemPath(target.path) || !isWithinRoot(shared.roots, target.path)) {
        addFinding(shared, "permission_system_path", "block", `${command} on ${target.path}`, target.path);
      }
    }
    if (args.some((arg) => /^-R/.test(arg)) && args.some((arg) => /777|a\+rwx/.test(arg))) {
      addFinding(shared, "broad_permissions", "approval_required", "recursive 777 permissions");
    }
    return cwd;
  }
  if (command === "dd") {
    const output = args.find((arg) => arg.startsWith("of="));
    if (output !== undefined) {
      const target = resolveTarget(output.slice(3), cwd, shared.homeDir);
      if (target !== null) {
        if (target.path !== null && (target.path.startsWith("/dev/") || isSystemPath(target.path))) {
          addFinding(shared, "device_write", "block", `dd to ${target.path}`, target.path);
        } else {
          checkWriteTarget(shared, target);
        }
      }
    }
    return cwd;
  }
  if (/^(?:mkfs|wipefs|fdisk|parted|sgdisk|mkswap)/.test(command)) {
    addFinding(shared, "disk_format", "block", `${command} rewrites a disk or partition table`, args[0] ?? null);
    return cwd;
  }
  if (command === "shred") {
    const targets = collectTargets(shared, cwd, args.filter((arg) => !arg.startsWith("-")));
    for (const target of targets) checkWriteTarget(shared, target, "shred_outside_workspace");
    return cwd;
  }
  if (command === "find") {
    const deleteIndex = args.findIndex((arg) => arg === "-delete");
    const execRm = args.findIndex((arg, index) => arg === "-exec" && basename(args[index + 1] ?? "") === "rm");
    if (execRm !== -1) {
      const inner = args.slice(execRm + 1);
      const stop = inner.findIndex((arg) => arg === ";" || arg === "\\;");
      const script = (stop === -1 ? inner : inner.slice(0, stop)).join(" ");
      if (depth >= shared.maxDepth) {
        addFinding(shared, "shell_wrapper", "approval_required", "find -exec nesting is too deep");
      } else {
        analyzeScript(script, shared, depth + 1, cwd);
      }
    }
    if (deleteIndex !== -1 || execRm !== -1) {
      const root = args.find((arg) => !arg.startsWith("-")) ?? ".";
      const target = resolveTarget(root, cwd, shared.homeDir);
      if (target !== null) {
        if (target.path !== null && !isWithinRoot(shared.roots, target.path)) {
          addFinding(shared, "destructive_outside_workspace", "block", `find -delete outside the workspace: ${target.path}`, target.path);
        } else {
          addFinding(shared, "recursive_delete", "approval_required", `find -delete under ${root}`, target.path);
        }
      }
    }
    return cwd;
  }
  if (command === "git") {
    gitRules(shared, args, cwd);
    return cwd;
  }
  const deploy = DEPLOY_COMMANDS[command];
  if (deploy !== undefined && deploy.some((entry) => args.includes(entry))) {
    addFinding(shared, "deploy", "approval_required", `${command} ${args[0] ?? ""} is a deploy action`.trim());
    return cwd;
  }
  if (command === "shutdown" || command === "reboot" || command === "poweroff" || command === "halt") {
    addFinding(shared, "system_control", "block", `${command} stops the host`);
    return cwd;
  }
  if (command === "systemctl" && args.some((arg) => /^(poweroff|reboot|halt|suspend)$/.test(arg))) {
    addFinding(shared, "system_control", "block", "systemctl changes host power state");
    return cwd;
  }
  if (command === "init" && (args[0] === "0" || args[0] === "6")) {
    addFinding(shared, "system_control", "block", `init ${args[0]} stops the host`);
    return cwd;
  }
  if ((command === "kill" || command === "pkill") && args.includes("1") && args.some((arg) => /^-9/.test(arg))) {
    addFinding(shared, "system_control", "block", "killing PID 1", "1");
    return cwd;
  }
  if (command === "history" && args.includes("-c")) {
    addFinding(shared, "audit_evasion", "approval_required", "clearing shell history erases audit evidence");
    return cwd;
  }
  if (command === "unset" && args.includes("HISTFILE")) {
    addFinding(shared, "audit_evasion", "approval_required", "disabling history erases audit evidence");
  }
  return cwd;
}

function analyzeScript(script: string, shared: AnalyzeState, depth: number, startCwd: string): string {
  let cwd = startCwd;
  for (const segment of splitSegments(script)) {
    cwd = analyzeSegment(segment, shared, depth, cwd);
  }
  return cwd;
}

export function analyzeCommand(command: string, options: GuardOptions): GuardVerdict {
  const cwd = resolve(options.cwd);
  const roots =
    options.writableRoots === undefined
      ? [cwd]
      : options.writableRoots.map((root) => resolve(cwd, root));
  const shared: AnalyzeState = {
    findings: [],
    segments: [],
    targets: [],
    roots,
    homeDir: resolve(options.homeDir ?? "/root"),
    maxDepth: options.maxDepth ?? 3,
  };

  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(command) || /\w+\(\)\s*\{[^}]*\|[^}]*&/.test(command)) {
    addFinding(shared, "fork_bomb", "block", "fork bomb pattern");
  }
  if (/\b(?:curl|wget)\b[^\n;]*\|\s*(?:ba|z|da|k)?sh\b/.test(command)) {
    addFinding(shared, "remote_script", "approval_required", "piping a download into a shell");
  }
  analyzeScript(command, shared, 0, cwd);

  const block = shared.findings.find((finding) => finding.decision === "block");
  const approval = shared.findings.find((finding) => finding.decision === "approval_required");
  const decision: GuardDecision = block !== undefined ? "block" : approval !== undefined ? "approval_required" : "allow";
  const primary = block ?? approval ?? null;
  const reason =
    primary === null
      ? "no destructive pattern detected"
      : shared.findings
          .filter((finding) => finding.decision === primary.decision)
          .slice(0, 3)
          .map((finding) => finding.detail)
          .join("; ");

  return {
    decision,
    rule: primary?.rule ?? null,
    rules: [...new Set(shared.findings.map((finding) => finding.rule))],
    reason,
    findings: shared.findings,
    segments: shared.segments,
    targets: [...new Set(shared.targets)],
    bypassable: decision === "approval_required",
    cwd,
  };
}
