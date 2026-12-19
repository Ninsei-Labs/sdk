import { keccak_256 } from "@noble/hashes/sha3.js";

export const keccak = (bytes) => keccak_256(bytes);
export const keccakConcat = (...parts) => {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return keccak(out);
};
export { keccak_256 };
