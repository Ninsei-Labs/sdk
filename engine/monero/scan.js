// THE MONERO INDEXER FOR THE SDK. The browser bundle carries a generated copy; this module is the source the package
// checks and tests use. Edit it here and regenerate the browser copy with `pnpm run build:sdk:docker` when a bundle
// change is needed.
//
// MONERO INDEXER: we find arrivals at the swap address ourselves by parsing blocks.
// WHY. Before, arrivals were learned from monero-wallet-rpc through a watch-only wallet, a path that hit a defect
// (the wallet+keys pair is created and never reopens) and where one instance held one wallet, so scanning 25
// swaps took 140 s. Our own block parsing depends on neither.
// WHAT IS NEEDED: the VIEW KEY and the PUBLIC SPEND KEY - both on the client and already sent to the backend by
// an allowlist. The spend key is NOT needed: seeing arrivals and spending them are different rights, the
// non-custodial boundary.
// FORMULAS FROM THE MONERO SOURCES, not from memory:
//   derivation    = 8 * (view_secret * tx_public_key)
//   scalar_i      = Hs(derivation || varint(i))
//   derived_key_i = scalar_i * G + spend_public_key
//   amount_i      = ecdhInfo[i].amount XOR Hs("amount" || derivation)[0..8]   (RingCT v2)
//   amount_i      = ecdhInfo[i].amount - Hs(derivation)                        (RingCT v1)
// Both versions are implemented: old transactions in the chain are still there.
// keccak-256 from @noble/hashes, the same package as the SDK core: the standalone keccak256 npm package needs Buffer.
// THE unlock_time RULE IS THE SAME ONE, lives next door (./unlock.js) and is re-exported from here.
//
//
//

import { ed25519 } from "@noble/curves/ed25519.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { decodeEd25519Point } from "../atomic/ed25519-point.js";
import { UNLOCK_TIME_BLOCK_MAX, unlockStateOf, laterBoundary } from "./unlock.js";
import { decodeAddressKeys } from "./arrivalRead.js";
import { statusRefusal } from "./answerStatus.js";
import { decodeTransactionBlob } from "./blocks-parser/index.mjs";
export { UNLOCK_TIME_BLOCK_MAX, unlockStateOf, laterBoundary };

export function keccak(bytes) {
  return keccak_256(bytes);
}

// Order of the edwards25519 group (l). Taken from the curve, not a remembered number: a wrong constant would
// corrupt the scalar, the derivation and the sum - an "invisible arrival".
export const ED_ORDER = ed25519.Point.CURVE().n;

// THE SECOND PEDERSEN GENERATOR, FROM THE MONERO SOURCE. `rct::H` is a fixed point whose discrete logarithm to
// the base point is unknown: C = mask*G + amount*H. The bytes are the compressed point from
// monero/src/ringct/rctTypes.h (`static const key H`), not a value recomputed from a remembered string.
// It is the same point the DLEQ module calls Galt - one constant, two uses, no second derivation.
export const PEDERSEN_H = "8b655970153799af2aeadc9ff1add0ea6c7251d54154cfa92c173a0dd39c1f94";
const PEDERSEN_H_POINT = decodeEd25519Point(PEDERSEN_H, "pedersen-h");

function scalarPoint(point, scalar) {
  const mod = ((BigInt(scalar) % ED_ORDER) + ED_ORDER) % ED_ORDER;
  return mod === 0n ? ed25519.Point.ZERO : point.multiply(mod);
}

/** The Pedersen commitment C = mask*G + amount*H, compressed. Used to check a decoded amount against `outPk`. */
export function amountMaskCommitment(amount, mask) {
  const value = BigInt(amount);
  if (value < 0n) throw new Error("the amount must not be negative");
  return scalarPoint(ed25519.Point.BASE, mask).add(scalarPoint(PEDERSEN_H_POINT, value)).toHex();
}

export function hexToBytes(hex) {
  const t = String(hex).trim().replace(/^0x/, "");
  if (t.length % 2) throw new Error("odd hex length");
  const out = new Uint8Array(t.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(t.substr(i * 2, 2), 16);
  return out;
}
export function bytesToHex(b) {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const sameJsonValue = (left, right) => {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameJsonValue(value, right[index]));
  }
  if (left && right && typeof left === "object" && typeof right === "object") {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && sameJsonValue(left[key], right[key]),
    );
  }
  return false;
};

// A TRANSACTION MUST CARRY ITS OUTPUTS, AND A RINGCT BODY MUST CARRY ONE COMMITMENT PER OUTPUT. Monerod returns
// `vout` as the output list and, for a RingCT transaction (rct type above 0), one `rct_signatures.outPk` commitment
// per output. A missing/empty output list or a mismatched commitment count is a truncated or foreign body, not a
// zero-value payment; the miner transaction has type 0 and no outPk, which is the normal shape.
export function transactionShapeRefusal(tx) {
  if (!tx || typeof tx !== "object" || Array.isArray(tx)) {
    return { field: "transaction", reason: "not-object" };
  }
  if (!Array.isArray(tx.vout) || tx.vout.length === 0) {
    return { field: "vout", reason: "no-outputs" };
  }
  const rct = tx.rct_signatures;
  if (rct && typeof rct === "object" && !Array.isArray(rct)) {
    const type = Number(rct.type);
    if (Number.isFinite(type) && type > 0) {
      if (!Array.isArray(rct.outPk) || rct.outPk.length !== tx.vout.length) {
        return { field: "outPk", reason: "output-count" };
      }
    }
  }
  return null;
}

// ONE TRANSACTION ANSWER IS NOT ITS LABEL. `/get_transactions` returns a wrapper `tx_hash` beside a decoded JSON
// body and (on monerod) the transaction blob as `as_hex`. When the blob is present, its hash must be the hash named
// and every field the parser reads must agree with that blob; otherwise the body is another transaction's. Returns
// null when the answer carries no blob (older synthetic readers), true on agreement, false on a substituted body.
export function transactionMatchesBlob(txHash, asHex, body) {
  if (typeof asHex !== "string" || asHex.trim() === "") return null;
  let decoded;
  try {
    decoded = decodeTransactionBlob(hexToBytes(asHex.trim()));
  } catch {
    return false;
  }
  const expected = String(txHash || "")
    .replace(/^0x/, "")
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected) || decoded.hash !== expected) return false;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  for (const key of Object.keys(decoded.json)) {
    if (!Object.prototype.hasOwnProperty.call(body, key) || !sameJsonValue(body[key], decoded.json[key])) {
      return false;
    }
  }
  return true;
}

// BYTE ORDER IS LITTLE-ENDIAN. Monero stores scalars least-significant first, and sc_reduce32 reads the 32 hash
// bytes that way. Reading them big-endian gives a DIFFERENT number, the derivation does not match, and the
// arrival is not found SILENTLY.
export function scalarFromBytesLE(bytes) {
  const rev = Uint8Array.from(bytes).reverse();
  return BigInt("0x" + bytesToHex(rev));
}
export function scalarFromHexLE(hex) {
  return scalarFromBytesLE(hexToBytes(hex));
}
export function scalarToBytesLE(v, n = 32) {
  const out = new Uint8Array(n);
  let x = BigInt(v);
  for (let i = 0; i < n; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

// Hash to scalar: Hs(...) in Monero = keccak256 read LEAST-SIGNIFICANT first, reduced mod l.
export function hashToScalar(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    buf.set(p, o);
    o += p.length;
  }
  return scalarFromBytesLE(keccak(buf)) % ED_ORDER;
}

// Monero varint (LEB128, 7 bits per byte, high bit = continuation).
export function varint(n) {
  const out = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return new Uint8Array(out);
}

// The swap public key is checked on parse. One strict decoder serves every point in a transaction, so a
// non-canonical encoding, identity or torsion point cannot become an output under one code path only.
function pointFromHex(hex, field = "point") {
  return decodeEd25519Point(hex, field);
}

// derivation = 8 * (view_secret * tx_public_key) - exactly what generate_key_derivation does.
//
// BYTE ORDER: HERE WAS A SILENT LOSS OF ARRIVALS. The view key comes in two forms that look identical as a
// string: from monero-rpc as LITTLE-ENDIAN BYTES, from the swap record as a NUMBER in hex. Reading one as the
// other gives another scalar: the derivation does not match, the arrival is not found, and no error is written.
// So the form is tried EXPLICITLY and the winner is named in the result.
export function viewSecretCandidates(viewSecret) {
  if (typeof viewSecret === "bigint") return [["number", viewSecret % ED_ORDER]];
  const hex = String(viewSecret).replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return [["unparsed", null]];
  // Both forms are reduced mod the group order: without this, a value larger than the order (any garbage string)
  // cannot produce a point and the key check would crash instead of saying "no match".
  return [
    ["BE-number", BigInt("0x" + hex) % ED_ORDER],
    ["LE-bytes", scalarFromHexLE(hex) % ED_ORDER],
  ];
}

// WHETHER THE VIEW KEY MATCHES THE ADDRESS. One comparison: the key point must equal the view point in the
// address. Return: the form name that matched; false - no form matched, so the key is from another address;
// null - nothing to compare.
export function viewKeyFormForAddress(viewSecret, expectedViewPubHex) {
  const want = String(expectedViewPubHex || "").toLowerCase();
  if (!want) return null;
  for (const [form, v] of viewSecretCandidates(viewSecret)) {
    if (v === null) continue;
    if (ed25519.Point.BASE.multiply(v).toHex().toLowerCase() === want) return form;
  }
  return false;
}

// THE KEY MATERIAL MUST BELONG TO THE ADDRESS IT IS SCANNED FOR. A public `scanRange` used to try both byte-order
// readings of the view key and could count a payment to another address as ours. This is the ONE binding rule: the
// scanner and both facade paths call it, so a host cannot get a different answer by choosing another entry point.
// A subaddress or integrated address is refused here; the joint address this SDK builds is primary.
export function watchedAddressVerdict({ address, viewSecret, spendPub } = {}) {
  let keys;
  try {
    keys = decodeAddressKeys(address);
  } catch {
    return { ok: false, code: "bad-input", why: "not-a-monero-address", field: "address" };
  }
  if (!keys.network) return { ok: false, code: "bad-input", why: "not-a-primary-address", field: "address" };
  // ARRIVAL DOES NOT NEED THE PRIVATE SPEND KEY. The public spend key is in the address, so a caller that has only
  // the address and the view secret still binds the watched identity; a supplied key is checked against it.
  const wantedSpend = String(spendPub === undefined || spendPub === null ? "" : spendPub)
    .replace(/^0x/, "")
    .toLowerCase();
  if (wantedSpend && wantedSpend !== keys.spendPub.toLowerCase()) {
    return { ok: false, code: "xmr-address-mismatch", field: "spendPub" };
  }
  const form = viewKeyFormForAddress(viewSecret, keys.viewPub);
  if (!form) return { ok: false, code: "xmr-address-mismatch", field: "viewSecret" };
  const secret = viewSecretCandidates(viewSecret).find(([name]) => name === form)?.[1];
  if (secret === undefined || secret === null) {
    return { ok: false, code: "xmr-address-mismatch", field: "viewSecret" };
  }
  return { ok: true, address, keys, form, viewSecret: secret, spendPub: keys.spendPub };
}

export function keyDerivation(txPublicKeyHex, viewSecretHex) {
  const txPub = pointFromHex(txPublicKeyHex, "txPublicKey");
  // The view key is accepted both as LE bytes from monero-rpc and as a number if already parsed.
  const a =
    (typeof viewSecretHex === "bigint" ? viewSecretHex : scalarFromHexLE(String(viewSecretHex).replace(/^0x/, ""))) %
    ED_ORDER;
  const shared = txPub.multiply(a);
  // IMPORTANT: return BYTES, not a hex string. A string would later travel as the string's "bytes" (ASCII codes
  // into the hash) and the arrival simply would not be found - silently.
  return hexToBytes(shared.multiply(8n).toHex()); // 32-byte point (ge_tobytes) - this is the derivation
}

// derived_key_i = Hs(derivation || varint(i)) * G + B
export function derivedOutputKey(derivation, outputIndex, spendPubHex, spendPoint = null) {
  const scalar = hashToScalar(derivation, varint(outputIndex));
  const point = ed25519.Point.BASE.multiply(scalar).add(spendPoint || pointFromHex(spendPubHex));
  return point.toHex();
}

// view_tag = first byte of H("view_tag" || derivation || varint(output_index)). The wallet skips an output whose
// tag does not match before it derives the one-time key; a payment that a maker tags wrongly is not spendable from
// the wallet, so the scanner must not count it as an arrival either.
export function viewTagOf(derivation, outputIndex) {
  const salt = new TextEncoder().encode("view_tag");
  const index = varint(outputIndex);
  const buf = new Uint8Array(salt.length + derivation.length + index.length);
  buf.set(salt, 0);
  buf.set(derivation, salt.length);
  buf.set(index, salt.length + derivation.length);
  return bytesToHex(keccak(buf).subarray(0, 1));
}

// Helper: the tx public key sits in the transaction extra, tag 0x01, 32 bytes. We read extra as is - the same
// parse the wallet does. extra arrives from the node as a BYTE ARRAY (not hex), so both forms are accepted.
//
// MONERO'S EXTRA IS A TAGGED SEQUENCE, NOT A FIXED LAYOUT. The tags we must know here:
//   0x00 padding      - a run of zero bytes (the tag itself is one of them), no length field;
//   0x01 public key   - 32 bytes;
//   0x02 nonce        - varint length, then that many bytes;
//   0x03 merge mining - a length-prefixed string holding varint depth + 32-byte hash;
//   0x04 additional   - varint count, then count * 32-byte public keys, ONE PER OUTPUT INDEX.
// The old parser treated 0x00 as an additional key and skipped it with `1 + b[i+1]`, and it stopped at 0x04.
// A subaddress payment in a mixed transaction then looked absent: the main key does not derive that output.
function readExtraVarint(bytes, at) {
  let value = 0n;
  let shift = 0n;
  let i = at;
  for (let count = 0; count < 10 && i < bytes.length; count++) {
    const byte = bytes[i++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: i };
    shift += 7n;
  }
  return null;
}

/** The transaction keys in `extra`: the main key(s) and the per-output additional keys (tag 0x04). */
export function txKeysFromExtra(extra) {
  const b = Array.isArray(extra) ? Uint8Array.from(extra) : hexToBytes(extra);
  const txPublicKeys = [];
  const additionalPublicKeys = [];
  const invalid = (field, reason, index) => ({
    txPublicKeys: [],
    additionalPublicKeys: [],
    invalid: { code: "xmr-extra-invalid", field, reason, index },
  });
  let i = 0;
  while (i < b.length) {
    const tagIndex = i;
    const tag = b[i++];
    if (tag === 0x00) {
      // PADDING IS ONLY TRAILING BYTES IN MONERO. `tx_extra_padding` reads zero bytes until the end; a non-zero
      // byte after padding makes the wallet refuse the whole extra. It also caps the run at 255 bytes.
      let count = 1;
      while (i < b.length && b[i] === 0x00) {
        i += 1;
        count += 1;
      }
      if (count > 255) return invalid("extra", "padding-too-long", tagIndex);
      if (i < b.length) return invalid("extra", "padding-before-data", tagIndex);
      continue;
    }
    if (tag === 0x01) {
      if (i + 32 > b.length) return invalid("txPublicKey", "truncated", tagIndex);
      txPublicKeys.push(bytesToHex(b.subarray(i, i + 32)));
      i += 32;
      continue;
    }
    if (tag === 0x02 || tag === 0x03 || tag === 0xde) {
      const size = readExtraVarint(b, i);
      if (!size) return invalid(tag === 0x02 ? "nonce" : "extra", "bad-length", tagIndex);
      // A NONCE IS AT MOST 255 BYTES. The wallet's `tx_extra_nonce` refuses a longer field, and then the whole
      // transaction is invisible: a key parsed before it must not survive as a partial answer.
      if (tag === 0x02 && size.value > 255n) return invalid("nonce", "too-long", tagIndex);
      if (size.value > BigInt(b.length - size.next))
        return invalid(tag === 0x02 ? "nonce" : "extra", "truncated", tagIndex);
      i = size.next + Number(size.value);
      continue;
    }
    if (tag === 0x04) {
      const count = readExtraVarint(b, i);
      if (!count) return invalid("additionalPublicKey", "bad-count", tagIndex);
      if (count.value > BigInt(Math.floor((b.length - count.next) / 32))) {
        return invalid("additionalPublicKey", "truncated", tagIndex);
      }
      i = count.next;
      for (let n = 0; n < Number(count.value); n++) {
        additionalPublicKeys.push(bytesToHex(b.subarray(i, i + 32)));
        i += 32;
      }
      continue;
    }
    // An unknown tag is not a guess: the wallet's parser refuses it, and so do we. Keeping the keys parsed before
    // it would count an output the wallet never sees.
    return invalid("extra", "unknown-tag", tagIndex);
  }
  return { txPublicKeys, additionalPublicKeys, invalid: null };
}

/** The first tx public key in `extra`, or null. Kept for callers that only need the primary key. */
export function txPublicKeyFromExtra(extra) {
  const keys = txKeysFromExtra(extra);
  return keys.invalid ? null : keys.txPublicKeys[0] || null;
}

// Amount and mask decryption. THE ENCODING IS CHOSEN BY THE RingCT TYPE, not by a boolean:
//   types 0-3 (old): every ecdhInfo entry carries a 32-byte amount and a 32-byte mask;
//   types 4-6 (Bulletproof2, CLSAG, BulletproofPlus): the entry carries only the 8-byte amount, and the
//   receiver DERIVES the mask as Hs("commitment_mask" || sharedSec). A transaction from a current node has no
//   `ecdhInfo.mask` at all.
//
// THE SECRET IS THE DERIVATION SCALAR, NOT THE DERIVATION. Easy to get wrong: both are 32 bytes, but what goes
// into genAmountEncodingFactor is the scalar (derivation_to_scalar), written LEAST-SIGNIFICANT first. With the
// derivation the result looks plausible and is WRONG (checked on live numbers).
//
// THE TWO OLD FACTORS ARE DIFFERENT: amount -= Hs(Hs(sharedSec)), mask -= Hs(sharedSec). Using the amount's
// double hash for the mask (the first version) makes every old-encoding commitment fail.
function compactEncoding(rctType) {
  return Number(rctType) >= 4;
}
function oldFactor(scalarLE, label) {
  const base = hashToScalar(scalarLE);
  if (label === "mask") return base;
  return hashToScalar(hexToBytes(base.toString(16).padStart(64, "0")));
}
function decodeField(ecdhHex, scalarLE, rctType, label) {
  if (compactEncoding(rctType)) {
    if (label === "mask") return hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
    const enc = hexToBytes(ecdhHex);
    const prefix = new TextEncoder().encode(label);
    const buf = new Uint8Array(prefix.length + scalarLE.length);
    buf.set(prefix, 0);
    buf.set(scalarLE, prefix.length);
    const factor = keccak(buf);
    const out = enc.slice();
    for (let i = 0; i < out.length && i < factor.length; i++) out[i] ^= factor[i];
    return scalarFromBytesLE(out);
  }
  const enc = hexToBytes(ecdhHex);
  const value = BigInt("0x" + bytesToHex(enc)) % ED_ORDER;
  return (value - oldFactor(scalarLE, label) + ED_ORDER) % ED_ORDER;
}

export function decodeAmount(ecdhAmountHex, scalarLE, rctType) {
  return decodeField(ecdhAmountHex, scalarLE, rctType, "amount");
}

export function decodeMask(ecdhMaskHex, scalarLE, rctType) {
  return decodeField(ecdhMaskHex, scalarLE, rctType, "mask");
}

// MAIN: parse a transaction and return OUR outputs (their indices, keys and amounts).
// txView - { txPublicKey(s), additionalPublicKeys, vout: [{key, index}], ecdhAmounts: [...], ecdhMasks: [...], outPk: [...], rctVersion }
//
// ADDITIONAL KEYS ARE PER OUTPUT, NOT PER TRANSACTION. A transaction paying several subaddresses carries tag 0x04:
// key i belongs to output i. Trying only the main key misses those outputs; trying every additional key against
// every output would be wrong in the other direction and can match another recipient's output. The main key is
// tried first, then this output's own additional key, exactly as the wallet does.
export function findOurOutputs({
  txPublicKey = null,
  txPublicKeys = null,
  additionalPublicKeys = [],
  viewSecretHex,
  spendPubHex,
  spendPoint = null,
  outputs,
  ecdhAmounts = [],
  ecdhMasks = [],
  outPk = [],
  rctVersion = 2,
}) {
  const primaryKeys = Array.isArray(txPublicKeys) ? txPublicKeys.filter(Boolean) : txPublicKey ? [txPublicKey] : [];
  const additional = Array.isArray(additionalPublicKeys) ? additionalPublicKeys : [];
  const refusals = [];
  if (!primaryKeys.length && !additional.length)
    throw new Error("the transaction has no public key (extra tag 0x01/0x04) - nothing to parse");
  // ONE DECODE FOR THE ADDRESS, NOT ONE PER OUTPUT. The spend key is public and the same for every output; decoding
  // it inside derivedOutputKey repeated a strict subgroup check for every candidate of every output.
  const spend = spendPoint || pointFromHex(spendPubHex);
  // The key form is tried EXPLICITLY; the winner's name goes up so the log shows what was used. If none matched,
  // the first meaningful form is returned, not nothing. A bound watched entry already carries one numeric secret,
  // so the normal recovery paths have one candidate here.
  const usable = viewSecretCandidates(viewSecretHex).filter(([, v]) => v !== null);
  const first = usable[0] || ["unparsed", null];
  let firstPrimaryDerivation = null;
  for (const [form, secret] of usable) {
    const isFirstForm = form === first[0];
    // A MALFORMED EXTRA KEY IS NOT A REASON TO STOP LOOKING AT THE OTHER KEYS. Monero's wallet skips a key that is
    // not a curve point and keeps scanning; a transaction with one bad tag-0x01 key otherwise blinds every arrival
    // whose range includes its block.
    const primaryDerivations = [];
    for (const [index, key] of primaryKeys.entries()) {
      try {
        const derivation = keyDerivation(key, secret);
        primaryDerivations.push(derivation);
        if (isFirstForm && index === 0) firstPrimaryDerivation = derivation;
      } catch (error) {
        // A malformed extra key is still a named refusal, even though the scanner keeps looking at the other keys.
        refusals.push({
          code: error.code || "xmr-point-invalid",
          field: error.field || "txPublicKey",
          reason: error.reason || "invalid",
        });
      }
    }
    const found = [];
    for (const o of outputs) {
      // COMPARE FIRST; DECODE ONLY A MATCH. A strict decode of every output key (including every foreign output in
      // the block) was the largest added cost in 0.65.0. Only an output whose derived key is the address's output
      // needs its own key and commitment checked; a foreign output cannot become ours by carrying a bad point.
      const keyText = String(o.key === null || o.key === undefined ? "" : o.key)
        .replace(/^0x/i, "")
        .toLowerCase();
      // The main keys first, then only THIS output's additional key.
      const candidates = primaryDerivations.slice();
      if (additional[o.index]) {
        try {
          candidates.push(keyDerivation(additional[o.index], secret));
        } catch (error) {
          refusals.push({
            code: error.code || "xmr-point-invalid",
            field: error.field || "additionalPublicKey",
            reason: error.reason || "invalid",
          });
        }
      }
      for (const derivation of candidates) {
        const scalar = hashToScalar(derivation, varint(o.index));
        const derived = derivedOutputKey(derivation, o.index, spendPubHex, spend);
        if (derived.toLowerCase() !== keyText) continue;
        // THE VIEW TAG IS THE WALLET'S FIRST FILTER. A correct output key with a wrong tag is still invisible to the
        // withdrawal wallet; count it and the arrival reports XMR that cannot be spent from the page.
        if (o.viewTag !== null && o.viewTag !== undefined && String(o.viewTag) !== viewTagOf(derivation, o.index)) {
          refusals.push({ code: "xmr-view-tag", field: "view-tag", reason: "mismatch", index: o.index });
          break;
        }
        // THE OUTPUT PAYS THE ADDRESS. Its key is a money-bearing point now, so the strict decode is still applied.
        try {
          pointFromHex(o.key, "output-key");
        } catch (error) {
          refusals.push({
            code: error.code || "xmr-point-invalid",
            field: error.field || "output-key",
            reason: error.reason || "invalid",
          });
          break;
        }
        // The amount decryption uses THIS output's SCALAR, least-significant first.
        const amount = ecdhAmounts[o.index]
          ? decodeAmount(ecdhAmounts[o.index], scalarToBytesLE(scalar), rctVersion)
          : null;
        // THE COMMITMENT CHECK: outPk[i] = mask*G + amount*H. A node can flip a bit of the encrypted amount
        // without any key; the commitment is the only figure it cannot forge. A missing or mismatching
        // commitment is named on the output instead of being accepted as an arrival.
        // COMPACT TYPES HAVE NO mask FIELD: it is derived from the same scalar. Old types carry it.
        const mask = compactEncoding(rctVersion)
          ? decodeMask(null, scalarToBytesLE(scalar), rctVersion)
          : ecdhMasks[o.index]
            ? decodeMask(ecdhMasks[o.index], scalarToBytesLE(scalar), rctVersion)
            : null;
        let commitment = null;
        if (outPk[o.index]) {
          try {
            commitment = pointFromHex(outPk[o.index], "outPk");
          } catch (error) {
            refusals.push({
              code: error.code || "xmr-point-invalid",
              field: error.field || "outPk",
              reason: error.reason || "invalid",
            });
          }
        }
        let amountVerified = false;
        if (amount !== null && mask !== null && commitment) {
          try {
            amountVerified = commitment.toHex().toLowerCase() === amountMaskCommitment(amount, mask).toLowerCase();
          } catch {
            amountVerified = false;
          }
        }
        found.push({
          index: o.index,
          key: o.key,
          amountAtomic: amount,
          maskAtomic: mask,
          amountVerified,
          derivation: bytesToHex(derivation),
        });
        break; // one derivation per output; a later key cannot make it ours twice
      }
    }
    if (found.length) return { derivation: found[0].derivation, outputs: found, refusals, viewKeyForm: form };
  }
  let fallback = firstPrimaryDerivation === null ? null : bytesToHex(firstPrimaryDerivation);
  return {
    derivation: fallback,
    outputs: [],
    refusals,
    viewKeyForm: first[0],
  };
}

// ============================================================================================
// SCANNING A HEIGHT RANGE. This is the indexing itself: read blocks in order, take their transaction hashes
// and parse them with ONE request per block, then check each transaction's outputs against ALL watched
// addresses at once. That is why the scan does not depend on the number of swaps.
//
// Deliberately NOT here: truncation, "height-based" confirmations, writing state to files. The height is a call
// parameter; the caller owns the scan state.
// ============================================================================================

// A trailing-slash trim without a backtracking regular expression: the daemon URL is caller input, and CodeQL
// flags `/+$` on a long run of slashes as a possible denial of service.
const baseUrl = (value) => {
  let out = String(value);
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
};

const isUntrustedAnswer = (answer) =>
  Boolean(
    answer &&
    typeof answer === "object" &&
    (answer.untrusted === true ||
      (answer.result && typeof answer.result === "object" && answer.result.untrusted === true)),
  );

export async function fetchBlock(daemonUrl, height, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  // THE DEADLINE COVERS THE BODY, NOT ONLY THE HEADERS. Without a signal a daemon that sends `{` and stops holds
  // the whole scan forever.
  const signal =
    typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 8000))
      : undefined;
  const res = await fetchImpl(`${baseUrl(daemonUrl)}/json_rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "block", method: "get_block", params: { height } }),
    signal,
  });
  const j = await res.json();
  if (isUntrustedAnswer(j)) throw new Error("block untrusted: " + height);
  // A BUSY OR UNSTATED DAEMON IS NOT AN EMPTY BLOCK. The daemon answers BUSY while it is still indexing; a reader
  // that treats the missing `json` as "no transactions" reports a complete range with a smaller balance.
  if (!j || !j.result)
    throw new Error(`block ${height} not received: ${j && j.error ? j.error.message : "empty answer"}`);
  const refusal = statusRefusal(j, "result");
  if (refusal) {
    throw new Error(
      refusal.why === "busy"
        ? `block ${height}: daemon is BUSY`
        : `block ${height}: daemon status ${refusal.status || "missing"}`,
    );
  }
  // A BLOCK ANSWER BELONGS TO THE HEIGHT ASKED FOR. A header for another height or an orphaned header is not that
  // block; the scan must mark the height unreadable instead of counting another block's transactions.
  const header = j.result.block_header;
  const headerHeight = Number(header && header.height);
  if (
    !header ||
    !Number.isSafeInteger(headerHeight) ||
    headerHeight !== Number(height) ||
    header.orphan_status === true
  ) {
    const error = new Error(`block ${height}: answer is for another height or orphaned`);
    error.code = "block-ambiguous";
    throw error;
  }
  // THE BLOCK MUST CARRY ITS DECODED BODY. `json` is what scanRange walks; without it the block is unreadable, not
  // empty. A result with only a blob or a header is refused by the same rule.
  if (j.result.json === undefined || j.result.json === null || j.result.json === "") {
    throw new Error(`block ${height}: no decoded body`);
  }
  return j.result;
}

// Transactions by hash list. We hit the PATH /get_transactions, not /json_rpc: over JSON-RPC this method
// silently returns empty, which looks like "no transactions".
export async function fetchTransactions(daemonUrl, hashes, fetchImpl = globalThis.fetch, timeoutMs = 8000) {
  if (!hashes.length) return [];
  // A RESTRICTED MONEROD REFUSES A REQUEST WITH MORE THAN 100 HASHES. Splitting here keeps the batch rule in one
  // place: every caller gets the same complete set, and a refused batch still makes the whole read fail loudly.
  const uniqueHashes = [...new Set(hashes.map((h) => String(h).replace(/^0x/, "").toLowerCase()))];
  if (uniqueHashes.length > 100) {
    const out = [];
    for (let from = 0; from < uniqueHashes.length; from += 100) {
      out.push(...(await fetchTransactions(daemonUrl, uniqueHashes.slice(from, from + 100), fetchImpl, timeoutMs)));
    }
    return out;
  }
  const signal =
    typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 8000))
      : undefined;
  const res = await fetchImpl(`${baseUrl(daemonUrl)}/get_transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txs_hashes: uniqueHashes, decode_as_json: true }),
    signal,
  });
  const j = await res.json();
  if (isUntrustedAnswer(j)) throw new Error("transactions-untrusted");
  // A BUSY OR UNSTATED DAEMON IS NOT AN EMPTY BLOCK. The daemon says BUSY while it is still indexing; returning []
  // would turn money that is there into a complete scan with a zero balance.
  const refusal = statusRefusal(j, "direct");
  if (refusal) {
    throw new Error(
      refusal.why === "busy" ? "transactions-busy" : "transactions-status: " + (refusal.status || "missing"),
    );
  }
  const wrappers = Array.isArray(j && j.txs) ? j.txs : [];
  const encoded = Array.isArray(j && j.txs_as_json) ? j.txs_as_json : [];
  const rawMissed = j && j.missed_tx !== undefined && j.missed_tx !== null ? j.missed_tx : [];
  if (!Array.isArray(rawMissed)) throw new Error("transactions-missed-malformed");
  const missed = new Set(rawMissed.map((hash) => String(hash).replace(/^0x/, "").toLowerCase()));
  // EVERY HASH WE ASKED FOR MUST COME BACK. A partial answer is a missing block, not a quiet "no transactions".
  const requested = [...new Set(hashes.map((h) => String(h).replace(/^0x/, "").toLowerCase()))];
  const byHash = new Map();
  for (const wrapper of wrappers) {
    const hash = String((wrapper && wrapper.tx_hash) || "")
      .replace(/^0x/, "")
      .toLowerCase();
    if (!hash) continue;
    if (byHash.has(hash)) throw new Error("transactions-duplicate: " + hash);
    byHash.set(hash, wrapper);
  }
  // A HASH NAMED IN missed_tx AND RETURNED AS A BODY IS CONTRADICTORY. Taking the body would finish the range
  // as if the node had answered; the node itself named the hash missing.
  if ([...missed].some((hash) => requested.includes(hash) || byHash.has(hash))) {
    throw new Error("transactions-missed-present");
  }
  const missing = requested.filter((h) => !byHash.has(h));
  if (missing.length) throw new Error("transactions-missing: " + missing.length);
  // EXACTLY THE REQUESTED SET. An extra transaction is not money this range asked for, and it may belong to another
  // block; counting it silently inflates the sum. A decoded body is required for every wrapper, one for one.
  if (byHash.size !== requested.length) throw new Error("transactions-extra: " + (byHash.size - requested.length));
  if (encoded.length !== wrappers.length) throw new Error("transactions-undecoded");
  // HASH AND HEIGHT LIVE IN THE WRAPPER, not in the parsed body: as_json omits them. Without this stitching a
  // "found transfer" would have neither hash nor height - useless to the caller, yet everything would look successful.
  const indexOf = new Map(
    wrappers.map((w, i) => [
      String((w && w.tx_hash) || "")
        .replace(/^0x/, "")
        .toLowerCase(),
      i,
    ]),
  );
  return requested.map((hash) => {
    const w = byHash.get(hash) || {};
    const index = indexOf.get(hash);
    const s = encoded[index];
    let body;
    try {
      body = typeof s === "string" ? JSON.parse(s) : s;
    } catch {
      throw new Error("transactions-undecoded");
    }
    const shape = transactionShapeRefusal(body);
    if (shape) throw new Error("transactions-shape: " + hash + " " + shape.field + ":" + shape.reason);
    const asHex = w.as_hex ?? (Array.isArray(j && j.txs_as_hex) ? j.txs_as_hex[index] : null);
    if (transactionMatchesBlob(hash, asHex, body) === false) throw new Error("transactions-body-mismatch: " + hash);
    if (w.as_json !== undefined && w.as_json !== null) {
      let wrapperBody;
      try {
        wrapperBody = typeof w.as_json === "string" ? JSON.parse(w.as_json) : w.as_json;
      } catch {
        throw new Error("transactions-undecoded");
      }
      const wrapperShape = transactionShapeRefusal(wrapperBody);
      if (wrapperShape) {
        throw new Error("transactions-shape: " + hash + " " + wrapperShape.field + ":" + wrapperShape.reason);
      }
      if (transactionMatchesBlob(hash, asHex, wrapperBody) === false) {
        throw new Error("transactions-body-mismatch: " + hash);
      }
    }
    body.tx_hash = w.tx_hash || body.tx_hash || null;
    if (
      missed.has(
        String(body.tx_hash || "")
          .replace(/^0x/, "")
          .toLowerCase(),
      )
    ) {
      throw new Error("transactions-missed-present");
    }
    body.block_height = w.block_height ?? null;
    body.confirmations = w.confirmations ?? null;
    body.in_pool = w.in_pool ?? null;
    return body;
  });
}

// Parsing one transaction against the watched addresses. watched: [{ address, viewSecret, spendPub }] - viewSecret
// is taken as a number, LE-hex or BE-hex. The result carries viewKeyForm: the form name that matched.
//
// THE KEY BINDING IS A PROPERTY OF THE WATCHED ENTRY, NOT OF THE TRANSACTION. `scanRange` binds every entry once
// before its block loop and passes the result here; the public `matchTransaction` binds the entries it is given.
// Re-binding inside the loop made every transaction repeat base58 decoding, keccak and an ed25519 multiplication.
function matchBoundTransaction(tx, boundWatched, { height = null, tipHeight = null, nowSec = null } = {}) {
  const out = [];
  const transactionRefusals = [];
  // BOTH KEY LISTS ARE PART OF THE TRANSACTION. A subaddress output carries its own key under tag 0x04; using only
  // `txPublicKeyFromExtra` drops exactly those outputs.
  const keys = txKeysFromExtra(tx.extra);
  if (keys.invalid) {
    // THE WALLET DOES NOT SEE A TRANSACTION WITH AN INVALID EXTRA. Return no output and name the refusal; keeping
    // the keys parsed before the bad field would count an arrival the wallet cannot spend.
    out.refusals = [keys.invalid];
    return out;
  }
  if (!keys.txPublicKeys.length && !keys.additionalPublicKeys.length) return out;
  // WHETHER THE OUTPUT IS LOCKED IS DECIDED HERE, ONCE PER TRANSACTION: all its outputs carry one unlock_time.
  // A normal transaction (unlock_time = 0) goes as before; the height comes from the block holding the transfer.
  const blockHeight = height === null || height === undefined ? (tx.block_height ?? null) : height;
  // THE INCLUSION HEIGHT IS FOR CONFIRMATIONS, THE TIP FOR THE LOCK. A height lock at 101 is open once the chain
  // has reached 101, not once the transaction was mined at 100; using the inclusion height kept a matured lock
  // reporting `xmr-locked` forever.
  const unlockHeight = tipHeight === null || tipHeight === undefined ? blockHeight : Number(tipHeight);
  const unlock = unlockStateOf(tx.unlock_time, { height: unlockHeight, nowSec });
  const keyOf = (o) => ((o.target || {}).tagged_key || o.target || {}).key;
  const viewTagOfOutput = (o) => {
    const value = ((o.target || {}).tagged_key || {}).view_tag;
    if (value === null || value === undefined || value === "") return null;
    return String(value).replace(/^0x/i, "").toLowerCase();
  };
  const outputs = (tx.vout || []).map((o, i) => ({ index: i, key: keyOf(o), viewTag: viewTagOfOutput(o) }));
  const ecdh = (tx.rct_signatures || {}).ecdhInfo || [];
  const ecdhAmounts = ecdh.map((e) => e.amount);
  const ecdhMasks = ecdh.map((e) => e.mask);
  const outPk = (tx.rct_signatures || {}).outPk || [];
  const rctVersion = (tx.rct_signatures || {}).type || 2;
  for (const { entry: w, bound } of boundWatched) {
    const r = findOurOutputs({
      txPublicKeys: keys.txPublicKeys,
      additionalPublicKeys: keys.additionalPublicKeys,
      viewSecretHex: bound.viewSecret,
      spendPubHex: bound.spendPub,
      spendPoint: bound.spendPoint,
      outputs,
      ecdhAmounts,
      ecdhMasks,
      outPk,
      rctVersion: Number(rctVersion) || 1,
    });
    transactionRefusals.push(...r.refusals);
    if (r.outputs.length)
      out.push({
        address: w.address,
        index: w.index ?? null,
        outputs: r.outputs,
        derivation: r.derivation,
        viewKeyForm: r.viewKeyForm,
        refusals: r.refusals,
        unlockTime: Number(tx.unlock_time) || 0,
        unlock,
      });
  }
  out.refusals = transactionRefusals;
  return out;
}

// THE PUBLIC FORM BINDS EACH WATCHED ENTRY BEFORE IT LOOKS AT THE TRANSACTION. An entry that is not a primary
// address with this spend key is skipped. A caller that walks many transactions may keep the result and pass it as
// `matchTransaction(..., { boundWatched })`; otherwise `matchTransaction` performs the binding itself.
export function bindWatched(watched) {
  const bound = [];
  for (const entry of watched) {
    const verdict = watchedAddressVerdict(entry);
    // AN INVALID IDENTITY IS NOT AN EMPTY WATCH. Skipping it made scanRange return a complete zero row for an
    // address whose key did not belong to it; the caller could not tell that from "no money".
    if (!verdict.ok) {
      const error = new Error("watched identity is invalid");
      error.code = verdict.code || "bad-input";
      error.params = verdict;
      throw error;
    }
    bound.push({ entry, bound: { ...verdict, spendPoint: pointFromHex(verdict.spendPub) } });
  }
  return bound;
}

export function matchTransaction(tx, watched, options = {}) {
  return matchBoundTransaction(tx, options.boundWatched || bindWatched(watched), options);
}

// Range scan. Returns per address the sum (receivedAtomic - only the UNLOCKED), hashes, the locked sum
// (lockedAtomic) with its boundary (lockedUntil) and the best (highest) height of a found output.
export async function scanRange({
  daemonUrl,
  fromHeight,
  toHeight,
  watched,
  log = () => {},
  concurrency = 4,
  nowSec = null,
  tipHeight = null,
  fetchImpl = globalThis.fetch,
}) {
  const from = Number(fromHeight),
    to = Number(toHeight);
  if (!(from >= 0) || !(to >= from)) throw new Error("bad height range: " + fromHeight + ".." + toHeight);
  const acc = new Map();
  for (const w of watched)
    acc.set(w.address, {
      address: w.address,
      receivedAtomic: 0n,
      lockedAtomic: 0n,
      lockedUntil: null,
      lockedTxids: [],
      txids: [],
      bestHeight: null,
      outputs: 0,
      viewKeyForm: null,
    });
  // MATCHES ARE COLLECTED FIRST, THEN AGGREGATED. A key reused in two blocks must remove both outputs, and parallel
  // workers cannot decide which occurrence came first.
  const matches = [];
  // BIND ONCE PER WATCHED ADDRESS. The binding does not depend on the transaction, and an invalid entry is skipped
  // here exactly as the public matcher skips it.
  const boundWatched = bindWatched(watched);
  const heights = [];
  for (let h = from; h <= to; h++) heights.push(h);
  const missingHeights = [];
  const ambiguousHeights = [];
  // ONE TRANSACTION BELONGS TO ONE BLOCK. A node that returns the same hash in two blocks (or twice in one) is
  // ambiguous, not a complete payment; track the height so the range says so instead of counting it twice.
  const seenTransactions = new Map();
  const ambiguousError = (message) => {
    const error = new Error(message);
    error.code = "block-ambiguous";
    return error;
  };
  const hashOf = (value) =>
    String(value || "")
      .replace(/^0x/, "")
      .toLowerCase();

  // Bounded parallelism: the node is a shared resource and blocks are independent.
  let cursor = 0;
  const worker = async () => {
    while (cursor < heights.length) {
      const h = heights[cursor++];
      try {
        const block = await fetchBlock(daemonUrl, h, fetchImpl);
        const body = block.json ? (typeof block.json === "string" ? JSON.parse(block.json) : block.json) : {};
        const hashes = Array.isArray(body.tx_hashes) ? body.tx_hashes.map(hashOf) : [];
        // THE MINER TRANSACTION IS NOT IN `tx_hashes`. A coinbase can pay the watched address too, so read it from
        // the decoded block when the node supplies the body; otherwise fetch it by the header's hash.
        const minerBody = body.miner_tx && typeof body.miner_tx === "object" ? body.miner_tx : null;
        if (minerBody) {
          const minerShape = transactionShapeRefusal(minerBody);
          if (minerShape) throw new Error("miner-shape: " + minerShape.field + ":" + minerShape.reason);
        }
        const minerHash = hashOf(
          body.miner_tx_hash ||
            (block.block_header && block.block_header.miner_tx_hash) ||
            (minerBody && minerBody.tx_hash),
        );
        if (body.miner_tx && !minerHash) throw ambiguousError("miner transaction without a hash");
        if (minerHash && hashes.includes(minerHash)) throw ambiguousError("miner transaction in tx_hashes");
        if (new Set(hashes).size !== hashes.length) throw ambiguousError("duplicate transaction hash in block");
        const requested = minerBody || !minerHash ? hashes : [...hashes, minerHash];
        const txs = [];
        if (minerBody) {
          if (seenTransactions.has(minerHash)) throw ambiguousError("transaction in two blocks");
          seenTransactions.set(minerHash, h);
          txs.push({ ...minerBody, tx_hash: minerHash, block_height: h });
        }
        if (requested.length) {
          const fetched = await fetchTransactions(daemonUrl, requested, fetchImpl);
          for (const tx of fetched) {
            const hash = hashOf(tx.tx_hash);
            if (!hash) throw ambiguousError("transaction without a hash");
            // A BLOCK TRANSACTION MUST BE MINED AT THIS HEIGHT. `in_pool: true`, a missing `block_height` or another
            // height is a pool or another block's answer, not a transaction of this block.
            const rawTxHeight = tx.block_height;
            const txHeight =
              rawTxHeight === null || rawTxHeight === undefined || rawTxHeight === "" ? null : Number(rawTxHeight);
            if (tx.in_pool === true || txHeight === null || !Number.isSafeInteger(txHeight) || txHeight !== h) {
              throw ambiguousError("transaction not mined in this block");
            }
            if (seenTransactions.has(hash)) throw ambiguousError("transaction in two blocks");
            seenTransactions.set(hash, h);
            txs.push(tx);
          }
        }
        for (const tx of txs) {
          for (const hit of matchBoundTransaction(tx, boundWatched, {
            height: h,
            tipHeight: tipHeight === null || tipHeight === undefined ? to : tipHeight,
            nowSec,
          })) {
            if (!acc.has(hit.address)) continue;
            const lockedHere = !!(hit.unlock && hit.unlock.locked);
            const hash = String(tx.tx_hash || "").replace(/^0x/, "");
            for (const o of hit.outputs) {
              matches.push({
                address: hit.address,
                key: String(o.key || "")
                  .replace(/^0x/i, "")
                  .toLowerCase(),
                // AN UNVERIFIED AMOUNT IS NOT MONEY. Until the Pedersen commitment confirms it, the figure is zero.
                amountAtomic: o.amountVerified ? o.amountAtomic || 0n : 0n,
                locked: lockedHere,
                hash,
                height: h,
                unlock: hit.unlock || null,
                viewKeyForm: hit.viewKeyForm || null,
              });
            }
          }
        }
      } catch (e) {
        // A BLOCK THAT COULD NOT BE READ IS NOT A BLOCK WITH NO MONEY. Keep its height so the caller can say the
        // range is partial instead of treating a smaller sum as complete. Duplicate or conflicting transactions are
        // named separately: the range is ambiguous, not merely unreadable.
        missingHeights.push(h);
        if (e && (e.code === "block-ambiguous" || /transactions-(duplicate|extra)/.test(String(e.message)))) {
          ambiguousHeights.push(h);
        }
        log({ event: "indexer_block_error", height: h, error: String(e.message).slice(0, 160) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, heights.length)) }, worker));
  const keyCounts = new Map();
  for (const match of matches) keyCounts.set(match.key, (keyCounts.get(match.key) || 0) + 1);
  const duplicateOutputKeys = [...keyCounts]
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .sort();
  const duplicated = new Set(duplicateOutputKeys);
  for (const match of matches) {
    if (duplicated.has(match.key)) continue;
    const a = acc.get(match.address);
    if (!a) continue;
    if (match.viewKeyForm) a.viewKeyForm = match.viewKeyForm;
    if (match.locked) {
      a.lockedAtomic += match.amountAtomic;
      if (match.hash && !a.lockedTxids.includes(match.hash)) a.lockedTxids.push(match.hash);
      if (laterBoundary(match.unlock) > laterBoundary(a.lockedUntil)) a.lockedUntil = match.unlock;
    } else {
      a.receivedAtomic += match.amountAtomic;
      a.outputs += 1;
    }
    if (match.hash && !a.txids.includes(match.hash)) a.txids.push(match.hash);
    if (a.bestHeight === null || match.height > a.bestHeight) a.bestHeight = match.height;
  }
  const missing = [...new Set(missingHeights)].sort((a, b) => a - b);
  const ambiguous = [...new Set(ambiguousHeights)].sort((a, b) => a - b);
  return {
    fromHeight: from,
    toHeight: to,
    results: Array.from(acc.values()),
    complete: missing.length === 0,
    missingHeights: missing,
    ...(duplicateOutputKeys.length ? { duplicateOutputKeys } : {}),
    ...(ambiguous.length ? { ambiguousHeights: ambiguous, incompleteReason: "blocks-ambiguous" } : {}),
    ...(missing.length && !ambiguous.length ? { incompleteReason: "blocks-unreadable" } : {}),
  };
}
