// Epee portable-storage encoder for the daemon's /get_blocks_by_height.bin request.
// Format verified byte-for-byte against a recorded request on a real stagenet node.
const HEADER = Uint8Array.from([0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01]);
const TYPE_UINT64 = 5;
const ARRAY_FLAG = 0x80;

const sizeVarint = (n) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("portable-storage size out of range");
  if (n < 0x40) return Uint8Array.of((n << 2) & 0xff);
  if (n < 0x4000) return Uint8Array.of(((n << 2) | 1) & 0xff, (n >> 6) & 0xff);
  if (n < 0x40000000) return Uint8Array.of(((n << 2) | 2) & 0xff, (n >> 6) & 0xff, (n >> 14) & 0xff, (n >> 22) & 0xff);
  let v = (BigInt(n) << 2n) | 3n;
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};

const u64 = (h) => {
  if (!Number.isSafeInteger(h) || h < 0) throw new RangeError("height must be a non-negative safe integer");
  const out = new Uint8Array(8);
  let v = BigInt(h);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};

/**
 * Encode `{"heights":[...]}` in the epee portable-storage binary form accepted by
 * `/get_blocks_by_height.bin`. Pure function: no network, no globals, no dependencies.
 */
export function encodeBlocksByHeightRequest(heights) {
  if (!Array.isArray(heights) || heights.length === 0) throw new RangeError("heights must be a non-empty array");
  const name = new TextEncoder().encode("heights");
  const count = sizeVarint(heights.length);
  const parts = [
    HEADER,
    sizeVarint(1),
    Uint8Array.of(name.length),
    name,
    Uint8Array.of(TYPE_UINT64 | ARRAY_FLAG),
    count,
  ];
  let size = parts.reduce((n, p) => n + p.length, 0) + heights.length * 8;
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  for (const height of heights) {
    out.set(u64(height), off);
    off += 8;
  }
  return out;
}
