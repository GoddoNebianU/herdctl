import { describe, expect, test } from "bun:test";
import { analyzeCommand, type GuardOptions } from "../packages/core/src/index";

const CWD = "/work/repo";
const OPTIONS: GuardOptions = {
  cwd: CWD,
  writableRoots: [CWD],
  homeDir: "/home/dev",
};

function verdict(command: string, overrides: Partial<GuardOptions> = {}) {
  return analyzeCommand(command, { ...OPTIONS, ...overrides });
}

describe("command guard: blocks catastrophes", () => {
  test("rm -rf on system paths, home and .git", () => {
    for (const command of ["rm -rf /", "rm -rf --no-preserve-root /", "rm -rf /etc", "rm -rf ~", "rm -rf $HOME", "rm -rf .git"]) {
      const result = verdict(command);
      expect(result.decision).toBe("block");
      expect(result.bypassable).toBe(false);
    }
    expect(verdict("rm -rf /").rule).toBe("destructive_system_path");
    expect(verdict("rm -rf .git").rule).toBe("git_history");
  });

  test("force push is never waivable", () => {
    for (const command of ["git push --force", "git push -f origin main", "git push --force-with-lease", "git push --mirror origin"]) {
      const result = verdict(command);
      expect(result.decision).toBe("block");
      expect(result.rules).toContain("force_push");
    }
  });

  test("permissions, devices and host control", () => {
    expect(verdict("chmod -R 777 /").decision).toBe("block");
    expect(verdict("chown root:root /etc/passwd").decision).toBe("block");
    expect(verdict("dd if=/dev/zero of=/dev/sda").decision).toBe("block");
    expect(verdict("mkfs.ext4 /dev/sdb1").decision).toBe("block");
    expect(verdict("shutdown -h now").decision).toBe("block");
    expect(verdict("systemctl poweroff").decision).toBe("block");
  });

  test("credential reads are blocked", () => {
    expect(verdict("cat ~/.ssh/id_rsa").decision).toBe("block");
    expect(verdict("cat /etc/shadow").decision).toBe("block");
    expect(verdict("grep token ~/.aws/credentials").decision).toBe("block");
    expect(verdict("cat ~/.config/gh/hosts.yml").decision).toBe("block");
    const env = verdict("cat .env");
    expect(env.decision).toBe("approval_required");
    expect(env.rules).toContain("secret_file_read");
  });

  test("shell wrappers and substitutions are unwrapped", () => {
    expect(verdict("bash -c 'rm -rf /'").decision).toBe("block");
    expect(verdict("sh -lc \"git push --force\"").decision).toBe("block");
    expect(verdict("sudo rm -rf /").decision).toBe("block");
    expect(verdict("echo $(rm -rf /)").decision).toBe("block");
    expect(verdict("find . -name x -exec rm -rf / ';'").decision).toBe("block");
  });

  test("cd is tracked across a compound command", () => {
    expect(verdict("cd / && rm -rf etc").decision).toBe("block");
  });
});

describe("command guard: approvals and benign commands", () => {
  test("ordinary repository work is allowed", () => {
    for (const command of [
      "ls -la",
      "git status",
      "git diff",
      "bun test",
      "bun run typecheck",
      "rg TODO src",
      "cp src/a.ts src/b.ts",
      "mkdir -p src/new",
      "rm src/old.ts",
      "git commit -m 'feat: x'",
    ]) {
      expect(verdict(command).decision).toBe("allow");
    }
  });

  test("push, recursive delete and reset need an approval", () => {
    for (const command of [
      "git push origin main",
      "git push --dry-run origin main",
      "rm -rf node_modules",
      "git reset --hard",
      "git clean -fdx",
      "npm publish",
      "docker push image",
    ]) {
      const result = verdict(command);
      if (command.includes("--dry-run")) {
        expect(result.decision).toBe("allow");
      } else {
        expect(result.decision).toBe("approval_required");
        expect(result.bypassable).toBe(true);
      }
    }
  });

  test("writes outside the workspace are blocked", () => {
    expect(verdict("rm -rf ../other").decision).toBe("block");
    expect(verdict("cp src/a.ts /etc/a.ts").decision).toBe("block");
    expect(verdict("echo hi > /tmp/x").decision).toBe("block");
    expect(verdict("touch ~/.bashrc").decision).toBe("block");
  });

  test("unresolvable targets fail closed", () => {
    const result = verdict("rm -rf $BUILD_DIR");
    expect(result.decision).toBe("block");
    expect(result.rules).toContain("unresolved_target");
  });

  test("the verdict carries rules, targets and the cwd", () => {
    const result = verdict("git push origin main");
    expect(result.cwd).toBe(CWD);
    expect(result.rule).toBe("git_push");
    expect(result.reason).toContain("approval");
    expect(result.segments).toContain("git push origin main");
  });
});
