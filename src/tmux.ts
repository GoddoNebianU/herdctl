import { HerdError } from "./errors";

export interface Pane {
  session: string;
  windowIndex: number;
  windowName: string;
  paneIndex: number;
  paneId: string;
  pid: number;
  command: string;
  path: string;
  attached: boolean;
  createdAt?: number;
  title: string;
}

interface TmuxResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

const PANE_FORMAT = [
  "#{session_name}",
  "#{window_index}",
  "#{window_name}",
  "#{pane_index}",
  "#{pane_id}",
  "#{pane_pid}",
  "#{pane_current_command}",
  "#{pane_current_path}",
  "#{session_attached}",
  "#{session_created}",
  "#{pane_title}",
].join("\t");

export function tmux(args: string[], stdin?: string): TmuxResult {
  const proc = Bun.spawnSync(["tmux", ...args], {
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: proc.exitCode === 0,
    code: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

export function mustTmux(args: string[], stdin?: string): string {
  const result = tmux(args, stdin);
  if (!result.ok) {
    const detail = result.stderr.trim() || `exit ${result.code}`;
    throw new HerdError(`tmux ${args[0] ?? ""} failed: ${detail}`);
  }
  return result.stdout;
}

export function listPanes(): Pane[] {
  const result = tmux(["list-panes", "-a", "-F", PANE_FORMAT]);
  if (!result.ok) {
    if (/no server running|no sessions|error connecting/i.test(result.stderr)) return [];
    throw new HerdError(`tmux list-panes failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  const panes: Pane[] = [];
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const fields = line.split("\t");
    if (fields.length < 11) continue;
    panes.push({
      session: fields[0] ?? "",
      windowIndex: Number(fields[1]),
      windowName: fields[2] ?? "",
      paneIndex: Number(fields[3]),
      paneId: fields[4] ?? "",
      pid: Number(fields[5]),
      command: fields[6] ?? "",
      path: fields[7] ?? "",
      attached: fields[8] === "1",
      createdAt: Number(fields[9]),
      title: fields.slice(10).join("\t"),
    });
  }
  return panes;
}

export function capturePane(paneId: string, lines = 18, join = true): string {
  const args = ["capture-pane", "-p", "-t", paneId, "-S", `-${lines}`];
  if (join) args.push("-J");
  return mustTmux(args);
}

export function hasSession(name: string): boolean {
  return tmux(["has-session", "-t", name]).ok;
}

export async function sendText(paneId: string, text: string, enter = true): Promise<void> {
  const buffer = `herdctl-${process.pid}-${Date.now().toString(36)}`;
  mustTmux(["load-buffer", "-b", buffer, "-"], text);
  try {
    mustTmux(["paste-buffer", "-p", "-b", buffer, "-t", paneId]);
  } finally {
    tmux(["delete-buffer", "-b", buffer]);
  }
  if (enter) {
    await Bun.sleep(80);
    mustTmux(["send-keys", "-t", paneId, "Enter"]);
  }
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function newSession(
  name: string,
  dir: string,
  command: string,
  windowName?: string,
): string {
  const args = [
    "new-session",
    "-d",
    "-P",
    "-F",
    "#{session_name}:#{window_index}.#{pane_index}",
    "-s",
    name,
    "-c",
    dir,
  ];
  if (windowName) args.push("-n", windowName);
  args.push(command);
  return mustTmux(args).trim();
}

export function newWindow(
  group: string,
  name: string,
  dir: string,
  command: string,
): string {
  const target = mustTmux([
    "new-window",
    "-d",
    "-P",
    "-F",
    "#{session_name}:#{window_index}.#{pane_index}",
    "-t",
    group,
    "-n",
    name,
    "-c",
    dir,
    command,
  ]);
  return target.trim();
}

export function tmuxVersion(): string {
  const result = tmux(["-V"]);
  return result.ok ? result.stdout.trim() : "unavailable";
}
