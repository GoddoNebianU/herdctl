/**
 * omp hook: append the pane id when this session reaches a terminal idle.
 *
 * Install with `omp --hook /path/to/herdctl/hooks/herdctl-idle.ts`, copy it to
 * `~/.omp/agent/hooks/post/`, or let `herdctl spawn ... --hook` load it.
 * `herdctl notify --hook` consumes the spool. The tmux title hook is preferred
 * for already-running sessions because it needs no restart.
 *
 * `herdctl spawn --ephemeral` sets HERD_AUTO_EXIT=1 and HERD_AGENT_NAME, so a
 * one-shot worker exits omp on its terminal turn and its single-command tmux
 * session disappears instead of lingering as an idle pane.
 */
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HookAPI } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";

function spoolPath(): string {
  if (process.env.HERDCTL_SPOOL) return process.env.HERDCTL_SPOOL;
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(base, "herdctl", "idle.panes");
}

function markerPath(name: string): string {
  const override = process.env.HERD_STATE_DIR;
  const base =
    override ??
    join(
      process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
      "herdctl",
      "orchestration",
    );
  return join(base, "sessions", `${name}.json`);
}

export default function herdctlIdleHook(pi: HookAPI) {
  pi.on("agent_end", (event) => {
    if (event.willContinue || event.awaitingAsyncWork) return;

    const pane = process.env.TMUX_PANE;
    if (pane) {
      const spool = spoolPath();
      mkdirSync(dirname(spool), { recursive: true });
      appendFileSync(spool, `${pane}\n`);
    }

    if (process.env.HERD_AUTO_EXIT !== "1") return;
    const name = process.env.HERD_AGENT_NAME;
    if (name) {
      const marker = markerPath(name);
      if (existsSync(marker)) rmSync(marker, { force: true });
    }
    setTimeout(() => process.exit(0), 100);
  });
}
