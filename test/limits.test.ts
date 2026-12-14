import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildInstructions,
  checkSessionContract,
  defaultSkillPath,
  settingsInvariant,
} from "../src/instructions";
import { SETTLE_MINUTES_KEY } from "../src/prefs";
import { resolveSettleMinutes } from "../src/run";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "herdctl-limits-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writePreferences(dir: string, settleMinutes: unknown): string {
  const path = join(dir, "preferences.json");
  writeFileSync(path, JSON.stringify({ [SETTLE_MINUTES_KEY]: settleMinutes }));
  return path;
}

function runCli(args: string[], cwd: string, extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      [
        "HERD_STATE_DIR",
        "HERD_PLAN",
        "HERD_DB",
        "HERD_SOCKET",
        "XDG_DATA_HOME",
        "HERDCTL_PREFERENCES_PATH",
        "HERD_SETTLE_MINUTES",
      ].includes(key)
    ) {
      continue;
    }
    env[key] = value;
  }
  env.NO_COLOR = "1";
  env.HERDCTL_PREFERENCES_PATH = join(cwd, "preferences.json");
  Object.assign(env, extraEnv);
  const result = Bun.spawnSync([process.execPath, "run", CLI, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe("settle minutes precedence", () => {
  test("flag, then environment, then preference, then 15", () => {
    withTemp((dir) => {
      const path = writePreferences(dir, 7);
      expect(resolveSettleMinutes({ flag: "4", env: { HERD_SETTLE_MINUTES: "9" }, preferencesPath: path })).toBe(4);
      expect(resolveSettleMinutes({ env: { HERD_SETTLE_MINUTES: "9" }, preferencesPath: path })).toBe(9);
      expect(resolveSettleMinutes({ env: {}, preferencesPath: path })).toBe(7);
      expect(resolveSettleMinutes({ env: {}, preferencesPath: join(dir, "missing.json") })).toBe(15);
    });
  });

  test("refuses non-positive and non-numeric budgets instead of clamping", () => {
    withTemp((dir) => {
      expect(() => resolveSettleMinutes({ flag: "0", env: {} })).toThrow("positive number of minutes");
      expect(() => resolveSettleMinutes({ env: { HERD_SETTLE_MINUTES: "-2" } })).toThrow(
        "HERD_SETTLE_MINUTES needs a positive number of minutes",
      );
      const invalid = writePreferences(dir, 0);
      expect(() => resolveSettleMinutes({ env: {}, preferencesPath: invalid })).toThrow(
        SETTLE_MINUTES_KEY,
      );
      const notANumber = writePreferences(dir, "soon");
      expect(() => resolveSettleMinutes({ env: {}, preferencesPath: notANumber })).toThrow(
        SETTLE_MINUTES_KEY,
      );
    });
  });
});

describe("instructions limits", () => {
  test("advertises the defaults", () => {
    withTemp((dir) => {
      const report = buildInstructions(join(dir, "missing.json"));
      expect(report.limits).toEqual({
        settleMinutes: 15,
        planBudget: { maxTurns: 90, maxMinutes: 30 },
        supervisor: "one scheduler per state root",
        worktreeTemplate: "<state>/runs/<project>/<node>/<attempt>/wt",
        checkTimeoutMs: 600000,
      });
    });
  });

  test("reports the configured settle minutes", () => {
    withTemp((dir) => {
      const report = buildInstructions(writePreferences(dir, 6));
      expect(report.limits.settleMinutes).toBe(6);
    });
  });

  test("reports configured plan budget preferences", () => {
    withTemp((dir) => {
      const path = join(dir, "preferences.json");
      writeFileSync(
        path,
        JSON.stringify({
          "orchestration.plan.maxTurns": 120,
          "orchestration.plan.maxMinutes": 45,
        }),
      );
      expect(buildInstructions(path).limits.planBudget).toEqual({
        maxTurns: 120,
        maxMinutes: 45,
      });
    });
  });
});

describe("session contract drift", () => {
  test("a missing or empty contract has no findings", () => {
    withTemp((dir) => {
      const empty = join(dir, "empty.md");
      writeFileSync(empty, "  \n");
      expect(
        checkSessionContract({
          agents: join(dir, "missing.md"),
          skill: empty,
          preferencesPath: join(dir, "preferences.json"),
        }),
      ).toEqual([]);
    });
  });

  test("an agreeing contract stays quiet", () => {
    withTemp((dir) => {
      const agents = join(dir, "AGENTS.md");
      writeFileSync(
        agents,
        [
          "# Rules",
          "Change policy: run `herdctl prefs get change.policy`; never restate it here.",
          "Limits: settle budget 15 minutes; max_turns 90; max_minutes 30.",
        ].join("\n"),
      );
      expect(
        checkSessionContract({
          agents,
          preferencesPath: join(dir, "preferences.json"),
        }),
      ).toEqual([]);
    });
  });

  test("flags a restated change policy without the preference pointer", () => {
    withTemp((dir) => {
      const agents = join(dir, "AGENTS.md");
      writeFileSync(agents, "# Change policy\nAlways ask before pushing.\n");
      const findings = checkSessionContract({
        agents,
        preferencesPath: join(dir, "preferences.json"),
      });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain("restates the change policy");
      expect(findings[0]).toContain("herdctl prefs get change.policy");
    });
  });

  test("flags a settle number that contradicts the effective budget", () => {
    withTemp((dir) => {
      const agents = join(dir, "AGENTS.md");
      writeFileSync(agents, "Limits: settle budget 10 minutes.\n");
      const path = join(dir, "preferences.json");
      expect(checkSessionContract({ agents, preferencesPath: path })).toHaveLength(1);
      expect(checkSessionContract({ agents, preferencesPath: path })[0]).toContain("contradicts");

      const configured = writePreferences(dir, 10);
      expect(checkSessionContract({ agents, preferencesPath: configured })).toEqual([]);
    });
  });

  test("flags plan budget numbers in the shipped skill that contradict the limits", () => {
    withTemp((dir) => {
      const skill = join(dir, "SKILL.md");
      writeFileSync(skill, "## Budget\n- max_turns: 12\n- max_minutes: 5\n");
      const findings = checkSessionContract({
        skill,
        preferencesPath: join(dir, "preferences.json"),
      });
      expect(findings).toHaveLength(2);
      expect(findings.join("\n")).toContain("max turns 12 contradicts the effective limit 90");
      expect(findings.join("\n")).toContain("max minutes 5 contradicts the effective limit 30");
    });
  });

  test("flags a referenced preference key that does not exist", () => {
    withTemp((dir) => {
      const skill = join(dir, "SKILL.md");
      writeFileSync(skill, "Run `herdctl prefs get games.absent` before shipping.\n");
      const findings = checkSessionContract({
        skill,
        preferencesPath: join(dir, "preferences.json"),
      });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain('preference "games.absent" does not exist');
    });
  });

  test("flags a bare preference key that does not exist", () => {
    withTemp((dir) => {
      const agents = join(dir, "AGENTS.md");
      writeFileSync(agents, "Set orchestration.run.nope to 5.\n");
      const findings = checkSessionContract({
        agents,
        preferencesPath: join(dir, "preferences.json"),
      });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain('preference "orchestration.run.nope" does not exist');
    });
  });

  test("accepts bare known preference keys and file-like dotted names", () => {
    withTemp((dir) => {
      const agents = join(dir, "AGENTS.md");
      writeFileSync(
        agents,
        [
          "The settle key is orchestration.run.settleMinutes.",
          "The language key is games.ui.defaultLanguage.",
          "Read plan.json and manifest.json before running.",
        ].join("\n"),
      );
      expect(
        checkSessionContract({ agents, preferencesPath: join(dir, "preferences.json") }),
      ).toEqual([]);
    });
  });

  test("accepts the pointer's change.policy preference as existing", () => {
    withTemp((dir) => {
      const agents = join(dir, "AGENTS.md");
      writeFileSync(agents, "Run `herdctl prefs get change.policy`.\n");
      expect(
        checkSessionContract({
          agents,
          preferencesPath: join(dir, "preferences.json"),
        }),
      ).toEqual([]);
    });
  });
});

describe("doctor settings invariant", () => {
  test("accepts the default and positive finite values", () => {
    withTemp((dir) => {
      const missing = settingsInvariant(join(dir, "missing.json"));
      expect(missing.ok).toBe(true);
      expect(missing.detail).toContain(`${SETTLE_MINUTES_KEY} = 15 (default)`);
      expect(settingsInvariant(writePreferences(dir, 2.5)).ok).toBe(true);
    });
  });

  test("fails closed on zero, negatives and non-numbers", () => {
    withTemp((dir) => {
      for (const value of [0, -3, "fifteen"]) {
        const report = settingsInvariant(writePreferences(dir, value));
        expect(report.ok).toBe(false);
        expect(report.name).toBe("preferences");
        expect(report.diagnosis[0]?.code).toBe("preference_invalid");
      }
    });
  });
});

describe("instructions CLI", () => {
  test("--json exposes the limits payload", () => {
    withTemp((dir) => {
      writePreferences(dir, 7);
      const result = runCli(["instructions", "--json"], dir);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout) as {
        limits: { settleMinutes: number; planBudget: { maxTurns: number; maxMinutes: number } };
      };
      expect(report.limits.settleMinutes).toBe(7);
      expect(report.limits.planBudget).toEqual({ maxTurns: 90, maxMinutes: 30 });
    });
  });

  test("--check is quiet and exits 0 when the contract agrees", () => {
    withTemp((dir) => {
      const result = runCli(
        ["instructions", "--check", "--agents", "/dev/null", "--skill", "/dev/null"],
        dir,
      );
      expect({ code: result.code, stdout: result.stdout, stderr: result.stderr }).toEqual({
        code: 0,
        stdout: "",
        stderr: "",
      });
    });
  });

  test("--check prints one line per finding and exits 1", () => {
    withTemp((dir) => {
      writeFileSync(
        join(dir, "AGENTS.md"),
        [
          "# Rules",
          "## Change policy",
          "Always ask me before changing anything.",
          "settle budget: 10 minutes",
          "Run `herdctl prefs get games.nope`.",
        ].join("\n"),
      );
      const result = runCli(["instructions", "--check", "--skill", "/dev/null"], dir);
      expect(result.code).toBe(1);
      const lines = result.stdout.trim().split("\n");
      expect(lines).toHaveLength(3);
      expect(lines.join("\n")).toContain("restates the change policy");
      expect(lines.join("\n")).toContain("settle budget in minutes 10 contradicts");
      expect(lines.join("\n")).toContain('preference "games.nope" does not exist');
      expect(result.stderr).toBe("");
    });
  });

  test("--check prints the paths it actually read in every finding", () => {
    withTemp((dir) => {
      const agents = join(dir, "custom-agents.md");
      const skill = join(dir, "custom-skill.md");
      writeFileSync(agents, "Run `herdctl prefs get games.nope`.\n");
      writeFileSync(skill, "Limits: settle budget 10 minutes.\n");
      const result = runCli(["instructions", "--check", "--agents", agents, "--skill", skill], dir);
      expect(result.code).toBe(1);
      const output = result.stdout.trim().split("\n");
      expect(output).toHaveLength(2);
      expect(output.join("\n")).toContain(agents);
      expect(output.join("\n")).toContain(skill);
      expect(output.join("\n")).not.toContain("skill/SKILL.md");
    });
  });

  test("ships a skill that agrees with the effective limits", () => {
    withTemp((dir) => {
      const result = runCli(
        ["instructions", "--check", "--agents", "/dev/null", "--skill", defaultSkillPath()],
        dir,
      );
      expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: "" });
    });
  });

  test("doctor --invariants validates the settle preference", () => {
    withTemp((dir) => {
      writePreferences(dir, 0);
      const result = runCli(
        ["doctor", "--invariants", "--store", join(dir, "events.db"), "--json"],
        dir,
      );
      expect(result.code).toBe(2);
      const report = JSON.parse(result.stdout) as {
        ok: boolean;
        invariants: Array<{ name: string; ok: boolean }>;
      };
      expect(report.ok).toBe(false);
      const settings = report.invariants.find((entry) => entry.name === "preferences");
      expect(settings?.ok).toBe(false);
      expect(result.stderr).toContain("invariant check failed");
      expect(result.stderr).toContain("preferences");
    });
  });
});
