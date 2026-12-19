#!/usr/bin/env node
// THE TWO AMOUNTS OF A TOKEN-FUNDED BUY, AND THE ONE XMR FIGURE THE ARRIVAL CHECK COMPARES.
//
// 1. The escrow holds the network's native coin. A quote paid in USDC/USDT carries a different number in the
//    token; the native figure is the quote's own `payNative`. A missing figure is a named refusal, never a
//    rescale of the payment amount (the 10^12 defect on a 6-decimal token).
// 2. The arrival check compares the signed integer, not the rounded display number. That integer must survive
//    the swap record and the recovery file unchanged.
//
// Run: node tools/check-native-amount.mjs
import * as engine from "../src/engine.mjs";
import { createRecord } from "../src/record.mjs";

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

console.log("=== 1) THE NATIVE AMOUNT COMES FROM THE QUOTE ===");
{
  const native = engine.evm.escrowNativeWei({ quote: { payNative: "0.0004" }, nativeDecimals: 18 });
  if (native.ok && native.wei === "400000000000000") ok("0.0004 native coins at 18 decimals is 400000000000000 wei");
  else bad("native scaling: " + JSON.stringify(native));

  const small = engine.evm.escrowNativeWei({ quote: { payNative: "1e-7" }, nativeDecimals: 18 });
  if (!small.ok && small.code === "native-amount-unread") ok("an exponent form is refused, not rounded");
  else bad("exponent form accepted: " + JSON.stringify(small));

  const boundary = engine.evm.escrowNativeWei({ quote: { payNative: "0.000000000000000001" }, nativeDecimals: 18 });
  if (boundary.ok && boundary.wei === "1") ok("the smallest 18-decimal unit is one wei");
  else bad("boundary: " + JSON.stringify(boundary));

  const extra = engine.evm.escrowNativeWei({ quote: { payNative: "0.0004001" }, nativeDecimals: 6 });
  if (!extra.ok && extra.code === "native-amount-unread") ok("a significant digit beyond the decimals is refused");
  else bad("extra decimals accepted: " + JSON.stringify(extra));

  const trailing = engine.evm.escrowNativeWei({ quote: { payNative: "0.0004000" }, nativeDecimals: 6 });
  if (trailing.ok && trailing.wei === "400") ok("trailing zeroes beyond the decimals are not significant");
  else bad("trailing zeroes: " + JSON.stringify(trailing));

  const unsafe = engine.evm.escrowNativeWei({ quote: { payNative: Number.MAX_SAFE_INTEGER + 1 }, nativeDecimals: 0 });
  if (!unsafe.ok && unsafe.code === "native-amount-unread" && /safe/.test(unsafe.reason)) {
    ok("an unsafe number is refused before conversion with a safe-number reason");
  } else bad("unsafe number accepted: " + JSON.stringify(unsafe));

  const six = engine.evm.escrowNativeWei({ quote: { payNative: "0.0004" }, nativeDecimals: 6 });
  if (six.ok && six.wei === "400") ok("the native decimals are respected");
  else bad("six decimals: " + JSON.stringify(six));
}

console.log("=== 2) AN UNREADABLE NATIVE AMOUNT IS A NAMED REFUSAL ===");
{
  for (const quote of [
    null,
    {},
    { payNative: null },
    { payNative: "" },
    { payNative: "0" },
    { payNative: "-1" },
    { payNative: "not a number" },
    { payNative: "0x10" },
  ]) {
    const answer = engine.evm.escrowNativeWei({ quote, nativeDecimals: 18 });
    if (!answer.ok && answer.code === "native-amount-unread") ok("refused " + JSON.stringify(quote));
    else bad("not refused: " + JSON.stringify({ quote, answer }));
  }
  for (const nativeDecimals of [1.5, -1, "eighteen"]) {
    const answer = engine.evm.escrowNativeWei({ quote: { payNative: "0.1" }, nativeDecimals });
    if (!answer.ok && answer.code === "native-amount-unread") ok("refused decimals " + JSON.stringify(nativeDecimals));
    else bad("decimals not refused: " + JSON.stringify({ nativeDecimals, answer }));
  }
}

console.log("=== 3) THE SIGNED XMR INTEGER SURVIVES THE RECORD ===");
{
  const side = {
    half: 1n,
    viewHalf: 2n,
    pub: { ed: "0x" + "11".repeat(32) },
    viewPub: "0x" + "22".repeat(32),
  };
  const input = {
    side: "buy",
    chainMode: "live",
    network: "arbitrum-sepolia",
    xmrAmount: 0.4,
    payToken: "USDC",
    payAmount: 100,
    rate: 0.004,
    fee: 0.001,
    expectedAtomic: "400000000000",
  };
  const made = createRecord(input, { side });
  if (made.swap.escrow.expectedAtomic === "400000000000") ok("the exact signed integer is stored");
  else bad("record expectedAtomic: " + JSON.stringify(made.swap.escrow.expectedAtomic));

  for (const value of ["0", "-1", "not an integer"]) {
    let answer = null;
    try {
      createRecord({ ...input, expectedAtomic: value }, { side });
    } catch (error) {
      answer = error;
    }
    if (answer && answer.code === "bad-input" && answer.params && answer.params.field === "expectedAtomic") {
      ok("refused expectedAtomic " + JSON.stringify(value));
    } else bad("expectedAtomic not refused: " + JSON.stringify({ value, code: answer && answer.code }));
  }
}

if (fails.length) {
  console.log("\n" + fails.length + " failure(s)");
  process.exit(1);
}
console.log("\n" + pass + " checks passed");
