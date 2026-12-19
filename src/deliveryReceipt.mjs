// A VERSIONED EIP-712 RECEIPT FOR AN XMR DELIVERY.
//
// WHO SIGNS. The taker signs with the order key or with a scoped `session` subkey; the node stores the receipt
// and decides when one is required. This module owns only the schema, the digest and the verifier: it keeps no
// nonce table, so a replay is prevented by the node that stores the row (the nonce is the caller's).
//
// WHAT IS BOUND. The message names the network, the factory, the escrow, the order id, the Monero txid, the
// atomic amount, the block height and a caller nonce. The domain repeats the network and uses the factory as its
// verifying contract, so the same field set signed for another factory or another chain is another receipt.
// A field or domain change is a new `DELIVERY_RECEIPT_VERSION`; the verifier accepts only the pinned one.
//
// THE AMOUNT IS TEXT AT THE BOUNDARY. `amountAtomic` is a decimal string and never a number: a JSON number
// cannot carry an atomic amount without a float round-trip. Every uint field is encoded through BigInt and the
// typed-data message carries the exact decimal text.

import { keccak256, secp256k1 } from "./primitives.mjs";
import { SdkError, refusal } from "./errors.mjs";

export const DELIVERY_RECEIPT_VERSION = 1;
export const DELIVERY_RECEIPT_DOMAIN_NAME = "NinseiDeliveryReceipt";
export const DELIVERY_RECEIPT_DOMAIN_VERSION = "1";

const DOMAIN_FIELDS = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

// The field order is the protocol: a rearrangement produces another digest and every receipt issued under the
// old order stops verifying at once.
export const DELIVERY_RECEIPT_FIELDS = [
  ["chainId", "uint256"],
  ["factory", "address"],
  ["escrow", "address"],
  ["orderId", "string"],
  ["txid", "bytes32"],
  ["amountAtomic", "uint256"],
  ["blockHeight", "uint64"],
  ["nonce", "uint256"],
];

// THE DIGEST READS THIS COPY, NEVER THE EXPORTED ARRAY. A caller that reverses or edits the public constant must
// not change the bytes of a receipt that is already signed.
const RECEIPT_FIELDS = Object.freeze(DELIVERY_RECEIPT_FIELDS.map(([name, type]) => Object.freeze([name, type])));

export const DELIVERY_RECEIPT_TYPE =
  "DeliveryReceipt(" + RECEIPT_FIELDS.map(([name, type]) => type + " " + name).join(",") + ")";

const DOMAIN_TYPE_PARTS = [
  "EIP712Domain(",
  "string name,",
  "string version,",
  "uint256 chainId,",
  "address verifyingContract)",
];
const DOMAIN_TYPE = DOMAIN_TYPE_PARTS.join("");

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

const bad = (field) => new SdkError("bad-input", { field });
const badReceipt = (field) => new SdkError("delivery-receipt-bad", { field });
const utf8 = (value) => new TextEncoder().encode(String(value));
const concat = (...arrays) => {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
};
const hexToBytes = (value) => {
  const h = String(value).replace(/^0x/, "");
  if (!h || h.length % 2 || !/^[0-9a-fA-F]+$/.test(h)) throw bad("hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToHex = (bytes) => {
  let out = "0x";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
};
const wordUint = (value, bits) => {
  const n = value;
  if (n > (bits === 64 ? MAX_UINT64 : MAX_UINT256)) throw bad("overflow");
  const out = new Uint8Array(32);
  let x = n;
  for (let i = 31; i >= 0 && x > 0n; i -= 1) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
};
const wordAddress = (value) => {
  if (typeof value !== "string" || !ADDRESS_RE.test(value)) throw bad("address");
  const out = new Uint8Array(32);
  out.set(hexToBytes(value), 12);
  return out;
};
const wordBytes32 = (value) => {
  if (typeof value !== "string" || !BYTES32_RE.test(value)) throw bad("bytes32");
  return hexToBytes(value.replace(/^0x/, ""));
};
const wordString = (value) => keccak256(utf8(value));

const addressOf = (value, field) => {
  if (typeof value !== "string" || !ADDRESS_RE.test(value)) throw bad(field);
  return value.toLowerCase();
};
const bytes32Of = (value, field) => {
  if (typeof value !== "string" || !BYTES32_RE.test(value)) throw bad(field);
  return "0x" + value.replace(/^0x/, "").toLowerCase();
};
const decimalOf = (value, field) => {
  if (typeof value === "bigint") {
    if (value < 0n) throw bad(field);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw bad(field);
    return BigInt(value);
  }
  if (typeof value !== "string") throw bad(field);
  const text = value.trim();
  if (!DECIMAL_RE.test(text)) throw bad(field);
  return BigInt(text);
};
const uintText = (value, field, bits) => {
  const n = decimalOf(value, field);
  if (n > (bits === 64 ? MAX_UINT64 : MAX_UINT256)) throw bad(field);
  return n.toString();
};
const amountText = (value) => {
  // A NUMBER IS REFUSED: 1e-6 XMR is 1000000000000 atomic units only as text, and a JSON number may already
  // have lost the low digits before this function sees it.
  if (typeof value !== "string") throw bad("amountAtomic");
  const text = value.trim();
  if (!DECIMAL_RE.test(text)) throw bad("amountAtomic");
  const n = BigInt(text);
  if (n > MAX_UINT256) throw badReceipt("amountAtomic");
  return n.toString();
};
const chainIdOf = (value) => {
  const n = decimalOf(value, "chainId");
  if (n <= 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) throw bad("chainId");
  return Number(n);
};

/** The verified facts a receipt is built from. No number is accepted for `amountAtomic`. */
export function deliveryReceiptFacts(facts) {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) throw bad("receipt");
  if (typeof facts.orderId !== "string" || facts.orderId.trim() === "") throw bad("orderId");
  return {
    chainId: chainIdOf(facts.chainId),
    factory: addressOf(facts.factory, "factory"),
    escrow: addressOf(facts.escrow, "escrow"),
    orderId: facts.orderId,
    txid: bytes32Of(facts.txid, "txid"),
    amountAtomic: amountText(facts.amountAtomic),
    blockHeight: uintText(facts.blockHeight, "blockHeight", 64),
    nonce: uintText(facts.nonce, "nonce", 256),
  };
}

/** The typed data a taker signs; uint fields travel as exact decimal text. */
export function deliveryReceiptTypedData(facts) {
  const f = deliveryReceiptFacts(facts);
  return {
    types: {
      EIP712Domain: DOMAIN_FIELDS.map((field) => ({ ...field })),
      DeliveryReceipt: RECEIPT_FIELDS.map(([name, type]) => ({ name, type })),
    },
    primaryType: "DeliveryReceipt",
    domain: {
      name: DELIVERY_RECEIPT_DOMAIN_NAME,
      version: DELIVERY_RECEIPT_DOMAIN_VERSION,
      chainId: f.chainId,
      verifyingContract: f.factory,
    },
    message: {
      chainId: String(f.chainId),
      factory: f.factory,
      escrow: f.escrow,
      orderId: f.orderId,
      txid: f.txid,
      amountAtomic: f.amountAtomic,
      blockHeight: f.blockHeight,
      nonce: f.nonce,
    },
  };
}

const fieldsEqual = (actual, expected) =>
  Array.isArray(actual) &&
  actual.length === expected.length &&
  expected.every((field, at) => actual[at] && actual[at].name === field.name && actual[at].type === field.type);

function typedFacts(typedData) {
  if (!typedData || typeof typedData !== "object" || Array.isArray(typedData)) throw bad("typedData");
  if (typedData.primaryType !== "DeliveryReceipt") throw bad("primaryType");
  const types = typedData.types && typeof typedData.types === "object" ? typedData.types : null;
  if (!types || !fieldsEqual(types.EIP712Domain, DOMAIN_FIELDS)) throw bad("types");
  if (
    !fieldsEqual(
      types.DeliveryReceipt,
      RECEIPT_FIELDS.map(([name, type]) => ({ name, type })),
    )
  ) {
    throw bad("types");
  }
  const domain = typedData.domain && typeof typedData.domain === "object" ? typedData.domain : null;
  if (!domain || domain.name !== DELIVERY_RECEIPT_DOMAIN_NAME || domain.version !== DELIVERY_RECEIPT_DOMAIN_VERSION)
    throw bad("domain");
  const f = deliveryReceiptFacts(typedData.message);
  if (Number(f.chainId) !== Number(domain.chainId)) throw bad("chainId");
  if (f.factory !== addressOf(domain.verifyingContract, "verifyingContract")) throw bad("factory");
  return f;
}

const factsOf = (input) => {
  if (input && typeof input === "object" && input.primaryType === "DeliveryReceipt") return typedFacts(input);
  return deliveryReceiptFacts(input);
};

function domainSeparator(f) {
  return keccak256(
    concat(
      keccak256(utf8(DOMAIN_TYPE)),
      keccak256(utf8(DELIVERY_RECEIPT_DOMAIN_NAME)),
      keccak256(utf8(DELIVERY_RECEIPT_DOMAIN_VERSION)),
      wordUint(BigInt(f.chainId), 256),
      wordAddress(f.factory),
    ),
  );
}

const encodeField = (type, value) => {
  if (type === "address") return wordAddress(value);
  if (type === "bytes32") return wordBytes32(value);
  if (type === "string") return wordString(value);
  if (type === "uint64") return wordUint(BigInt(value), 64);
  if (type === "uint256") return wordUint(BigInt(value), 256);
  throw bad("type");
};

function structHash(f) {
  const parts = [keccak256(utf8(DELIVERY_RECEIPT_TYPE))];
  for (const [name, type] of RECEIPT_FIELDS) parts.push(encodeField(type, f[name]));
  return keccak256(concat(...parts));
}

/** The EIP-712 digest for a facts object or for the builder's typed data. */
export function deliveryReceiptDigest(input) {
  const f = factsOf(input);
  return bytesToHex(keccak256(concat(Uint8Array.from([0x19, 0x01]), domainSeparator(f), structHash(f))));
}

const signatureOf = (signature) => {
  if (typeof signature !== "string") return null;
  let bytes;
  try {
    bytes = hexToBytes(signature);
  } catch {
    return null;
  }
  if (bytes.length !== 65) return null;
  let v = bytes[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  return { bytes, v, compact: bytes.slice(0, 64) };
};

const signerOf = (digest, signature) => {
  const parsed = signatureOf(signature);
  if (!parsed) return { ok: false, why: "bad-shape" };
  try {
    const sig = secp256k1.Signature.fromBytes(parsed.compact);
    // A HIGH-S TWIN RECOVERS THE SAME KEY ONLY AFTER FLIPPING v. ecrecover accepts it; the contract's
    // low-s rule does not, so it is refused here before any address is returned.
    if (sig.hasHighS()) return { ok: false, why: "high-s" };
    const pub = sig.addRecoveryBit(parsed.v).recoverPublicKey(hexToBytes(digest));
    const raw = pub.toBytes(false);
    return { ok: true, signer: bytesToHex(keccak256(raw.slice(1)).slice(12)) };
  } catch {
    return { ok: false, why: "unrecoverable" };
  }
};

/** Sign the typed data with a taker key; the result is the r || s || v form the verifier accepts. */
export function signDeliveryReceipt({ typedData, privateKey } = {}) {
  const digest = deliveryReceiptDigest(typedData);
  if (typeof privateKey !== "string") throw bad("privateKey");
  let key;
  try {
    key = hexToBytes(privateKey);
  } catch {
    throw bad("privateKey");
  }
  if (key.length !== 32) throw bad("privateKey");
  let sig;
  try {
    sig = secp256k1.sign(hexToBytes(digest), key, { format: "recovered", prehash: false });
  } catch {
    // A zero or out-of-range scalar is a caller input, not a crash from the curve library.
    throw bad("privateKey");
  }
  if (sig.length !== 65) throw bad("signature");
  const recovery = Number(sig[0]);
  if (recovery !== 0 && recovery !== 1) throw bad("signature");
  const out = new Uint8Array(65);
  out.set(sig.slice(1, 33), 0);
  out.set(sig.slice(33, 65), 32);
  out[64] = 27 + recovery;
  return bytesToHex(out);
}

const signerEntry = (value, field) => {
  if (typeof value === "string") return { address: addressOf(value, field), binding: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad(field);
  return { address: addressOf(value.address, field + ".address"), binding: value.binding || value.scope || null };
};

const sessionBindingOf = (entry) => {
  const raw = entry.binding;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("sessionKey.binding");
  return {
    chainId: chainIdOf(raw.chainId),
    factory: addressOf(raw.factory, "sessionKey.binding.factory"),
    order: addressOf(raw.order, "sessionKey.binding.order"),
    role: typeof raw.role === "string" && raw.role !== "" ? raw.role : null,
  };
};

/**
 * Verify a receipt against the pinned schema. `expected` names the facts the caller wants bound; a difference
 * is refused with the changed field. `orderKey` and `sessionKey` are optional; when neither is supplied the
 * result still names the recovered signer and leaves the decision to the caller.
 */
export function verifyDeliveryReceipt({
  typedData,
  signature,
  expected = null,
  orderKey = null,
  sessionKey = null,
} = {}) {
  let facts;
  try {
    facts = factsOf(typedData);
  } catch (error) {
    return refusal("delivery-receipt-bad", { field: (error && error.params && error.params.field) || "receipt" });
  }

  if (expected !== null && expected !== undefined) {
    let want;
    try {
      want = deliveryReceiptFacts(expected);
    } catch (error) {
      return refusal("delivery-receipt-bad", {
        field: "expected." + ((error && error.params && error.params.field) || "receipt"),
      });
    }
    for (const [name] of RECEIPT_FIELDS) {
      if (want[name] !== facts[name]) {
        return refusal("delivery-receipt-field-mismatch", { field: name, expected: want[name], actual: facts[name] });
      }
    }
  }

  let order = null;
  let session = null;
  try {
    if (orderKey !== null && orderKey !== undefined) order = signerEntry(orderKey, "orderKey");
    if (sessionKey !== null && sessionKey !== undefined) {
      session = signerEntry(sessionKey, "sessionKey");
      session.binding = sessionBindingOf(session);
    }
  } catch (error) {
    return refusal("delivery-receipt-bad", { field: (error && error.params && error.params.field) || "signer" });
  }

  const digest = deliveryReceiptDigest(facts);
  const recovered = signerOf(digest, signature);
  if (!recovered.ok) return refusal("delivery-receipt-bad-signature", { why: recovered.why });

  if (order && order.address === recovered.signer) {
    return { ok: true, signer: recovered.signer, signerKey: "order", binding: order.binding };
  }
  if (session && session.address === recovered.signer) {
    for (const field of ["chainId", "factory", "order"]) {
      const actual = field === "order" ? facts.escrow : facts[field];
      if (String(session.binding[field]).toLowerCase() !== String(actual).toLowerCase()) {
        return refusal("delivery-receipt-session-binding", { field, expected: session.binding[field], actual });
      }
    }
    return { ok: true, signer: recovered.signer, signerKey: "session", binding: session.binding };
  }
  if (order || session) return refusal("delivery-receipt-signer-mismatch", { signer: recovered.signer });
  return { ok: true, signer: recovered.signer, signerKey: null, binding: null };
}
