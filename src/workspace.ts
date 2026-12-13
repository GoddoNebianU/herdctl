import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface WorkspaceInfo {
  dir: string;
  files: number;
  bytes: number;
  truncated: boolean;
  newest?: { path: string; mtime: number };
  hasPackage: boolean;
  hasNodeModules: boolean;
  hasDist: boolean;
  scripts: string[];
}

const SKIP_DIRS: Record<string, true> = {
  node_modules: true,
  ".git": true,
  dist: true,
  ".vite": true,
  ".next": true,
  ".cache": true,
  ".artifacts": true,
  ".antislop-pixel": true,
  ".herd": true,
  coverage: true,
  target: true,
};

export function inspectWorkspace(dir: string, limit = 4000): WorkspaceInfo {
  const info: WorkspaceInfo = {
    dir,
    files: 0,
    bytes: 0,
    truncated: false,
    hasPackage: existsSync(join(dir, "package.json")),
    hasNodeModules: existsSync(join(dir, "node_modules")),
    hasDist: existsSync(join(dir, "dist")),
    scripts: [],
  };

  if (info.hasPackage) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      info.scripts = Object.keys(parsed.scripts ?? {});
    } catch {
      info.scripts = [];
    }
  }

  const walk = (current: string, depth: number): void => {
    if (info.truncated || depth > 8) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (info.truncated) return;
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS[entry.name]) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      info.files += 1;
      info.bytes += stat.size;
      if (!info.newest || stat.mtimeMs > info.newest.mtime) {
        info.newest = { path: relative(dir, full), mtime: stat.mtimeMs };
      }
      if (info.files >= limit) {
        info.truncated = true;
        return;
      }
    }
  };

  walk(dir, 0);
  return info;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}M`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}G`;
}
