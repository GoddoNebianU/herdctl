import { describe, expect, test } from "bun:test";
import { numberFlag, parseArgs, stringFlag } from "../src/args";

describe("parseArgs", () => {
  test("parses bools, values and aliases", () => {
    const parsed = parseArgs(["--json", "-n", "12", "hcr", "bunny"], {
      json: { type: "bool" },
      lines: { type: "value", alias: "n" },
    });
    expect(parsed.flags.json).toBe(true);
    expect(parsed.flags.lines).toBe("12");
    expect(parsed.positionals).toEqual(["hcr", "bunny"]);
  });

  test("parses inline values", () => {
    const parsed = parseArgs(["--grep=error", "games:1"], {
      grep: { type: "value" },
    });
    expect(parsed.flags.grep).toBe("error");
    expect(parsed.positionals).toEqual(["games:1"]);
  });

  test("treats everything after -- as positional", () => {
    const parsed = parseArgs(["--", "--not-a-flag"], {});
    expect(parsed.positionals).toEqual(["--not-a-flag"]);
  });

  test("rejects unknown flags", () => {
    expect(() => parseArgs(["--wat"], {})).toThrow("unknown flag --wat");
  });

  test("rejects a value flag without a value", () => {
    expect(() => parseArgs(["--lines"], { lines: { type: "value" } })).toThrow(
      "flag --lines needs a value",
    );
  });
});

describe("flag helpers", () => {
  test("returns typed values", () => {
    const parsed = parseArgs(["--lines", "3", "--wide"], {
      lines: { type: "value" },
      wide: { type: "bool" },
    });
    expect(stringFlag(parsed.flags, "lines")).toBe("3");
    expect(stringFlag(parsed.flags, "wide")).toBeUndefined();
    expect(numberFlag(parsed.flags, "lines", 1)).toBe(3);
    expect(numberFlag(parsed.flags, "missing", 7)).toBe(7);
  });

  test("rejects negative numbers", () => {
    const parsed = parseArgs(["--lines", "-2"], { lines: { type: "value" } });
    expect(() => numberFlag(parsed.flags, "lines", 1)).toThrow("non-negative");
  });
});
