#!/usr/bin/env node
// THE ONE HTTP HOP: BUILD, POST, VERIFY.
//
// A fake transport returns a real answer signed by a test quote key. The check covers the success path, a
// relay refusal, a malformed envelope, an expired quote and a transport failure. The request is built by the
// production builder, so the payload that goes over the wire is the exact one the relay would verify.
//
// Run: node tools/check-relay-http.mjs
import { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { keccak256, secp256k1 } from "../src/primitives.mjs";
import { nodeFeaturesDigest } from "../src/relayFeatures.mjs";
import { buildFirmRequest } from "../src/relayRequest.mjs";
import { relayQuoteDigest, relayRequestDigest, verifyRelayForwarded } from "../src/relayQuote.mjs";
import { quoteDigest, signQuoteDigest } from "../src/quoteEip712Spec.mjs";
import * as engine from "../src/engine.mjs";
import { requestFirmQuote } from "../src/relayFirmClient.mjs";
import { takerHalvesV2 } from "../src/recovery-key.mjs";
import { buildOwnSideFromHalves } from "../src/order.mjs";

const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Chacha20Poly1305(),
});
const hpke = await suite.kem.generateKeyPair(true);
const hpkePublic = "0x" + Buffer.from(await suite.kem.serializePublicKey(hpke.publicKey)).toString("hex");
const quotePrivate = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const quoteKey = (() => {
  const publicKey = secp256k1.Point.BASE.multiply(BigInt("0x" + Buffer.from(quotePrivate).toString("hex"))).toBytes(
    false,
  );
  return "0x" + Buffer.from(keccak256(publicKey.slice(1)).slice(12)).toString("hex");
})();
const relayPrivate = Uint8Array.from({ length: 32 }, (_, i) => i + 33);
const relayKey = (() => {
  const publicKey = secp256k1.Point.BASE.multiply(BigInt("0x" + Buffer.from(relayPrivate).toString("hex"))).toBytes(
    false,
  );
  return "0x" + Buffer.from(keccak256(publicKey.slice(1)).slice(12)).toString("hex");
})();
const provider = "0x" + "a1".repeat(20);
const registry = "0x" + "c3".repeat(20);
const nowSec = Math.floor(Date.now() / 1000);
const hex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

const window = (side) => ({
  market: "421614:ETH",
  side,
  xmrNetwork: "stagenet",
  readyMinSeconds: 1200,
  readyMaxSeconds: 1800,
  settlementMinSeconds: 3600,
  settlementMaxSeconds: 7200,
  quoteTtlSeconds: 30,
});
const baseFeatures = {
  type: "node_features",
  version: 1,
  relayId: "test-relay",
  provider,
  quoteKey,
  registry,
  hpkeKey: hpkePublic,
  firmWindows: [window("ask"), window("bid")],
  time: nowSec - 10,
  nonce: "0x" + "07".repeat(32),
};
function signedFeatures() {
  const features = { ...baseFeatures };
  const sig = secp256k1.sign(nodeFeaturesDigest(features, relayKey), quotePrivate, {
    format: "recovered",
    prehash: false,
  });
  return {
    ...features,
    signature:
      "0x" +
      Buffer.from(sig.slice(1, 33)).toString("hex") +
      Buffer.from(sig.slice(33, 65)).toString("hex") +
      (27 + sig[0]).toString(16),
  };
}

const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const halves = takerHalvesV2({
  mnemonic: words,
  chainId: 421614,
  factory: "0x" + "11".repeat(20),
  salt: "0x" + "44".repeat(32),
});
const order = {
  chainId: 421614,
  factory: "0x" + "11".repeat(20),
  locker: "0x" + "22".repeat(20),
  claimer: "0x" + "33".repeat(20),
  amount: "1000",
  readyBy: nowSec + 1800,
  t1: nowSec + 3600,
  salt: "0x" + "44".repeat(32),
};
const askOrder = { ...order, claimer: provider };
const askSide = (() => {
  const side = buildOwnSideFromHalves(askOrder, { spendHalf: halves.spendHalf, viewHalf: halves.viewHalf }).side;
  const xa = secp256k1.Point.fromHex(side.proof.XA);
  return {
    side,
    clientHalf: { commitHalf: hex(keccak256(xa.toBytes(false).slice(1))), edPoint: side.pub.ed, proof: side.proof },
  };
})();
const features = signedFeatures();
const terms = {
  market: "421614:ETH",
  side: "ask",
  maker: provider,
  registry,
  featuresHash: hex(nodeFeaturesDigest(features, relayKey)),
  xmrNetwork: "stagenet",
  order: {
    chainId: String(order.chainId),
    factory: order.factory,
    locker: order.locker,
    claimer: provider,
    amount: order.amount,
    readyBy: order.readyBy,
    t1: order.t1,
    salt: order.salt,
  },
  xmrAmount: "1000000000000",
  claimTip: "0",
};
const built = await buildFirmRequest({
  relayKey,
  features,
  terms,
  clientHalf: askSide.clientHalf,
  edViewPointClient: askSide.side.viewPub,
  edViewPointNode: halves.makerViewPoint,
  nodeViewScalar: halves.makerViewHalf,
  clientViewScalar: askSide.side.viewHalf.toString(),
  side: "ask",
});

const bidSide = (() => {
  const bidOrder = { ...order, locker: provider };
  const side = buildOwnSideFromHalves(
    bidOrder,
    { spendHalf: halves.spendHalf, viewHalf: halves.viewHalf },
    { side: "bid", xmrAmount: terms.xmrAmount },
  ).side;
  const xa = secp256k1.Point.fromHex(side.proof.XA);
  return {
    side,
    clientHalf: { commitHalf: hex(keccak256(xa.toBytes(false).slice(1))), edPoint: side.pub.ed, proof: side.proof },
  };
})();
const bidTerms = {
  ...terms,
  side: "bid",
  order: { ...terms.order, locker: provider, claimer: order.claimer },
};
const bidBuilt = await buildFirmRequest({
  relayKey,
  features,
  terms: bidTerms,
  clientHalf: bidSide.clientHalf,
  edViewPointClient: bidSide.side.viewPub,
  edViewPointNode: halves.makerViewPoint,
  nodeViewScalar: halves.makerViewHalf,
  clientViewScalar: bidSide.side.viewHalf.toString(),
  side: "bid",
});

const crypto = { keccak256, secp256k1 };
function signRelay(answer) {
  const sig = secp256k1.sign(relayQuoteDigest(answer, relayKey), quotePrivate, { format: "recovered", prehash: false });
  return (
    "0x" +
    Buffer.from(sig.slice(1, 33)).toString("hex") +
    Buffer.from(sig.slice(33, 65)).toString("hex") +
    (27 + sig[0]).toString(16)
  );
}
function signRelayRequest(request) {
  const sig = secp256k1.sign(relayRequestDigest(request, relayKey), relayPrivate, {
    format: "recovered",
    prehash: false,
  });
  return (
    "0x" +
    Buffer.from(sig.slice(1, 33)).toString("hex") +
    Buffer.from(sig.slice(33, 65)).toString("hex") +
    (27 + sig[0]).toString(16)
  );
}
function makeAnswer(
  source,
  {
    validUntil = null,
    factory = source.terms.order.factory,
    fee = "0",
    relayId = "test-relay",
    viewPointLocker = null,
    quoteViewPointLocker = null,
    viewPointClaimer = null,
    contextVersion = null,
  } = {},
) {
  const nodeHalf = { commitHalf: "0x" + "77".repeat(32), edPoint: "0x" + "88".repeat(32), proof: { synthetic: true } };
  const ask = source.terms.side === "ask";
  const expectedContextVersion = ask ? "ninsei-order-v3" : "ninsei-order-v4";
  const until = validUntil === null ? Math.min(nowSec + 3600, Number(source.terms.order.readyBy) - 60) : validUntil;
  const quote = {
    provider: source.terms.maker,
    quoteKey,
    registry: source.terms.registry,
    cashier: "0x" + "55".repeat(20),
    locker: source.terms.order.locker,
    claimer: source.terms.order.claimer,
    amount: source.terms.order.amount,
    readyBy: source.terms.order.readyBy,
    t1: source.terms.order.t1,
    salt: source.terms.order.salt,
    commitHalfClaimer: ask ? nodeHalf.commitHalf : "0x" + "aa".repeat(32),
    edPointClaimer: ask ? nodeHalf.edPoint : "0x" + "bb".repeat(32),
    chainId: source.terms.order.chainId,
    feeBps: "0",
    fee,
    feeRecipient: "0x" + "99".repeat(20),
    validUntil: String(until),
    nonce: "1",
    xmrAmount: source.terms.xmrAmount,
    claimTip: source.terms.claimTip,
    commitHalfLocker: ask ? "0x" + "a1".repeat(32) : nodeHalf.commitHalf,
    edPointLocker: ask ? "0x" + "a2".repeat(32) : nodeHalf.edPoint,
    edViewPointLocker:
      quoteViewPointLocker || (ask ? "0x" + "a3".repeat(32) : viewPointLocker || source.edViewPointNode),
    factory,
  };
  quote.quoteSignature = signQuoteDigest({
    crypto,
    digest: quoteDigest({ crypto, quote }),
    privateKey: hex(quotePrivate),
  });
  const payload = {
    factory,
    quoteVersion: 10,
    contextVersion: contextVersion === null ? expectedContextVersion : contextVersion,
    context: engine.orderContext.orderContextString(source.terms.order, {
      side: source.terms.side,
      xmrAmount: source.terms.xmrAmount,
    }),
    quote,
    quoteSignature: quote.quoteSignature,
    nodeHalf,
    edViewPointLocker: viewPointLocker || (ask ? source.edViewPointClient : source.edViewPointNode),
    edViewPointClaimer: viewPointClaimer || (ask ? source.edViewPointNode : source.edViewPointClient),
  };
  const answer = {
    type: "quote",
    version: 1,
    relayId,
    provider: source.terms.maker,
    session: "0x" + "01".repeat(32),
    requestId: "0x" + "02".repeat(32),
    counter: "7",
    requestHash: "0x" + "03".repeat(32),
    payload: JSON.stringify(payload),
    time: nowSec,
  };
  answer.signature = signRelay(answer);
  return answer;
}

function relayBody(answer) {
  return { version: 1, relay: "test-relay", offered: 1, forwarded: { relayId: "test-relay" }, answer };
}

// The fixture does not know the SDK's random HPKE envelope until the request reaches the fake transport. Build the
// forwarded frame from the payload actually POSTed, recompute the answer's requestHash and re-sign the answer.
function makeForwarded(payload, answer) {
  const request = {
    type: "quote_request",
    version: 1,
    relayId: "test-relay",
    provider: answer.provider,
    session: "0x" + "01".repeat(32),
    requestId: "0x" + "02".repeat(32),
    counter: "1",
    expiry: nowSec + 600,
    payload,
    feeBps: "0",
    feeRecipient: "0x" + "99".repeat(20),
  };
  request.signature = signRelayRequest(request);
  return request;
}

function withForwarded(body, payload) {
  const forwarded = makeForwarded(payload, body.answer);
  const answer = {
    ...body.answer,
    requestHash: "0x" + Buffer.from(relayRequestDigest(forwarded, relayKey)).toString("hex"),
    signature: null,
  };
  answer.signature = signRelay(answer);
  return { ...body, forwarded, answer };
}

function fakeFetch({ ok = true, status = 200, body = null, error = null, relay = null } = {}) {
  const calls = [];
  const info = relay
    ? { relayKey, ...relay }
    : {
        version: 1,
        relayId: "test-relay",
        relayKey,
        claimSender: "0x" + "c1".repeat(20),
        feeRecipient: "0x" + "99".repeat(20),
        feeBps: "0",
      };
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (String(url).endsWith("/v1/relay")) return { ok: true, status: 200, json: async () => info };
      if (error) throw error;
      let responseBody = body;
      if (body && body.answer && body.forwarded && body.forwarded.relayId === body.relay && !body.forwarded.signature) {
        responseBody = withForwarded(body, JSON.parse(init.body).payload);
      }
      return { ok, status, json: async () => responseBody };
    },
  };
}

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
const requestBase = {
  features,
  terms,
  clientHalf: askSide.clientHalf,
  edViewPointClient: askSide.side.viewPub,
  edViewPointNode: halves.makerViewPoint,
  nodeViewScalar: halves.makerViewHalf,
  clientViewScalar: askSide.side.viewHalf.toString(),
  side: "ask",
};
const call = (overrides = {}) =>
  requestFirmQuote({
    relayUrl: "https://relay.example/",
    partner: "partner-a",
    retryDelayMs: 0,
    ...requestBase,
    ...overrides,
  });

console.log("=== 1) A SIGNED ANSWER GOES THROUGH THE WIRE ===");
const success = fakeFetch({ body: relayBody(makeAnswer(built)) });
try {
  const result = await call({ fetchImpl: success.fetchImpl });
  if (result.quote.amount === built.terms.order.amount && result.answer.type === "quote")
    ok("the answer is verified and returned");
  else bad("the returned answer did not carry the quote");
  if (result.claimSender === "0x" + "c1".repeat(20)) ok("the relay's published claim sender is returned");
  else bad("the published claim sender was dropped: " + JSON.stringify(result.claimSender));
  const sent = success.calls.find((item) => String(item.url).endsWith("/v1/quote"));
  if (sent && sent.url === "https://relay.example/v1/quote") ok("the endpoint is POST <relay>/v1/quote");
  else bad("unexpected endpoint: " + (sent && sent.url));
  const sentBody = JSON.parse(sent.init.body);
  const sentPayload = JSON.parse(sentBody.payload);
  if (
    sentBody.version === 1 &&
    sentBody.partner === "partner-a" &&
    JSON.stringify(sentPayload.terms) === JSON.stringify(built.terms) &&
    sentPayload.viewEnvelope &&
    sentPayload.clientHalf &&
    typeof sentBody.payload === "string"
  ) {
    ok("the payload string and the partner label are sent exactly");
  } else bad("the request body changed: " + JSON.stringify(Object.keys(sentBody)));
} catch (error) {
  bad(
    "valid answer refused: " +
      JSON.stringify({ code: error && error.code, params: error && error.params, message: error && error.message }),
  );
}

console.log("=== 1a3) A MALFORMED PUBLISHED CLAIM SENDER IS REFUSED ===");
{
  const badSender = fakeFetch({
    body: relayBody(makeAnswer(built)),
    relay: {
      version: 1,
      relayId: "test-relay",
      claimSender: "not-an-address",
      feeRecipient: "0x" + "99".repeat(20),
      feeBps: "0",
    },
  });
  try {
    await call({ fetchImpl: badSender.fetchImpl });
    bad("a malformed published claim sender passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "claim-sender") {
      ok("a malformed published claim sender is refused");
    } else bad("wrong claim sender code: " + JSON.stringify(error && (error.code || error.message)));
  }
  const badType = fakeFetch({
    body: relayBody(makeAnswer(built)),
    relay: {
      version: 1,
      relayId: "test-relay",
      claimSender: { toString: null },
      feeRecipient: "0x" + "99".repeat(20),
      feeBps: "0",
    },
  });
  try {
    await call({ fetchImpl: badType.fetchImpl });
    bad("a non-string published claim sender passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "claim-sender") {
      ok("a non-string published claim sender is refused with the same code");
    } else bad("wrong non-string claim sender code: " + JSON.stringify(error && (error.code || error.message)));
  }
}

console.log("=== 1a2) THE PUBLISHED FEE MUST MATCH THE SIGNED QUOTE ===");
{
  const badRecipient = fakeFetch({
    body: relayBody(makeAnswer(built)),
    relay: { version: 1, relayId: "test-relay", feeRecipient: "0x" + "98".repeat(20), feeBps: "0" },
  });
  try {
    await call({ fetchImpl: badRecipient.fetchImpl });
    bad("a fee recipient different from the published one passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "fee-recipient")
      ok("a foreign fee recipient is refused");
    else bad("wrong fee recipient code: " + JSON.stringify(error && (error.code || error.message)));
  }
  const noPartner = { ...requestBase };
  const badBps = fakeFetch({
    body: relayBody(makeAnswer(built)),
    relay: { version: 1, relayId: "test-relay", feeRecipient: "0x" + "99".repeat(20), feeBps: "30" },
  });
  try {
    await requestFirmQuote({ relayUrl: "https://relay.example/", ...noPartner, fetchImpl: badBps.fetchImpl });
    bad("a fee rate different from the published one passed without a partner");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "fee-bps")
      ok("a changed operator rate is refused");
    else bad("wrong fee rate code: " + JSON.stringify(error && (error.code || error.message)));
  }
}

console.log("=== 1b) A BID ANSWER PLACES THE NODE AS LOCKER ===");
const bidSuccess = fakeFetch({ body: relayBody(makeAnswer(bidBuilt)) });
try {
  const result = await requestFirmQuote({
    relayUrl: "https://relay.example",
    fetchImpl: bidSuccess.fetchImpl,
    features,
    terms: bidTerms,
    clientHalf: bidSide.clientHalf,
    edViewPointClient: bidSide.side.viewPub,
    edViewPointNode: halves.makerViewPoint,
    nodeViewScalar: halves.makerViewHalf,
    clientViewScalar: bidSide.side.viewHalf.toString(),
    side: "bid",
  });
  if (
    result.quote.locker === provider &&
    result.quote.claimer === order.claimer &&
    result.quote.amount === order.amount
  ) {
    ok("the bid is verified with the node as locker and the client as claimer");
  } else
    bad("the bid roles changed: " + JSON.stringify({ locker: result.quote.locker, claimer: result.quote.claimer }));
} catch (error) {
  bad("valid bid answer refused: " + JSON.stringify(error && (error.code || error.message)));
}

// THE SIGNED LOCKER VIEW POINT IS THE ONE THE ESCROW IS PREDICTED FROM. An envelope that carries a different
// view point than the signed quote must be refused before the prediction, not at `startSell`.
{
  const mismatched = fakeFetch({
    body: relayBody(makeAnswer(bidBuilt, { quoteViewPointLocker: "0x" + "00".repeat(32) })),
  });
  try {
    await requestFirmQuote({
      relayUrl: "https://relay.example",
      fetchImpl: mismatched.fetchImpl,
      features,
      terms: bidTerms,
      clientHalf: bidSide.clientHalf,
      edViewPointClient: bidSide.side.viewPub,
      edViewPointNode: halves.makerViewPoint,
      nodeViewScalar: halves.makerViewHalf,
      clientViewScalar: bidSide.side.viewHalf.toString(),
      side: "bid",
    });
    bad("a bid answer with another signed locker view point passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "view-points") {
      ok("a bid answer with another signed locker view point is refused");
    } else
      bad("wrong bid locker-view refusal: " + JSON.stringify(error && (error.code || error.params || error.message)));
  }
}

console.log("=== 1b2) THE CONTEXT VERSION FOLLOWS THE SIDE ===");
{
  const bidV3 = fakeFetch({ body: relayBody(makeAnswer(bidBuilt, { contextVersion: "ninsei-order-v3" })) });
  try {
    await requestFirmQuote({
      relayUrl: "https://relay.example",
      fetchImpl: bidV3.fetchImpl,
      features,
      terms: bidTerms,
      clientHalf: bidSide.clientHalf,
      edViewPointClient: bidSide.side.viewPub,
      edViewPointNode: halves.makerViewPoint,
      nodeViewScalar: halves.makerViewHalf,
      clientViewScalar: bidSide.side.viewHalf.toString(),
      side: "bid",
    });
    bad("a bid answer labelled with the v3 context passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "version")
      ok("a bid answer labelled with the v3 context is refused");
    else bad("wrong bid v3 refusal: " + JSON.stringify(error && (error.code || error.params || error.message)));
  }
  const askV4 = fakeFetch({ body: relayBody(makeAnswer(built, { contextVersion: "ninsei-order-v4" })) });
  try {
    await call({ fetchImpl: askV4.fetchImpl });
    bad("an ask answer labelled with the v4 context passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "version")
      ok("an ask answer labelled with the v4 context is refused");
    else bad("wrong ask v4 refusal: " + JSON.stringify(error && (error.code || error.params || error.message)));
  }
}

console.log("=== 1c) HEX SPELLING DOES NOT CHANGE THE BINDING ===");
const upperFactory = order.factory.toUpperCase().replace("0X", "0x");
const uppercase = fakeFetch({ body: relayBody(makeAnswer(built, { factory: upperFactory })) });
try {
  const result = await call({ fetchImpl: uppercase.fetchImpl });
  if (result.quote.factory.toLowerCase() === order.factory.toLowerCase())
    ok("an uppercase factory is accepted after normalisation");
  else bad("the factory changed: " + result.quote.factory);
} catch (error) {
  bad("uppercase factory refused: " + JSON.stringify(error && (error.code || error.message)));
}

console.log("=== 2) REFUSALS KEEP THEIR CODE ===");
const refused = fakeFetch({ ok: false, status: 409, body: { code: "price_changed" } });
try {
  await call({ fetchImpl: refused.fetchImpl });
  bad("a price_changed refusal passed");
} catch (error) {
  if (error && error.code === "quote-refused" && error.params && error.params.code === "price_changed") {
    ok("price_changed is returned as quote-refused with its code");
  } else bad("wrong refusal: " + JSON.stringify(error && (error.code || error.message)));
}

console.log("=== 2a) THE RELAY RATE LIMIT IS A NAMED REFUSAL ===");
const rateLimited = fakeFetch({ ok: false, status: 429, body: { code: "rate_limited" } });
try {
  await call({ fetchImpl: rateLimited.fetchImpl });
  bad("a rate_limited refusal passed");
} catch (error) {
  if (
    error &&
    error.code === "quote-refused" &&
    error.params &&
    error.params.step === "relay" &&
    error.params.code === "rate_limited" &&
    error.params.status === 429
  ) {
    ok("HTTP 429 rate_limited is returned as quote-refused with its code and status");
  } else bad("wrong rate_limited refusal: " + JSON.stringify(error && (error.code || error.message)));
}
const rateLimitCalls = rateLimited.calls.filter((item) => String(item.url).endsWith("/v1/quote")).length;
if (rateLimitCalls === 1) ok("HTTP 429 rate_limited is not retried");
else bad("HTTP 429 rate_limited made " + rateLimitCalls + " requests");

console.log("=== 3) A MALFORMED ENVELOPE AND AN EXPIRED QUOTE ===");
const malformed = fakeFetch({ body: { version: 1 } });
try {
  await call({ fetchImpl: malformed.fetchImpl });
  bad("a missing answer passed");
} catch (error) {
  if (error && error.code === "quote-refused" && error.params && error.params.why === "envelope")
    ok("a missing answer is refused");
  else bad("wrong malformed-envelope code: " + JSON.stringify(error && (error.code || error.message)));
}
const expired = fakeFetch({ body: relayBody(makeAnswer(built, { validUntil: nowSec - 1 })) });
try {
  await call({ fetchImpl: expired.fetchImpl });
  bad("an expired quote passed");
} catch (error) {
  if (error && error.code === "quote-expired") ok("an expired quote is refused");
  else bad("wrong expiry code: " + JSON.stringify(error && (error.code || error.message)));
}
const lateValidity = makeAnswer(built, { validUntil: Number(built.terms.order.readyBy) });
try {
  await call({ fetchImpl: fakeFetch({ body: relayBody(lateValidity) }).fetchImpl });
  bad("a quote whose validUntil reaches readyBy passed");
} catch (error) {
  if (error && error.code === "quote-refused" && error.params && error.params.why === "validity") {
    ok("a quote whose validUntil reaches readyBy is refused");
  } else bad("wrong validity code: " + JSON.stringify(error && (error.code || error.message)));
}
console.log("=== 3a) THE VERIFICATION CLOCK IS THE CALLER'S CLOCK ===");
{
  const later = fakeFetch({ body: relayBody(makeAnswer(built, { validUntil: nowSec + 30 })) });
  try {
    await call({ fetchImpl: later.fetchImpl, now: () => (nowSec + 120) * 1000 });
    bad("an expired quote passed under the caller's later clock");
  } catch (error) {
    if (error && error.code === "quote-expired") ok("an expired quote is refused under the caller's later clock");
    else bad("wrong later-clock code: " + JSON.stringify(error && (error.code || error.message)));
  }
  const earlier = fakeFetch({ body: relayBody(makeAnswer(built, { validUntil: nowSec + 30 })) });
  try {
    const result = await call({ fetchImpl: earlier.fetchImpl, now: () => (nowSec - 120) * 1000 });
    if (result.quote.validUntil === String(nowSec + 30))
      ok("a live quote is accepted under the caller's earlier clock");
    else bad("earlier clock changed the quote: " + JSON.stringify(result.quote.validUntil));
  } catch (error) {
    bad(
      "a live quote was refused under the caller's earlier clock: " +
        JSON.stringify(error && (error.code || error.message)),
    );
  }
}
{
  const poisoned = makeAnswer(built);
  poisoned.version = { toString: null };
  try {
    await call({ fetchImpl: fakeFetch({ body: relayBody(poisoned) }).fetchImpl });
    bad("a non-primitive answer version passed");
  } catch (error) {
    if (error && error.code === "bad-input") ok("a non-primitive answer version is a named refusal");
    else
      bad(
        "non-primitive answer version gave " +
          JSON.stringify(error && (error.code || (error.constructor && error.constructor.name) || error.message)),
      );
  }
}
for (const [label, answer, why] of [
  ["a foreign relay id", makeAnswer(built, { relayId: "other-relay" }), "relay"],
  ["a fee that does not match the rate", makeAnswer(built, { fee: "1" }), "fee"],
  ["a substituted locker view point", makeAnswer(built, { viewPointLocker: "0x" + "00".repeat(32) }), "view-points"],
]) {
  const fake = fakeFetch({ body: relayBody(answer) });
  try {
    await call({ fetchImpl: fake.fetchImpl });
    bad(label + " passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === why) ok(label + " is refused");
    else bad(label + " got " + JSON.stringify(error && (error.code || error.message)));
  }
}
// Each signed value is individually valid; both signatures cover the changed value.
// The request stays fixed, so only its field binding may refuse the answer.
for (const [field, value] of [
  ["chainId", "421615"],
  ["factory", "0x" + "12".repeat(20)],
  ["locker", "0x" + "23".repeat(20)],
  ["claimer", "0x" + "34".repeat(20)],
  ["amount", "1001"],
  ["readyBy", String(order.readyBy + 1)],
  ["t1", String(order.t1 + 1)],
  ["salt", "0x" + "45".repeat(32)],
  ["claimTip", "1"],
  ["provider", "0x" + "a2".repeat(20)],
  ["registry", "0x" + "c4".repeat(20)],
]) {
  const answer = makeAnswer(built);
  const payload = JSON.parse(answer.payload);
  payload.quote[field] = value;
  // Factory is bound by the envelope before quote normalization replaces its inner field.
  if (field === "factory") payload.factory = value;
  payload.quote.quoteSignature = signQuoteDigest({
    crypto,
    digest: quoteDigest({ crypto, quote: payload.quote }),
    privateKey: hex(quotePrivate),
  });
  payload.quoteSignature = payload.quote.quoteSignature;
  answer.payload = JSON.stringify(payload);
  answer.signature = signRelay(answer);
  try {
    await call({ fetchImpl: fakeFetch({ body: relayBody(answer) }).fetchImpl });
    bad("signed field " + field + " passed");
  } catch (error) {
    if (
      error?.code === "quote-refused" &&
      (field === "factory"
        ? error.params?.why === "factory"
        : error.params?.why === "field" && error.params.field === field)
    )
      ok("signed field " + field + " is bound to the request");
    else
      bad(
        "signed field " +
          field +
          " refused for the wrong reason: " +
          JSON.stringify({ code: error?.code, params: error?.params }),
      );
  }
}

const forwardedMismatch = relayBody(makeAnswer(built));
forwardedMismatch.forwarded = { relayId: "other-relay" };
const wrongForwarded = fakeFetch({ body: forwardedMismatch });
try {
  await call({ fetchImpl: wrongForwarded.fetchImpl });
  bad("a forwarded relay mismatch passed");
} catch (error) {
  if (error && error.code === "quote-refused" && error.params && error.params.why === "relay")
    ok("a forwarded relay mismatch is refused");
  else bad("wrong forwarded relay code: " + JSON.stringify(error && (error.code || error.message)));
}

console.log("=== 3c) MALFORMED ENVELOPE AND PUBLISHED FIELDS ARE NAMED ===");
{
  const envelope = relayBody(makeAnswer(built));
  envelope.version = { toString: null };
  try {
    await call({ fetchImpl: fakeFetch({ body: envelope }).fetchImpl });
    bad("a non-primitive envelope version passed");
  } catch (error) {
    if (error && error.code === "quote-refused" && error.params && error.params.why === "envelope")
      ok("a non-primitive envelope version is a named refusal");
    else bad("non-primitive envelope version gave " + JSON.stringify(error && (error.code || error.message)));
  }
  for (const [label, patch, partner] of [
    ["fee recipient", { feeRecipient: { toString: null } }, "partner-a"],
    ["fee rate", { feeBps: { toString: null } }, null],
    ["relay id", { relayId: { toString: null } }, "partner-a"],
  ]) {
    const relay = { version: 1, relayId: "test-relay", feeRecipient: "0x" + "99".repeat(20), feeBps: "0", ...patch };
    try {
      await call({ partner, fetchImpl: fakeFetch({ body: relayBody(makeAnswer(built)), relay }).fetchImpl });
      bad("a non-primitive published " + label + " passed");
    } catch (error) {
      if (error && error.code === "bad-input") ok("a non-primitive published " + label + " is a named refusal");
      else bad("non-primitive published " + label + " gave " + JSON.stringify(error && (error.code || error.message)));
    }
  }
}

console.log("=== 3d) THE FORWARDED FRAME IS SIGNED, BOUND TO THE PAYLOAD AND HASHED ===");
{
  const payload = "forwarded-payload";
  const forwardedProvider = built.terms.maker;
  const forwarded = makeForwarded(payload, { provider: forwardedProvider });
  const requestHash = "0x" + Buffer.from(relayRequestDigest(forwarded, relayKey)).toString("hex");
  try {
    verifyRelayForwarded({ forwarded, relayKey, payload, provider: forwardedProvider, requestHash });
    ok("a valid forwarded frame verifies");
  } catch (error) {
    bad("valid forwarded frame refused: " + JSON.stringify(error && (error.code || error.message)));
  }
  for (const [label, attempt, why] of [
    [
      "a different payload",
      () => verifyRelayForwarded({ forwarded, relayKey, payload: "other", provider: forwardedProvider, requestHash }),
      "forwarded-payload",
    ],
    [
      "a different provider",
      () => verifyRelayForwarded({ forwarded, relayKey, payload, provider: "0x" + "01".repeat(20), requestHash }),
      "forwarded-provider",
    ],
    [
      "a broken signature",
      () =>
        verifyRelayForwarded({
          forwarded: { ...forwarded, signature: "0x" + "00".repeat(65) },
          relayKey,
          payload,
          provider,
          requestHash,
        }),
      "forwarded-signature",
    ],
    [
      "a different request hash",
      () => verifyRelayForwarded({ forwarded, relayKey, payload, provider, requestHash: "0x" + "00".repeat(32) }),
      "forwarded-hash",
    ],
    [
      "a missing request hash",
      () => verifyRelayForwarded({ forwarded, relayKey, payload, provider, requestHash: "" }),
      "forwarded-hash",
    ],
    [
      "a missing relay key",
      () => verifyRelayForwarded({ forwarded, relayKey: null, payload, provider, requestHash }),
      "key",
    ],
  ]) {
    try {
      attempt();
      bad(label + " passed");
    } catch (error) {
      const got = error && error.params && (error.params.why || error.params.field);
      if (error && error.code === "quote-refused" && got === why) ok(label + " is refused");
      else bad(label + " gave " + JSON.stringify({ code: error && error.code, params: error && error.params }));
    }
  }
}

console.log("=== 4) A TRANSPORT FAILURE IS NOT A REFUSAL ===");
const transport = fakeFetch({ error: new Error("connection reset") });
try {
  await call({ fetchImpl: transport.fetchImpl });
  bad("a transport failure passed");
} catch (error) {
  if (error && error.code === "server-unavailable" && error.params && error.params.why === "fetch") {
    ok("a transport failure is server-unavailable");
  } else bad("wrong transport code: " + JSON.stringify(error && (error.code || error.message)));
  const quoteCalls = transport.calls.filter((item) => String(item.url).endsWith("/v1/quote"));
  if (quoteCalls.length === 2 && quoteCalls[0].init.body === quoteCalls[1].init.body) {
    ok("a transport failure is retried once with the same bytes");
  } else bad("a transport failure was not retried once with the same bytes: " + quoteCalls.length);
}

console.log("=== 4b) A RETRY KEEPS THE SAME SALT ===");
const retryCalls = [];
let retryAttempt = 0;
const retryFetch = async (url, init) => {
  if (String(url).endsWith("/v1/relay")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        version: 1,
        relayId: "test-relay",
        relayKey,
        feeRecipient: "0x" + "99".repeat(20),
        feeBps: "0",
      }),
    };
  }
  retryCalls.push(JSON.parse(init.body));
  retryAttempt += 1;
  if (retryAttempt === 1) throw Object.assign(new Error("timeout"), { name: "AbortError" });
  const response = relayBody(makeAnswer(built));
  return { ok: true, status: 200, json: async () => withForwarded(response, JSON.parse(init.body).payload) };
};
try {
  const result = await call({ fetchImpl: retryFetch });
  const salts = retryCalls.map((body) => JSON.parse(body.payload).terms.order.salt);
  if (
    result.quote.salt.toLowerCase() === order.salt.toLowerCase() &&
    salts.length === 2 &&
    salts.every((salt) => salt.toLowerCase() === order.salt.toLowerCase())
  ) {
    ok("a timeout is retried automatically with the same salt");
  } else bad("the automatic retry changed the salt: " + JSON.stringify(salts));
} catch (error) {
  bad(
    "the automatic same-salt retry failed: " +
      JSON.stringify({ code: error && error.code, params: error && error.params, message: error && error.message }),
  );
}

console.log("=== 4b1) A RELAY 503 WITHOUT A NAMED REFUSAL IS RETRIED WITH THE SAME BYTES ===");
{
  const relayInfo = {
    version: 1,
    relayId: "test-relay",
    relayKey,
    claimSender: "0x" + "c1".repeat(20),
    feeRecipient: "0x" + "99".repeat(20),
    feeBps: "0",
  };
  const bodies = [];
  let attempt = 0;
  const sequenceFetch = async (url, init) => {
    if (String(url).endsWith("/v1/relay")) return { ok: true, status: 200, json: async () => relayInfo };
    bodies.push(String(init.body));
    attempt += 1;
    if (attempt === 1) return { ok: false, status: 503, json: async () => ({ version: 1, code: "no_quote" }) };
    return {
      ok: true,
      status: 200,
      json: async () => withForwarded(relayBody(makeAnswer(built)), JSON.parse(init.body).payload),
    };
  };
  try {
    const result = await call({ fetchImpl: sequenceFetch });
    if (
      bodies.length === 2 &&
      bodies[0] === bodies[1] &&
      result.quote.salt.toLowerCase() === order.salt.toLowerCase()
    ) {
      ok("a 503/no_quote is retried with exactly the same request bytes");
    } else bad("a 503/no_quote was not retried with the same bytes: " + bodies.length);
  } catch (error) {
    bad(
      "a 503/no_quote retry failed: " +
        JSON.stringify({ code: error && error.code, params: error && error.params, message: error && error.message }),
    );
  }
}

console.log("=== 4b2) AN EXHAUSTED 503 RETRY IS A NAMED REFUSAL, NOT A LOOP ===");
{
  const relayInfo = {
    version: 1,
    relayId: "test-relay",
    relayKey,
    claimSender: "0x" + "c1".repeat(20),
    feeRecipient: "0x" + "99".repeat(20),
    feeBps: "0",
  };
  let attempts = 0;
  const always503 = async (url) => {
    if (String(url).endsWith("/v1/relay")) return { ok: true, status: 200, json: async () => relayInfo };
    attempts += 1;
    return { ok: false, status: 503, json: async () => ({ version: 1, code: "no_quote" }) };
  };
  try {
    await call({ fetchImpl: always503 });
    bad("repeated 503 answers passed");
  } catch (error) {
    if (
      error &&
      error.code === "server-unavailable" &&
      error.params &&
      error.params.step === "relay" &&
      error.params.status === 503 &&
      attempts === 2
    ) {
      ok("a repeated 503 stops after one retry and names the relay status");
    } else
      bad(
        "repeated 503 returned " +
          JSON.stringify({ attempts, code: error && error.code, params: error && error.params }),
      );
  }
}

console.log("=== 4b3) retryTimeouts LIMITS THE RETRIES ===");
{
  const relayInfo = {
    version: 1,
    relayId: "test-relay",
    relayKey,
    claimSender: "0x" + "c1".repeat(20),
    feeRecipient: "0x" + "99".repeat(20),
    feeBps: "0",
  };
  for (const [label, retryTimeouts, expectedAttempts, succeeds] of [
    ["zero", 0, 1, false],
    ["negative", -1, 1, false],
    ["fractional", 0.5, 1, false],
    ["two retries", 2, 3, true],
  ]) {
    let attempts = 0;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/relay")) return { ok: true, status: 200, json: async () => relayInfo };
      attempts += 1;
      if (attempts <= (succeeds ? expectedAttempts - 1 : expectedAttempts)) {
        return { ok: false, status: 503, json: async () => ({ version: 1, code: "no_quote" }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => withForwarded(relayBody(makeAnswer(built)), JSON.parse(init.body).payload),
      };
    };
    try {
      await call({ fetchImpl, retryTimeouts });
      if (succeeds && attempts === expectedAttempts)
        ok("retryTimeouts " + label + " tries " + expectedAttempts + " time(s)");
      else bad("retryTimeouts " + label + " succeeded unexpectedly with " + attempts + " attempt(s)");
    } catch (error) {
      if (!succeeds && error && error.code === "server-unavailable" && attempts === expectedAttempts) {
        ok("retryTimeouts " + label + " stops after " + expectedAttempts + " attempt(s)");
      } else bad("retryTimeouts " + label + " returned " + JSON.stringify({ attempts, code: error && error.code }));
    }
  }
}

console.log("=== 4b4) A RETRY WAITS, AND STOPS WHEN THE READY WINDOW IS CLOSED ===");
{
  const relayInfo = {
    version: 1,
    relayId: "test-relay",
    relayKey,
    claimSender: "0x" + "c1".repeat(20),
    feeRecipient: "0x" + "99".repeat(20),
    feeBps: "0",
  };
  let attempts = 0;
  const delayed = async (url, init) => {
    if (String(url).endsWith("/v1/relay")) return { ok: true, status: 200, json: async () => relayInfo };
    attempts += 1;
    if (attempts === 1) return { ok: false, status: 503, json: async () => ({ version: 1, code: "no_quote" }) };
    return {
      ok: true,
      status: 200,
      json: async () => withForwarded(relayBody(makeAnswer(built)), JSON.parse(init.body).payload),
    };
  };
  const started = Date.now();
  try {
    await call({ fetchImpl: delayed, retryDelayMs: 30 });
    if (attempts === 2 && Date.now() - started >= 20) ok("a retry waits retryDelayMs before the same-bytes attempt");
    else bad("a retry did not wait as configured: " + JSON.stringify({ attempts, elapsed: Date.now() - started }));
  } catch (error) {
    bad("the delayed retry failed: " + JSON.stringify({ code: error && error.code, params: error && error.params }));
  }

  let closedAttempts = 0;
  const closed = async (url) => {
    if (String(url).endsWith("/v1/relay")) return { ok: true, status: 200, json: async () => relayInfo };
    closedAttempts += 1;
    return { ok: false, status: 503, json: async () => ({ version: 1, code: "no_quote" }) };
  };
  const closedTerms = { ...terms, order: { ...terms.order, readyBy: Math.floor(Date.now() / 1000) + 1 } };
  try {
    await call({ fetchImpl: closed, terms: closedTerms });
    bad("a closed readyBy retried");
  } catch (error) {
    if (error && error.code === "server-unavailable" && closedAttempts === 1) {
      ok("no retry is sent when less than a second is left before readyBy");
    } else bad("closed readyBy returned " + JSON.stringify({ closedAttempts, code: error && error.code }));
  }
}

console.log("=== 4c) THE RELAY ORIGIN AND ID ARE REQUIRED ===");
try {
  await call({
    relayUrl: "http://relay.example/",
    fetchImpl: fakeFetch({ body: relayBody(makeAnswer(built)) }).fetchImpl,
  });
  bad("an http relay origin passed");
} catch (error) {
  if (error && error.code === "bad-input" && error.params && error.params.field === "relayUrl")
    ok("a plain-text relay origin is refused");
  else bad("http relay origin returned " + JSON.stringify(error && (error.code || error.message)));
}
try {
  const missingId = fakeFetch({
    body: relayBody(makeAnswer(built)),
    relay: { version: 1, feeRecipient: "0x" + "99".repeat(20), feeBps: "0" },
  });
  await call({ fetchImpl: missingId.fetchImpl });
  bad("a relay without relayId passed");
} catch (error) {
  if (error && error.code === "quote-refused" && error.params && error.params.why === "relay")
    ok("a missing relay id is refused");
  else bad("missing relay id returned " + JSON.stringify(error && (error.code || error.message)));
}

console.log("=== 4d) A BODY CUT BY A TIMEOUT IS NOT AN EMPTY RELAY ===");
try {
  await call({
    fetchImpl: async (url) =>
      String(url).endsWith("/v1/relay")
        ? {
            ok: true,
            status: 200,
            json: async () => {
              throw new Error("cut");
            },
          }
        : { ok: true, status: 200, json: async () => ({}) },
  });
  bad("a cut relay body passed as an empty answer");
} catch (error) {
  if (error && error.code === "server-unavailable" && error.params && error.params.why === "body")
    ok("a cut body is a named transport refusal");
  else bad("cut body returned " + JSON.stringify(error && (error.code || error.message)));
}

console.log("=== 5) BREAKING RUN: A DROPPED REFUSAL CODE IS CAUGHT ===");
{
  const sourcePath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "relayFirmClient.mjs");
  const sourceDir = dirname(sourcePath);
  const temp = mkdtempSync(join(tmpdir(), "relay-http-"));
  try {
    const source = readFileSync(sourcePath, "utf8").replace(
      /from "\.\/([^"]+)"/g,
      (_, name) => `from "${pathToFileURL(join(sourceDir, name)).href}"`,
    );
    const mutated = source.replace(/const REFUSAL_CODES = new Set\([^)]*\);/, "const REFUSAL_CODES = new Set();");
    if (mutated === source) throw new Error("mutation anchor missing");
    const copy = join(temp, "relayFirmClient.mjs");
    writeFileSync(copy, mutated);
    const broken = await import(pathToFileURL(copy).href + "?run=" + Date.now());
    const refusal = fakeFetch({ ok: false, status: 409, body: { code: "price_changed" } });
    try {
      await broken.requestFirmQuote({
        relayUrl: "https://relay.example/",
        ...requestBase,
        fetchImpl: refusal.fetchImpl,
      });
      bad("a dropped refusal code passed");
    } catch (error) {
      if (error && error.code === "server-unavailable") ok("dropping price_changed reddens the refusal mapping");
      else bad("a dropped refusal code was not caught: " + JSON.stringify(error && (error.code || error.message)));
    }

    const noRateLimit = source.replace(/\n[ \t]*"rate_limited",/, "");
    if (noRateLimit === source) throw new Error("rate_limited mutation anchor missing");
    const noRateLimitCopy = join(temp, "relayFirmClient-no-rate-limit.mjs");
    writeFileSync(noRateLimitCopy, noRateLimit);
    const noRateLimitModule = await import(pathToFileURL(noRateLimitCopy).href + "?run=" + Date.now());
    const limitedResponse = fakeFetch({ ok: false, status: 429, body: { code: "rate_limited" } });
    try {
      await noRateLimitModule.requestFirmQuote({
        relayUrl: "https://relay.example/",
        ...requestBase,
        fetchImpl: limitedResponse.fetchImpl,
      });
      bad("a dropped rate_limited code passed");
    } catch (error) {
      if (error && error.code === "server-unavailable") ok("dropping rate_limited reddens the named refusal");
      else bad("a dropped rate_limited code was not caught: " + JSON.stringify(error && (error.code || error.message)));
    }

    const noRetry = source.replace(
      /const RETRYABLE_HTTP = new Set\(\[502, 503, 504\]\);/,
      "const RETRYABLE_HTTP = new Set();",
    );
    if (noRetry === source) throw new Error("retry mutation anchor missing");
    const noRetryCopy = join(temp, "relayFirmClient-no-retry.mjs");
    writeFileSync(noRetryCopy, noRetry);
    const noRetryModule = await import(pathToFileURL(noRetryCopy).href + "?run=" + Date.now());
    const relayInfo = {
      version: 1,
      relayId: "test-relay",
      relayKey,
      feeRecipient: "0x" + "99".repeat(20),
      feeBps: "0",
    };
    let attempts = 0;
    const always503 = async (url) => {
      if (String(url).endsWith("/v1/relay")) return { ok: true, status: 200, json: async () => relayInfo };
      attempts += 1;
      return { ok: false, status: 503, json: async () => ({ version: 1, code: "no_quote" }) };
    };
    try {
      await noRetryModule.requestFirmQuote({
        relayUrl: "https://relay.example/",
        ...requestBase,
        fetchImpl: always503,
      });
      bad("removing 503 from RETRYABLE_HTTP passed");
    } catch (error) {
      if (error && error.code === "server-unavailable" && attempts === 1)
        ok("dropping 503 from the retry set reddens the same-bytes retry");
      else bad("the 503 retry mutation was not caught: " + JSON.stringify({ attempts, code: error && error.code }));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "relay http: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
