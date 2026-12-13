/**
 * omp hook: append the pane id when this session reaches a terminal idle.
 *
 * Install with `omp --hook /path/to/herdctl/hooks/herdctl-idle.ts`, copy it to
 * `~/.omp/agent/hooks/post/`, or let `herdctl spawn ... --hook` load it.
 * `herdctl notify --hook` consumes the spool. The tmux title hook is preferred
 * for already-running sessions because it needs no restart.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HookAPI } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";

function spoolPath(): string {
  if (process.env.HERDCTL_SPOOL) return process.env.HERDCTL_SPOOL;
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(base, "herdctl", "idle.panes");
}

export default function herdctlIdleHook(pi: HookAPI) {
  pi.on("agent_end", (event) => {
    if (event.willContinue || event.awaitingAsyncWork) return;
    const pane = process.env.TMUX_PANE;
    if (!pane) return;
    const spool = spoolPath();
    mkdirSync(dirname(spool), { recursive: true });
    appendFileSync(spool, `${pane}\n`);
  });
}
