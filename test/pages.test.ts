import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAGES_WORKFLOW, inspectViteBase, runPages } from "../src/pages";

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

function initRepo(origin = true): string {
  const dir = tempDir("herdctl-pages-");
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "herdctl test");
  git(dir, "config", "user.email", "herdctl@example.com");
  if (origin) git(dir, "remote", "add", "origin", "https://github.com/acme/demo.git");
  return dir;
}

describe("pages workflow", () => {
  test("contains the Bun, Vite, artifact, and deploy steps", () => {
    expect(PAGES_WORKFLOW).toContain("bun install --frozen-lockfile");
    expect(PAGES_WORKFLOW).toContain("bun run build");
    expect(PAGES_WORKFLOW).toContain("touch dist/.nojekyll");
    expect(PAGES_WORKFLOW).toContain("actions/configure-pages@v5");
    expect(PAGES_WORKFLOW).toContain("path: dist");
    expect(PAGES_WORKFLOW).toContain("actions/deploy-pages@v4");
    expect(PAGES_WORKFLOW).toContain("contents: read");
    expect(PAGES_WORKFLOW).toContain("pages: write");
    expect(PAGES_WORKFLOW).toContain("id-token: write");
    expect(PAGES_WORKFLOW).toContain("workflow_dispatch:");
    expect(PAGES_WORKFLOW).toContain("group: pages");
    expect(PAGES_WORKFLOW).toContain("${{ steps.deployment.outputs.page_url }}");
  });

  test("warns about Vite configs without a relative base", () => {
    const dir = tempDir("herdctl-pages-vite-");
    try {
      expect(inspectViteBase(dir)).toEqual([]);
      writeFileSync(join(dir, "vite.config.ts"), "export default { base: '/' }\n");
      expect(inspectViteBase(dir)).toHaveLength(1);
      expect(inspectViteBase(dir)[0]).toContain("relative base");
      writeFileSync(join(dir, "vite.config.ts"), "export default { base: './' }\n");
      expect(inspectViteBase(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dry-run plans without writing or committing", () => {
    const dir = initRepo();
    try {
      writeFileSync(join(dir, "vite.config.ts"), "export default { base: '/' }\n");
      const result = runPages({ dir, repo: "demo", owner: "acme", dryRun: true });
      expect(result.workflow).toBe("would-create");
      expect(result.commit).toBeNull();
      expect(result.pushed).toBe(false);
      expect(result.pages).toBe("would-enable");
      expect(result.url).toBe("https://acme.github.io/demo/");
      expect(result.warnings.join("\n")).toContain("relative base");
      expect(existsSync(join(dir, ".github"))).toBe(false);
      expect(git(dir, "status", "--porcelain", "--", ".github")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("creates and commits the workflow locally with no-push", () => {
    const dir = initRepo();
    try {
      const result = runPages({ dir, repo: "demo", owner: "acme", noPush: true });
      expect(result.workflow).toBe("created");
      expect(result.commit).toMatch(/^[0-9a-f]{7,}$/);
      expect(result.pushed).toBe(false);
      expect(result.pages).toBe("skipped");
      expect(readFileSync(join(dir, ".github", "workflows", "pages.yml"), "utf8")).toBe(
        PAGES_WORKFLOW,
      );
      expect(git(dir, "log", "-1", "--pretty=%s").trim()).toBe(
        "ci: add GitHub Pages workflow",
      );
      expect(git(dir, "status", "--porcelain")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves an existing workflow unless forced", () => {
    const dir = initRepo();
    const path = join(dir, ".github", "workflows", "pages.yml");
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      writeFileSync(path, "name: custom\n");
      const result = runPages({ dir, repo: "demo", owner: "acme", noPush: true });
      expect(result.workflow).toBe("exists");
      expect(result.commit).toBeNull();
      expect(result.warnings.join("\n")).toContain("use --force");
      expect(readFileSync(path, "utf8")).toBe("name: custom\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("force overwrites and commits the workflow", () => {
    const dir = initRepo();
    const path = join(dir, ".github", "workflows", "pages.yml");
    try {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      writeFileSync(path, "name: custom\n");
      const result = runPages({
        dir,
        repo: "demo",
        owner: "acme",
        noPush: true,
        force: true,
      });
      expect(result.workflow).toBe("overwritten");
      expect(result.commit).not.toBeNull();
      expect(readFileSync(path, "utf8")).toBe(PAGES_WORKFLOW);
      expect(git(dir, "log", "-1", "--pretty=%s").trim()).toBe(
        "ci: update GitHub Pages workflow",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validates the directory, repository, but not the network in dry-run", () => {
    const plain = tempDir("herdctl-pages-plain-");
    const noOrigin = initRepo(false);
    const withOrigin = initRepo();
    try {
      expect(() => runPages({ dir: join(plain, "missing"), repo: "demo", dryRun: true })).toThrow(
        "not a directory",
      );
      expect(() => runPages({ dir: plain, repo: "demo", dryRun: true })).toThrow(
        "not a git repository",
      );
      expect(() => runPages({ dir: noOrigin, repo: "demo", dryRun: true })).toThrow(
        "no origin remote",
      );
      expect(() => runPages({ dir: withOrigin, repo: "bad/name", dryRun: true })).toThrow(
        "repo must be",
      );
    } finally {
      rmSync(plain, { recursive: true, force: true });
      rmSync(noOrigin, { recursive: true, force: true });
      rmSync(withOrigin, { recursive: true, force: true });
    }
  });
});
