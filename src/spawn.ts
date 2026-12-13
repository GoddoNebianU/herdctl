import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { HerdError } from "./errors";
import { hasSession, newSession, newWindow, shellQuote } from "./tmux";

export interface SpawnOptions {
  name: string;
  dir: string;
  prompt?: string;
  brief?: string;
  group?: string;
  windowName?: string;
  model?: string;
  hook?: string;
  autoApprove?: boolean;
}

export interface SpawnResult {
  name: string;
  target: string;
  dir: string;
  prompt: string;
  command: string;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

/** Build and start the tmux + omp command. Shared by `herdctl spawn` and the runner. */
export function spawnAgent(options: SpawnOptions): SpawnResult {
  const { name } = options;
  if (!NAME_PATTERN.test(name)) {
    throw new HerdError("name must be 1-48 chars: letters, digits, dot, underscore, dash");
  }

  const dir = resolve(options.dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new HerdError(`--dir is not a directory: ${dir}`);
  }

  if (options.prompt && options.brief) throw new HerdError("use --brief or --prompt, not both");
  if (!options.prompt && !options.brief) {
    throw new HerdError("spawn needs --brief FILE or --prompt TEXT");
  }

  let prompt: string;
  if (options.brief) {
    const briefPath = options.brief.startsWith("/") ? options.brief : join(dir, options.brief);
    if (!existsSync(briefPath)) throw new HerdError(`brief not found: ${briefPath}`);
    prompt = `Read ${options.brief} in this folder and execute it end to end. Work autonomously: do not ask questions, make reasonable decisions, and do not stop until the deliverable is complete and verified.`;
  } else {
    prompt = options.prompt!;
  }

  const commandParts = ["omp"];
  if (options.autoApprove !== false) commandParts.push("--auto-approve");
  if (options.model) commandParts.push("--model", shellQuote(options.model));
  if (options.hook) {
    const hookPath = resolve(options.hook);
    if (!existsSync(hookPath)) throw new HerdError(`hook not found: ${hookPath}`);
    commandParts.push("--hook", shellQuote(hookPath));
  }
  commandParts.push(shellQuote(prompt));
  const command = commandParts.join(" ");

  const windowName = options.windowName ?? name;
  let target: string;
  if (options.group) {
    if (hasSession(options.group)) {
      target = newWindow(options.group, windowName, dir, command);
    } else {
      target = newSession(options.group, dir, command, windowName);
    }
  } else {
    if (hasSession(name)) throw new HerdError(`tmux session "${name}" already exists`);
    target = newSession(name, dir, command, windowName);
  }

  return { name, target, dir, prompt, command };
}
