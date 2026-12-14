import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HerdError } from "./errors";
import { listPreferences, planBudgetFromEntries } from "./prefs";
import { validatePlan, type PlanValidation } from "../packages/core/src/plan";

export * from "../packages/core/src/plan";

export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HERD_STATE_DIR;
  if (override) return resolve(override);
  const dataHome =
    env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0
      ? env.XDG_DATA_HOME
      : join(env.HOME || homedir(), ".local", "share");
  return join(dataHome, "herdctl", "orchestration");
}

export function defaultPlanPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateRoot(env), "plans", "default.json");
}

export function resolvePlanPath(
  explicit?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicit) return resolve(explicit);
  const fromEnv = env.HERD_PLAN;
  if (fromEnv) return resolve(fromEnv);
  return defaultPlanPath(env);
}

export interface LoadedPlan {
  path: string;
  validation: PlanValidation;
}

export function loadPlan(path = resolvePlanPath()): LoadedPlan {
  const resolved = resolve(path);
  if (!existsSync(resolved)) {
    throw new HerdError(
      `no plan file at ${resolved}; pass --file PATH or set HERD_PLAN (default: ${defaultPlanPath()})`,
    );
  }
  let text: string;
  try {
    text = readFileSync(resolved, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HerdError(`failed to read ${resolved}: ${message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      path: resolved,
      validation: {
        plan: null,
        errors: [
          {
            code: "invalid_json",
            message: `invalid JSON in ${resolved}: ${message}`,
          },
        ],
        warnings: [],
      },
    };
  }
  const budgetDefaults = planBudgetFromEntries(listPreferences().entries);
  return { path: resolved, validation: validatePlan(value, budgetDefaults) };
}
