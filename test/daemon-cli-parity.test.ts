import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { validatePlan, type Plan } from "../packages/core/src/index";
import {
  importLegacyState,
  openStore,
} from "../packages/store/src/index";
import { startDaemon, type Daemon } from "../packages/daemon/src/index";
import { planHash, statePathFor } from "../src/state";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const NOW = "2026-12-15T00:00:00.000Z";

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const action of cleanup.splice(0)) await action();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-parity-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function spawnCli(
  args: string[],
  cwd: string,
  extra: Record<string, string> = {},
): Promise<CliResult> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key === "HERD_STATE_DIR" ||
      key === "HERD_PLAN" ||
      key === "HERD_ENGINE" ||
      key === "HERD_SOCKET" ||
      key === "HERD_DB" ||
      key === "XDG_DATA_HOME"
    ) {
      continue;
    }
    env[key] = value;
  }
  env.NO_COLOR = "1";
  Object.assign(env, extra);
  const child = Bun.spawn([process.execPath, "run", CLI, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
}

function loadPlan(path: string): Plan {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  const validation = validatePlan(value);
  expect(validation.errors).toEqual([]);
  return validation.plan as Plan;
}

interface ParitySetup {
  dir: string;
  root: string;
  planPath: string;
  socketPath: string;
  dbPath: string;
  daemon: Daemon;
}

async function prepare(): Promise<ParitySetup> {
  const dir = tempDir();
  const root = join(dir, "state-root");
  mkdirSync(root, { recursive: true });
  const planPath = join(dir, "plan.json");
  writeFileSync(
    planPath,
    readFileSync(join(import.meta.dir, "fixtures", "legacy-plan-v1.json"), "utf8"),
  );
  const plan = loadPlan(planPath);
  const statePath = statePathFor(root, plan);
  mkdirSync(dirname(statePath), { recursive: true });
  const state = {
    version: 1,
    project: plan.project,
    planFile: planPath,
    planHash: planHash(plan),
    createdAt: NOW,
    updatedAt: NOW,
    nodes: {
      alpha: {
        status: "done",
        attempts: 2,
        startedAt: NOW,
        endedAt: NOW,
        checks: [
          {
            name: "unit",
            run: "bun test",
            exitCode: 0,
            startedAt: NOW,
            durationMs: 1200,
            log: null,
          },
        ],
        evidenceDir: "/tmp/herdctl-parity-evidence/alpha",
        lastError: null,
        worktree: null,
        branch: null,
        commit: null,
        session: null,
      },
      beta: {
        status: "failed",
        attempts: 1,
        startedAt: NOW,
        endedAt: NOW,
        checks: [
          {
            name: null,
            run: "bun run build",
            exitCode: 1,
            startedAt: NOW,
            durationMs: 3000,
            log: null,
          },
        ],
        evidenceDir: "/tmp/herdctl-parity-evidence/beta",
        lastError: "build failed",
        worktree: null,
        branch: null,
        commit: null,
        session: null,
      },
      gamma: {
        status: "pending",
        attempts: 0,
        startedAt: null,
        endedAt: null,
        checks: [],
        evidenceDir: null,
        lastError: null,
        worktree: null,
        branch: null,
        commit: null,
        session: null,
      },
    },
  };
  writeFileSync(statePath, JSON.stringify(state, null, 2));

  const dbPath = join(dir, "events.db");
  const store = openStore(dbPath, { now: () => NOW });
  try {
    importLegacyState(store, { state, plan, statePath, now: NOW });
  } finally {
    store.close();
  }

  const socketPath = join(dir, "daemon.sock");
  const daemon = await startDaemon({
    socketPath,
    dbPath,
    now: () => NOW,
    startedAt: NOW,
  });
  cleanup.push(() => daemon.stop());
  return { dir, root, planPath, socketPath, dbPath, daemon };
}

const V1_ENV = (setup: ParitySetup): Record<string, string> => ({
  HERD_STATE_DIR: setup.root,
});
const V2_ENV = (setup: ParitySetup): Record<string, string> => ({
  HERD_STATE_DIR: setup.root,
  HERD_ENGINE: "v2",
  HERD_SOCKET: setup.socketPath,
  HERD_DB: setup.dbPath,
});

describe("HERD_ENGINE=v2 read parity", () => {
  test("task list, status, show, next and logs match v1 after a v1 import", async () => {
    const setup = await prepare();
    const commands: string[][] = [
      ["task", "list"],
      ["task", "list", "--json"],
      ["task", "status"],
      ["task", "status", "--json"],
      ["task", "show", "alpha"],
      ["task", "show", "alpha", "--json"],
      ["task", "show", "beta"],
      ["task", "show", "gamma"],
      ["task", "next"],
      ["task", "next", "--json"],
      ["task", "logs", "alpha"],
      ["task", "logs", "beta"],
    ];
    for (const command of commands) {
      const v1 = await spawnCli([...command, "--file", setup.planPath], setup.dir, V1_ENV(setup));
      const v2 = await spawnCli([...command, "--file", setup.planPath], setup.dir, V2_ENV(setup));
      expect({
        command: command.join(" "),
        code: v2.code,
        stdout: v2.stdout,
        stderr: v2.stderr,
      }).toEqual({
        command: command.join(" "),
        code: v1.code,
        stdout: v1.stdout,
        stderr: v1.stderr,
      });
    }
  }, 30000);

  test("v1 remains the default and is identical to HERD_ENGINE=v1", async () => {
    const setup = await prepare();
    const args = ["task", "list", "--file", setup.planPath];
    const defaultRun = await spawnCli(args, setup.dir, { HERD_STATE_DIR: setup.root });
    const explicitV1 = await spawnCli(args, setup.dir, {
      HERD_STATE_DIR: setup.root,
      HERD_ENGINE: "v1",
    });
    expect(explicitV1).toEqual(defaultRun);
  });

  test("status --porcelain is untouched by HERD_ENGINE=v2", async () => {
    const setup = await prepare();
    const v1 = await spawnCli(["status", "--porcelain"], setup.dir, V1_ENV(setup));
    const v2 = await spawnCli(["status", "--porcelain"], setup.dir, V2_ENV(setup));
    expect(v2).toEqual(v1);
  });
});
