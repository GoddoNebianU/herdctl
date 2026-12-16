import { describe, expect, test } from "bun:test";
import { normalizeScope, parseScope, scopeCoversPath, scopesOverlap } from "../packages/core/src/index";

function expectOverlap(left: string, right: string, expected: boolean): void {
  expect(scopesOverlap(left, right)).toBe(expected);
  expect(scopesOverlap(right, left)).toBe(expected);
}

describe("normalizeScope", () => {
  test("strips ./ and duplicate or trailing slashes", () => {
    expect(normalizeScope("./src/")).toBe("src");
    expect(normalizeScope("src//cli.ts")).toBe("src/cli.ts");
    expect(normalizeScope("./")).toBe(".");
    expect(normalizeScope("  ")).toBe("");
    expect(normalizeScope("src/**/")).toBe("src/**");
  });

  test("parses prefixes and globs", () => {
    expect(parseScope("src")?.tail).toBe(false);
    expect(parseScope("src/")?.tail).toBe(true);
    expect(parseScope("src/**")?.tail).toBe(false);
    expect(parseScope("src/*.ts")?.segments).toEqual(["src", "*.ts"]);
    expect(parseScope(".")).toEqual({ raw: ".", segments: [], tail: true });
  });
});

describe("scopeCoversPath", () => {
  test("covers prefixes, exact paths and globs", () => {
    expect(scopeCoversPath("src/", "src/cli.ts")).toBe(true);
    expect(scopeCoversPath("src", "src/cli.ts")).toBe(false);
    expect(scopeCoversPath("src/cli.ts", "src/cli.ts")).toBe(true);
    expect(scopeCoversPath("src/cli.ts", "src/plan.ts")).toBe(false);
    expect(scopeCoversPath(".", "anything/at/all")).toBe(true);
  });

  test("handles ** and single-segment wildcards", () => {
    expect(scopeCoversPath("src/**", "src/a/b/c.ts")).toBe(true);
    expect(scopeCoversPath("src/**/test.ts", "src/test.ts")).toBe(true);
    expect(scopeCoversPath("src/**/test.ts", "src/a/b/other.ts")).toBe(false);
    expect(scopeCoversPath("src/*.ts", "src/cli.ts")).toBe(true);
    expect(scopeCoversPath("src/*.ts", "src/deep/cli.ts")).toBe(false);
    expect(scopeCoversPath("**/*.ts", "a.ts")).toBe(true);
    expect(scopeCoversPath("**/*.ts", "a/b/c.ts")).toBe(true);
  });
});

describe("scopesOverlap", () => {
  test("matches directory prefixes against deeper paths", () => {
    expectOverlap("src/", "src/cli.ts", true);
    expectOverlap("src", "src/cli.ts", false);
    expectOverlap("src/cli.ts", "src/cli.ts", true);
    expectOverlap("src/a/", "src/a/b/c", true);
    expectOverlap("src/a", "src/a/b/c", false);
    expectOverlap("src/a/", "src/ab", false);
    expectOverlap(".", "anything/at/all", true);
    expectOverlap("src/cli.ts", "src/plan.ts", false);
  });

  test("matches ** segments across depths", () => {
    expectOverlap("src/**", "src/cli.ts", true);
    expectOverlap("src/**", "src/a/b/c.ts", true);
    expectOverlap("src/**", "src", true);
    expectOverlap("**", "test/plan.test.ts", true);
    expectOverlap("src/**/test.ts", "src/test.ts", true);
    expectOverlap("src/**/test.ts", "src/a/b/test.ts", true);
    expectOverlap("src/**/test.ts", "src/a/b/other.ts", false);
    expectOverlap("src/a/**", "src/b/**", false);
  });

  test("intersects single-segment wildcards", () => {
    expectOverlap("src/*.ts", "src/cli.ts", true);
    expectOverlap("src/*.ts", "src/*.md", false);
    expectOverlap("src/*.ts", "src/deep/cli.ts", false);
    expectOverlap("src/?.ts", "src/a.ts", true);
    expectOverlap("src/?.ts", "src/ab.ts", false);
    expectOverlap("src/a*", "src/abc", true);
    expectOverlap("src/a*", "src/bc", false);
  });

  test("handles mixed nested globs", () => {
    expectOverlap("src/**/*.ts", "src/*.ts", true);
    expectOverlap("src/**/*.ts", "test/*.ts", false);
    expectOverlap("docs/*/a.md", "docs/**/a.md", true);
    expectOverlap("docs/*/a.md", "docs/b/c/a.md", false);
  });
});
