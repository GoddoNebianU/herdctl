import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HerdError } from "./errors";

export const MIT_YEAR = 2026;
export const DEFAULT_OWNER = "GoddoNebianU";
export const GITIGNORE_ENTRIES = [
  "node_modules/",
  "dist/",
  ".DS_Store",
  ".antislop-pixel/",
  ".herd/",
] as const;

export type FileAction = "created" | "exists" | "would-create";

export interface GitIdentity {
  name: string;
  email: string;
}

export interface ShipOptions {
  dir?: string;
  repo: string;
  owner?: string;
  description?: string;
  message?: string;
  dryRun?: boolean;
  noPush?: boolean;
  force?: boolean;
  gitUser?: GitIdentity;
}

export interface ShipResult {
  dir: string;
  repo: string;
  license: FileAction;
  readme: FileAction;
  gitignore: FileAction;
  gitInit: boolean;
  commit: string | null;
  pushed: boolean;
  url: string;
}

export interface RepoReadiness {
  dir: string;
  git: boolean;
  origin: string | null;
  license: boolean;
  readme: boolean;
  issues: string[];
  ready: boolean;
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const MIT_TEXT = `MIT License

Copyright (c) ${MIT_YEAR} %HOLDER%

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

const GITIGNORE_TEXT = `${GITIGNORE_ENTRIES.join("\n")}\n`;

export function githubUrl(owner: string, repo: string): string {
  return `https://github.com/${owner}/${repo}`;
}

export function mitLicense(holder = DEFAULT_OWNER): string {
  return MIT_TEXT.replace("%HOLDER%", holder);
}

export function readmeScaffold(
  name: string,
  description: string | undefined,
  owner = DEFAULT_OWNER,
): string {
  const line = description?.trim().replace(/\s+/g, " ") || `Source code for ${name}.`;
  return `# ${name}

${line}

## Quick start

\`\`\`bash
git clone ${githubUrl(owner, name)}.git
cd ${name}
\`\`\`

Install dependencies and run the project here.

## License

See [LICENSE](LICENSE).
`;
}

export function gitignoreTemplate(): string {
  return GITIGNORE_TEXT;
}

function validateName(value: string, kind: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)) {
    throw new HerdError(
      `${kind} must be 1-100 chars: letters, digits, dot, underscore, dash (got "${value}")`,
    );
  }
}

function validateOwner(owner: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(owner)) {
    throw new HerdError(
      `owner must be 1-100 chars: letters, digits, dash (got "${owner}")`,
    );
  }
}

function runCommand(args: string[], cwd?: string): CommandResult {
  try {
    const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
    return {
      code: result.exitCode ?? 1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HerdError(`failed to run ${args[0]}: ${message}`);
  }
}

function detail(result: CommandResult): string {
  return (result.stderr.trim() || result.stdout.trim()).split("\n").slice(0, 4).join("\n");
}

function mustRun(args: string[], action: string, cwd?: string): CommandResult {
  const result = runCommand(args, cwd);
  if (result.code !== 0) {
    const text = detail(result);
    throw new HerdError(`${action} failed${text ? `: ${text}` : ` (exit ${result.code})`}`);
  }
  return result;
}

function samePath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

function git(dir: string, args: string[], action: string): CommandResult {
  return mustRun(["git", "-C", dir, ...args], action);
}

function inspectGit(dir: string): { inside: boolean; toplevel?: string } {
  const result = runCommand(["git", "-C", dir, "rev-parse", "--is-inside-work-tree"]);
  if (result.code !== 0 || result.stdout.trim() !== "true") return { inside: false };
  const top = runCommand(["git", "-C", dir, "rev-parse", "--show-toplevel"]);
  return { inside: true, toplevel: top.code === 0 ? top.stdout.trim() : dir };
}

function ensureFile(path: string, content: string, dryRun: boolean): FileAction {
  if (existsSync(path)) return "exists";
  if (dryRun) return "would-create";
  try {
    writeFileSync(path, content, { flag: "wx" });
    return "created";
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
      return "exists";
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new HerdError(`failed to write ${path}: ${message}`);
  }
}

function ensureGhAuthenticated(): void {
  let result: CommandResult;
  try {
    result = runCommand(["gh", "auth", "status"]);
  } catch {
    throw new HerdError(
      "GitHub CLI (gh) is not installed; install it, or use --no-push / --dry-run",
    );
  }
  if (result.code !== 0) {
    throw new HerdError(
      "GitHub CLI is not authenticated; run `gh auth login`, or use --no-push / --dry-run",
    );
  }
}

function viewRepo(slug: string): { exists: boolean; url?: string } {
  const result = runCommand(["gh", "repo", "view", slug, "--json", "url"]);
  if (result.code === 0) {
    try {
      const parsed = JSON.parse(result.stdout) as { url?: string };
      return { exists: true, url: parsed.url };
    } catch {
      return { exists: true };
    }
  }
  const text = `${result.stderr}\n${result.stdout}`;
  if (/not found|could not resolve to a repository|http 404/i.test(text)) {
    return { exists: false };
  }
  throw new HerdError(`gh repo view ${slug} failed: ${detail(result) || `exit ${result.code}`}`);
}

function originUrl(dir: string): string | undefined {
  const result = runCommand(["git", "-C", dir, "remote", "get-url", "origin"]);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

function normalizeRemote(url: string): string {
  return url
    .trim()
    .replace(/\.git$/i, "")
    .replace(/^git@github\.com:/i, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//i, "https://github.com/")
    .toLowerCase();
}

function ensureOrigin(dir: string, remote: string, force: boolean): void {
  const current = originUrl(dir);
  if (!current) {
    git(dir, ["remote", "add", "origin", remote], "git remote add origin");
    return;
  }
  if (normalizeRemote(current) === normalizeRemote(remote)) return;
  if (!force) {
    throw new HerdError(
      `origin points to ${current}, expected ${remote}; use --force to replace it`,
    );
  }
  git(dir, ["remote", "set-url", "origin", remote], "git remote set-url origin");
}

function prepareCreate(dir: string, remote: string, force: boolean): void {
  const current = originUrl(dir);
  if (!current) return;
  if (!force) {
    throw new HerdError(
      `origin already exists (${current}) but GitHub has no repository to match; use --force to replace it`,
    );
  }
  git(dir, ["remote", "remove", "origin"], "git remote remove origin");
}

function currentCommit(dir: string): string | null {
  const result = runCommand(["git", "-C", dir, "rev-parse", "--short", "HEAD"]);
  return result.code === 0 ? result.stdout.trim() || null : null;
}

export function inspectRepoReadiness(dir: string): RepoReadiness {
  const target = resolve(dir);
  const license = existsSync(join(target, "LICENSE"));
  const readme = existsSync(join(target, "README.md"));
  const state = inspectGit(target);
  const git = state.inside && state.toplevel !== undefined && samePath(target, state.toplevel);
  const origin = git ? originUrl(target) ?? null : null;
  const issues: string[] = [];
  if (!license) issues.push("missing LICENSE");
  if (!readme) issues.push("missing README.md");
  if (!git) {
    issues.push("not a git repository");
  } else if (!origin) {
    issues.push("no origin remote");
  }
  return {
    dir: target,
    git,
    origin,
    license,
    readme,
    issues,
    ready: issues.length === 0,
  };
}

export function runShip(options: ShipOptions): ShipResult {
  const repo = options.repo.trim();
  if (!repo) throw new HerdError("ship needs --repo NAME");
  validateName(repo, "repo");
  const owner = (options.owner ?? DEFAULT_OWNER).trim() || DEFAULT_OWNER;
  validateOwner(owner);

  const dir = resolve(options.dir ?? ".");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new HerdError(`not a directory: ${dir}`);
  }

  const dryRun = Boolean(options.dryRun);
  const noPush = Boolean(options.noPush);
  const force = Boolean(options.force);

  if (!dryRun && !noPush) ensureGhAuthenticated();

  const gitState = inspectGit(dir);
  if (gitState.inside && gitState.toplevel && !samePath(dir, gitState.toplevel)) {
    throw new HerdError(
      `${dir} is inside the git worktree at ${gitState.toplevel}; ship the repository root instead`,
    );
  }

  const remote = githubUrl(owner, repo);
  const license = ensureFile(
    resolve(dir, "LICENSE"),
    mitLicense(owner),
    dryRun,
  );
  const readme = ensureFile(
    resolve(dir, "README.md"),
    readmeScaffold(repo, options.description, owner),
    dryRun,
  );
  const gitignore = ensureFile(resolve(dir, ".gitignore"), gitignoreTemplate(), dryRun);

  const gitInit = !gitState.inside;
  let commit: string | null = null;
  let pushed = false;
  let url = remote;

  if (dryRun) {
    return {
      dir,
      repo,
      license,
      readme,
      gitignore,
      gitInit,
      commit,
      pushed,
      url,
    };
  }

  if (gitInit) {
    mustRun(["git", "init", "-b", "main"], "git init", dir);
  }

  git(dir, ["add", "-A"], "git add");
  const staged = runCommand(["git", "-C", dir, "diff", "--cached", "--quiet"]);
  if (staged.code === 0) {
    commit = null;
  } else if (staged.code === 1) {
    const message = options.message?.trim() || `chore: publish ${repo}`;
    const commitArgs = ["commit"];
    if (options.gitUser) {
      commitArgs.unshift(
        "-c",
        `user.name=${options.gitUser.name}`,
        "-c",
        `user.email=${options.gitUser.email}`,
      );
    }
    commitArgs.push("-m", message);
    git(dir, commitArgs, "git commit");
    commit = currentCommit(dir);
  } else {
    throw new HerdError(`git diff --cached failed: ${detail(staged) || `exit ${staged.code}`}`);
  }

  if (!noPush) {
    const slug = `${owner}/${repo}`;
    const existing = viewRepo(slug);
    if (existing.url) url = existing.url;
    if (existing.exists) {
      ensureOrigin(dir, remote, force);
      const pushArgs = ["push"];
      if (force) pushArgs.push("--force-with-lease");
      pushArgs.push("-u", "origin", "HEAD");
      git(dir, pushArgs, "git push");
      pushed = true;
    } else {
      prepareCreate(dir, remote, force);
      const createArgs = [
        "repo",
        "create",
        "--public",
        "--source",
        dir,
        "--remote",
        "origin",
        "--push",
      ];
      const description = options.description?.trim().replace(/\s+/g, " ");
      if (description) createArgs.push("--description", description);
      createArgs.push(slug);
      mustRun(["gh", ...createArgs], "gh repo create");
      pushed = true;
    }
  }

  return {
    dir,
    repo,
    license,
    readme,
    gitignore,
    gitInit,
    commit,
    pushed,
    url,
  };
}

