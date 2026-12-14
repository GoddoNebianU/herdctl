import { describe, expect, test } from "bun:test";
import { shellQuote } from "../src/shell";

describe("shellQuote", () => {
  test("quotes apostrophes safely", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  test("round-trips through sh", () => {
    const value = `a b 'c' $d "e"`;
    const result = Bun.spawnSync(["sh", "-c", `printf %s ${shellQuote(value)}`]);
    expect(result.stdout.toString()).toBe(value);
  });
});

