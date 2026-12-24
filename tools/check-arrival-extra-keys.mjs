#!/usr/bin/env node
// A SUBADDRESS OUTPUT IN A MIXED TRANSACTION IS STILL OUR ARRIVAL.
//
// Monero puts a per-output additional transaction key in extra tag 0x04. The scanner used to read only tag 0x01,
// so an output paid to a subaddress in a transaction that also paid someone else looked absent. This check builds
// a two-output transaction: output 0 belongs to another address, output 1 is ours and is derived from its own
// additional key. The same transaction without the tag is the negative control.
//
// Run: node tools/check-arrival-extra-keys.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { addressFromKeys } from "../engine/monero/address.js";
import {
  amountMaskCommitment,
  bytesToHex,
  derivedOutputKey,
  hashToScalar,
  hexToBytes,
  keyDerivation,
  viewTagOf,
  matchTransaction,
  scalarToBytesLE,
  txKeysFromExtra,
  varint,
  scanRange,
} from "../engine/monero/scan.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const G = ed25519.Point.BASE;
const VIEW = 17n;
const SPEND = 19n;
const R0 = 23n;
const R1 = 29n;
const AMOUNT = 2_000_000_000n;
let pass = 0;
const fails = [];
const ok = (m) => {
  pass += 1;
  console.log("  ok    " + m);
};
const bad = (m) => {
  fails.push(m);
  console.log("  FAIL  " + m);
};

function le8(value) {
  const out = new Uint8Array(8);
  let v = BigInt(value);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
function xorBytes(bytes, mask) {
  const out = bytes.slice();
  for (let i = 0; i < out.length && i < mask.length; i++) out[i] ^= mask[i];
  return out;
}
function factor(label, scalarLE) {
  const name = new TextEncoder().encode(label);
  const buf = new Uint8Array(name.length + scalarLE.length);
  buf.set(name, 0);
  buf.set(scalarLE, name.length);
  return keccak256(buf);
}
function fixture({ additional = true, view = VIEW } = {}) {
  const spendPub = G.multiply(SPEND).toHex();
  const viewPub = G.multiply(view).toHex();
  const address = addressFromKeys({ network: "stagenet", spendPub, viewPub }, { keccak256 });
  const primary = G.multiply(R0).toHex();
  const additionalKey = G.multiply(R1).toHex();
  const derivation = keyDerivation(additionalKey, view);
  const scalar = hashToScalar(derivation, varint(1));
  const scalarLE = scalarToBytesLE(scalar);
  const amount = xorBytes(le8(AMOUNT), factor("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  const ownKey = derivedOutputKey(derivation, 1, spendPub);
  const otherKey = G.multiply(31n).toHex();
  const extra = [0x01, ...hexToBytes(primary)];
  if (additional) extra.push(0x04, 0x02, ...hexToBytes(primary), ...hexToBytes(additionalKey));
  return {
    tx: {
      version: 2,
      unlock_time: 0,
      extra,
      vout: [
        { amount: 0, target: { tagged_key: { key: otherKey, view_tag: "00" } } },
        { amount: 0, target: { tagged_key: { key: ownKey, view_tag: viewTagOf(derivation, 1) } } },
      ],
      rct_signatures: {
        type: 6,
        ecdhInfo: [{ amount: "00".repeat(8) }, { amount: bytesToHex(amount) }],
        outPk: [amountMaskCommitment(1n, 1n), amountMaskCommitment(AMOUNT, mask)],
      },
    },
    primary,
    additionalKey,
    derivation: bytesToHex(derivation),
    spendPub,
    address,
  };
}

console.log("=== 1) THE EXTRA PARSER READS TAG 0x04 ===");
{
  const f = fixture();
  const keys = txKeysFromExtra(f.tx.extra);
  if (keys.txPublicKeys.length === 1 && keys.txPublicKeys[0] === f.primary) ok("the main key is read");
  else bad("main keys: " + JSON.stringify(keys.txPublicKeys));
  if (keys.additionalPublicKeys.length === 2 && keys.additionalPublicKeys[1] === f.additionalKey) {
    ok("both per-output additional keys are read, in output order");
  } else bad("additional keys: " + JSON.stringify(keys.additionalPublicKeys));
}

console.log("=== 2) THE OUTPUT DERIVED FROM ITS OWN ADDITIONAL KEY IS FOUND ===");
{
  const f = fixture();
  const hit = matchTransaction(f.tx, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], { height: 100 });
  const outputs = hit[0] ? hit[0].outputs : [];
  if (outputs.length === 1 && outputs[0].index === 1) ok("only output 1 is ours");
  else bad("owned outputs: " + JSON.stringify(outputs.map((o) => o.index)));
  if (outputs[0] && outputs[0].amountAtomic === AMOUNT) ok("the amount is decoded with the additional key");
  else bad("amount: " + (outputs[0] && String(outputs[0].amountAtomic)));
  if (outputs[0] && outputs[0].amountVerified === true) ok("the decoded amount matches its commitment");
  else bad("the amount is not commitment-backed");
  if (outputs[0] && outputs[0].derivation === f.derivation) ok("the output carries the derivation that matched it");
  else bad("derivation: " + (outputs[0] && outputs[0].derivation));
}

console.log("=== 3) WITHOUT TAG 0x04 THE SAME OUTPUT IS ABSENT, NOT GUESSED ===");
{
  const f = fixture({ additional: false });
  const hit = matchTransaction(f.tx, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], { height: 100 });
  if (hit.length === 0) ok("the main key alone does not invent an arrival");
  else bad("a missing additional key still produced " + hit.length + " hit(s)");
}

console.log("=== 4) THE ADDITIONAL KEY IS BOUND TO ITS OUTPUT INDEX ===");
{
  const f = fixture();
  const wrong = structuredClone(f.tx);
  wrong.extra = [0x01, ...hexToBytes(f.primary), 0x04, 0x01, ...hexToBytes(f.additionalKey)];
  const hit = matchTransaction(wrong, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], {
    height: 100,
  });
  if (hit.length === 0) ok("key 0 cannot claim output 1");
  else bad("the wrong-index key produced " + hit.length + " hit(s)");
}

console.log("=== 5) PADDING BEFORE A KEY IS NOT A WALLET-READABLE EXTRA ===");
{
  const f = fixture();
  // MONERO'S PADDING MUST BE TRAILING. `tx_extra_padding` reads zero bytes until the end; a key after it makes the
  // wallet refuse the whole extra, so the scanner must not keep the key parsed before the refusal.
  const padded = { ...f.tx, extra: [0x00, 0x00, ...f.tx.extra] };
  const keys = txKeysFromExtra(padded.extra);
  const hit = matchTransaction(padded, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], {
    height: 100,
  });
  if (
    keys.invalid &&
    keys.invalid.code === "xmr-extra-invalid" &&
    keys.invalid.reason === "padding-before-data" &&
    hit.length === 0
  )
    ok("a key after padding is refused, not counted");
  else bad("padding parse: " + JSON.stringify({ keys, hit: hit.length }));
}

console.log("=== 5b) A NONCE LONGER THAN 255 BYTES IS REFUSED ===");
{
  const f = fixture();
  const longNonce = { ...f.tx, extra: [0x02, ...varint(256), ...new Uint8Array(256), ...f.tx.extra] };
  const keys = txKeysFromExtra(longNonce.extra);
  const hit = matchTransaction(longNonce, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], {
    height: 100,
  });
  if (
    keys.invalid &&
    keys.invalid.code === "xmr-extra-invalid" &&
    keys.invalid.reason === "too-long" &&
    hit.length === 0
  )
    ok("a long nonce does not leave a partial key list");
  else bad("long nonce parse: " + JSON.stringify({ keys, hit: hit.length }));
}

console.log("=== 5c) A WRONG VIEW TAG EXCLUDES AN OTHERWISE CORRECT OUTPUT ===");
{
  const f = fixture();
  const wrong = structuredClone(f.tx);
  wrong.vout[1].target.tagged_key.view_tag = wrong.vout[1].target.tagged_key.view_tag === "ff" ? "00" : "ff";
  const hit = matchTransaction(wrong, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], {
    height: 100,
  });
  const refused = Array.isArray(hit.refusals) && hit.refusals.some((r) => r.code === "xmr-view-tag" && r.index === 1);
  if (hit.length === 0 && refused) ok("the output is excluded and the refusal is named");
  else bad("wrong view tag: " + JSON.stringify({ hit: hit.length, refusals: hit.refusals }));
}

console.log("=== 5d) AN OLD TRANSACTION WITHOUT A VIEW TAG STILL COUNTS ===");
{
  const f = fixture();
  const old = structuredClone(f.tx);
  delete old.vout[1].target.tagged_key.view_tag;
  const hit = matchTransaction(old, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], { height: 100 });
  if (hit.length === 1 && hit[0].outputs.length === 1 && hit[0].outputs[0].index === 1) {
    ok("a missing view tag is allowed for an old transaction");
  } else bad("old transaction without a view tag -> " + JSON.stringify({ hit: hit.length }));
}

console.log("=== 6) A MALFORMED EXTRA KEY DOES NOT HIDE THE REAL OUTPUT ===");
{
  const f = fixture();
  const poisoned = { ...f.tx, extra: [0x01, ...hexToBytes("ff".repeat(32)), ...f.tx.extra] };
  let hit = null;
  let error = null;
  try {
    hit = matchTransaction(poisoned, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], { height: 100 });
  } catch (e) {
    error = e;
  }
  if (!error && hit.length === 1 && hit[0].outputs.length === 1 && hit[0].outputs[0].index === 1) {
    ok("the decoder skips the bad key and still finds output 1");
  } else bad("bad extra key -> " + (error ? error.message : JSON.stringify(hit)));
}

console.log("=== 7) THE OTHER BYTE-ORDER READING IS NOT A SECOND ADDRESS ===");
{
  // A 64-hex watch string has two readings: the number it spells (1) and the little-endian bytes (2^248). The
  // address names the view point 1*G, so the LE reading belongs to a different address even though the string is
  // the same. The scanner must not count a payment to that other point.
  const viewHex = "00".repeat(31) + "01";
  const named = fixture({ view: 1n });
  const other = fixture({ view: 1n << 248n });
  const hit = matchTransaction(other.tx, [{ address: named.address, viewSecret: viewHex, spendPub: named.spendPub }], {
    height: 100,
  });
  if (hit.length === 0) ok("a payment to the other byte-order reading is not our arrival");
  else bad("the other byte-order reading produced " + hit.length + " hit(s)");
  const scanFetch = async (url, init) => {
    JSON.parse(init.body);
    if (url.endsWith("/json_rpc")) {
      return { ok: true, json: async () => ({ result: { json: JSON.stringify({ tx_hashes: ["aa"] }) } }) };
    }
    if (url.endsWith("/get_transactions")) {
      return { ok: true, json: async () => ({ txs: [{ tx_hash: "aa" }], txs_as_json: [JSON.stringify(other.tx)] }) };
    }
    throw new Error("unexpected route " + url);
  };
  const scanned = await scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 100,
    toHeight: 100,
    watched: [{ address: named.address, viewSecret: viewHex, spendPub: named.spendPub }],
    fetchImpl: scanFetch,
  });
  const row = scanned.results[0] || {};
  if (row.receivedAtomic === 0n && (row.txids || []).length === 0)
    ok("the public scanRange applies the same address binding");
  else
    bad(
      "scanRange counted the other byte-order reading: " +
        JSON.stringify({ received: String(row.receivedAtomic), txids: row.txids }),
    );
}

console.log("=== 8) BREAKING RUN: REMOVING THE VIEW-TAG FILTER COUNTS A WRONG TAG ===");
{
  const source = readFileSync(join(ROOT, "engine/monero/scan.js"), "utf8");
  const anchor =
    "if (o.viewTag !== null && o.viewTag !== undefined && String(o.viewTag) !== viewTagOf(derivation, o.index)) {";
  if (!source.includes(anchor)) throw new Error("the view-tag anchor is missing from the scanner");
  const mutated = source
    .replace(anchor, "if (false) {")
    .replace('from "@noble/curves/ed25519.js"', 'from "' + import.meta.resolve("@noble/curves/ed25519.js") + '"')
    .replace('from "@noble/hashes/sha3.js"', 'from "' + import.meta.resolve("@noble/hashes/sha3.js") + '"')
    .replace(
      'from "../atomic/ed25519-point.js"',
      'from "' + pathToFileURL(join(ROOT, "engine/atomic/ed25519-point.js")).href + '"',
    )
    .replace('from "./unlock.js"', 'from "' + pathToFileURL(join(ROOT, "engine/monero/unlock.js")).href + '"')
    .replace('from "./arrivalRead.js"', 'from "' + pathToFileURL(join(ROOT, "engine/monero/arrivalRead.js")).href + '"')
    .replace(
      'from "./answerStatus.js"',
      'from "' + pathToFileURL(join(ROOT, "engine/monero/answerStatus.js")).href + '"',
    )
    .replace(
      'from "./blocks-parser/index.mjs"',
      'from "' + pathToFileURL(join(ROOT, "engine/monero/blocks-parser/index.mjs")).href + '"',
    );
  const dir = mkdtempSync(join(tmpdir(), "arrival-view-tag-"));
  try {
    const copy = join(dir, "scan.mjs");
    writeFileSync(copy, mutated, "utf8");
    const mod = await import(pathToFileURL(copy).href + "?run=" + Date.now());
    const f = fixture();
    const wrong = structuredClone(f.tx);
    wrong.vout[1].target.tagged_key.view_tag = wrong.vout[1].target.tagged_key.view_tag === "ff" ? "00" : "ff";
    const hit = mod.matchTransaction(wrong, [{ address: f.address, viewSecret: VIEW, spendPub: f.spendPub }], {
      height: 100,
    });
    if (hit.length === 1 && hit[0].outputs.length === 1) ok("the mutated copy counts the wrong-tag output");
    else bad("the mutated copy still excluded the wrong tag: " + JSON.stringify({ hit: hit.length }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "extra keys: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
