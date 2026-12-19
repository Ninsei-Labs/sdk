#!/usr/bin/env node
// THE BID CONTEXT AND ITS QUOTE BOUND.
//
// A sale binds the exact XMR in `ninsei-order-v4`; the seller's ETH floor stays a request field and a check. A buy
// stays byte-identical on `ninsei-order-v3`. The checks are table-driven and need no live chain.
//
// Run: node tools/check-bid-context.mjs
import { randomBytes } from "node:crypto";
import { ORDER_CONTEXT_VERSION, ORDER_CONTEXT_VERSION_BID, orderContextString } from "../engine/atomic/orderContext.js";
import { createOrderBuilder } from "../engine/atomic/order.js";
import { ed25519, secp256k1, keccak256, sha3_512 } from "../src/primitives.mjs";
import { acceptCounterparty, verifyCounterparty } from "../src/order.mjs";
import { checkOrderQuote } from "../src/relayQuote.mjs";
import { createNinsei } from "../src/index.mjs";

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
const check = (condition, message) => (condition ? ok(message) : bad(message));
const throws = (fn, message) => {
  try {
    fn();
    bad(message + " (did not throw)");
  } catch {
    ok(message);
  }
};

const order = {
  chainId: 421614,
  factory: "0x" + "11".repeat(20),
  locker: "0x" + "a1".repeat(20),
  claimer: "0x" + "b2".repeat(20),
  amount: "1000000000000000000",
  xmrAmount: "50000000000",
  readyBy: 1_800_000_000,
  t1: 1_800_003_600,
  salt: "0x" + "44".repeat(32),
  side: "claimer",
};
const bidOptions = { side: "bid", xmrAmount: order.xmrAmount };

console.log("=== 1) THE BID BINDS THE EXACT XMR, NOT THE FLOOR ===");
const bid = orderContextString(order, bidOptions);
const bidParts = bid.split("|");
check(bid.startsWith(ORDER_CONTEXT_VERSION_BID + "|"), "the bid carries the v4 prefix");
check(bidParts.length === 9, "the bid has eight fields and a prefix");
check(bidParts[5] === order.xmrAmount, "the exact XMR sits in the amount position");
check(!bid.includes(order.amount), "the ETH floor is not in the proof");
check(
  orderContextString({ ...order, side: undefined }, bidOptions) === bid,
  "the chain side is not required when the bid side is explicit",
);
check(
  orderContextString({ ...order, amount: "2000000000000000000" }, bidOptions) === bid,
  "a funded ETH amount above the floor leaves the context unchanged",
);
let otherXmr = null;
try {
  otherXmr = orderContextString(order, { side: "bid", xmrAmount: "50000000001" });
} catch {}
check(otherXmr !== null && otherXmr !== bid, "another XMR changes the context");
check(
  orderContextString({ ...order, side: undefined }).startsWith(ORDER_CONTEXT_VERSION + "|"),
  "the order with no explicit side defaults to v3",
);
check(
  orderContextString(order) === bid,
  "a chain order with side claimer selects the v4 bid context without an explicit side",
);
check(
  orderContextString({ ...order, side: undefined }, { side: "ask" }).startsWith(ORDER_CONTEXT_VERSION + "|"),
  "an explicit ask stays on v3",
);
{
  const sdk = createNinsei({ settlement: { chain: "arbitrum-sepolia" }, xmrNetwork: "stagenet", mode: "sim" });
  check(
    sdk.order.context(order, { side: "bid", xmrAmount: order.xmrAmount }) === bid,
    "the public order facade forwards the bid side and exact XMR",
  );
}

console.log("=== 2) A BID WITHOUT XMR IS NOT A CONTEXT ===");
throws(
  () => orderContextString({ ...order, xmrAmount: undefined }, { side: "bid" }),
  "a bid without xmrAmount is refused",
);
throws(() => orderContextString({ ...order, xmrAmount: "0" }, { side: "bid" }), "a bid with zero XMR is refused");
throws(
  () => orderContextString({ ...order, xmrAmount: "not-a-number" }, { side: "bid" }),
  "a bid with unreadable XMR is refused",
);
throws(() => orderContextString({ ...order, amount: undefined }, { side: "ask" }), "an ask without amount is refused");

console.log("=== 3) THE BID QUOTE CHECKS THE FLOOR AND THE EXACT XMR ===");
const terms = {
  side: "bid",
  order,
  maker: order.locker,
  registry: "0x" + "aa".repeat(20),
  claimTip: "0",
  xmrAmount: order.xmrAmount,
};
const quoteAt = (changes = {}) => {
  const amount = BigInt(changes.amount ?? "1000000000000000001");
  const feeBps = Number(changes.feeBps ?? 10);
  return {
    chainId: String(order.chainId),
    factory: order.factory,
    locker: order.locker,
    claimer: order.claimer,
    amount: amount.toString(),
    xmrAmount: order.xmrAmount,
    readyBy: String(order.readyBy),
    t1: String(order.t1),
    salt: order.salt,
    claimTip: terms.claimTip,
    provider: terms.maker,
    registry: terms.registry,
    feeRecipient: "0x" + "cc".repeat(20),
    feeBps,
    fee: ((BigInt(changes.feeBase ?? amount) * BigInt(feeBps)) / 10000n).toString(),
    validUntil: order.readyBy - 10,
    ...changes,
  };
};
const now = 1_700_000_000;
const quote = quoteAt();
try {
  checkOrderQuote(quote, terms, now);
  ok("a bid at one wei above the floor is accepted");
} catch {
  bad("a bid at one wei above the floor is accepted");
}
try {
  checkOrderQuote(quoteAt({ amount: order.amount }), terms, now);
  ok("a bid exactly at the floor is accepted");
} catch {
  bad("a bid exactly at the floor is accepted");
}
throws(
  () => checkOrderQuote(quoteAt({ amount: "999999999999999999" }), terms, now),
  "a bid one wei below the floor is refused",
);
throws(() => checkOrderQuote(quoteAt({ xmrAmount: "50000000001" }), terms, now), "a bid with another XMR is refused");
throws(
  () => checkOrderQuote(quoteAt({ amount: "1000001000000000000", feeBase: order.amount }), terms, now),
  "a bid fee calculated from the floor is refused",
);
throws(() => checkOrderQuote(quoteAt({ xmrAmount: undefined }), terms, now), "a bid quote without XMR is refused");

console.log("=== 4) AN ASK KEEPS THE V3 EXACT AMOUNT ===");
const askTerms = { ...terms, side: "ask" };
const askQuote = quoteAt({ amount: order.amount, feeBase: order.amount });
try {
  checkOrderQuote(askQuote, askTerms, now);
  ok("an ask at the requested amount is accepted");
} catch {
  bad("an ask at the requested amount is accepted");
}
throws(
  () => checkOrderQuote(quoteAt({ amount: "1000000000000000001", feeBase: "1000000000000000001" }), askTerms, now),
  "an ask with a different ETH amount is refused",
);
throws(
  () => checkOrderQuote(quoteAt({ amount: order.amount, feeBase: order.amount, xmrAmount: "1" }), askTerms, now),
  "an ask with less XMR than requested is refused",
);

console.log("=== 5) A PROOF FROM THE OTHER CONTEXT IS REFUSED ===");
{
  const proofBuilder = createOrderBuilder({
    ed25519,
    secp256k1,
    keccak256,
    sha3_512,
    randomBytes: (n) => new Uint8Array(randomBytes(n)),
  });
  const askContext = orderContextString(order, { side: "ask" });
  const saleContext = orderContextString(order, { side: "bid", xmrAmount: order.xmrAmount });
  const sideFor = (context) => proofBuilder.newSide(context, true);
  const counterpartyOf = (side) => ({
    proof: side.proof,
    edPointClaimer: side.pub.ed,
    viewHalfClaimer: side.viewHalf,
    viewPoint: side.viewPub,
    commitHalfClaimer: proofBuilder.halfCommitment(side.half),
  });
  const refusal = (run) => {
    try {
      run();
      return null;
    } catch (error) {
      return error;
    }
  };
  // THE POSITIVE CONTROL. Without it a verifier that refused every proof would keep the cross-context checks green.
  const bidSide = sideFor(saleContext);
  const askSide = sideFor(askContext);
  const sameBid = refusal(() =>
    acceptCounterparty({ context: saleContext, side: "bid", counterparty: counterpartyOf(bidSide) }),
  );
  check(
    !sameBid,
    "a v4 sale proof is accepted by its own context" +
      (sameBid ? ": " + JSON.stringify({ code: sameBid.code, params: sameBid.params }) : ""),
  );
  // A FIRM BID WITHOUT A CHAIN ROLE NEEDS THE EXPLICIT CONTEXT. The order stub has no `side`, so the default context
  // is v3; `contextOptions` must select v4 and the same proof then passes.
  const noChainRole = { ...order, side: undefined };
  const explicitV4 = refusal(() =>
    verifyCounterparty({
      side: counterpartyOf(bidSide),
      order: noChainRole,
      contextOptions: { side: "bid", xmrAmount: order.xmrAmount },
    }),
  );
  check(
    !explicitV4,
    "verifyCounterparty accepts an explicit v4 bid context without a chain role" +
      (explicitV4 ? ": " + JSON.stringify({ code: explicitV4.code, params: explicitV4.params }) : ""),
  );
  const implicitV3 = refusal(() =>
    verifyCounterparty({
      side: counterpartyOf(bidSide),
      order: noChainRole,
    }),
  );
  check(
    implicitV3 && implicitV3.code === "quote-refused" && implicitV3.params && implicitV3.params.step === "proof",
    "the same proof without the v4 context is refused as a v3 proof",
  );
  const sameAsk = refusal(() =>
    acceptCounterparty({ context: askContext, side: "ask", counterparty: counterpartyOf(askSide) }),
  );
  check(
    !sameAsk,
    "a v3 ask proof is accepted by its own context" +
      (sameAsk ? ": " + JSON.stringify({ code: sameAsk.code, params: sameAsk.params }) : ""),
  );
  // A BID PROOF MADE FOR THE V3 ASK CONTEXT MUST NOT PASS THE V4 SALE CHECK.
  const bidV3 = refusal(() =>
    acceptCounterparty({ context: saleContext, side: "bid", counterparty: counterpartyOf(sideFor(askContext)) }),
  );
  check(
    bidV3 && bidV3.code === "quote-refused" && bidV3.params && bidV3.params.step === "proof",
    "a v3 bid proof is refused by the v4 sale check before funding",
  );
  // THE INVERSE: A V4 SALE PROOF MUST NOT PASS AN ASK CHECK.
  const askV4 = refusal(() =>
    acceptCounterparty({ context: askContext, side: "ask", counterparty: counterpartyOf(sideFor(saleContext)) }),
  );
  check(
    askV4 && askV4.code === "quote-refused" && askV4.params && askV4.params.step === "proof",
    "a v4 ask proof is refused before funding",
  );
}

console.log("\n" + (fails.length ? "FAILED: " + fails.length : "PASSED: " + pass + " bid-context checks"));
if (fails.length) process.exit(1);
