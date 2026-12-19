#!/usr/bin/env node
// SEEDED PROPERTY CASES FOR THE CROSS-CURVE DLEQ.
//
// The fixed vectors in tools/fixtures/dleq-vectors are the historical contract. This check adds the other
// direction: witnesses and contexts are derived from a seed, so a regression in reduction, transcript assembly or
// proof generation has to survive cases that were not chosen by hand. The Go oracle still produces the reference
// proof; the SDK and the independent Rust verifier check it, and both check the SDK proof.
//
// The seed is the case number below. No clock, no random source: a failure is reproducible by running this file.
//
//   DLEQ_GO_BIN       path to the built Go oracle
//   DLEQ_RUST_BIN     path to the built Rust verifier
//   DLEQ_REQUIRE_RUST set to 1 in CI: a missing Rust binary is a failure, not a skipped half
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDleq2 } from "../engine/atomic/dleq2.js";
import { primitives } from "../src/primitives.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const GO = process.env.DLEQ_GO_BIN || join(ROOT, "test", "dleq-oracle", "go", isWindows ? "oracle.exe" : "oracle");
const RUST = process.env.DLEQ_RUST_BIN || null;
const REQUIRE_RUST = process.env.DLEQ_REQUIRE_RUST === "1";
const dleq = createDleq2(primitives);
const temp = mkdtempSync(join(tmpdir(), "sdk-dleq-properties-"));

const problems = [];
let checks = 0;
const check = (condition, message) => {
  checks += 1;
  if (!condition) problems.push(message);
};
const run = (bin, args) => {
  try {
    return { ok: true, out: execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (error) {
    return { ok: false, out: String((error && (error.stdout || error.stderr)) || error) };
  }
};
const clone = (value) => JSON.parse(JSON.stringify(value));
const withoutPrefix = (value) => String(value).replace(/^0x/i, "").toLowerCase();
const digest = (label) => createHash("sha256").update(label).digest("hex");
const contextOf = (index) => "ninsei-order-v3|prop|" + index + "|ü|テスト";
// 252 bits keeps the witness strictly inside the 253-bit range. The plus one rules out a zero witness.
const witnessOf = (index) => ((BigInt("0x" + digest("witness|" + index)) % (1n << 252n)) + 1n).toString(16);
const verifySdk = (proof, context) => dleq.verify(clone(proof), context);
const verifyGo = (file) => run(GO, ["verify", "--file", file, "--bits", "253", "--strict-torsion", "--no-sigs"]);
const verifyRust = (file) => (RUST ? run(RUST, ["verify", "--file", file]) : null);
const writeVector = (file, context, proof) =>
  writeFileSync(file, JSON.stringify({ schema: "ninsei-dleq-vector/2", context, proof }, null, 2));

const expectTrue = (label, verdict) =>
  check(verdict.ok === true, label + ": expected a valid proof, got " + (verdict.reason || "no reason"));
const expectFalse = (label, verdict) =>
  check(
    verdict.ok === false && typeof verdict.reason === "string" && verdict.reason.length > 0,
    label + ": expected a named refusal, got " + JSON.stringify(verdict),
  );
const expectExternal = (label, result, expected) => {
  if (result === null) return;
  check(
    result.ok === expected,
    label +
      ": expected " +
      expected +
      ", got " +
      (result.ok ? "accept" : "refuse") +
      " " +
      String(result.out || "").trim(),
  );
};

try {
  if (REQUIRE_RUST && !RUST) problems.push("DLEQ_REQUIRE_RUST=1 but DLEQ_RUST_BIN is unset");

  for (let index = 1; index <= 12; index += 1) {
    const x = witnessOf(index);
    const context = contextOf(index);
    const seed = digest("seed|" + index);
    const goFile = join(temp, "go-" + index + ".json");

    const generated = run(GO, [
      "prove",
      "--x",
      x,
      "--context",
      context,
      "--bits",
      "253",
      "--no-sigs",
      "--seed",
      seed,
      "--out",
      goFile,
    ]);
    if (!generated.ok) {
      problems.push("case " + index + ": Go prove failed: " + generated.out.trim());
      continue;
    }
    const goVector = JSON.parse(readFileSync(goFile, "utf8"));
    check(
      Boolean(goVector.proof && goVector.proof.pokA && goVector.proof.pokB),
      "case " + index + ": Go vector has no knowledge proofs",
    );

    // GO PROOF -> EVERY VERIFIER.
    const goSdk = verifySdk(goVector.proof, context);
    expectTrue("case " + index + ": SDK on the Go proof", goSdk);
    expectExternal("case " + index + ": Go on the Go proof", verifyGo(goFile), true);
    expectExternal("case " + index + ": Rust on the Go proof", verifyRust(goFile), true);

    // SDK PROOF -> EVERY VERIFIER. The prover uses the environment random source; the seed controls the witness.
    const sdkProof = dleq.prove(BigInt("0x" + x), context);
    check(Boolean(sdkProof.pokA && sdkProof.pokB), "case " + index + ": SDK proof has no knowledge proofs");
    check(
      withoutPrefix(sdkProof.XA) === withoutPrefix(goVector.proof.XA) &&
        withoutPrefix(sdkProof.XB) === withoutPrefix(goVector.proof.XB),
      "case " + index + ": SDK and Go disagree on the public points",
    );
    const sdkFile = join(temp, "sdk-" + index + ".json");
    writeVector(sdkFile, context, sdkProof);
    expectExternal("case " + index + ": Go on the SDK proof", verifyGo(sdkFile), true);
    expectExternal("case " + index + ": Rust on the SDK proof", verifyRust(sdkFile), true);

    // A TAMPERED BIT MUST BE REFUSED BY EVERY IMPLEMENTATION, not only by the one that created it.
    const bad = clone(sdkProof);
    const eA = withoutPrefix(bad.proofs[0].sig.eA);
    bad.proofs[0].sig.eA = (eA[0] === "0" ? "1" : "0") + eA.slice(1);
    const badFile = join(temp, "bad-" + index + ".json");
    writeVector(badFile, context, bad);
    expectFalse("case " + index + ": SDK on a tampered proof", verifySdk(bad, context));
    expectExternal("case " + index + ": Go on a tampered proof", verifyGo(badFile), false);
    expectExternal("case " + index + ": Rust on a tampered proof", verifyRust(badFile), false);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("dleq properties: FAILED (" + problems.length + " problem(s), " + checks + " checks)");
  process.exit(1);
}
console.log("dleq properties: " + checks + " checks passed");
