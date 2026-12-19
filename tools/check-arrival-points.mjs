#!/usr/bin/env node
// A COMPRESSED ED25519 POINT IS NOT AN OUTPUT UNTIL IT IS IN THE PRIME-ORDER SUBGROUP.
//
// The scanner reads transaction public keys, per-output additional keys, output keys and RingCT commitments from
// an untrusted node. @noble/curves refuses a non-canonical y with fromHex(hex, false), but it still accepts the
// identity and points with a small-order component. This guard drives the shared decoder, the real scanner, and
// a real stagenet transaction; it also mutates the decoder and requires torsion to become accepted.
//
// Run: node tools/check-arrival-points.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ED25519_TORSION_SUBGROUP, ed25519 } from "@noble/curves/ed25519.js";
import { decodeEd25519Point, pointVerdict } from "../engine/atomic/ed25519-point.js";
import { matchTransaction } from "../engine/monero/scan.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const G = ed25519.Point.BASE;
const P = ed25519.Point.CURVE().p;
const fixture = JSON.parse(readFileSync(new URL("./fixtures/stagenet-arrival.json", import.meta.url), "utf8"));
const torsion = ED25519_TORSION_SUBGROUP[1];
const torsionPoint = ed25519.Point.fromHex(torsion);
const mixed = G.add(torsionPoint).toHex();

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

function le32(value) {
  const out = new Uint8Array(32);
  let v = BigInt(value);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
function hex(bytes) {
  return Buffer.from(bytes).toString("hex");
}

console.log("=== 0) THE SHARED DECODER ACCEPTS VALID PRIME-ORDER POINTS ===");
{
  for (const point of [G, G.multiply(7n), G.multiply(12345n)]) {
    let decoded = null;
    try {
      decoded = decodeEd25519Point(point.toHex());
    } catch {
      decoded = null;
    }
    if (decoded && decoded.equals(point)) ok("a prime-order point is decoded");
    else bad("a valid point was refused: " + point.toHex());
  }
}

console.log("=== 1) EVERY MALFORMED ENCODING HAS A NAMED REFUSAL ===");
{
  const cases = [
    ["non-canonical y", hex(le32(P)), "non-canonical-y"],
    [
      "negative zero",
      (() => {
        const b = le32(1n);
        b[31] |= 0x80;
        return hex(b);
      })(),
      "negative-zero",
    ],
    ["identity", ed25519.Point.ZERO.toHex(), "identity"],
    ["order-2 torsion", torsion, "not-prime-order"],
    ["mixed-order point", mixed, "not-prime-order"],
    ["short encoding", "00", "bad-encoding"],
    ["not hex", "zz".repeat(32), "bad-encoding"],
  ];
  for (const [name, value, reason] of cases) {
    let got = null;
    try {
      decodeEd25519Point(value);
    } catch (error) {
      got = error.reason || error.message;
    }
    if (got === reason) ok(name + " -> " + reason);
    else bad(name + ": expected " + reason + ", got " + got);
    const verdict = pointVerdict(value);
    if (verdict.ok === false && verdict.reason === reason) ok(name + " -> pointVerdict names " + reason);
    else bad(name + " -> pointVerdict: " + JSON.stringify(verdict));
  }
}

console.log("=== 2) THE REAL SCANNER STILL ACCEPTS A STAGENET OUTPUT ===");
{
  const hit = matchTransaction(
    fixture.tx,
    [{ address: fixture.address, viewSecret: fixture.viewSecret, spendPub: fixture.spendPub }],
    { height: fixture.height },
  );
  const out = hit[0] && hit[0].outputs[0];
  if (out && out.amountVerified === true && out.amountAtomic === BigInt(fixture.expectedAtomic)) {
    ok("the real stagenet output and its commitment are accepted");
  } else bad("real arrival: " + JSON.stringify(out));
}

console.log("=== 3) A MALFORMED COMMITMENT CANNOT BECOME VERIFIED MONEY ===");
{
  const forged = structuredClone(fixture.tx);
  const owned = matchTransaction(
    fixture.tx,
    [{ address: fixture.address, viewSecret: fixture.viewSecret, spendPub: fixture.spendPub }],
    { height: fixture.height },
  )[0].outputs[0];
  forged.rct_signatures.outPk[owned.index] = torsion;
  const hit = matchTransaction(
    forged,
    [{ address: fixture.address, viewSecret: fixture.viewSecret, spendPub: fixture.spendPub }],
    { height: fixture.height },
  );
  const out = hit[0] && hit[0].outputs[0];
  const named =
    hit[0] &&
    Array.isArray(hit[0].refusals) &&
    hit[0].refusals.some((r) => r.field === "outPk" && r.reason === "not-prime-order");
  if (out && out.amountVerified === false && named) ok("a torsion outPk is left unverified and named");
  else bad("torsion outPk: " + JSON.stringify({ output: out, refusals: hit[0] && hit[0].refusals }));
}

console.log("=== 4) A MALFORMED OUTPUT KEY CANNOT BE OUR OUTPUT ===");
{
  const forged = structuredClone(fixture.tx);
  const owned = matchTransaction(
    fixture.tx,
    [{ address: fixture.address, viewSecret: fixture.viewSecret, spendPub: fixture.spendPub }],
    { height: fixture.height },
  )[0].outputs[0];
  forged.vout[owned.index].target.tagged_key.key = torsion;
  const hit = matchTransaction(
    forged,
    [{ address: fixture.address, viewSecret: fixture.viewSecret, spendPub: fixture.spendPub }],
    { height: fixture.height },
  );
  if (hit.length === 0) ok("a torsion output key is not counted as an arrival");
  else bad("torsion output key produced a hit: " + JSON.stringify(hit));
}

console.log("=== 5) BREAKING RUN: REMOVING THE SUBGROUP RULE ACCEPTS TORSION ===");
{
  const source = readFileSync(join(ROOT, "engine/atomic/ed25519-point.js"), "utf8");
  const anchor = 'if (!isPrimeOrder(point)) throw invalidPoint(field, "not-prime-order");';
  if (!source.includes(anchor)) throw new Error("the subgroup anchor is missing from the decoder");
  const mutated = source
    .replace(anchor, 'if (false) throw invalidPoint(field, "not-prime-order");')
    .replace('from "./point-order.js"', 'from "' + pathToFileURL(join(ROOT, "engine/atomic/point-order.js")).href + '"')
    .replace('from "@noble/curves/ed25519.js"', 'from "' + import.meta.resolve("@noble/curves/ed25519.js") + '"');
  const dir = mkdtempSync(join(tmpdir(), "arrival-points-"));
  const copy = join(dir, "ed25519-point.mjs");
  try {
    writeFileSync(copy, mutated, "utf8");
    const mod = await import(pathToFileURL(copy).href + "?run=" + Date.now());
    let accepted = null;
    try {
      accepted = mod.decodeEd25519Point(torsion);
    } catch {
      accepted = null;
    }
    if (accepted && accepted.isTorsionFree() === false) ok("the mutated copy accepts a torsion point");
    else bad("the mutated copy still refused torsion: " + (accepted ? "wrong point" : "refused"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "arrival points: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
