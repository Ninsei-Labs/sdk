#!/usr/bin/env node
// THE SIGNED PUBLIC FEATURES OF A RELAY MAKER.
//
// The vector and its type string come from the relay's own wire tests. A digest that agrees only with this
// encoder would not catch a wrong array order or a missing FirmWindow type.
//
// Run: node tools/check-relay-features.mjs
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { keccak256 } from "../src/primitives.mjs";
import {
  FIRM_WINDOW_TYPE,
  NODE_FEATURES_TYPE,
  nodeFeaturesDigest,
  nodeFeaturesDomainSeparator,
  nodeFeaturesMissingFields,
  nodeFeaturesStructHash,
  verifyNodeFeatures,
} from "../src/relayFeatures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "fixtures", "relay-features.json"), "utf8"));
const features = fixture.features;
const relayKey = fixture.relayKey;
const negative = fixture.negative;
const negativeKey = negative.domain.verifyingContract;
const negativeFeatures = { ...features, signature: negative.signature };

// THE FIXTURE IS A COPY; THE DEPLOYED REPOSITORY IS THE SOURCE. When a relay checkout is available, read the
// vector from its origin/main instead of trusting the copy. This is the check that catches a stale local clone:
// a test that signs and verifies with this SDK alone proves only that the SDK agrees with itself.
function upstreamVector() {
  // CI DOWNLOADS ONLY THE VECTOR, NEVER THE RELAY TREE. The relay is private, and a job that needs one JSON
  // file must not check out the whole repository into a public workflow. The file is fetched by the job with
  // the cross-repo token and handed here by path; this module never sees relay source.
  const file = process.env.RELAY_VECTOR_FILE || null;
  if (file) {
    try {
      const doc = JSON.parse(readFileSync(file, "utf8"));
      return doc.vectors.find((entry) => entry.name === "public features, two sides") || null;
    } catch (error) {
      return {
        error: "RELAY_VECTOR_FILE could not be read: " + String((error && error.message) || error).slice(0, 160),
      };
    }
  }
  // LOCAL CHECK ONLY. A developer may point at a checkout; the fetch and `git show` read one file. No
  // RELAY_REPO means the upstream claim is a named skip, never a silent sibling checkout.
  const repo = process.env.RELAY_REPO || null;
  if (!repo) return null;
  if (!existsSync(join(repo, ".git"))) return { error: "RELAY_REPO does not name a git checkout: " + repo };
  const git = process.env.GIT_BIN || (process.platform === "win32" ? "C:/Program Files/Git/cmd/git.exe" : "git");
  try {
    execFileSync(git, ["-C", repo, "fetch", "origin", "main"], { stdio: "ignore", timeout: 30_000 });
    const raw = execFileSync(git, ["-C", repo, "show", "origin/main:internal/wire/testdata/vectors.json"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    const doc = JSON.parse(raw);
    return doc.vectors.find((entry) => entry.name === "public features, two sides") || null;
  } catch (error) {
    return { error: String((error && error.message) || error).slice(0, 200) };
  }
}
const upstream = upstreamVector();
const hex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");
const terms = {
  market: "42161:ETH",
  side: "ask",
  maker: features.provider,
  registry: features.registry,
  xmrNetwork: "stagenet",
};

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

console.log("=== 0) THE COPY AGREES WITH THE RELAY REPOSITORY ===");
if (upstream && upstream.error) bad("the relay checkout could not be read: " + upstream.error);
else if (upstream) {
  const same =
    upstream.typeString === fixture.typeString &&
    upstream.structHash === fixture.structHash &&
    upstream.digest === fixture.digest &&
    JSON.stringify(upstream.frame) === JSON.stringify(fixture.features);
  if (same) ok("the fixture matches relay origin/main");
  else bad("the fixture is not the current relay origin/main vector");
} else {
  console.log(
    "  --    no upstream vector (RELAY_VECTOR_FILE/RELAY_REPO not set); the fixture names " +
      String((fixture.source && fixture.source.commit) || "an unknown commit"),
  );
}

console.log("=== 1) THE TYPE STRING INCLUDES THE WINDOW STRUCT ===");
if (fixture.source && fixture.source.repo && fixture.source.commit && fixture.source.path) {
  ok("the vector names the deployed relay revision it came from");
} else bad("the vector does not name its relay revision");
if (NODE_FEATURES_TYPE === fixture.typeString) ok("the features type matches the relay vector");
else bad("features type: " + NODE_FEATURES_TYPE);
if (
  FIRM_WINDOW_TYPE ===
  "FirmWindow(string market,string side,string xmrNetwork,uint32 readyMinSeconds,uint32 readyMaxSeconds,uint32 settlementMinSeconds,uint32 settlementMaxSeconds,uint32 quoteTtlSeconds)"
) {
  ok("the window type is the wire type");
} else bad("window type: " + FIRM_WINDOW_TYPE);
if (hex(keccak256(new TextEncoder().encode(NODE_FEATURES_TYPE))) === fixture.typeHash) ok("the type hash matches");
else bad("type hash mismatch");

console.log("=== 2) THE INDEPENDENT VECTOR MATCHES ===");
for (const [label, got, want] of [
  ["struct hash", hex(nodeFeaturesStructHash(features)), fixture.structHash],
  ["domain separator", hex(nodeFeaturesDomainSeparator(relayKey)), fixture.domain],
  ["digest", hex(nodeFeaturesDigest(features, relayKey)), fixture.digest],
]) {
  if (got === want) ok(label + " matches the relay vector");
  else bad(label + ": " + got + ", expected " + want);
}

console.log("=== 3) THE SIGNATURE AND THE REQUEST BINDING ===");
try {
  const verdict = verifyNodeFeatures({ features, terms, relayKey });
  if (
    verdict.featuresHash === fixture.digest &&
    verdict.hpkeKey === features.hpkeKey &&
    verdict.window?.side === "ask"
  ) {
    ok("the verified features name the provider, key and ask window");
  } else bad("verified features: " + JSON.stringify(verdict));
} catch (error) {
  bad("valid features refused: " + JSON.stringify(error && (error.code || error.message)));
}
for (const [label, changed] of [
  ["a changed provider", { ...features, provider: "0x" + "01".repeat(20) }],
  ["a changed registry", { ...features, registry: "0x" + "02".repeat(20) }],
  ["a changed market", { ...features, firmWindows: [{ ...features.firmWindows[0], market: "42162:ETH" }] }],
  ["a changed side", { ...features, firmWindows: [{ ...features.firmWindows[0], side: "bid" }] }],
  ["a changed network", { ...features, firmWindows: [{ ...features.firmWindows[0], xmrNetwork: "mainnet" }] }],
]) {
  if (hex(nodeFeaturesDigest(changed, relayKey)) !== fixture.digest) ok(label + " changes the digest");
  else bad(label + " does NOT change the digest");
  try {
    verifyNodeFeatures({ features: changed, terms, relayKey });
    bad(label + " passed verification");
  } catch {
    ok(label + " is refused");
  }
}

console.log("=== 3b) THE RELAY'S NEGATIVE VECTOR: A SIGNATURE FOR ANOTHER KEY ===");
if (
  negative.name === "public features signed for another relay key" &&
  negative.frameFrom === "public features, two sides"
) {
  ok("the negative vector names the frame and the signing domain it uses");
} else bad("the negative vector does not describe a cross-key features case");
if (hex(nodeFeaturesDomainSeparator(negativeKey)) === negative.domain.separator) {
  ok("the signing domain separator matches the relay's negative vector");
} else bad("negative domain separator: " + hex(nodeFeaturesDomainSeparator(negativeKey)));
if (hex(nodeFeaturesDigest(negativeFeatures, negativeKey)) === negative.digest) {
  ok("the cross-key features digest matches the relay's negative vector");
} else bad("negative digest: " + hex(nodeFeaturesDigest(negativeFeatures, negativeKey)));
try {
  verifyNodeFeatures({ features: negativeFeatures, terms, relayKey: negativeKey });
  ok("the relay's cross-key features verify under their signing domain");
} catch (error) {
  bad("the negative vector was refused under its signing domain: " + JSON.stringify(error?.code || error?.message));
}
try {
  verifyNodeFeatures({ features: negativeFeatures, terms, relayKey });
  bad("features signed for another relay key passed under the file's relay key");
} catch (error) {
  if (error?.code === "quote-refused" && error.params?.why === "signature")
    ok("the same features are refused under the file's relay key");
  else bad("the file's relay key gave " + JSON.stringify(error?.code || error?.message));
}
for (const [label, missing] of [
  ["absent", undefined],
  ["empty", ""],
  ["malformed", "0x1234"],
  ["zero", "0x" + "00".repeat(20)],
]) {
  try {
    verifyNodeFeatures({ features, terms, relayKey: missing });
    bad("features verified with " + label + " relay key");
  } catch (error) {
    if (error?.code === "bad-input" && error.params?.field === "relayKey")
      ok("a " + label + " relay key is a named refusal");
    else bad(label + " relay key gave " + JSON.stringify(error?.code || error?.message));
  }
}

console.log("=== 4) MALFORMED OR UNSIGNED FEATURES ARE REFUSED ===");
{
  const poisoned = { ...features, version: { toString: null } };
  try {
    verifyNodeFeatures({ features: poisoned, terms, relayKey });
    bad("a non-primitive feature version passed");
  } catch (error) {
    if (error && error.code === "bad-input") ok("a non-primitive feature version is a named refusal");
    else
      bad(
        "non-primitive feature version gave " +
          JSON.stringify(error && (error.code || (error.constructor && error.constructor.name) || error.message)),
      );
  }
}
const mutations = [
  ["another signature", { ...features, signature: "0x" + "00".repeat(65) }],
  ["another quote key", { ...features, quoteKey: "0x" + "03".repeat(20) }],
  ["a zero hpke key", { ...features, hpkeKey: "0x" + "00".repeat(32) }],
  ["a short hpke key", { ...features, hpkeKey: "0x01" }],
  ["no window", { ...features, firmWindows: [] }],

  ["another type", { ...features, type: "features" }],
];
for (const [label, changed] of mutations) {
  try {
    verifyNodeFeatures({ features: changed, terms, relayKey });
    bad(label + " was accepted");
  } catch (error) {
    if (error && (error.code === "quote-refused" || (label === "a short hpke key" && error.code === "bad-input"))) {
      ok(label + " is refused");
    } else bad(label + " gave " + JSON.stringify(error && (error.code || error.message)));
  }
}
for (const name of ["relayId", "provider", "quoteKey", "registry", "hpkeKey", "firmWindows", "time", "nonce"]) {
  const next = { ...features };
  delete next[name];
  if (nodeFeaturesMissingFields(next).includes(name)) ok(name + " is named when missing");
  else bad(name + " is absent but not named");
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "relay features: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
