#!/usr/bin/env node
// THE SELL WAIT READS THE ESCROW ITSELF.
//
// The client sends XMR to the joint address; the node (the locker) marks the order ready before the claimer may
// take the ETH. This check drives the real `swaps.sellWatch` against a synthetic status()/ready() reader: no
// backend, no signature, no guessed address.
import * as engine from "../src/engine.mjs";
import { createSwaps, sellWatchTimeoutMs } from "../src/swaps.mjs";

const escrow = "0x" + "a1".repeat(20);
const status = (funded, claimed, refunded, balance = 0n) =>
  "0x" +
  [funded, claimed, refunded].map((v) => (v ? "1" : "0").padStart(64, "0")).join("") +
  balance.toString(16).padStart(64, "0");
const word = (v) => "0x" + v.toString(16).padStart(64, "0");
const problems = [];
const check = (condition, message) => {
  if (condition) console.log("  ok    " + message);
  else problems.push(message);
};

function swapsWith(reader, options = {}) {
  return createSwaps({ config: {}, call: reader, ...options });
}

console.log("=== 0) THE DEFAULT WAIT COVERS THE READY DEADLINE ===");
{
  const now = 1_700_000_000;
  const short = sellWatchTimeoutMs({ configuredMs: 1_200_000, readyBySec: now + 600, nowSec: now });
  check(short === 1_200_000, "a short deadline did not keep the configured floor");
  const long = sellWatchTimeoutMs({ configuredMs: 1_200_000, readyBySec: now + 1_800, nowSec: now });
  check(long === (1_800 + 300) * 1000, "a later readyBy did not extend the sell wait: " + long);
}

console.log("=== 1) FUNDED AND READY ===");
let polls = 0;
try {
  const quotes = swapsWith(async ({ data }) => {
    if (data === engine.evm.ESCROW_METHODS.status) {
      polls += 1;
      return status(true, false, false, 1_000_000n);
    }
    if (data === engine.evm.ESCROW_METHODS.ready) return word(polls >= 2 ? 1n : 0n);
    throw new Error("unexpected selector " + data);
  });
  const result = await quotes.sellWatch({ escrow, pollMs: 1, timeoutMs: 2_000 });
  check(
    result.state === "ready" && result.ready === true && result.funded === true,
    "a funded, ready order returns ready",
  );
  check(result.balanceWei === "1000000", "the escrow balance is returned");
  check(polls >= 2, "the wait polls until the ready mark");
} catch (error) {
  check(false, "ready path failed: " + JSON.stringify(error && (error.code || error.message)));
}

console.log("=== 2) TERMINAL STATES END THE WAIT ===");
for (const [claimed, refunded, state] of [
  [true, false, "claimed"],
  [false, true, "refunded"],
]) {
  try {
    let statusCalls = 0;
    const quotes = swapsWith(async ({ data }) => {
      if (data === engine.evm.ESCROW_METHODS.status) {
        statusCalls += 1;
        return status(true, claimed, refunded, 0n);
      }
      throw new Error("ready must not be asked for a terminal order " + data);
    });
    const result = await quotes.sellWatch({ escrow, pollMs: 1, timeoutMs: 1_000 });
    check(result.state === state && statusCalls === 1, "a " + state + " order ends the wait without reading ready");
  } catch (error) {
    check(false, state + " path failed: " + JSON.stringify(error && (error.code || error.message)));
  }
}

// The reader deliberately throws on readyBy/t1 here: the deadline read fails, so this is a timeout and not a
// claim-open scenario. A future mock that answers those selectors would turn this case into claim-open.
console.log("=== 3) A WAIT THAT EXPIRES IS NAMED ===");
try {
  const quotes = swapsWith(async ({ data }) => {
    if (data === engine.evm.ESCROW_METHODS.status) return status(true, false, false, 1n);
    if (data === engine.evm.ESCROW_METHODS.ready) return word(0n);
    throw new Error("unexpected selector " + data);
  });
  await quotes.sellWatch({ escrow, pollMs: 1, timeoutMs: 2 });
  check(false, "an unready order passed");
} catch (error) {
  check(
    error && error.code === "sell-timeout" && error.params && error.params.escrow === escrow,
    "an unready order ends with sell-timeout",
  );
}

console.log("=== 4) THE CLAIM OPENS AT readyBy WITHOUT A MARK ===");
try {
  const readyBy = 1_700_000_000;
  const reader = async ({ data }) => {
    if (data === engine.evm.ESCROW_METHODS.status) return status(true, false, false, 5n);
    if (data === engine.evm.ESCROW_METHODS.ready) return word(0n);
    if (data === engine.evm.ESCROW_METHODS.readyBy) return word(BigInt(readyBy));
    if (data === engine.evm.ESCROW_METHODS.t1) return word(BigInt(readyBy + 3_600));
    if (data === engine.evm.ESCROW_METHODS.termsHash) return "0x" + "00".repeat(32);
    throw new Error("unexpected selector " + data);
  };
  const result = await swapsWith(reader, { now: () => (readyBy + 1) * 1000 }).sellWatch({
    escrow,
    pollMs: 1,
    timeoutMs: 2_000,
  });
  check(false, "a funded order past readyBy without proof passed: " + JSON.stringify(result));
} catch (error) {
  check(error && error.code === "sell-timeout", "no proof keeps the sale watch polling until its deadline");
}

console.log("=== 4ab) A TRANSIENT READ OR CONFIRMING PAYMENT KEEPS WAITING ===");
{
  const readyBy = 1_700_000_000;
  const reader = async ({ data }) => {
    if (data === engine.evm.ESCROW_METHODS.status) return status(true, false, false, 5n);
    if (data === engine.evm.ESCROW_METHODS.ready) return word(0n);
    if (data === engine.evm.ESCROW_METHODS.readyBy) return word(BigInt(readyBy));
    if (data === engine.evm.ESCROW_METHODS.t1) return word(BigInt(readyBy + 3_600));
    if (data === engine.evm.ESCROW_METHODS.termsHash) return "0x" + "00".repeat(32);
    throw new Error("unexpected selector " + data);
  };
  let verifyCalls = 0;
  try {
    await swapsWith(reader, { now: () => (readyBy + 1) * 1000 }).sellWatch({
      escrow,
      pollMs: 1,
      timeoutMs: 30,
      verify: async () => {
        verifyCalls += 1;
        throw new Error("node down");
      },
    });
    check(false, "a throwing verifier passed");
  } catch (error) {
    check(
      error && error.code === "sell-timeout" && verifyCalls > 1,
      "a transient verifier error keeps polling instead of closing the claim",
    );
  }
  const confirming = {
    seen: false,
    state: "confirming",
    txid: "ab".repeat(32),
    amountAtomic: "1000",
    amountRule: "exact",
    amountComparison: "exact",
    confirmations: 2,
    needConfirmations: 10,
  };
  try {
    await swapsWith(reader, { now: () => (readyBy + 1) * 1000 }).sellWatch({
      escrow,
      pollMs: 1,
      timeoutMs: 30,
      arrival: confirming,
    });
    check(false, "a confirming payment passed");
  } catch (error) {
    check(error && error.code === "sell-timeout", "a confirming payment keeps polling for the proof");
  }
}

console.log("=== 4aa) EXACT PROOF OPENS THE UNMARKED CLAIM ===");
{
  const readyBy = 1_700_000_000;
  const reader = async ({ data }) => {
    if (data === engine.evm.ESCROW_METHODS.status) return status(true, false, false, 5n);
    if (data === engine.evm.ESCROW_METHODS.ready) return word(0n);
    if (data === engine.evm.ESCROW_METHODS.readyBy) return word(BigInt(readyBy));
    if (data === engine.evm.ESCROW_METHODS.t1) return word(BigInt(readyBy + 3_600));
    if (data === engine.evm.ESCROW_METHODS.termsHash) return "0x" + "00".repeat(32);
    throw new Error("unexpected selector " + data);
  };
  const exact = {
    seen: true,
    state: "arrived",
    amountRule: "exact",
    amountComparison: "exact",
    txid: "ab".repeat(32),
    amountAtomic: "1000",
  };
  try {
    const result = await swapsWith(reader, { now: () => (readyBy + 1) * 1000 }).sellWatch({
      escrow,
      pollMs: 1,
      timeoutMs: 2_000,
      arrival: exact,
    });
    check(
      result.state === "claim-open" && result.claimOpen === true && result.ready === false,
      "exact proof opens the unmarked claim",
    );
  } catch (error) {
    check(false, "exact proof path failed: " + JSON.stringify(error && (error.code || error.message)));
  }
  try {
    const result = await swapsWith(reader, { now: () => (readyBy + 1) * 1000 }).sellWatch({
      escrow,
      pollMs: 1,
      timeoutMs: 2_000,
      arrival: { ...exact, amountComparison: "short" },
    });
    check(
      result.state === "claim-not-proven" && result.claimOpen === false,
      "a short proof does not open the unmarked claim",
    );
  } catch (error) {
    check(false, "short proof path failed: " + JSON.stringify(error && (error.code || error.message)));
  }
  // A FURTHER VISIBLE PAYMENT IS NOT SETTLED MONEY. The confirmed subtotal can be exact while another transfer
  // is still visible; the public sale wait must not offer the claim on that subtotal alone.
  try {
    const result = await swapsWith(reader, { now: () => (readyBy + 1) * 1000 }).sellWatch({
      escrow,
      pollMs: 1,
      timeoutMs: 2_000,
      arrival: { ...exact, seenAtomic: "1500" },
    });
    check(
      result.state === "claim-not-proven" && result.claimOpen === false,
      "a visible extra payment opened the unmarked claim",
    );
  } catch (error) {
    check(false, "visible extra path failed: " + JSON.stringify(error && (error.code || error.message)));
  }
  // A DEVICE CLOCK AHEAD OF THE CHAIN DOES NOT OPEN THE CLAIM. The decision uses the chain block's timestamp.
  try {
    await swapsWith(reader, {
      now: () => (readyBy + 100) * 1000,
      evmBlock: async () => ({ number: 1, timestamp: readyBy - 10, hash: "0x" + "33".repeat(32) }),
    }).sellWatch({ escrow, pollMs: 1, timeoutMs: 20, arrival: exact });
    check(false, "a fast device clock opened the claim before the chain readyBy");
  } catch (error) {
    check(
      error && error.code === "sell-timeout",
      "a fast device clock does not open the claim before the chain readyBy",
    );
  }
}

console.log("=== 4a) THE CLAIM WINDOW CLOSES AT t1 ===");
for (const [label, at] of [
  ["at t1", 1_700_003_600],
  ["inside the last minute", 1_700_003_570],
]) {
  try {
    const readyBy = 1_700_000_000;
    const t1 = 1_700_003_600;
    const reader = async ({ data }) => {
      if (data === engine.evm.ESCROW_METHODS.status) return status(true, false, false, 5n);
      if (data === engine.evm.ESCROW_METHODS.ready) return word(0n);
      if (data === engine.evm.ESCROW_METHODS.readyBy) return word(BigInt(readyBy));
      if (data === engine.evm.ESCROW_METHODS.t1) return word(BigInt(t1));
      if (data === engine.evm.ESCROW_METHODS.termsHash) return "0x" + "00".repeat(32);
      throw new Error("unexpected selector " + data);
    };
    const result = await swapsWith(reader, { now: () => at * 1000 }).sellWatch({ escrow, pollMs: 1, timeoutMs: 2_000 });
    check(
      result.state === "claim-window-closed" && result.claimOpen === false && result.ready === false,
      label + " does not report an open claim",
    );
    check(result.secondsLeft === Math.max(0, t1 - at), label + " carries the seconds left at the closed window");
  } catch (error) {
    check(false, label + " path failed: " + JSON.stringify(error && (error.code || error.message)));
  }
}

console.log("=== 4b) A READY MARK AFTER t1 IS NOT A USABLE SELL WINDOW ===");
try {
  const readyBy = 1_700_000_000;
  const t1 = 1_700_003_600;
  const reader = async ({ data }) => {
    if (data === engine.evm.ESCROW_METHODS.status) return status(true, false, false, 5n);
    if (data === engine.evm.ESCROW_METHODS.ready) return word(1n);
    if (data === engine.evm.ESCROW_METHODS.readyBy) return word(BigInt(readyBy));
    if (data === engine.evm.ESCROW_METHODS.t1) return word(BigInt(t1));
    if (data === engine.evm.ESCROW_METHODS.termsHash) return "0x" + "00".repeat(32);
    throw new Error("unexpected selector " + data);
  };
  const result = await swapsWith(reader, { now: () => (t1 + 1) * 1000 }).sellWatch({
    escrow,
    pollMs: 1,
    timeoutMs: 2_000,
  });
  check(
    result.state === "claim-window-closed" &&
      result.ready === true &&
      result.claimOpen === false &&
      result.secondsLeft === 0,
    "a ready mark after t1 is reported as a closed claim window: " + JSON.stringify(result),
  );
  const near = await swapsWith(reader, { now: () => (t1 - 59) * 1000 }).sellWatch({
    escrow,
    pollMs: 1,
    timeoutMs: 2_000,
  });
  check(
    near.state === "claim-window-closed" && near.ready === true && near.claimOpen === false,
    "a ready mark inside the final 60 s is not an open claim: " + JSON.stringify(near),
  );
} catch (error) {
  check(false, "ready-after-t1 path failed: " + JSON.stringify(error && (error.code || error.message)));
}

console.log("=== 5) THE ADDRESS IS REQUIRED ===");
try {
  await swapsWith(async () => word(0n)).sellWatch({ pollMs: 1, timeoutMs: 1 });
  check(false, "a missing escrow passed");
} catch (error) {
  check(
    error && error.code === "bad-input" && error.params && error.params.field === "escrow",
    "a missing escrow is refused before a read",
  );
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("FAILED: " + problems.length + " problem(s)");
  process.exit(1);
}
console.log("PASSED: the sell wait reads the escrow, ends on a terminal state and names a timeout");
