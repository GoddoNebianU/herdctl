import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import template from "../examples/AGENTS.md" with { type: "text" };
import { sha256 } from "../packages/core/src/index";
import { parseArgs, stringFlag } from "./args";
import { HerdError } from "./errors";

const HELP = `Usage: herdctl agents install [--append] [--path FILE] [--dry-run]
       herdctl agents update [--path FILE] [--dry-run]

Install the optional omp instructions in ~/.omp/agent/AGENTS.md.
Use --append to add a managed section to an existing file.
Update replaces only an unmodified managed section. Install the skill separately.`;

const begin = "<!-- herdctl:begin";
const end = "<!-- herdctl:end -->";

export function agentsContent(current: string, action: "install" | "update", append: boolean): string {
  const body = template.trimEnd();
  const block = `${begin} sha256=${sha256(body)} -->\n${body}\n${end}`;
  if (!current.includes(begin) && !current.includes(end)) {
    if (action === "update") throw new HerdError("no managed section found; use agents install");
    if (current && !append) throw new HerdError("existing instructions preserved; use --append to add the template");
    return current + (current ? "\n\n" : "") + block + "\n";
  }

  const match = /<!-- herdctl:begin sha256=([a-f0-9]{64}) -->\n([\s\S]*?)\n<!-- herdctl:end -->/.exec(current);
  if (!match || current.split(begin).length !== 2 || current.split(end).length !== 2) {
    throw new HerdError("malformed or duplicate herdctl section; file unchanged");
  }
  if (sha256(match[2]!) !== match[1]) throw new HerdError("managed instructions were edited; file unchanged");
  if (action === "install" && match[0] !== block) throw new HerdError("template already installed; use agents update");
  return current.slice(0, match.index) + block + current.slice(match.index + match[0].length);
}

export function cmdAgents(argv: string[]): void {
  const { flags, positionals } = parseArgs(argv, {
    help: { type: "bool", alias: "h" },
    path: { type: "value" },
    append: { type: "bool" },
    "dry-run": { type: "bool" },
  });
  if (flags.help) return console.log(HELP);
  const [action] = positionals;
  if (positionals.length !== 1 || (action !== "install" && action !== "update")) throw new HerdError(HELP);
  if (flags.append && action !== "install") throw new HerdError("--append is only valid for install");
  const path = stringFlag(flags, "path") ?? join(homedir(), ".omp", "agent", "AGENTS.md");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new HerdError(`expected a regular file at ${path}; use --path for a symlink target`);
  const current = stat ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) : "";
  const next = agentsContent(current, action, Boolean(flags.append));
  if (current === next) return console.log(`unchanged: ${path}`);
  if (flags["dry-run"]) return console.log(`would ${action}: ${path}\n${template.trimEnd()}`);

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!stat) {
    writeFileSync(path, next, { flag: "wx", mode: 0o600 });
  } else {
    const temp = join(dirname(path), `.herdctl-${randomUUID()}.tmp`);
    writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
    try {
      chmodSync(temp, stat.mode & 0o777);
      if (lstatSync(path).ino !== stat.ino || readFileSync(path, "utf8") !== current) {
        throw new HerdError("instructions changed during installation; retry");
      }
      renameSync(temp, path);
    } finally {
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
    }
  }
  console.log(`${action === "install" ? "installed" : "updated"}: ${path}`);
}
