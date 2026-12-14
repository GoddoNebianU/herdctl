/**
 * Newline-delimited JSON framing for omp RPC (RFC §4.3, §5.2).
 *
 * The decoder is hostile-input tolerant: partial lines, oversized lines,
 * interrupted chunk sequences, invalid base64 and invalid JSON become typed
 * errors instead of exceptions escaping into the supervisor's read loop.
 */

const LF = 0x0a;
const CR = 0x0d;

export interface SplitResult {
  lines: string[];
  /** Number of frames dropped because they exceeded the line cap. */
  overflows: number;
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
}

/** Splits a byte stream into lines, dropping (and counting) oversized ones. */
export class LineSplitter {
  private buffer = new Uint8Array(0);
  private discarding = false;
  private readonly decoder = new TextDecoder();

  constructor(private readonly maxLineBytes: number) {
    if (!Number.isInteger(maxLineBytes) || maxLineBytes <= 0) {
      throw new RangeError("maxLineBytes must be a positive integer");
    }
  }

  push(chunk: Uint8Array): SplitResult {
    const data = this.buffer.length === 0 ? chunk : concat(this.buffer, chunk);
    const lines: string[] = [];
    let overflows = 0;
    let start = 0;
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] !== LF) continue;
      if (this.discarding) {
        this.discarding = false;
        start = index + 1;
        continue;
      }
      const end = index > start && data[index - 1] === CR ? index - 1 : index;
      const lineBytes = data.subarray(start, end);
      start = index + 1;
      if (lineBytes.length > this.maxLineBytes) {
        overflows += 1;
        continue;
      }
      lines.push(this.decoder.decode(lineBytes));
    }
    let rest = data.subarray(start);
    if (this.discarding) {
      rest = new Uint8Array(0);
    } else if (rest.length > this.maxLineBytes) {
      overflows += 1;
      this.discarding = true;
      rest = new Uint8Array(0);
    }
    this.buffer = rest.length === 0 ? new Uint8Array(0) : new Uint8Array(rest);
    return { lines, overflows };
  }

  /** Flushes a final unterminated line, if any. */
  end(): SplitResult {
    const rest = this.buffer;
    const wasDiscarding = this.discarding;
    this.buffer = new Uint8Array(0);
    this.discarding = false;
    if (wasDiscarding || rest.length === 0) return { lines: [], overflows: wasDiscarding ? 1 : 0 };
    if (rest.length > this.maxLineBytes) return { lines: [], overflows: 1 };
    return { lines: [this.decoder.decode(rest)], overflows: 0 };
  }
}

export interface DecodedFrame {
  frame: unknown;
  error: null;
}

export interface FrameError {
  frame: null;
  error: string;
}

/** Parses one line into a JSON value without throwing. */
export function parseFrame(text: string): DecodedFrame | FrameError {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { frame: null, error: "empty frame" };
  try {
    return { frame: JSON.parse(trimmed) as unknown, error: null };
  } catch (error) {
    return { frame: null, error: error instanceof Error ? error.message : String(error) };
  }
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface ChunkResult {
  /** A complete, parsed frame when the sequence finished. */
  frame?: unknown;
  /** A transport-level problem; the pending sequence is dropped. */
  error?: string;
  /** True when the chunk was accepted but the frame is incomplete. */
  pending?: boolean;
}

interface PendingChunks {
  id: string;
  count: number;
  byteLength: number;
  parts: Uint8Array[];
  nextIndex: number;
  bytes: number;
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * Reassembles `rpc_chunk` sequences emitted for frames larger than the
 * negotiated line cap. Only one sequence may be in flight, as omp writes them.
 */
export class RpcChunkAssembler {
  private pending: PendingChunks | null = null;

  constructor(
    private readonly maxReassembledBytes = 64 * 1024 * 1024,
    private readonly maxChunkBytes = 1024 * 1024,
  ) {
    if (!Number.isInteger(maxReassembledBytes) || maxReassembledBytes <= 0) {
      throw new RangeError("maxReassembledBytes must be a positive integer");
    }
  }

  push(value: unknown): ChunkResult {
    const object = record(value);
    if (object === null || object.type !== "rpc_chunk") {
      if (this.pending !== null) {
        this.pending = null;
        return { error: "rpc_chunk sequence interrupted by a non-chunk frame" };
      }
      return { frame: value };
    }
    const id = object.chunkId;
    const index = positiveInt(object.index);
    const count = positiveInt(object.count);
    const byteLength = positiveInt(object.byteLength);
    const data = object.data;
    if (typeof id !== "string" || id.length === 0 || id.length > 128) {
      return this.fail("rpc_chunk has an invalid chunkId");
    }
    if (index === null || count === null || byteLength === null || count === 0) {
      return this.fail("rpc_chunk has invalid index/count/byteLength");
    }
    if (index >= count) return this.fail("rpc_chunk index is not below count");
    if (byteLength > this.maxReassembledBytes) {
      return this.fail(`rpc_chunk byteLength ${byteLength} exceeds the reassembly cap`);
    }
    if (typeof data !== "string" || data.length === 0 || !BASE64.test(data)) {
      return this.fail("rpc_chunk data is not canonical base64");
    }
    let bytes: Uint8Array;
    try {
      const decoded = Buffer.from(data, "base64");
      if (decoded.toString("base64") !== data) return this.fail("rpc_chunk data is not canonical base64");
      if (decoded.byteLength > this.maxChunkBytes) {
        return this.fail(`rpc_chunk payload ${decoded.byteLength} exceeds the chunk cap`);
      }
      bytes = decoded;
    } catch {
      return this.fail("rpc_chunk data is not decodable base64");
    }

    if (this.pending === null) {
      if (index !== 0) return this.fail("rpc_chunk sequence does not start at index 0");
      this.pending = {
        id,
        count,
        byteLength,
        parts: [],
        nextIndex: 0,
        bytes: 0,
      };
    }
    const pending = this.pending;
    if (pending.id !== id) return this.fail("rpc_chunk sequence id changed mid-frame");
    if (pending.count !== count || pending.byteLength !== byteLength) {
      return this.fail("rpc_chunk sequence metadata changed mid-frame");
    }
    if (index !== pending.nextIndex) {
      return this.fail(`rpc_chunk index ${index} arrived where ${pending.nextIndex} was expected`);
    }
    pending.bytes += bytes.byteLength;
    if (pending.bytes > this.maxReassembledBytes) {
      return this.fail("rpc_chunk sequence exceeds the reassembly cap");
    }
    pending.parts.push(bytes);
    pending.nextIndex += 1;
    if (pending.parts.length < pending.count) return { pending: true };

    const joined = new Uint8Array(pending.bytes);
    let offset = 0;
    for (const part of pending.parts) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    this.pending = null;
    if (joined.byteLength !== byteLength) {
      return { error: `rpc_chunk reassembled ${joined.byteLength} bytes, expected ${byteLength}` };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(joined);
    } catch {
      return { error: "rpc_chunk reassembled frame is not valid UTF-8" };
    }
    try {
      return { frame: JSON.parse(text) as unknown };
    } catch (error) {
      return {
        error: `rpc_chunk reassembled frame is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  /** True when a multi-chunk frame is still being assembled. */
  get inFlight(): boolean {
    return this.pending !== null;
  }

  private fail(error: string): ChunkResult {
    this.pending = null;
    return { error };
  }
}
