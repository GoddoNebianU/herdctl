import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashHasWriteIntent, bashWriteTargets, collectPathArgs, evaluateToolCall } from "../ext/guard";
import { realpathLoose } from "../ext/shared";

const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herd-guard-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("file tools", () => {
  test("write inside a root is allowed", () => {
    const root = tempDir();
    expect(evaluateToolCall("write", { path: join(root, "ok.txt"), content: "x" }, [root], false, root)).toBeUndefined();
  });

  test("write outside a root is blocked", () => {
    const root = tempDir();
    const outside = tempDir();
    const decision = evaluateToolCall("write", { path: join(outside, "x.txt"), content: "x" }, [root], false, root);
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("outside HERD_WRITE_ROOTS");
  });

  test("a prefix sibling is outside", () => {
    const root = tempDir();
    const sibling = `${root}-evil`;
    const decision = evaluateToolCall("edit", { path: join(sibling, "x"), content: "x" }, [root], false, root);
    expect(decision?.block).toBe(true);
  });

  test(".. escape is blocked", () => {
    const root = tempDir();
    const decision = evaluateToolCall("write", { path: "../escape.txt", content: "x" }, [join(root, "sub")], false, root);
    expect(decision?.block).toBe(true);
  });

  test("symlink escape is blocked", () => {
    const root = tempDir();
    const outside = tempDir();
    symlinkSync(outside, join(root, "link"));
    const decision = evaluateToolCall("write", { path: join(root, "link", "x.txt"), content: "x" }, [root], false, root);
    expect(decision?.block).toBe(true);
  });

  test("read-only blocks every file write tool", () => {
    const root = tempDir();
    for (const tool of ["write", "edit", "ast_edit", "apply_patch"]) {
      const decision = evaluateToolCall(tool, { path: join(root, "x") }, [root], true, root);
      expect(decision?.block).toBe(true);
      expect(decision?.reason).toContain("HERD_READONLY=1");
    }
  });

  test("nested path fields are inspected", () => {
    const root = tempDir();
    const outside = tempDir();
    const paths = collectPathArgs({ edits: [{ filePath: join(outside, "x") }] });
    expect(paths).toEqual([join(outside, "x")]);
    expect(evaluateToolCall("edit", { edits: [{ filePath: join(outside, "x") }] }, [root], false, root)?.block).toBe(true);
  });
});

describe("bash heuristics", () => {
  const root = "/tmp/herd-guard-root";

  test("redirection inside the root passes", () => {
    expect(bashWriteTargets(`echo x > ${root}/ok.txt`, root)).toEqual([`${root}/ok.txt`]);
    expect(evaluateToolCall("bash", { command: `echo x > ${root}/ok.txt` }, [root], false, root)).toBeUndefined();
  });

  test("redirection outside the root is blocked", () => {
    const decision = evaluateToolCall("bash", { command: "echo x > /tmp/outside.txt" }, [root], false, root);
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("bash write target");
  });

  test("sed -i and tee are detected", () => {
    expect(bashWriteTargets("sed -i 's/a/b/' /tmp/outside.txt", root)).toContain("/tmp/outside.txt");
    expect(evaluateToolCall("bash", { command: "tee /tmp/outside.txt" }, [root], false, root)?.block).toBe(true);
  });

  test("git -C outside with a writing subcommand is blocked", () => {
    expect(evaluateToolCall("bash", { command: "git -C /tmp/outside commit -m x" }, [root], false, root)?.block).toBe(true);
  });

  test("git -C outside with a read-only subcommand is allowed", () => {
    expect(evaluateToolCall("bash", { command: "git -C /tmp/outside status" }, [root], false, root)).toBeUndefined();
  });

  test("read-only blocks write commands but allows reads", () => {
    expect(evaluateToolCall("bash", { command: "rm -rf /tmp/outside" }, [root], true, root)?.block).toBe(true);
    expect(evaluateToolCall("bash", { command: "rm bare-name.txt" }, [root], true, root)?.block).toBe(true);
    expect(evaluateToolCall("bash", { command: "echo x > bare-name.txt" }, [root], true, root)?.block).toBe(true);
    expect(evaluateToolCall("bash", { command: "echo x > /dev/null" }, [root], true, root)).toBeUndefined();
    expect(evaluateToolCall("bash", { command: "cat /tmp/outside" }, [root], true, root)).toBeUndefined();
    expect(evaluateToolCall("bash", { command: "bun test" }, [root], true, root)).toBeUndefined();
  });

  test("write intent also covers bare names", () => {
    expect(bashHasWriteIntent("rm bare-name.txt")).toBe(true);
    expect(bashHasWriteIntent("echo x > file.txt")).toBe(true);
    expect(bashHasWriteIntent("echo x > /dev/null")).toBe(false);
    expect(bashHasWriteIntent("git status")).toBe(false);
  });

  test("benign commands produce no targets", () => {
    expect(bashWriteTargets("bun test && git status", root)).toEqual([]);
    expect(bashWriteTargets("echo x > /dev/null", root)).toEqual([]);
  });

  test("a real symlink root is honored", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    const resolved = realpathLoose(join(dir, "link"));
    expect(evaluateToolCall("write", { path: join(dir, "link", "x"), content: "x" }, [resolved], false, dir)).toBeUndefined();
  });
});
