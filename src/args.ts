import { HerdError } from "./errors";

export type FlagType = "bool" | "value";

export interface FlagSpec {
  type: FlagType;
  alias?: string;
}

export interface ParsedArgs {
  flags: Record<string, string | boolean | undefined>;
  positionals: string[];
}

export function parseArgs(argv: string[], spec: Record<string, FlagSpec>): ParsedArgs {
  const byAlias = new Map<string, string>();
  for (const [name, entry] of Object.entries(spec)) {
    if (entry.alias) byAlias.set(entry.alias, name);
  }

  const flags: Record<string, string | boolean | undefined> = {};
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }

    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }

    let name: string;
    let inlineValue: string | undefined;
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equals = body.indexOf("=");
      name = equals === -1 ? body : body.slice(0, equals);
      if (equals !== -1) inlineValue = body.slice(equals + 1);
    } else {
      const alias = token.slice(1);
      const mapped = byAlias.get(alias);
      if (!mapped) throw new HerdError(`unknown flag -${alias}`);
      name = mapped;
    }

    const entry = spec[name];
    if (!entry) throw new HerdError(`unknown flag --${name}`);

    if (entry.type === "bool") {
      if (inlineValue !== undefined) {
        throw new HerdError(`flag --${name} does not take a value`);
      }
      flags[name] = true;
      continue;
    }

    if (inlineValue !== undefined) {
      flags[name] = inlineValue;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) throw new HerdError(`flag --${name} needs a value`);
    flags[name] = value;
    index += 1;
  }

  return { flags, positionals };
}

export function stringFlag(flags: ParsedArgs["flags"], name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

export function numberFlag(flags: ParsedArgs["flags"], name: string, defaultValue: number): number {
  const value = flags[name];
  if (typeof value !== "string") return defaultValue;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new HerdError(`flag --${name} needs a non-negative number`);
  }
  return parsed;
}
