/**
 * OS sandbox probe (RFC §4.13, §8).
 *
 * Availability is proven by running bwrap once, never inferred from a path
 * lookup alone. A failed or absent probe returns `mode: "none"` with the
 * reason, so callers can mark the attempt unsandboxed instead of claiming
 * isolation that is not active.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  SANDBOX_SCHEMA_VERSION,
  noSandboxAssessment,
  type SandboxAssessment,
} from "../../core/src/index";

export interface SandboxProbeOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  timeoutMs?: number;
}

function findExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  const path = env.PATH;
  if (path === undefined || path.length === 0) return null;
  for (const dir of path.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function readUsernsFlag(): boolean | null {
  try {
    const value = readFileSync("/proc/sys/kernel/unprivileged_userns_clone", "utf8").trim();
    return value === "1";
  } catch {
    // The file is distro-specific.
  }
  try {
    const value = Number(readFileSync("/proc/sys/user/max_user_namespaces", "utf8").trim());
    if (Number.isFinite(value)) return value > 0;
  } catch {
    // Old kernels and containers may hide it.
  }
  return null;
}

function usernsProbe(env: NodeJS.ProcessEnv, timeoutMs: number): boolean | null {
  const unshare = findExecutable("unshare", env);
  if (unshare === null) return readUsernsFlag();
  const result = spawnSync(unshare, ["--user", "--map-root-user", "true"], {
    env,
    timeout: timeoutMs,
    stdio: "ignore",
  });
  if (result.error !== undefined) return readUsernsFlag();
  return result.status === 0;
}

function runBwrap(
  bwrap: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): { ok: boolean; detail: string } {
  const result = spawnSync(bwrap, [...args], {
    env,
    timeout: timeoutMs,
    stdio: ["ignore", "ignore", "pipe"],
    killSignal: "SIGKILL",
  });
  if (result.error !== undefined) {
    return { ok: false, detail: result.error.message };
  }
  if (result.status === 0) return { ok: true, detail: "probe exited 0" };
  const stderr = result.stderr === null ? "" : String(result.stderr).trim().split("\n")[0] ?? "";
  return {
    ok: false,
    detail: `probe exited ${result.status ?? "null"}${stderr.length > 0 ? `: ${stderr}` : ""}`,
  };
}

export function probeSandbox(options: SandboxProbeOptions = {}): SandboxAssessment {
  const env = options.env ?? process.env;
  const checkedAt = (options.now ?? (() => new Date().toISOString()))();
  const timeoutMs = options.timeoutMs ?? 2000;
  const bwrap = findExecutable("bwrap", env);
  if (bwrap === null) {
    const assessment = noSandboxAssessment("bwrap is not on PATH", checkedAt);
    assessment.userNamespaces = usernsProbe(env, timeoutMs);
    return assessment;
  }

  const userNamespaces = usernsProbe(env, timeoutMs);
  const attempts = [
    ["--unshare-user", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"],
    ["--ro-bind", "/", "/", "--dev", "/dev", "true"],
  ];
  const reasons: string[] = [];
  for (const args of attempts) {
    const result = runBwrap(bwrap, args, env, timeoutMs);
    if (result.ok) {
      return {
        v: SANDBOX_SCHEMA_VERSION,
        mode: "bwrap",
        available: true,
        isolation: "os",
        bwrapPath: bwrap,
        userNamespaces,
        reasons: [`bwrap probe succeeded (${args.slice(0, 1).join(" ")})`, ...reasons],
        checkedAt,
      };
    }
    reasons.push(result.detail);
  }

  return {
    v: SANDBOX_SCHEMA_VERSION,
    mode: "none",
    available: false,
    isolation: "none",
    bwrapPath: bwrap,
    userNamespaces,
    reasons: [`bwrap is present but cannot create a namespace: ${reasons.join("; ")}`],
    checkedAt,
  };
}
