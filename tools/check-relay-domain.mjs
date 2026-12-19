#!/usr/bin/env node
// THE RELAY DOMAIN OF REVISION 77, CHECKED AGAINST THE RELAY'S OWN VECTORS.
//
// The vectors are the relay's testdata at the revision that binds every relay-domain signature to the key
// published at `GET /v1/relay`. Recomputing a signature with this SDK alone would prove only that the SDK agrees
// with itself; these values come from the relay's independent generator.
//
// Run: node tools/check-relay-domain.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { keccak256, secp256k1 } from "../src/primitives.mjs";
import { nodeFeaturesDigest, nodeFeaturesDomainSeparator } from "../src/relayFeatures.mjs";
import {
  relayQuoteDomainSeparator,
  relayQuoteDigest,
  relayRequestDigest,
  verifyFirmAnswer,
  verifyRelayForwarded,
  verifyRelayQuoteFrame,
} from "../src/relayQuote.mjs";
import { relayDomainSeparator } from "../src/relayDomain.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "fixtures", "relay-rev77.json"), "utf8"));
const relayKey = fixture.domain.verifyingContract;
const otherRelay = fixture.otherRelayRetry;
const otherRelayKey = otherRelay.domain.verifyingContract;
const hex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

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

console.log("=== 1) THE DOMAIN CARRIES THE PUBLISHED RELAY KEY ===");
if (fixture.source && fixture.source.commit && fixture.source.path)
  ok("the vector names the relay revision it came from");
else bad("the vector does not name its relay revision");
if (hex(relayDomainSeparator({ keccak256 }, relayKey)) === fixture.domain.separator) {
  ok("the domain separator matches the relay vector");
} else bad("domain separator: " + hex(relayDomainSeparator({ keccak256 }, relayKey)));
if (hex(relayQuoteDomainSeparator(relayKey)) === fixture.domain.separator) {
  ok("the exported quote-domain separator uses the same key");
} else bad("quote-domain separator: " + hex(relayQuoteDomainSeparator(relayKey)));
if (hex(relayDomainSeparator({ keccak256 }, otherRelayKey)) === otherRelay.domain.separator) {
  ok("the other relay's domain separator matches its retry vector");
} else bad("other relay domain separator: " + hex(relayDomainSeparator({ keccak256 }, otherRelayKey)));
for (const [label, missing] of [
  ["absent", undefined],
  ["empty", ""],
  ["malformed", "0x1234"],
  ["zero", "0x" + "00".repeat(20)],
]) {
  try {
    relayDomainSeparator({ keccak256 }, missing);
    bad("the domain accepted a " + label + " relay key");
  } catch (error) {
    if (error?.code === "bad-input" && error.params?.field === "relayKey")
      ok("a " + label + " relay key is a named refusal");
    else bad(label + " relay key gave " + JSON.stringify(error?.code || error?.message));
  }
}

console.log("=== 2) THE FORWARDED REQUEST IS SIGNED IN THAT DOMAIN ===");
if (hex(relayRequestDigest(fixture.request, relayKey)) === fixture.requestExpected.digest) {
  ok("the request digest matches the relay vector");
} else bad("request digest: " + hex(relayRequestDigest(fixture.request, relayKey)));
try {
  const verified = verifyRelayForwarded({
    forwarded: fixture.request,
    relayKey,
    payload: fixture.request.payload,
    provider: fixture.request.provider,
    requestHash: fixture.answer.requestHash,
  });
  if (verified.requestId === fixture.request.requestId) ok("the relay signature recovers the published relay key");
  else bad("the forwarded request changed");
} catch (error) {
  bad("a valid forwarded request was refused: " + JSON.stringify(error?.code || error?.message));
}
try {
  verifyRelayForwarded({
    forwarded: fixture.request,
    relayKey: otherRelayKey,
    payload: fixture.request.payload,
    provider: fixture.request.provider,
    requestHash: fixture.answer.requestHash,
  });
  bad("the forwarded request verified under another relay key");
} catch (error) {
  if (error?.code === "quote-refused" && error.params?.why === "forwarded-signature")
    ok("the same request is refused under another relay key");
  else bad("another relay key gave " + JSON.stringify(error?.code || error?.params));
}

console.log("=== 3) THE QUOTE IS SIGNED IN THAT DOMAIN ===");
if (hex(relayQuoteDigest(fixture.answer, relayKey)) === fixture.answerExpected.digest) {
  ok("the quote digest matches the relay vector");
} else bad("quote digest: " + hex(relayQuoteDigest(fixture.answer, relayKey)));
{
  const quotePrivate = String(fixture.keys.quote).replace(/^0x/, "");
  const quoteKey =
    "0x" +
    Buffer.from(
      keccak256(
        secp256k1.Point.BASE.multiply(BigInt("0x" + quotePrivate))
          .toBytes(false)
          .slice(1),
      ).slice(12),
    ).toString("hex");
  try {
    verifyRelayQuoteFrame(fixture.answer, quoteKey, relayKey);
    ok("the quote signature recovers the maker's quote key in the relay key's domain");
  } catch (error) {
    bad("a valid quote was refused: " + JSON.stringify(error?.code || error?.params));
  }
  try {
    verifyRelayQuoteFrame(fixture.answer, quoteKey, otherRelayKey);
    bad("the quote verified under another relay key");
  } catch (error) {
    if (error?.code === "quote-refused" && error.params?.why === "signature")
      ok("the same quote is refused under another relay key");
    else bad("another relay key gave " + JSON.stringify(error?.code || error?.params));
  }
}

console.log("=== 4) BOTH DIGESTS REQUIRE THE KEY ===");
for (const [label, build] of [
  ["features domain", () => nodeFeaturesDomainSeparator(undefined)],
  ["features digest", () => nodeFeaturesDigest({}, undefined)],
  ["quote domain", () => relayQuoteDomainSeparator(undefined)],
  ["request digest", () => relayRequestDigest(fixture.request, undefined)],
  ["quote digest", () => relayQuoteDigest(fixture.answer, undefined)],
  ["quote frame check", () => verifyRelayQuoteFrame(fixture.answer, fixture.answer.provider, undefined)],
  ["firm answer check", () => verifyFirmAnswer({ answer: fixture.answer, features: {}, request: { terms: {} } })],
]) {
  try {
    build();
    bad(label + " was built without a relay key");
  } catch (error) {
    if (error?.code === "bad-input" && error.params?.field === "relayKey") ok(label + " fails without a relay key");
    else bad(label + " gave " + JSON.stringify(error?.code || error?.message));
  }
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "relay domain: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
