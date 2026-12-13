import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HerdError } from "./errors";
import { commandDetail, mustRun, runCommand } from "./exec";
import { DEFAULT_OWNER, ensureGhAuthenticated, inspectRepoReadiness } from "./ship";

export const PAGES_WORKFLOW = `name: pages

on:
  push:
    branches:
      - main
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: false

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest
      - run: bun install --frozen-lockfile
      - run: bun run build
      - run: touch dist/.nojekyll
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: dist
  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - name: Deploy
        id: deployment
        uses: actions/deploy-pages@v4
`;

export const VITE_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
  "vite.config.mts",
  "vite.config.cts",
];

export interface PagesOptions {
  dir?: string;
  repo: string;
  owner?: string;
  dryRun?: boolean;
  noPush?: boolean;
  force?: boolean;
}

export type WorkflowAction =
  | "created"
  | "overwritten"
  | "exists"
  | "would-create"
  | "would-overwrite";

export type PagesAction = "enabled" | "updated" | "already" | "skipped" | "would-enable";

export interface PagesResult {
  dir: string;
  repo: string;
  owner: string;
  workflow: WorkflowAction;
  commit: string | null;
  pushed: boolean;
  pages: PagesAction;
  url: string;
  warnings: string[];
}

function validateRepoName(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)) {
    throw new HerdError(
      `repo must be 1-100 chars: letters, digits, dot, underscore, dash (got "${value}")`,
    );
  }
}

function validateOwner(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(value)) {
    throw new HerdError(`owner must be 1-100 chars: letters, digits, dash (got "${value}")`);
  }
}

function git(dir: string, args: string[], action: string): string {
  return mustRun(["git", "-C", dir, ...args], action).stdout;
}

function currentCommit(dir: string): string | null {
  const result = runCommand(["git", "-C", dir, "rev-parse", "--short", "HEAD"]);
  return result.code === 0 ? result.stdout.trim() || null : null;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function objectUrl(data: Record<string, unknown> | undefined): string | undefined {
  return typeof data?.html_url === "string" ? data.html_url : undefined;
}

function isNotFound(result: { stdout: string; stderr: string }): boolean {
  return /HTTP 404|not found/i.test(`${result.stderr}\n${result.stdout}`);
}

export function inspectViteBase(dir: string): string[] {
  const warnings: string[] = [];
  for (const name of VITE_CONFIG_FILES) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    if (!/base\s*:\s*['"]\.\/['"]/.test(text)) {
      warnings.push(
        `${name} has no relative base; project pages need base: './' in vite.config (herdctl does not edit game code)`,
      );
    }
  }
  return warnings;
}

function enablePages(
  owner: string,
  repo: string,
): { action: PagesAction; url?: string } {
  const slug = `${owner}/${repo}`;
  const endpoint = `repos/${slug}/pages`;
  const current = runCommand(["gh", "api", endpoint]);

  if (current.code === 0) {
    const data = parseObject(current.stdout);
    if (data?.build_type === "workflow") {
      return { action: "already", url: objectUrl(data) };
    }
    const patch = mustRun(
      ["gh", "api", "-X", "PATCH", endpoint, "-f", "build_type=workflow"],
      `gh api PATCH ${endpoint}`,
    );
    return { action: "updated", url: objectUrl(parseObject(patch.stdout)) ?? objectUrl(data) };
  }

  if (!isNotFound(current)) {
    throw new HerdError(
      `gh api GET ${endpoint} failed: ${commandDetail(current) || `exit ${current.code}`}`,
    );
  }

  const create = runCommand([
    "gh",
    "api",
    "-X",
    "POST",
    endpoint,
    "-f",
    "build_type=workflow",
  ]);
  if (create.code === 0) {
    return { action: "enabled", url: objectUrl(parseObject(create.stdout)) };
  }

  if (/already enabled|HTTP 409|conflict/i.test(`${create.stderr}\n${create.stdout}`)) {
    const patch = mustRun(
      ["gh", "api", "-X", "PATCH", endpoint, "-f", "build_type=workflow"],
      `gh api PATCH ${endpoint}`,
    );
    return { action: "updated", url: objectUrl(parseObject(patch.stdout)) };
  }

  throw new HerdError(
    `gh api POST ${endpoint} failed: ${commandDetail(create) || `exit ${create.code}`}`,
  );
}

export function runPages(options: PagesOptions): PagesResult {
  const repo = options.repo.trim();
  if (!repo) throw new HerdError("pages needs --repo NAME");
  validateRepoName(repo);
  const owner = (options.owner ?? DEFAULT_OWNER).trim() || DEFAULT_OWNER;
  validateOwner(owner);

  const requested = resolve(options.dir ?? ".");
  if (!existsSync(requested) || !statSync(requested).isDirectory()) {
    throw new HerdError(`not a directory: ${requested}`);
  }

  const readiness = inspectRepoReadiness(requested);
  const dir = readiness.dir;
  if (!readiness.git) {
    throw new HerdError(`${dir} is not a git repository; initialize it and add an origin first`);
  }
  if (!readiness.origin) {
    throw new HerdError(`${dir} has no origin remote; add one before deploying GitHub Pages`);
  }

  const dryRun = Boolean(options.dryRun);
  const noPush = Boolean(options.noPush);
  const force = Boolean(options.force);
  if (!dryRun && !noPush) ensureGhAuthenticated();

  const warnings = inspectViteBase(dir);
  const relative = ".github/workflows/pages.yml";
  const path = join(dir, ".github", "workflows", "pages.yml");
  let workflow: WorkflowAction;
  if (!existsSync(path)) {
    workflow = dryRun ? "would-create" : "created";
  } else if (readFileSync(path, "utf8") === PAGES_WORKFLOW) {
    workflow = "exists";
  } else if (force) {
    workflow = dryRun ? "would-overwrite" : "overwritten";
  } else {
    workflow = "exists";
    warnings.push(`${relative} already exists and was left untouched; use --force to replace it`);
  }

  let commit: string | null = null;
  let pushed = false;
  let url = `https://${owner}.github.io/${repo}/`;

  if (!dryRun && (workflow === "created" || workflow === "overwritten")) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, PAGES_WORKFLOW);
    git(dir, ["add", "--", relative], "git add");
    const staged = runCommand([
      "git",
      "-C",
      dir,
      "diff",
      "--cached",
      "--quiet",
      "--",
      relative,
    ]);
    if (staged.code === 1) {
      const message =
        workflow === "created"
          ? "ci: add GitHub Pages workflow"
          : "ci: update GitHub Pages workflow";
      git(dir, ["commit", "-m", message, "--", relative], "git commit");
      commit = currentCommit(dir);
    } else if (staged.code !== 0) {
      throw new HerdError(
        `git diff --cached failed: ${commandDetail(staged) || `exit ${staged.code}`}`,
      );
    }
  }

  if (commit && !noPush) {
    git(dir, ["push", "-u", "origin", "HEAD"], "git push");
    pushed = true;
  }

  let pages: PagesAction;
  if (dryRun) {
    pages = "would-enable";
  } else if (noPush) {
    pages = "skipped";
  } else {
    const result = enablePages(owner, repo);
    pages = result.action;
    if (result.url) url = result.url;
  }

  return {
    dir,
    repo,
    owner,
    workflow,
    commit,
    pushed,
    pages,
    url,
    warnings,
  };
}
