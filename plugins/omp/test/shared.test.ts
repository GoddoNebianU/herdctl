import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectHerdSession,
  expandHome,
  isNoAgents,
  isWithin,
  parseJson,
  realpathLoose,
  truncateText,
  writeRootsFor,
} from "../ext/shared";

const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "herd-plugin-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("truncateText", () => {
  test("leaves text under budget untouched", () => {
    expect(truncateText("hello", 10)).toEqual({ text: "hello", truncated: false, bytes: 5 });
  });

  test("cuts UTF-8 on a code point boundary", () => {
    const result = truncateText("星星星星星星", 10, "…");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(10);
    expect(result.text.endsWith("…")).toBe(true);
  });

  test("handles a budget smaller than the suffix", () => {
    const result = truncateText("abcdef", 1, "…");
    expect(result.truncated).toBe(true);
    expect(result.text).toBe("…");
  });
});

describe("paths", () => {
  test("prefix siblings are not inside", () => {
    expect(isWithin("/root", "/root/child")).toBe(true);
    expect(isWithin("/root", "/root")).toBe(true);
    expect(isWithin("/root", "/root-evil")).toBe(false);
    expect(isWithin("/root", "/other")).toBe(false);
  });

  test("realpathLoose resolves a symlinked ancestor", () => {
    const dir = tempDir();
    const real = join(dir, "real");
    mkdirSync(real);
    symlinkSync(real, join(dir, "link"));
    expect(realpathLoose(join(dir, "link", "missing", "file.txt"))).toBe(join(real, "missing", "file.txt"));
  });

  test("realpathLoose resolves dot segments", () => {
    const dir = tempDir();
    expect(realpathLoose(join(dir, "missing", "..", "x"))).toBe(join(dir, "x"));
  });

  test("writeRootsFor distinguishes unset from empty", () => {
    const dir = tempDir();
    expect(writeRootsFor({}, dir)).toEqual([realpathLoose(dir)]);
    expect(writeRootsFor({ HERD_WRITE_ROOTS: "" }, dir)).toEqual([]);
    expect(writeRootsFor({ HERD_WRITE_ROOTS: `${dir}:${dir}` }, dir)).toEqual([realpathLoose(dir)]);
  });

  test("tilde expands to the home directory", () => {
    expect(expandHome("~")).toBe(homedir());
    expect(expandHome("~/x")).toBe(join(homedir(), "x"));
  });
});

describe("JSON parsing", () => {
  test("returns a short snippet on failure", () => {
    const parsed = parseJson("not json at all");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.length).toBeGreaterThan(0);
      expect(parsed.snippet.length).toBeLessThanOrEqual(200);
    }
  });

  test("detects the no-agents sentinel", () => {
    expect(isNoAgents("no omp agents in tmux")).toBe(true);
    expect(isNoAgents("[]")).toBe(false);
  });
});

describe("detectHerdSession", () => {
  test("HERD_MODE=off disables everything", () => {
    const session = detectHerdSession(process.cwd(), { HERD_MODE: "off", HERD_AGENT_NAME: "worker" });
    expect(session.active).toBe(false);
  });

  test("HERD_AGENT_NAME activates a managed implementer", () => {
    const dir = tempDir();
    const session = detectHerdSession(dir, {
      HERD_AGENT_NAME: "hcr",
      HERD_ROLE: "research",
      HERD_WRITE_ROOTS: dir,
    });
    expect(session).toEqual({
      active: true,
      managed: true,
      role: "research",
      mode: "observe",
      cwd: dir,
      writeRoots: [realpathLoose(dir)],
    });
  });

  test("a .herd marker activates an orchestrator session", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".herd"));
    const session = detectHerdSession(dir, {});
    expect(session.active).toBe(true);
    expect(session.managed).toBe(false);
    expect(session.role).toBe("orchestrator");
  });

  test("an unrelated directory stays inactive", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "file.txt"), "x");
    expect(detectHerdSession(dir, {}).active).toBe(false);
  });
});
