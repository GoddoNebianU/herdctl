import { HerdError } from "./errors";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runCommand(args: string[], cwd?: string): CommandResult {
  try {
    const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
    return {
      code: result.exitCode ?? 1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HerdError(`failed to run ${args[0]}: ${message}`);
  }
}

export function commandDetail(result: CommandResult): string {
  return (result.stderr.trim() || result.stdout.trim()).split("\n").slice(0, 4).join("\n");
}

export function mustRun(args: string[], action: string, cwd?: string): CommandResult {
  const result = runCommand(args, cwd);
  if (result.code !== 0) {
    const text = commandDetail(result);
    throw new HerdError(`${action} failed${text ? `: ${text}` : ` (exit ${result.code})`}`);
  }
  return result;
}
