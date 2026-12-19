// STRICT DECODING FOR EVERY 32-BYTE COMPRESSED ED25519 POINT THAT CARRIES MONEY.
//
// A Monero transaction supplies points from an untrusted node: transaction public keys, per-output additional
// keys, output keys and RingCT commitments. The curve decoder must agree on one form for all of them before any
// value is counted. @noble/curves' fromHex(hex, false) already refuses y >= p and the negative-zero encoding;
// this wrapper names those refusals and adds the two checks fromHex leaves to the caller: the identity and the
// prime-order subgroup.
//
// The scanner and the DLEQ verifier call the same isPrimeOrder rule; there is no second subgroup test.
import { ed25519 } from "@noble/curves/ed25519.js";
import { isPrimeOrder } from "./point-order.js";

const FIELD_P = ed25519.Point.CURVE().p;

function invalidPoint(field, reason) {
  const error = new Error("invalid ed25519 point (" + field + "): " + reason);
  error.code = "xmr-point-invalid";
  error.field = field;
  error.reason = reason;
  return error;
}

function pointBytes(hex, field) {
  const text = String(hex === null || hex === undefined ? "" : hex).replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(text)) throw invalidPoint(field, "bad-encoding");
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return { text, bytes };
}

// The encoded y is little-endian; the top bit of the last byte is the sign of x.
function encodedY(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  return y;
}

export function decodeEd25519Point(hex, field = "point") {
  const { text, bytes } = pointBytes(hex, field);
  const y = encodedY(bytes);
  const sign = (bytes[31] & 0x80) !== 0;
  if (y >= FIELD_P) throw invalidPoint(field, "non-canonical-y");
  // x = 0 has two encodings: the identity (y = 1) and the order-2 point (y = -1). The sign bit must be clear;
  // the identity itself is refused below, while the order-2 point is refused by the subgroup rule.
  if (sign && (y === 1n || y === FIELD_P - 1n)) throw invalidPoint(field, "negative-zero");
  let point;
  try {
    point = ed25519.Point.fromHex(text, false);
  } catch {
    throw invalidPoint(field, "not-on-curve");
  }
  if (point.is0()) throw invalidPoint(field, "identity");
  if (!isPrimeOrder(point)) throw invalidPoint(field, "not-prime-order");
  return point;
}

// A non-throwing form for a transaction parser: one bad field becomes a named refusal in the result instead of
// hiding an output or aborting an unrelated scan.
export function pointVerdict(hex, field = "point") {
  try {
    return { ok: true, point: decodeEd25519Point(hex, field) };
  } catch (error) {
    return {
      ok: false,
      code: error.code || "xmr-point-invalid",
      field: error.field || field,
      reason: error.reason || "invalid",
    };
  }
}
