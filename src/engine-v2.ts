/**
 * Experimental orchestration v2 entry point (WP-3).
 *
 * The target architecture lives in docs/ORCHESTRATION-V2-RFC.md. WP-3 provides
 * the daemon, JSON-RPC and read commands. The embedded host registers the plan
 * in the v2 store but does not schedule or execute nodes; that is WP-5. This
 * function reports the missing scheduler and exits blocked rather than
 * pretending a run happened.
 */
import { join } from "node:path";
import { EmbeddedHost } from "../packages/daemon/src/index";
import type { Plan } from "./plan";
import { stateRoot } from "./plan";
import type { RunSummary } from "./runner";
import { planDocument } from "./v2";

export interface RunPlanV2Options {
  /** Validate and report only; create no store and register nothing. */
  dryRun?: boolean;
}

export async function runPlanV2(
  plan: Plan,
  planFile: string,
  options: RunPlanV2Options = {},
): Promise<RunSummary> {
  const dbPath = join(stateRoot(), "events.db");
  const summary = (dryRun: boolean, error: string): RunSummary => ({
    dryRun,
    project: plan.project,
    planFile,
    statePath: dbPath,
    actions: [],
    completed: [],
    failed: [],
    blocked: [],
    lockConflicts: [],
    error,
    exitCode: 3,
  });
  if (options.dryRun === true) {
    return summary(
      true,
      "the v2 scheduler is not implemented yet (WP-5); nothing was registered or executed",
    );
  }
  const host = EmbeddedHost.open({ dbPath });
  try {
    await host.call("plan.register", { plan: planDocument(plan), path: planFile });
    return summary(
      false,
      "the v2 scheduler is not implemented yet (WP-5); the plan was registered in the v2 " +
        "store and no nodes were executed",
    );
  } finally {
    host.close();
  }
}
