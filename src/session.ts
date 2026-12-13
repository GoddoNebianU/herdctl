import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateRoot } from "./plan";
import { shellQuote } from "./tmux";

export interface SessionMarker {
  name: string;
  dir: string;
  prompt: string;
  target?: string;
  ephemeral: true;
  createdAt: string;
}

export interface SpawnCommandOptions {
  prompt: string;
  autoApprove?: boolean;
  model?: string;
  hook?: string;
  ephemeral?: boolean;
  agentName?: string;
}

export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateRoot(env), "sessions");
}

export function sessionMarkerPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(sessionsDir(env), `${name}.json`);
}

export function writeSessionMarker(marker: SessionMarker, env: NodeJS.ProcessEnv = process.env): string {
  const path = sessionMarkerPath(marker.name, env);
  mkdirSync(sessionsDir(env), { recursive: true });
  writeFileSync(path, `${JSON.stringify(marker, null, 2)}\n`);
  return path;
}

export function readSessionMarker(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): SessionMarker | undefined {
  const path = sessionMarkerPath(name, env);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SessionMarker;
  } catch {
    return undefined;
  }
}

export function removeSessionMarker(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const path = sessionMarkerPath(name, env);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function buildSpawnCommand(options: SpawnCommandOptions): string {
  const parts: string[] = [];
  if (options.ephemeral) {
    parts.push("HERD_AUTO_EXIT=1");
    if (options.agentName) parts.push(`HERD_AGENT_NAME=${shellQuote(options.agentName)}`);
  }
  parts.push("omp");
  if (options.autoApprove) parts.push("--auto-approve");
  if (options.model) parts.push("--model", shellQuote(options.model));
  if (options.hook) parts.push("--hook", shellQuote(options.hook));
  parts.push(shellQuote(options.prompt));
  return parts.join(" ");
}
