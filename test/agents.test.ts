import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentsContent } from "../src/agents";
import { sha256 } from "../packages/core/src/index";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "herdctl-agents-"));
  dirs.push(home);
  const cli = join(import.meta.dir, "../src/cli.ts");
  return {
    home,
    path: join(home, ".omp/agent/AGENTS.md"),
    run: (...args: string[]) => Bun.spawnSync([process.execPath, cli, "agents", ...args], {
      cwd: home, env: { ...process.env, HOME: home },
    }),
  };
}

test("preview writes nothing and repeated installs keep a single optional block", () => {
  const { path, run } = fixture();
  expect(run("install", "--dry-run").exitCode).toBe(0);
  expect(existsSync(path)).toBe(false);
  expect(run("install").exitCode).toBe(0);
  const original = readFileSync(path, "utf8");
  expect(original).toContain("skill://herdctl");
  expect(run("install").exitCode).toBe(0);
  expect(run("update").exitCode).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(original);
});

test("existing preferences require opt-in and survive template updates", () => {
  const { home, run } = fixture();
  const file = join(home, "custom.md");
  const prefix = "# My preferences\r\nKeep this.";
  writeFileSync(file, prefix, { mode: 0o600 });
  expect(run("install", "--path", file).exitCode).toBe(1);
  expect(run("update", "--path", file).exitCode).toBe(1);
  expect(readFileSync(file, "utf8")).toBe(prefix);
  expect(run("install", "--append", "--path", file).exitCode).toBe(0);
  const installed = readFileSync(file, "utf8");
  expect(installed.startsWith(prefix)).toBe(true);
  const old = `${prefix}\n\n<!-- herdctl:begin sha256=${sha256("old")} -->\nold\n<!-- herdctl:end -->\n# More\n`;
  writeFileSync(file, old);
  expect(run("update", "--path", file).exitCode).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(installed + "# More\n");
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("refuses modified, malformed and duplicate sections or symlinks", () => {
  const { home, run, path } = fixture();
  const block = agentsContent("", "install", false);
  for (const value of [block.replace("omp", "custom"), block.slice(0, -8), block + block]) {
    expect(() => agentsContent(value, "update", false)).toThrow();
  }
  const link = join(home, "link");
  symlinkSync(path, link);
  expect(run("install", "--path", link).exitCode).toBe(1);
  expect(existsSync(path)).toBe(false);
});
