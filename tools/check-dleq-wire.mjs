#!/usr/bin/env node
// WIRE-SHAPE FUZZING FOR THE DLEQ PROOF.
//
// The fixed vectors say what a valid proof looks like; this check attacks the parser around it. Every case starts
// from the committed kat-01-pok vector, changes one field, and requires a named refusal rather than an exception
// or a different statement being accepted. The point is the boundary between a malformed field and arithmetic:
// a short point, a missing scalar or an unknown type must never reach the curve code as a zero or an empty value.
//
// High-S belongs to ECDSA signatures on quotes and receipts, not to this proof: a DLEQ proof carries scalars, not
// an ECDSA s. The nearest wire rule here is a scalar at or above the curve order, and the verifier reduces it by
// design (N4). The positive case below pins that rule instead of inventing a high-S test for a field that has no S.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDleq2 } from "../engine/atomic/dleq2.js";
import { primitives } from "../src/primitives.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VECTORS = join(ROOT, "tools", "fixtures", "dleq-vectors");
const dleq = createDleq2(primitives);
const clone = (value) => JSON.parse(JSON.stringify(value));
const read = (name) => JSON.parse(readFileSync(join(VECTORS, name + ".json"), "utf8"));
const base = read("kat-01-pok");
const problems = [];
let checks = 0;
const check = (condition, message) => {
  checks += 1;
  if (!condition) problems.push(message);
};
const expectTrue = (label, proof, context = base.context) => {
  let verdict;
  try {
    verdict = dleq.verify(proof, context);
  } catch (error) {
    problems.push(label + ": threw " + error.message);
    return;
  }
  check(verdict.ok === true, label + ": expected a valid proof, got " + (verdict.reason || "no reason"));
};
const expectRefusal = (label, mutate) => {
  const proof = clone(base.proof);
  try {
    mutate(proof);
  } catch (error) {
    problems.push(label + ": the mutation itself failed: " + error.message);
    return;
  }
  let verdict;
  try {
    verdict = dleq.verify(proof, base.context);
  } catch (error) {
    problems.push(label + ": threw instead of returning a refusal: " + error.message);
    return;
  }
  check(
    verdict.ok === false && typeof verdict.reason === "string" && verdict.reason.length > 0,
    label + ": expected a named refusal, got " + JSON.stringify(verdict),
  );
};

expectTrue("the committed vector still verifies", base.proof);

// The accepted canonical forms are part of the wire contract, not accidental leniency.
{
  const uppercase = clone(base.proof);
  uppercase.XA = "0X" + uppercase.XA.replace(/^0x/i, "");
  uppercase.XB = "0X" + uppercase.XB.replace(/^0x/i, "");
  uppercase.pokA.R = "0X" + uppercase.pokA.R.replace(/^0x/i, "");
  uppercase.pokB.R = "0X" + uppercase.pokB.R.replace(/^0x/i, "");
  uppercase.pokA.s = "0X" + uppercase.pokA.s.replace(/^0x/i, "");
  uppercase.proofs[0].cA = "0X" + uppercase.proofs[0].cA.replace(/^0x/i, "");
  expectTrue("an 0X prefix is canonicalised", uppercase);

  const highScalar = clone(base.proof);
  highScalar.pokA.s = (BigInt("0x" + highScalar.pokA.s) + dleq.curves.A.order).toString(16).padStart(64, "0");
  expectTrue("a knowledge scalar at or above the order is reduced", highScalar);
}

// Top-level shapes. A proof is an object with three required members and a list of exactly BITS parts.
for (const [label, value] of [
  ["a null proof", null],
  ["an array proof", []],
  ["a string proof", "proof"],
]) {
  checks += 1;
  let verdict;
  try {
    verdict = dleq.verify(value, base.context);
  } catch (error) {
    problems.push(label + ": threw " + error.message);
    continue;
  }
  check(verdict.ok === false, label + ": expected a refusal");
}
for (const field of ["XA", "XB", "proofs", "pokA", "pokB"]) {
  expectRefusal("missing " + field, (proof) => {
    delete proof[field];
  });
}

// Point encodings: short, long, invalid prefix and a non-hex value. A malformed point must not become the
// identity or a zero coordinate.
for (const [field, values] of [
  ["XA", ["00", "02", "02" + "00".repeat(32), "zz", "0x" + "11".repeat(33)]],
  ["XB", ["00", "11".repeat(31), "11".repeat(33), "zz"]],
]) {
  for (const value of values) {
    expectRefusal(field + " = " + JSON.stringify(value), (proof) => {
      proof[field] = value;
    });
  }
}
for (const field of ["cA", "cB"]) {
  for (const value of ["00", "11".repeat(31), "11".repeat(33), "zz"]) {
    expectRefusal("proofs[0]." + field + " = " + JSON.stringify(value), (proof) => {
      proof.proofs[0][field] = value;
    });
  }
}

// Scalars and knowledge-proof encodings. The parser must reject a wrong length or type before the arithmetic.
for (const field of ["R", "s"]) {
  for (const value of ["", "0x", "zz", "0".repeat(63), "0".repeat(65)]) {
    expectRefusal("pokA." + field + " = " + JSON.stringify(value), (proof) => {
      proof.pokA[field] = value;
    });
    expectRefusal("pokB." + field + " = " + JSON.stringify(value), (proof) => {
      proof.pokB[field] = value;
    });
  }
}
for (const field of ["R", "s"]) {
  for (const value of [null, 0, false, []]) {
    expectRefusal("pokA." + field + " is " + JSON.stringify(value), (proof) => {
      proof.pokA[field] = value;
    });
  }
}

// A part is a pair of points and six scalars. Missing, null or wrongly typed members are refusals, never an
// implicit zero; unknown extra members stay ignored by the separately pinned N2 rule.
expectRefusal("proofs[0].sig is missing", (proof) => {
  delete proof.proofs[0].sig;
});
for (const value of [null, [], "sig", 0]) {
  expectRefusal("proofs[0].sig is " + JSON.stringify(value), (proof) => {
    proof.proofs[0].sig = value;
  });
}
for (const field of ["eA", "eB", "a0", "a1", "b0", "b1"]) {
  expectRefusal("proofs[0].sig." + field + " is missing", (proof) => {
    delete proof.proofs[0].sig[field];
  });
  for (const value of [null, 0, false, "", "0x", "zz", "0".repeat(63), "0".repeat(65)]) {
    expectRefusal("proofs[0].sig." + field + " = " + JSON.stringify(value), (proof) => {
      proof.proofs[0].sig[field] = value;
    });
  }
}

// The list cardinality is a statement: 252 parts prove a different statement, 254 parts are not this proof.
for (const [label, length] of [
  ["an empty proofs list", 0],
  ["252 parts", 252],
  ["254 parts", 254],
]) {
  expectRefusal(label, (proof) => {
    if (length === 0) proof.proofs = [];
    else if (length === 252) proof.proofs = proof.proofs.slice(0, 252);
    else proof.proofs.push(clone(proof.proofs[0]));
  });
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("dleq wire: FAILED (" + problems.length + " problem(s), " + checks + " checks)");
  process.exit(1);
}
console.log("dleq wire: " + checks + " checks passed");
