import { fail } from "./errors.mjs";
import { toHex } from "./hex.mjs";

export const MAX_TX_BYTES = 1_000_000; // CRYPTONOTE_MAX_TX_SIZE
export const MAX_BLOCK_BYTES = 4 * 1024 * 1024; // defensive cap for header+miner+tx hashes
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // defensive cap for one batch response; a larger one is split
export const MAX_TOTAL_EXTRA_BYTES = 2_000_000; // total extra budget for one response; a larger one is split

export class BinaryReader {
  constructor(bytes, limits = {}) {
    if (!(bytes instanceof Uint8Array)) fail("bad-input", "expected Uint8Array");
    this.bytes = bytes;
    this.pos = 0;
    this.limits = { maxBlob: limits.maxBlob ?? MAX_BLOCK_BYTES, maxItems: limits.maxItems ?? 1_000_000 };
  }
  remaining() {
    return this.bytes.length - this.pos;
  }
  need(n, what = "bytes") {
    if (n < 0 || n > this.remaining()) fail("truncated", `need ${n} ${what}, have ${this.remaining()}`, this.pos);
  }
  take(n) {
    this.need(n);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  u8() {
    this.need(1);
    return this.bytes[this.pos++];
  }
  u16() {
    const b = this.take(2);
    return b[0] | (b[1] << 8);
  }
  u32() {
    const b = this.take(4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }
  u64() {
    let v = 0n;
    const b = this.take(8);
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  }
  // Monero's cryptonote varint (LEB128, little endian, 7 bits per byte).
  // Values above Number.MAX_SAFE_INTEGER are returned as decimal strings so
  // valid uint64 fields (unlock_time, v1 amounts, fees) stay lossless and
  // JSON-serializable.
  varint() {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      const b = this.u8();
      if (i === 9 && (b & 0x7f) > 1) fail("varint-overflow", "varint overflows uint64", this.pos - 1);
      if (i > 0 && b === 0) fail("non-canonical-varint", "varint has a trailing zero byte", this.pos - 1);
      value |= BigInt(b & 0x7f) << BigInt(7 * i);
      if ((b & 0x80) === 0) {
        return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
      }
    }
    fail("varint-overflow", "varint is longer than 10 bytes", this.pos);
  }
  blob(max = this.limits.maxBlob) {
    const n = this.varint();
    if (typeof n !== "number" || n > max) fail("limits", `blob length ${n} exceeds ${max}`, this.pos);
    return this.take(n);
  }
  count(max = this.limits.maxItems) {
    const n = this.varint();
    if (typeof n !== "number" || n > max) fail("limits", `count ${n} exceeds ${max}`, this.pos);
    return n;
  }
  hash() {
    return toHex(this.take(32));
  }
  key() {
    return toHex(this.take(32));
  }
  hex(n) {
    return toHex(this.take(n));
  }
}
