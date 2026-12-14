import {
  closeSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";

export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
const MIN_CAP_BYTES = 128;

/**
 * A bounded, tail-preserving log file (RFC §4.3, §7.1).
 *
 * Output is written straight to disk up to the cap. Past the cap the newest
 * bytes stay in a bounded in-memory ring and the file is rewritten on close as
 * `[cap marker] + tail`, so a chatty or hung check cannot fill the disk and the
 * useful end of the log survives.
 */
export class BoundedLogFile {
  private readonly fd: number;
  private readonly ringLimit: number;
  private writtenBytes = 0;
  private totalBytes = 0;
  private ring: Buffer | null = null;
  private ringStart = 0;
  private ringLength = 0;
  private closed = false;

  constructor(
    readonly path: string,
    readonly maxBytes: number = DEFAULT_MAX_LOG_BYTES,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_CAP_BYTES) {
      throw new RangeError(`maxBytes must be an integer >= ${MIN_CAP_BYTES}`);
    }
    this.ringLimit = maxBytes;
    this.fd = openSync(path, "w", 0o600);
  }

  get bytesCaptured(): number {
    return this.totalBytes;
  }

  get truncated(): boolean {
    return this.ring !== null;
  }

  write(chunk: Uint8Array): void {
    if (this.closed || chunk.byteLength === 0) return;
    this.totalBytes += chunk.byteLength;
    if (this.ring === null) {
      if (this.writtenBytes + chunk.byteLength <= this.maxBytes) {
        writeSync(this.fd, chunk);
        this.writtenBytes += chunk.byteLength;
        return;
      }
      this.beginOverflow();
    }
    this.appendRing(chunk);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ring === null) {
      closeSync(this.fd);
      return;
    }
    closeSync(this.fd);
    const tail = Buffer.from(
      this.ring.subarray(this.ringStart, this.ringStart + this.ringLength),
    );
    const marker = Buffer.from(
      `\n[herdctl log cap: ${this.totalBytes} bytes truncated, limit ${this.maxBytes}]\n`,
      "utf8",
    );
    const keep = Math.max(0, this.maxBytes - marker.length);
    const body = tail.length > keep ? tail.subarray(tail.length - keep) : tail;
    writeFileSync(this.path, Buffer.concat([marker, body]));
  }

  private beginOverflow(): void {
    const existing = readFileSync(this.path);
    this.ring = Buffer.alloc(this.ringLimit);
    const take = Math.min(existing.length, this.ringLimit);
    existing.copy(this.ring, 0, existing.length - take, existing.length);
    this.ringStart = 0;
    this.ringLength = take;
  }

  private appendRing(chunk: Uint8Array): void {
    const ring = this.ring;
    if (ring === null) return;
    const cap = ring.length;
    if (chunk.byteLength >= cap) {
      Buffer.from(chunk.subarray(chunk.byteLength - cap)).copy(ring, 0);
      this.ringStart = 0;
      this.ringLength = cap;
      return;
    }
    if (this.ringStart + this.ringLength + chunk.byteLength <= cap) {
      Buffer.from(chunk).copy(ring, this.ringStart + this.ringLength);
      this.ringLength += chunk.byteLength;
      return;
    }
    const live = Buffer.from(ring.subarray(this.ringStart, this.ringStart + this.ringLength));
    this.ringStart = 0;
    this.ringLength = live.length;
    if (live.length + chunk.byteLength > cap) {
      const combined = Buffer.concat([live, Buffer.from(chunk)]);
      combined.copy(ring, 0, combined.length - cap);
      this.ringLength = cap;
      return;
    }
    live.copy(ring, 0);
    Buffer.from(chunk).copy(ring, this.ringLength);
    this.ringLength += chunk.byteLength;
  }
}
