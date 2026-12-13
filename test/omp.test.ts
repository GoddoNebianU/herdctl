import { describe, expect, test } from "bun:test";
import {
  cleanPane,
  detectAttention,
  detectError,
  formatDuration,
  parseDuration,
  parseFooter,
  parseTitle,
} from "../src/omp";

describe("parseTitle", () => {
  test("recognizes the idle marker", () => {
    const result = parseTitle("π > 🌐 SESS: Reply OK without tools");
    expect(result.state).toBe("idle");
    expect(result.task).toBe("🌐 SESS: Reply OK without tools");
  });

  test("recognizes a braille spinner as busy", () => {
    const result = parseTitle("π ⠇ 🏁 GAME: Orchestrate four bun game remakes");
    expect(result.state).toBe("busy");
    expect(result.task).toBe("🏁 GAME: Orchestrate four bun game remakes");
  });

  test("recognizes other braille spinner frames", () => {
    const result = parseTitle("π ⣠ 🐷 PIGG: Recreate Bad Piggies in web");
    expect(result.state).toBe("busy");
    expect(result.task).toBe("🐷 PIGG: Recreate Bad Piggies in web");
  });

  test("keeps unknown titles unknown", () => {
    expect(parseTitle("bash").state).toBe("unknown");
    expect(parseTitle("π").state).toBe("unknown");
  });
});

describe("parseFooter", () => {
  const busy =
    " ⠙ 2s · ◒ DeepSeek V4.1 Flash 1017 · 🗑 omp-probe.dHC4 · ◫ 1.4%/1M ⟲ · $0.00";
  const idle =
    " π · ◒ DeepSeek V4.1 Flash 1017 · 🗑 omp-probe.dHC4 · ◫ 1.4%/1M ⟲ · $0.00";

  test("parses busy footer fields", () => {
    const footer = parseFooter(busy);
    expect(footer.elapsed).toBe("2s");
    expect(footer.elapsedSeconds).toBe(2);
    expect(footer.contextPct).toBe(1.4);
    expect(footer.contextWindow).toBe("1M");
    expect(footer.costUsd).toBe(0);
    expect(footer.model).toBe("DeepSeek V4.1 Flash 1017");
  });

  test("parses idle footer without inventing elapsed time", () => {
    const footer = parseFooter(idle);
    expect(footer.elapsed).toBeUndefined();
    expect(footer.contextPct).toBe(1.4);
    expect(footer.costUsd).toBe(0);
  });

  test("returns empty info without a footer", () => {
    expect(parseFooter("hello\nworld").raw).toBeUndefined();
  });
});

describe("durations", () => {
  test("parses mixed units", () => {
    expect(parseDuration("1h2m")).toBe(3720);
    expect(parseDuration("2m30s")).toBe(150);
    expect(parseDuration("5s")).toBe(5);
  });

  test("formats compactly", () => {
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(90)).toBe("1m30s");
    expect(formatDuration(3661)).toBe("1h1m");
  });
});

describe("cleanPane", () => {
  test("drops borders, composer and footer but keeps content", () => {
    const raw = [
      "╭──────────────────────────╮",
      "│  38│ canAfford(type: PlantType): boolean {",
      "╰──────────────────────────╯",
      "▐                          ▌",
      " ⠙ 2s · ◒ DeepSeek V4.1 Flash 1017 · ◫ 1.4%/1M ⟲ · $0.00",
      "  ⎋ Inspecting folder",
    ].join("\n");
    const lines = cleanPane(raw);
    expect(lines.some((line) => line.includes("canAfford"))).toBe(true);
    expect(lines.some((line) => line.includes("◫"))).toBe(false);
    expect(lines.some((line) => line.includes("▐"))).toBe(false);
  });

  test("collapses blank runs", () => {
    expect(cleanPane("a\n\n\n\nb")).toEqual(["a", "", "b"]);
  });

  test("drops a composer carrying ghost text", () => {
    expect(cleanPane("reply\n\n▐ Suggested next prompt.            ▌")).toEqual(["reply"]);
  });
});

describe("attention and errors", () => {
  test("detects an approval menu", () => {
    expect(
      detectAttention(["Allow bash command?", "  Allow once", "  Allow always", "  Deny"]),
    ).toBe("approval prompt");
  });

  test("detects a y/n prompt", () => {
    expect(detectAttention(["Overwrite file? [y/N]"])).toBe("yes/no prompt");
  });

  test("detects an error marker", () => {
    expect(detectError(["some output", "✖ Error: build failed"])).toContain("build failed");
  });

  test("ignores ordinary prose", () => {
    expect(detectAttention(["The allow list is documented in README"])).toBeUndefined();
    expect(detectError(["the build passes"])).toBeUndefined();
  });
});
