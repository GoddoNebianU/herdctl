/**
 * Structured idle events (default off).
 *
 * On a terminal agent_end (not willContinue / awaitingAsyncWork) for a
 * top-level herd session, append one JSONL record to
 * `$HERD_IDLE_LOG` (default `~/.cache/herdctl/idle.jsonl`) and keep the legacy
 * `notify --hook` contract by appending `%pane` to the pane spool.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { detectHerdSession, idleLogPath, paneSpoolPath, type OmpAgentEndEvent, type OmpContext, type OmpExtensionAPI } from "./shared";

export interface IdleEvent {
  ts: string;
  pane: string | null;
  session: string;
  cwd: string;
  status: "idle";
  reason: string;
}

export function appendIdleEvent(event: IdleEvent, logPath: string, spoolPath: string): void {
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${JSON.stringify(event)}\n`);
  if (event.pane?.startsWith("%")) {
    mkdirSync(dirname(spoolPath), { recursive: true });
    appendFileSync(spoolPath, `${event.pane}\n`);
  }
}

export default function herdIdle(pi: OmpExtensionAPI): void {
  pi.on("agent_end", (event: OmpAgentEndEvent, ctx: OmpContext) => {
    if (event.willContinue || event.awaitingAsyncWork) return;
    if (ctx.agent.kind !== "main") return;
    if (!detectHerdSession(ctx.cwd).active) return;

    const sessionId = ctx.sessionManager.getSessionId();
    const eventRecord: IdleEvent = {
      ts: new Date().toISOString(),
      pane: process.env.TMUX_PANE ?? null,
      session: process.env.HERD_AGENT_NAME?.trim() || sessionId,
      cwd: ctx.cwd,
      status: "idle",
      reason: "agent_end",
    };
    try {
      appendIdleEvent(eventRecord, idleLogPath(), paneSpoolPath());
    } catch (error) {
      pi.logger.warn("herdctl idle event failed", { error: String(error) });
    }
  });
}
