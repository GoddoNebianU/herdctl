import { describe, expect, test } from "bun:test";
import {
  LineSplitter,
  RpcChunkAssembler,
  parseFrame,
} from "../packages/transport/src/index";

const encoder = new TextEncoder();

describe("transport codec: line splitting", () => {
  test("reassembles frames split across arbitrary byte chunks", () => {
    const splitter = new LineSplitter(1024);
    const frames: string[] = [];
    for (const part of ['{"a":', "1}\n{\"b\"", ':2}\n']) {
      frames.push(...splitter.push(encoder.encode(part)).lines);
    }
    expect(frames).toEqual(['{"a":1}', '{"b":2}']);
    expect(splitter.end().lines).toEqual([]);
  });

  test("handles several frames in one chunk and strips CR", () => {
    const splitter = new LineSplitter(1024);
    const result = splitter.push(encoder.encode('{"a":1}\r\n{"b":2}\n{"c"'));
    expect(result.lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(result.overflows).toBe(0);
    expect(splitter.end().lines).toEqual(['{"c"']);
  });

  test("drops an oversized line and resumes at the next newline", () => {
    const splitter = new LineSplitter(8);
    const first = splitter.push(encoder.encode("0123456789"));
    expect(first.overflows).toBe(1);
    const second = splitter.push(encoder.encode('abcdef\n{"ok":1}\n'));
    expect(second.lines).toEqual(['{"ok":1}']);
    expect(second.overflows).toBe(0);
  });

  test("counts an oversized trailing line once", () => {
    const splitter = new LineSplitter(4);
    expect(splitter.push(encoder.encode("12345")).overflows).toBe(1);
    expect(splitter.end().overflows).toBe(1);
  });
});

describe("transport codec: JSON frames", () => {
  test("invalid and empty frames are typed errors, not exceptions", () => {
    expect(parseFrame("not json").error).toContain("JSON");
    expect(parseFrame("   ").error).toBe("empty frame");
    expect(parseFrame('{"type":"ready"}').frame).toEqual({ type: "ready" });
  });
});

describe("transport codec: chunk reassembly", () => {
  test("reassembles a valid multi-chunk frame", () => {
    const assembler = new RpcChunkAssembler(1024 * 1024, 1024);
    const payload = JSON.stringify({ type: "big", data: "z".repeat(700) });
    const bytes = Buffer.from(payload, "utf8");
    const half = Math.ceil(bytes.length / 2);
    const first = bytes.subarray(0, half).toString("base64");
    const second = bytes.subarray(half).toString("base64");
    expect(
      assembler.push({
        type: "rpc_chunk",
        chunkId: "c1",
        index: 0,
        count: 2,
        byteLength: bytes.length,
        data: first,
      }).pending,
    ).toBe(true);
    const done = assembler.push({
      type: "rpc_chunk",
      chunkId: "c1",
      index: 1,
      count: 2,
      byteLength: bytes.length,
      data: second,
    });
    expect(done.error).toBeUndefined();
    expect(done.frame).toEqual({ type: "big", data: "z".repeat(700) });
    expect(assembler.inFlight).toBe(false);
  });

  test("rejects non-canonical base64 and interrupted sequences", () => {
    const assembler = new RpcChunkAssembler();
    expect(
      assembler.push({ type: "rpc_chunk", chunkId: "c", index: 0, count: 1, byteLength: 4, data: "!!!" })
        .error,
    ).toContain("base64");
    expect(assembler.inFlight).toBe(false);

    assembler.push({
      type: "rpc_chunk",
      chunkId: "c",
      index: 0,
      count: 2,
      byteLength: 10,
      data: Buffer.from("hello").toString("base64"),
    });
    expect(assembler.push({ type: "ready" }).error).toContain("interrupted");
  });

  test("enforces the reassembly cap and byte-length agreement", () => {
    const assembler = new RpcChunkAssembler(8, 1024);
    expect(
      assembler.push({
        type: "rpc_chunk",
        chunkId: "c",
        index: 0,
        count: 1,
        byteLength: 9,
        data: Buffer.from("123456789").toString("base64"),
      }).error,
    ).toContain("cap");

    const mismatch = new RpcChunkAssembler(1024, 1024);
    expect(
      mismatch.push({
        type: "rpc_chunk",
        chunkId: "c",
        index: 0,
        count: 1,
        byteLength: 6,
        data: Buffer.from("abc").toString("base64"),
      }).error,
    ).toContain("expected 6");
  });

  test("a plain frame passes through unchanged", () => {
    const assembler = new RpcChunkAssembler();
    const frame = { type: "ready", protocolVersion: 1 };
    expect(assembler.push(frame).frame).toEqual(frame);
  });
});
