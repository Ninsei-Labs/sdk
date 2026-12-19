#!/usr/bin/env node
// A DELIVERY RECEIPT MUST NAME THE SAME FACTS THE TAKER SIGNED.
//
// The vector below is a hand-written EIP-712 encoding: its type strings, domain and field order are written out
// here rather than imported, and the digest is pinned as a literal. The module must agree with that independent
// encoding; a change to the field set, the domain or the amount rule reddens this check.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DELIVERY_RECEIPT_DOMAIN_NAME,
  DELIVERY_RECEIPT_DOMAIN_VERSION,
  DELIVERY_RECEIPT_FIELDS,
  DELIVERY_RECEIPT_TYPE,
  DELIVERY_RECEIPT_VERSION,
  deliveryReceiptDigest,
  deliveryReceiptFacts,
  deliveryReceiptTypedData,
  signDeliveryReceipt,
  verifyDeliveryReceipt,
} from "../src/public/order.mjs";
import { recoverySubkey } from "../src/public/recovery.mjs";
import { keccak256, secp256k1 } from "../src/primitives.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORDS = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const CHAIN = 421614;
const FACTORY = "0x" + "11".repeat(20);
const ESCROW = "0x" + "22".repeat(20);
const ORDER_ID = "oq_8a9e2f88be37bbc921884992";
const TXID = "0x" + "33".repeat(32);
const AMOUNT = "123456789012";
const HEIGHT = 123456;
const NONCE = "42";
const FACTS = {
  chainId: CHAIN,
  factory: FACTORY,
  escrow: ESCROW,
  orderId: ORDER_ID,
  txid: TXID,
  amountAtomic: AMOUNT,
  blockHeight: HEIGHT,
  nonce: NONCE,
};
const EXPECTED_DIGEST = "0xf93021320235d065032cc556dd47d99c404d0dec6e5f3cf4ad53eb91b3be0ed5";
const KEY = "0x" + "11".repeat(32);
const ADDRESS = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
const OTHER_KEY = "0x" + "22".repeat(32);

let pass = 0;
const fails = [];
const ok = (message) => {
  pass += 1;
  console.log("  ok    " + message);
};
const bad = (message) => {
  fails.push(message);
  console.log("  FAIL  " + message);
};
const utf8 = (value) => new TextEncoder().encode(value);
const hex = (value) => {
  const h = String(value).replace(/^0x/, "");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const word = (value, bits = 256n) => {
  const n = BigInt(value);
  if (n >= 1n << bits) throw new Error("manual word overflow");
  const out = new Uint8Array(32);
  for (let i = 31, x = n; i >= 0 && x > 0n; i -= 1, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
};
const addressWord = (value) => {
  const out = new Uint8Array(32);
  out.set(hex(value), 12);
  return out;
};
// The independent encoding: these literals are deliberately not imported from the module.
const MANUAL_DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const MANUAL_RECEIPT_TYPE =
  "DeliveryReceipt(uint256 chainId,address factory,address escrow,string orderId,bytes32 txid,uint256 amountAtomic,uint64 blockHeight,uint256 nonce)";
const manualDigest = (facts) => {
  const domain = keccak256(
    concat(
      keccak256(utf8(MANUAL_DOMAIN_TYPE)),
      keccak256(utf8(DELIVERY_RECEIPT_DOMAIN_NAME)),
      keccak256(utf8(DELIVERY_RECEIPT_DOMAIN_VERSION)),
      word(facts.chainId),
      addressWord(facts.factory),
    ),
  );
  const struct = keccak256(
    concat(
      keccak256(utf8(MANUAL_RECEIPT_TYPE)),
      word(facts.chainId),
      addressWord(facts.factory),
      addressWord(facts.escrow),
      keccak256(utf8(facts.orderId)),
      hex(facts.txid),
      word(facts.amountAtomic),
      word(facts.blockHeight, 64n),
      word(facts.nonce),
    ),
  );
  return "0x" + Buffer.from(keccak256(concat(Uint8Array.from([0x19, 0x01]), domain, struct))).toString("hex");
};
const addressOf = (privateKey) => {
  const pub = secp256k1.getPublicKey(hex(privateKey), false);
  return "0x" + Buffer.from(keccak256(pub.slice(1)).slice(12)).toString("hex");
};
const highS = (signature) => {
  const bytes = hex(signature);
  const r = Buffer.from(bytes.slice(0, 32)).toString("hex");
  const s = BigInt("0x" + Buffer.from(bytes.slice(32, 64)).toString("hex"));
  const high = (secp256k1.Point.Fn.ORDER - s).toString(16).padStart(64, "0");
  const v = bytes[64] === 27 ? 28 : 27;
  return "0x" + r + high + v.toString(16).padStart(2, "0");
};
const refused = (result, code, field = null) =>
  result &&
  result.ok === false &&
  result.error &&
  result.error.code === code &&
  (field === null || result.error.params.field === field);

console.log("=== 1) THE BUILDER PINS THE DOMAIN AND THE FIELD SET ===");
{
  const data = deliveryReceiptTypedData(FACTS);
  if (
    DELIVERY_RECEIPT_VERSION === 1 &&
    DELIVERY_RECEIPT_DOMAIN_NAME === "NinseiDeliveryReceipt" &&
    DELIVERY_RECEIPT_DOMAIN_VERSION === "1" &&
    DELIVERY_RECEIPT_TYPE === MANUAL_RECEIPT_TYPE &&
    DELIVERY_RECEIPT_FIELDS.map(([name]) => name).join(",") ===
      "chainId,factory,escrow,orderId,txid,amountAtomic,blockHeight,nonce"
  ) {
    ok("version, domain and field order are pinned");
  } else bad("a receipt constant moved");
  if (
    data.primaryType === "DeliveryReceipt" &&
    data.domain.chainId === CHAIN &&
    data.domain.verifyingContract === FACTORY &&
    data.domain.name === DELIVERY_RECEIPT_DOMAIN_NAME &&
    data.domain.version === DELIVERY_RECEIPT_DOMAIN_VERSION
  ) {
    ok("the domain names the chain and uses the factory as the verifying contract");
  } else bad("the typed-data domain is wrong: " + JSON.stringify(data.domain));
  if (
    data.message.chainId === String(CHAIN) &&
    data.message.amountAtomic === AMOUNT &&
    data.message.blockHeight === String(HEIGHT) &&
    data.message.nonce === NONCE &&
    data.message.txid === TXID &&
    data.message.orderId === ORDER_ID
  ) {
    ok("uint fields are exact decimal text and the order id is preserved");
  } else bad("the typed-data message is wrong: " + JSON.stringify(data.message));
  if (
    data.types.EIP712Domain.map((field) => field.name).join(",") === "name,version,chainId,verifyingContract" &&
    data.types.DeliveryReceipt.map((field) => field.name).join(",") ===
      DELIVERY_RECEIPT_FIELDS.map(([name]) => name).join(",")
  ) {
    ok("the EIP-712 type names and message order are explicit");
  } else bad("the EIP-712 type shape is wrong");
}

console.log("=== 2) THE DIGEST MATCHES AN INDEPENDENT ENCODING ===");
{
  const data = deliveryReceiptTypedData(FACTS);
  const digest = deliveryReceiptDigest(data);
  if (digest === EXPECTED_DIGEST && digest === manualDigest(FACTS)) {
    ok("the pinned digest agrees with the hand-written EIP-712 encoding");
  } else bad("digest " + digest + " expected " + EXPECTED_DIGEST + " manual " + manualDigest(FACTS));
  if (deliveryReceiptDigest(FACTS) === digest) ok("facts and typed data produce the same digest");
  else bad("facts and typed data diverged");
}

console.log("=== 2a) THE DIGEST IS FROZEN AGAINST THE EXPORTED FIELD ARRAY ===");
{
  const before = deliveryReceiptDigest(FACTS);
  const original = DELIVERY_RECEIPT_FIELDS.map(([name, type]) => [name, type]);
  DELIVERY_RECEIPT_FIELDS.reverse();
  const afterReverse = deliveryReceiptDigest(FACTS);
  const typedAfter = deliveryReceiptTypedData(FACTS);
  DELIVERY_RECEIPT_FIELDS.splice(0, DELIVERY_RECEIPT_FIELDS.length, ...original);
  if (
    before === afterReverse &&
    typedAfter.types.DeliveryReceipt.map((field) => field.name).join(",") === original.map(([name]) => name).join(",")
  ) {
    ok("reversing DELIVERY_RECEIPT_FIELDS does not change the digest or the typed-data order");
  } else bad("the exported field array drives the digest: " + JSON.stringify({ before, afterReverse, typedAfter }));
}

console.log("=== 2b) AN AMOUNT ABOVE uint256 IS A NAMED REFUSAL ===");
{
  const overflow = (1n << 256n).toString();
  const result = verifyDeliveryReceipt({
    typedData: { ...FACTS, amountAtomic: overflow },
    signature: "0x" + "00".repeat(65),
  });
  let builder = null;
  try {
    deliveryReceiptTypedData({ ...FACTS, amountAtomic: overflow });
  } catch (error) {
    builder = error;
  }
  if (
    refused(result, "delivery-receipt-bad", "amountAtomic") &&
    builder &&
    builder.code === "delivery-receipt-bad" &&
    builder.params.field === "amountAtomic"
  ) {
    ok("the verifier returns delivery-receipt-bad and the builder names the same refusal");
  } else
    bad("overflow: " + JSON.stringify({ result, builder: builder && { code: builder.code, params: builder.params } }));
}

console.log("=== 3) AN ORDER KEY SIGNS AND THE BINDING COMES BACK ===");
{
  const data = deliveryReceiptTypedData(FACTS);
  const signature = signDeliveryReceipt({ typedData: data, privateKey: KEY });
  const binding = { source: "order" };
  const verified = verifyDeliveryReceipt({
    typedData: data,
    signature,
    expected: FACTS,
    orderKey: { address: ADDRESS, binding },
  });
  if (verified.ok && verified.signer === ADDRESS && verified.signerKey === "order" && verified.binding === binding) {
    ok("a valid order-key signature verifies and names the order binding");
  } else bad("order-key verification: " + JSON.stringify(verified));
  if (/^0x[0-9a-f]{130}$/.test(signature) && ["1b", "1c"].includes(signature.slice(-2))) {
    ok("the signature is r || s || v with v in 27/28");
  } else bad("signature shape: " + signature);
}

console.log("=== 4) A SCOPED SESSION SUBKEY IS ACCEPTED AND NAMES ITS BINDING ===");
{
  const scope = { chainId: CHAIN, factory: FACTORY, order: ESCROW, role: "taker" };
  const subkey = recoverySubkey({
    mnemonic: WORDS,
    purpose: "session",
    chainId: CHAIN,
    factory: FACTORY,
    order: ESCROW,
  });
  const sessionAddress = addressOf(subkey.key);
  const data = deliveryReceiptTypedData(FACTS);
  const signature = signDeliveryReceipt({ typedData: data, privateKey: subkey.key });
  const verified = verifyDeliveryReceipt({
    typedData: data,
    signature,
    expected: FACTS,
    sessionKey: { address: sessionAddress, binding: scope },
  });
  if (
    verified.ok &&
    verified.signer === sessionAddress &&
    verified.signerKey === "session" &&
    verified.binding.chainId === CHAIN &&
    verified.binding.factory === FACTORY &&
    verified.binding.order === ESCROW &&
    verified.binding.role === "taker"
  ) {
    ok("a scoped session key verifies and carries the binding it was checked against");
  } else bad("session verification: " + JSON.stringify(verified));
  const viaScope = verifyDeliveryReceipt({
    typedData: data,
    signature,
    sessionKey: { address: sessionAddress, scope },
  });
  if (viaScope.ok && viaScope.signerKey === "session") ok("the public scope name is accepted as the binding");
  else bad("session scope alias: " + JSON.stringify(viaScope));
}

console.log("=== 5) EVERY CHANGED FIELD IS REFUSED BY NAME ===");
{
  const data = deliveryReceiptTypedData(FACTS);
  const signature = signDeliveryReceipt({ typedData: data, privateKey: KEY });
  const changes = {
    chainId: { ...FACTS, chainId: CHAIN + 1 },
    factory: { ...FACTS, factory: "0x" + "44".repeat(20) },
    escrow: { ...FACTS, escrow: "0x" + "55".repeat(20) },
    orderId: { ...FACTS, orderId: ORDER_ID + "x" },
    txid: { ...FACTS, txid: "0x" + "66".repeat(32) },
    amountAtomic: { ...FACTS, amountAtomic: "123456789013" },
    blockHeight: { ...FACTS, blockHeight: HEIGHT + 1 },
    nonce: { ...FACTS, nonce: "43" },
  };
  for (const [field, changed] of Object.entries(changes)) {
    const result = verifyDeliveryReceipt({ typedData: deliveryReceiptTypedData(changed), signature, expected: FACTS });
    if (refused(result, "delivery-receipt-field-mismatch", field)) ok("a changed " + field + " is refused by name");
    else bad("changed " + field + ": " + JSON.stringify(result));
  }
}

console.log("=== 6) ANOTHER SIGNER, A MALFORMED SIGNATURE AND A HIGH-S TWIN ARE REFUSED ===");
{
  const data = deliveryReceiptTypedData(FACTS);
  const signature = signDeliveryReceipt({ typedData: data, privateKey: KEY });
  const other = signDeliveryReceipt({ typedData: data, privateKey: OTHER_KEY });
  const wrong = verifyDeliveryReceipt({ typedData: data, signature: other, orderKey: ADDRESS });
  if (refused(wrong, "delivery-receipt-signer-mismatch"))
    ok("a signature from another signer is refused when an order key is named");
  else bad("another signer: " + JSON.stringify(wrong));
  for (const [label, badSignature] of [
    ["short", "0x1234"],
    ["not-hex", "0x" + "zz".repeat(65)],
    ["null", null],
  ]) {
    const result = verifyDeliveryReceipt({ typedData: data, signature: badSignature });
    if (refused(result, "delivery-receipt-bad-signature")) ok("a " + label + " signature is a named refusal");
    else bad(label + " signature: " + JSON.stringify(result));
  }
  const high = verifyDeliveryReceipt({ typedData: data, signature: highS(signature) });
  if (refused(high, "delivery-receipt-bad-signature") && high.error.params.why === "high-s") {
    ok("a high-s twin is refused before a signer is returned");
  } else bad("high-s: " + JSON.stringify(high));
  const noExpected = verifyDeliveryReceipt({ typedData: data, signature });
  if (noExpected.ok && noExpected.signer === ADDRESS && noExpected.signerKey === null) {
    ok("without a named key the verifier returns the signer for the caller to judge");
  } else bad("unbound signer: " + JSON.stringify(noExpected));
}

console.log("=== 7) A MALFORMED RECEIPT IS A NAMED REFUSAL ===");
{
  const data = deliveryReceiptTypedData(FACTS);
  const signature = signDeliveryReceipt({ typedData: data, privateKey: KEY });
  const missing = deliveryReceiptTypedData(FACTS);
  delete missing.message.nonce;
  const version = deliveryReceiptTypedData(FACTS);
  version.domain.version = "2";
  const domainFactory = deliveryReceiptTypedData(FACTS);
  domainFactory.domain.verifyingContract = "0x" + "77".repeat(20);
  const types = deliveryReceiptTypedData(FACTS);
  types.types.DeliveryReceipt[0].name = "chain";
  for (const [label, value, field] of [
    ["missing field", missing, "nonce"],
    ["domain version", version, "domain"],
    ["domain factory", domainFactory, "factory"],
    ["type field", types, "types"],
  ]) {
    const result = verifyDeliveryReceipt({ typedData: value, signature });
    if (refused(result, "delivery-receipt-bad", field)) ok("a malformed receipt naming " + label + " is refused");
    else bad(label + ": " + JSON.stringify(result));
  }
}

console.log("=== 8) A SESSION BINDING MUST MATCH THE RECEIPT ===");
{
  const scope = { chainId: CHAIN, factory: FACTORY, order: ESCROW, role: "taker" };
  const subkey = recoverySubkey({
    mnemonic: WORDS,
    purpose: "session",
    chainId: CHAIN,
    factory: FACTORY,
    order: ESCROW,
  });
  const address = addressOf(subkey.key);
  const data = deliveryReceiptTypedData(FACTS);
  const signature = signDeliveryReceipt({ typedData: data, privateKey: subkey.key });
  for (const [field, binding] of [
    ["chainId", { ...scope, chainId: CHAIN + 1 }],
    ["factory", { ...scope, factory: "0x" + "88".repeat(20) }],
    ["order", { ...scope, order: "0x" + "99".repeat(20) }],
  ]) {
    const result = verifyDeliveryReceipt({ typedData: data, signature, sessionKey: { address, binding } });
    if (refused(result, "delivery-receipt-session-binding", field))
      ok("a session binding with another " + field + " is refused");
    else bad("session binding " + field + ": " + JSON.stringify(result));
  }
}

console.log("=== 9) THE AMOUNT IS TEXT, NOT A NUMBER ===");
{
  const numeric = verifyDeliveryReceipt({
    typedData: { ...FACTS, amountAtomic: 123456789012 },
    signature: "0x" + "00".repeat(65),
  });
  if (refused(numeric, "delivery-receipt-bad", "amountAtomic")) ok("a numeric amount is refused at the boundary");
  else bad("numeric amount: " + JSON.stringify(numeric));
  const normalized = deliveryReceiptFacts({
    ...FACTS,
    txid: "0x" + "AA".repeat(32),
    factory: FACTORY.toUpperCase().replace("0X", "0x"),
  });
  if (
    normalized.txid === "0x" + "aa".repeat(32) &&
    normalized.amountAtomic === AMOUNT &&
    typeof normalized.amountAtomic === "string"
  ) {
    ok("txid is normalised and the atomic amount stays exact text");
  } else bad("normalisation: " + JSON.stringify(normalized));
}

console.log("=== 10) BREAKING RUN: DROPPING THE HIGH-S RULE REDDENS THE GUARD ===");
{
  const source = readFileSync(join(ROOT, "src/deliveryReceipt.mjs"), "utf8");
  const imports = [
    ['from "./primitives.mjs"', 'from "' + pathToFileURL(join(ROOT, "src/primitives.mjs")).href + '"'],
    ['from "./errors.mjs"', 'from "' + pathToFileURL(join(ROOT, "src/errors.mjs")).href + '"'],
  ];
  let mutated = source;
  for (const [before, after] of imports) mutated = mutated.replace(before, after);
  const before = mutated;
  mutated = mutated.replace(/\n\s*if \(sig\.hasHighS\(\)\) return \{ ok: false, why: "high-s" \};/, "");
  if (mutated === before) throw new Error("the high-s anchor is missing from the receipt module");
  const dir = mkdtempSync(join(tmpdir(), "delivery-receipt-"));
  try {
    const file = join(dir, "deliveryReceipt.mjs");
    writeFileSync(file, mutated, "utf8");
    const mod = await import(pathToFileURL(file).href + "?run=" + Date.now());
    const data = deliveryReceiptTypedData(FACTS);
    const signature = signDeliveryReceipt({ typedData: data, privateKey: KEY });
    const original = verifyDeliveryReceipt({ typedData: data, signature: highS(signature) });
    const broken = mod.verifyDeliveryReceipt({ typedData: data, signature: highS(signature) });
    if (refused(original, "delivery-receipt-bad-signature") && broken.ok === true) {
      ok("the mutated copy accepts the high-s twin, so the low-s rule is load-bearing");
    } else bad("breaking run: original " + JSON.stringify(original) + " mutated " + JSON.stringify(broken));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("=== 11) AN INVALID SIGNING KEY IS A NAMED REFUSAL ===");
{
  const data = deliveryReceiptTypedData(FACTS);
  for (const [label, key] of [
    ["zero scalar", "0x" + "00".repeat(32)],
    ["short key", "0x1234"],
    ["not text", 12345],
  ]) {
    try {
      signDeliveryReceipt({ typedData: data, privateKey: key });
      bad("invalid key " + label + " did not refuse");
    } catch (error) {
      if (error && error.code === "bad-input" && error.params && error.params.field === "privateKey") {
        ok("an invalid " + label + " is a named bad-input refusal");
      } else
        bad(
          "invalid key " + label + ": " + JSON.stringify({ code: error && error.code, params: error && error.params }),
        );
    }
  }
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "delivery receipt: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
