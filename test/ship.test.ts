import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GITIGNORE_ENTRIES,
  gitignoreTemplate,
  inspectRepoReadiness,
  mitLicense,
  readmeScaffold,
  runShip,
} from "../src/ship";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(dir: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

describe("ship templates", () => {
  test("MIT license uses 2026 and the default holder", () => {
    const text = mitLicense();
    expect(text).toContain("MIT License");
    expect(text).toContain("Copyright (c) 2026 GoddoNebianU");
    expect(text).toContain("THE SOFTWARE IS PROVIDED");
    expect(mitLicense("Someone Else")).toContain("Copyright (c) 2026 Someone Else");
  });

  test("README scaffold is minimal and honest", () => {
    const text = readmeScaffold("demo", "A small demo.", "acme");
    expect(text).toContain("# demo\n");
    expect(text).toContain("A small demo.");
    expect(text).toContain("## Quick start");
    expect(text).toContain("https://github.com/acme/demo.git");
    expect(text).toContain("## License");
    expect(readmeScaffold("demo", undefined)).toContain("Source code for demo.");
  });

  test("gitignore covers build and herdctl artifacts", () => {
    const text = gitignoreTemplate();
    for (const entry of GITIGNORE_ENTRIES) expect(text).toContain(entry);
    expect(text.endsWith("\n")).toBe(true);
  });
});

describe("inspectRepoReadiness", () => {
  test("reports missing files, git, and origin", () => {
    const dir = tempDir("herdctl-ship-ready-");
    try {
      const empty = inspectRepoReadiness(dir);
      expect(empty.ready).toBe(false);
      expect(empty.git).toBe(false);
      expect(empty.issues).toEqual([
        "missing LICENSE",
        "missing README.md",
        "not a git repository",
      ]);

      writeFileSync(join(dir, "LICENSE"), mitLicense());
      writeFileSync(join(dir, "README.md"), readmeScaffold("demo", undefined));
      git(dir, "init", "-b", "main");

      const noOrigin = inspectRepoReadiness(dir);
      expect(noOrigin.git).toBe(true);
      expect(noOrigin.ready).toBe(false);
      expect(noOrigin.issues).toEqual(["no origin remote"]);

      git(dir, "remote", "add", "origin", "https://github.com/acme/demo.git");
      const ready = inspectRepoReadiness(dir);
      expect(ready.ready).toBe(true);
      expect(ready.origin).toBe("https://github.com/acme/demo.git");
      expect(ready.issues).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runShip", () => {
  test("dry-run plans every action without touching the directory", () => {
    const dir = tempDir("herdctl-ship-dry-");
    try {
      const result = runShip({
        dir,
        repo: "demo",
        description: "A small demo.",
        dryRun: true,
      });
      expect(result).toEqual({
        dir,
        repo: "demo",
        license: "would-create",
        readme: "would-create",
        gitignore: "would-create",
        gitInit: true,
        commit: null,
        pushed: false,
        url: "https://github.com/GoddoNebianU/demo",
      });
      expect(existsSync(join(dir, "LICENSE"))).toBe(false);
      expect(existsSync(join(dir, "README.md"))).toBe(false);
      expect(existsSync(join(dir, ".gitignore"))).toBe(false);
      expect(existsSync(join(dir, ".git"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dry-run keeps existing files and reports them", () => {
    const dir = tempDir("herdctl-ship-existing-");
    try {
      writeFileSync(join(dir, "LICENSE"), "custom license\n");
      writeFileSync(join(dir, "README.md"), "# custom\n");
      writeFileSync(join(dir, ".gitignore"), "custom\n");
      const result = runShip({ dir, repo: "demo", dryRun: true });
      expect(result.license).toBe("exists");
      expect(result.readme).toBe("exists");
      expect(result.gitignore).toBe("exists");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no-push writes templates and commits without GitHub", () => {
    const dir = tempDir("herdctl-ship-local-");
    try {
      git(dir, "init", "-b", "main");
      git(dir, "config", "user.name", "herdctl test");
      git(dir, "config", "user.email", "herdctl@example.com");

      const first = runShip({
        dir,
        repo: "demo",
        description: "A small demo.",
        noPush: true,
      });
      expect(first.license).toBe("created");
      expect(first.readme).toBe("created");
      expect(first.gitignore).toBe("created");
      expect(first.gitInit).toBe(false);
      expect(first.commit).toMatch(/^[0-9a-f]{7,}$/);
      expect(first.pushed).toBe(false);
      expect(first.url).toBe("https://github.com/GoddoNebianU/demo");

      expect(readFileSync(join(dir, "LICENSE"), "utf8")).toContain("2026 GoddoNebianU");
      const readme = readFileSync(join(dir, "README.md"), "utf8");
      expect(readme).toContain("# demo");
      expect(readme).toContain("A small demo.");
      expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(gitignoreTemplate());
      expect(git(dir, "log", "-1", "--pretty=%s").trim()).toBe("chore: publish demo");
      expect(git(dir, "status", "--porcelain")).toBe("");

      const second = runShip({ dir, repo: "demo", noPush: true });
      expect(second.license).toBe("exists");
      expect(second.readme).toBe("exists");
      expect(second.gitignore).toBe("exists");
      expect(second.commit).toBeNull();
      expect(second.pushed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("initializes main when the directory is not a repository", () => {
    const dir = tempDir("herdctl-ship-init-");
    const configDir = tempDir("herdctl-ship-config-");
    const configPath = join(configDir, "gitconfig");
    const previous = process.env.GIT_CONFIG_GLOBAL;
    try {
      writeFileSync(configPath, "[user]\n\tname = herdctl test\n\temail = herdctl@example.com\n");
      process.env.GIT_CONFIG_GLOBAL = configPath;
      const result = runShip({ dir, repo: "fresh", noPush: true });
      expect(result.gitInit).toBe(true);
      expect(result.commit).not.toBeNull();
      expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
      expect(git(dir, "log", "-1", "--pretty=%s").trim()).toBe("chore: publish fresh");
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
      rmSync(dir, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("rejects invalid repository names and missing directories", () => {
    const dir = tempDir("herdctl-ship-invalid-");
    try {
      expect(() => runShip({ dir, repo: "bad/name", dryRun: true })).toThrow("repo must be");
      expect(() => runShip({ dir: join(dir, "missing"), repo: "demo", dryRun: true })).toThrow(
        "not a directory",
      );
      expect(() => runShip({ dir, repo: "", dryRun: true })).toThrow("needs --repo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
