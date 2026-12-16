/**
 * Child process used by the WP-5 chaos and smoke suites.
 *
 * `--mode chaos` registers a small plan, starts the scheduler and waits to be
 * SIGKILLed; on restart it reconciles and runs to quiescence. `--mode host`
 * only hosts the daemon so the parent can drive the plan over JSON-RPC.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { planDocument } from "../../packages/core/src/index";
import { startDaemon } from "../../packages/daemon/src/index";
import { ScriptedExecutor } from "../../packages/scheduler/src/index";
import { makePlan } from "./scheduler-fixture";

const argv = process.argv.slice(2);
const flag = (name: string, defaultValue?: string): string => {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] !== undefined) return argv[index + 1]!;
  if (defaultValue !== undefined) return defaultValue;
  throw new Error(`missing --${name}`);
};

const mode = flag("mode", "chaos");
const dbPath = flag("db");
const stateDir = flag("state");
const socketPath = flag("socket");
const project = flag("project", "chaos");
const width = Number(flag("width", "2"));
const delayMs = Number(flag("delay", "60"));
const stopAfter = Number(flag("stop-after", "4"));
const repoRoot = flag("repo", process.cwd());
const readyPath = join(stateDir, "ready");

const executor = new ScriptedExecutor({ delayMs, name: "scripted" });
const daemon = await startDaemon({
  socketPath,
  dbPath,
  stateDir,
  repoRoot,
  executor,
  worktrees: mode === "host",
  schedulerConfig: {
    maxAgents: width,
    maxAgentsPerProject: width,
    allowConcurrentWorktrees: argv.includes("--allow-concurrent"),
    heartbeatMs: 20,
    leaseTtlMs: 400,
    tickMs: 3,
    drainMs: 0,
  },
  autoStartScheduler: false,
  now: () => new Date().toISOString(),
});

if (mode === "chaos") {
  const plan = makePlan(project, [
    { id: "a", checks: ["true"], stopAfter, onFail: "retry" },
    { id: "b", checks: ["true"], stopAfter, onFail: "retry" },
  ]);
  await daemon.call("plan.register", { plan: planDocument(plan) });
  await daemon.call("schedule.start");
}
writeFileSync(readyPath, `${process.pid}\n`);

const shutdown = (): void => {
  void daemon.stop().finally(() => process.exit(0));
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

if (mode === "chaos") {
  const terminal = new Set(["succeeded", "failed", "canceled", "skipped"]);
  const deadline = Date.now() + 6000;
  for (;;) {
    const status = daemon.core.scheduler.status();
    const tasks = await daemon.call<Array<{ state: string }>>("task.list", { project });
    if (
      status.active.length === 0 &&
      status.leases.length === 0 &&
      tasks.every((task) => terminal.has(task.state))
    ) {
      await daemon.stop();
      process.exit(0);
    }
    if (Date.now() >= deadline) {
      process.stderr.write("chaos worker did not settle\n");
      await daemon.stop();
      process.exit(3);
    }
    await Bun.sleep(2);
  }
} else {
  // Host mode: keep serving until the parent stops or kills the process.
  const stopped = Promise.withResolvers<void>();
  process.once("SIGTERM", () => stopped.resolve());
  process.once("SIGINT", () => stopped.resolve());
  await stopped.promise;
  await daemon.stop();
  process.exit(0);
}
