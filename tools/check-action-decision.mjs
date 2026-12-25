#!/usr/bin/env node
// ONE DECISION FOR EVERY SWAP ACTION.
//
// The function under test is pure: the escrow read's block time and the device time are inputs, and no branch
// calls Date.now(). The table below is the contract the site, the recovery page and the SDK paths must share.
import { actionDecision } from "../src/action-decision.mjs";

const problems = [];
const check = (condition, message, detail = null) => {
  if (condition) console.log("  ok    " + message);
  else problems.push(detail ? `${message}: ${JSON.stringify(detail)}` : message);
};
const equal = (got, want, message) => check(got === want, message, { got, want });

const READY_BY = 1_800_000_000;
const T1 = READY_BY + 3_600;
const BLOCK = 1_799_900_000;

const escrow = (overrides = {}) => ({
  status: { isFunded: true, isClaimed: false, isRefunded: false, balance: 1n },
  ready: false,
  readyBy: READY_BY,
  t1: T1,
  block: { number: 1_000, hash: "0x" + "11".repeat(32), timestamp: BLOCK },
  ...overrides,
});
const arrived = (overrides = {}) => ({
  seen: true,
  state: "arrived",
  txid: "aa".repeat(32),
  amountAtomic: "1000",
  amountRule: "exact",
  amountComparison: "exact",
  confirmations: 10,
  needConfirmations: 10,
  ...overrides,
});
const short = () => ({
  seen: false,
  state: "short",
  txid: "bb".repeat(32),
  amountAtomic: "700",
  amountRule: "exact",
  amountComparison: "short",
});
const locked = () => ({
  seen: false,
  state: "locked",
  txid: "cc".repeat(32),
  amountAtomic: "1000",
  amountRule: "exact",
  amountComparison: "exact",
});
const absent = () => ({
  seen: false,
  state: "pending",
  absent: true,
  txid: null,
  amountAtomic: "0",
  amountRule: "exact",
  amountComparison: "short",
  completedOperators: ["a", "b"],
});
const pending = () => ({
  seen: false,
  state: "confirming",
  txid: "dd".repeat(32),
  amountAtomic: "1000",
  amountRule: "exact",
  amountComparison: "exact",
  confirmations: 2,
  needConfirmations: 10,
});
const unknown = () => ({ seen: false, state: "unknown", txid: null, amountAtomic: "0", amountRule: "exact" });
const oneNode = () => ({
  seen: false,
  state: "one-node",
  txid: "ee".repeat(32),
  amountAtomic: "1000",
  amountRule: "exact",
  amountComparison: "exact",
});
const paid = (base = arrived(), overrides = {}) => ({
  ...base,
  outputs: [
    { index: 0, key: "11".repeat(32), amountAtomic: "1000", amountVerified: true, derivation: "22".repeat(32) },
  ],
  ...overrides,
});

const decide = (request) =>
  actionDecision({
    side: "buy",
    escrow: escrow(),
    arrival: unknown(),
    deviceTimeSec: BLOCK,
    refundLeadSec: 780,
    saleLeadSec: 1_200,
    maxBlockAgeSec: 604_800,
    ...request,
  });

console.log("=== 0) INPUTS ARE EXPLICIT ===");
{
  let refused = null;
  try {
    actionDecision({ side: "hold", escrow: escrow(), deviceTimeSec: BLOCK });
  } catch (error) {
    refused = error;
  }
  check(
    refused && refused.code === "bad-input" && refused.params.field === "side",
    "an unknown side is refused",
    refused && refused.params,
  );
  refused = null;
  try {
    decide({ deviceTimeSec: undefined });
  } catch (error) {
    refused = error;
  }
  check(
    refused && refused.code === "bad-input" && refused.params.field === "deviceTimeSec",
    "a missing device time is refused",
    refused && refused.params,
  );
  const noLead = actionDecision({ side: "sale", escrow: escrow(), deviceTimeSec: BLOCK });
  equal(noLead.action, "unknown", "a sale without its node lead never asks for XMR");
  equal(noLead.reason, "sale-lead-unknown", "the missing lead is named");
  equal(decide({ escrow: null }).action, "unknown", "an unreadable escrow is unknown");
}

console.log("=== 1) A CLOSED OR UNFUNDED ORDER HAS NO ACTION ===");
{
  equal(
    decide({ escrow: escrow({ status: { isFunded: true, isClaimed: true, isRefunded: false, balance: 0n } }) }).reason,
    "closed",
    "a claimed order is closed",
  );
  equal(
    decide({ escrow: escrow({ status: { isFunded: true, isClaimed: false, isRefunded: true, balance: 0n } }) }).reason,
    "closed",
    "a refunded order is closed",
  );
  equal(
    decide({ escrow: escrow({ status: { isFunded: false, isClaimed: false, isRefunded: false, balance: 0n } }) })
      .reason,
    "not-funded",
    "an unfunded order has no action",
  );
  equal(
    decide({ escrow: escrow({ readyBy: T1, t1: READY_BY }) }).reason,
    "bad-deadlines",
    "deadlines in the wrong order are refused as unknown",
  );
}

console.log("=== 2) BUY: A VERIFIED ARRIVAL IS MARKED READY BEFORE THE MARGIN ===");
{
  const at = READY_BY - 1_000;
  const result = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: arrived(),
    deviceTimeSec: at,
  });
  equal(result.action, "markReady", "an arrived buy is marked ready");
  equal(result.untilSec, READY_BY - 60, "the mark deadline is the protective margin before readyBy");
  equal(result.reason, "arrival-verified", "the mark names the verified arrival");
  const closed = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 60 } }),
    arrival: arrived(),
    deviceTimeSec: READY_BY - 60,
  });
  equal(closed.action, "none", "the mark closes at the margin boundary");
  equal(closed.reason, "ready-window-closed", "the closed mark names its reason");
}

console.log("=== 3) BUY: SHORT OR LOCKED XMR OPENS THE EARLY REFUND ===");
{
  const at = READY_BY - 2_000;
  const result = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: short(),
    deviceTimeSec: at,
  });
  equal(result.action, "refund", "a short payment is refundable early");
  equal(result.reason, "arrival-short", "the short refund names the amount");
  equal(result.untilSec, READY_BY - 180, "the early refund deadline is the protective margin");
  const lockedResult = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: locked(),
    deviceTimeSec: at,
  });
  equal(lockedResult.action, "refund", "a locked payment is refundable early");
  equal(lockedResult.reason, "arrival-locked", "the locked refund names the lock");
}

console.log("=== 3b) BUY: A SPLIT PAYOUT WAITS, IT IS NOT AN EARLY REFUND ===");
{
  const at = READY_BY - 700;
  const split = {
    ...short(),
    state: "confirming",
    amountAtomic: "400",
    shortfallAtomic: "100",
    countedAtomic: "400",
    seenAtomic: "500",
    confirmations: 2,
    needConfirmations: 10,
    operators: ["a", "b"],
    outputs: [
      { index: 0, key: "33".repeat(32), amountAtomic: "400", amountVerified: true, derivation: "44".repeat(32) },
    ],
  };
  const waiting = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: split,
    deviceTimeSec: at,
  });
  equal(waiting.action, "later", "a split buy whose full amount is still confirming waits");
  equal(waiting.reason, "confirmations", "the split buy names the confirmations, not the missing money");
  const pool = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: { ...split, state: "pool", pool: true },
    deviceTimeSec: at,
  });
  equal(pool.action, "later", "a split buy with the rest in the pool waits");
  equal(pool.reason, "confirmations", "the pooled split buy names the confirmations");
}

console.log("=== 4) BUY: AN UNKNOWN OR ABSENT READ WAITS FOR THE REFUND WINDOW ===");
{
  const early = READY_BY - 2_000;
  const waiting = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: early } }),
    arrival: absent(),
    deviceTimeSec: early,
  });
  equal(waiting.action, "later", "absence far from readyBy waits");
  equal(waiting.untilSec, READY_BY - 780, "the wait names when the refund window opens");
  equal(waiting.reason, "refund-window-opens", "the wait names the opening");
  const near = READY_BY - 700;
  const offered = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: near } }),
    arrival: unknown(),
    deviceTimeSec: near,
  });
  equal(offered.action, "refund", "an unknown read in the warning window is offered as a refund");
  equal(offered.reason, "refund-window", "the offer names the unknown read");
  equal(offered.read, "unknown", "the offer keeps the read uncertainty visible");
  equal(offered.untilSec, READY_BY - 180, "the early refund names when it closes");
  const absentOffered = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: near } }),
    arrival: absent(),
    deviceTimeSec: near,
  });
  equal(absentOffered.action, "refund", "a complete absence in the warning window is offered as a refund");
  equal(absentOffered.untilSec, READY_BY - 180, "the absent refund names when it closes");
  const absentFlag = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: near } }),
    arrival: { ...absent(), state: "unknown" },
    deviceTimeSec: near,
  });
  equal(absentFlag.read, "unknown", "an unknown answer that also says absent stays unread");
}

console.log("=== 5) BUY: THE DEVICE CLOCK ONLY NARROWS THE EARLY WINDOW ===");
{
  const block = READY_BY - 300;
  const result = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: block } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 100,
  });
  equal(result.action, "none", "a device clock 200 s ahead closes the early refund");
  equal(result.reason, "refund-margin", "the closed window names the margin");
  const farAhead = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 2_000 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 100,
  });
  equal(farAhead.action, "none", "a device clock ahead closes the window even before the block reaches it");
  const behind = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 700 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 1_400,
  });
  equal(behind.action, "refund", "a device clock behind does not delay the opening");
}

console.log("=== 6) BUY: THE READY MARK CLOSES THE EARLY REFUND AND THE CLAIM WINDOW OPENS ===");
{
  const at = READY_BY - 900;
  const marked = decide({
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: at } }),
    arrival: short(),
    deviceTimeSec: at,
  });
  equal(marked.action, "none", "a ready-marked order has no early refund");
  equal(marked.reason, "ready-marked", "the refusal names the ready mark");
  const inWindow = READY_BY + 10;
  const claimWindow = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: inWindow } }),
    arrival: arrived(),
    deviceTimeSec: inWindow,
  });
  equal(claimWindow.action, "none", "after readyBy the buyer has no action");
  equal(claimWindow.reason, "claim-window", "the buy names the claim window");
}

console.log("=== 7) BUY: THE LATE REFUND OPENS ON THE READ BLOCK, NOT THE DEVICE ===");
{
  const before = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: T1 - 1 } }),
    arrival: unknown(),
    deviceTimeSec: T1,
  });
  equal(before.action, "none", "a device clock at t1 does not open a late refund");
  const at = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: T1 } }),
    arrival: unknown(),
    deviceTimeSec: T1 - 500,
  });
  equal(at.action, "refund", "a read block at t1 opens the late refund");
  equal(at.reason, "late-refund", "the late refund names the time");
  equal(at.untilSec, null, "the late refund has no closing time");
  const after = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: T1 + 1 } }),
    arrival: unknown(),
    deviceTimeSec: T1 + 1,
  });
  equal(after.action, "refund", "one second after t1 keeps the late refund open");
  equal(after.reason, "late-refund", "the late refund stays late after its boundary");
}

console.log("=== 8) SALE: SEND XMR UNTIL THE NODE'S DEADLINE ===");
{
  const at = READY_BY - 2_000;
  const send = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: unknown(),
    deviceTimeSec: at,
  });
  equal(send.action, "sendXmr", "a sale before its send deadline may send");
  equal(send.untilSec, READY_BY - 1_200, "the send deadline is readyBy less the node's lead");
  equal(send.reason, "send-window", "the send names its window");
  const edge = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 1_200 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 1_200,
  });
  equal(edge.action, "later", "the deadline second is not a send");
  equal(edge.reason, "claim-window-opens", "the seller waits for readyBy after the send deadline");
  const oneBefore = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 1_201 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 1_201,
  });
  equal(oneBefore.action, "sendXmr", "one second before the deadline is still open");
  const at1500 = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 1_500 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 1_500,
  });
  equal(at1500.action, "sendXmr", "1500 s left is open with a 1200 s lead");
  const at1500LongLead = decide({
    side: "sale",
    saleLeadSec: 1_800,
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 1_500 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 1_500,
  });
  equal(at1500LongLead.action, "later", "1500 s left is closed with an 1800 s lead");
  const alreadyThere = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 2_000 } }),
    arrival: arrived(),
    deviceTimeSec: READY_BY - 2_000,
  });
  equal(alreadyThere.action, "later", "an exact arrival already at the address is not sent twice");
  equal(alreadyThere.reason, "claim-window-opens", "the seller waits for readyBy after the exact arrival");
}

console.log("=== 9) SALE: READY MARK ALLOWS A CLAIM WITHOUT A MONERO READ ===");
{
  const at = READY_BY - 500;
  const result = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: at } }),
    arrival: unknown(),
    deviceTimeSec: at,
  });
  equal(result.action, "claim", "a ready-marked sale claims even when Monero is unknown");
  equal(result.untilSec, T1 - 60, "the claim deadline is the settlement margin");
  equal(result.reason, "claim-ready", "the claim names the ready mark");
  equal(result.action === "claim", true, "the claim is allowed before readyBy when marked");
}

console.log("=== 10) SALE: NO MARK AFTER readyBy NEEDS THE EXACT ARRIVAL ===");
{
  const at = READY_BY + 10;
  const seen = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: arrived(),
    deviceTimeSec: at,
  });
  equal(seen.action, "claim", "an exact arrival opens the unmarked claim");
  equal(seen.reason, "claim-proof", "the claim names the proof");
  const unknownRead = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: unknown(),
    deviceTimeSec: at,
  });
  equal(unknownRead.action, "unknown", "an unknown arrival cannot open the unmarked claim");
  equal(unknownRead.reason, "arrival-unknown", "the refusal names the unknown read");
  const shortRead = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: short(),
    deviceTimeSec: at,
  });
  equal(shortRead.action, "none", "a short arrival cannot claim");
  equal(shortRead.reason, "claim-not-proven", "the refusal names the missing proof");
  const splitConfirming = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: {
      ...short(),
      state: "confirming",
      amountAtomic: "400",
      shortfallAtomic: "100",
      countedAtomic: "400",
      seenAtomic: "500",
      confirmations: 2,
      needConfirmations: 10,
      operators: ["a", "b"],
      outputs: [
        { index: 0, key: "33".repeat(32), amountAtomic: "400", amountVerified: true, derivation: "44".repeat(32) },
      ],
    },
    deviceTimeSec: at,
  });
  equal(splitConfirming.action, "later", "a split sale whose full amount is still confirming waits");
  equal(splitConfirming.reason, "confirmations", "the split sale names the confirmations, not a missing proof");
  const partialConfirming = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: {
      ...short(),
      state: "confirming",
      amountAtomic: "300",
      shortfallAtomic: "200",
      countedAtomic: "0",
      seenAtomic: "300",
      confirmations: 2,
      needConfirmations: 10,
      operators: ["a", "b"],
      outputs: [
        { index: 0, key: "55".repeat(32), amountAtomic: "300", amountVerified: true, derivation: "66".repeat(32) },
      ],
    },
    deviceTimeSec: at,
  });
  equal(partialConfirming.action, "none", "a confirming part below the signed amount cannot claim");
  equal(partialConfirming.reason, "claim-not-proven", "the below-signed confirming part keeps the missing proof");
}

console.log("=== 11) SALE: THE CLAIM MARGIN AND t1 ARE BOTH CLOSED ===");
{
  const margin = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: T1 - 60 } }),
    deviceTimeSec: T1 - 60,
    arrival: arrived(),
  });
  equal(margin.action, "none", "the claim closes at the settlement margin");
  equal(margin.reason, "claim-margin", "the refusal names the margin");
  const end = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: T1 } }),
    deviceTimeSec: T1,
    arrival: arrived(),
  });
  equal(end.action, "none", "the claim closes at t1");
  equal(end.reason, "claim-window-closed", "the refusal names the closed window");
}

console.log("=== 12) A POOL-ONLY OR ONE-OPERATOR READ IS NEVER CALLED ARRIVED ===");
{
  const at = READY_BY - 700;
  for (const [name, arrival] of [
    ["pool", { ...unknown(), state: "pool", txid: "ff".repeat(32) }],
    ["one-node", oneNode()],
  ]) {
    const result = decide({
      escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
      arrival,
      deviceTimeSec: at,
    });
    check(result.action === "refund" && result.read === "unknown", `${name} is an unknown refund offer`, result);
    equal(result.untilSec, READY_BY - 180, `${name} names the second its refund closes`);
  }
  const confirming = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: pending(),
    deviceTimeSec: at,
  });
  equal(confirming.action, "later", "a full amount still accruing confirmations is not refunded");
  equal(confirming.reason, "confirmations", "the wait names the confirmations");
  equal(confirming.read, "unknown", "a confirming read is not yet complete");
  const oneOperatorConfirming = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: paid(pending(), { operators: ["one"] }),
    deviceTimeSec: at,
  });
  equal(oneOperatorConfirming.action, "refund", "one operator's confirming amount does not close the refund offer");
  equal(oneOperatorConfirming.reason, "refund-window", "the one-operator read stays an unknown refund");
  const oneOperatorNoOutputs = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: { ...pending(), operators: ["one"] },
    deviceTimeSec: at,
  });
  equal(oneOperatorNoOutputs.action, "refund", "a one-operator txid without outputs does not close the refund offer");
  const sale = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY + 10 } }),
    arrival: oneNode(),
    deviceTimeSec: READY_BY + 10,
  });
  equal(sale.action, "unknown", "a one-operator sale cannot claim");
}

console.log("=== 13) THE PAIRED UNKNOWN SALE: READY MARK VERSUS NO MARK ===");
{
  const at = READY_BY - 500;
  const marked = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: at } }),
    arrival: unknown(),
    deviceTimeSec: at,
  });
  const unmarked = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY + 10 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY + 10,
  });
  equal(marked.action, "claim", "the same unknown read claims when Ready is set");
  equal(unmarked.action, "unknown", "without Ready after readyBy the unknown read gives no claim");
  const deviceAtSendDeadline = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY - 1_300 } }),
    arrival: unknown(),
    deviceTimeSec: READY_BY - 1_200,
  });
  equal(
    deviceAtSendDeadline.action,
    "later",
    "a device clock at the send deadline closes the send even when the block is earlier",
  );
  const markedAtClaimMargin = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: READY_BY } }),
    arrival: unknown(),
    deviceTimeSec: T1 - 60,
  });
  equal(markedAtClaimMargin.action, "none", "a device clock at the claim margin closes a marked claim");
}

console.log("=== 14) THE TWO BUY STATES THAT MUST STAY APART ===");
{
  const at = READY_BY - 700;
  const seen = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: pending(),
    deviceTimeSec: at,
  });
  const one = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: oneNode(),
    deviceTimeSec: at,
  });
  equal(seen.action, "later", "both nodes seeing the full amount is not a refund");
  equal(one.action, "refund", "one node seeing the amount is an offered refund");
  const over = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: at } }),
    arrival: arrived({ state: "over", amountComparison: "over" }),
    deviceTimeSec: at,
  });
  equal(over.action, "markReady", "an overpayment on a buy is still a ready mark");
}

console.log("=== 15) THE BOUNDARIES ARE THE CONTRACT'S, NOT ROUNDED ===");
{
  const at = (offset) =>
    decide({
      escrow: escrow({ block: { ...escrow().block, timestamp: READY_BY + offset } }),
      arrival: unknown(),
      deviceTimeSec: READY_BY + offset,
    });
  equal(at(-781).action, "later", "781 s before readyBy is before the refund window");
  equal(at(-780).action, "refund", "780 s before readyBy opens the refund window");
  equal(at(-181).action, "refund", "181 s before readyBy is still inside the early window");
  equal(at(-180).action, "none", "180 s before readyBy closes the early window");
  equal(at(-1).action, "none", "the last second before readyBy has no early refund");
  equal(at(0).action, "none", "readyBy itself is the claim window");
  equal(at(1).action, "none", "one second after readyBy is the claim window");
}

console.log("=== 16) REOPENED SALE, EXACT PROOF, STALE BLOCK, LAZY LEAD ===");
{
  const beforeSend = READY_BY - 2_000;
  const sale = (arrival, extra = {}) =>
    decide({
      side: "sale",
      escrow: escrow({ block: { ...escrow().block, timestamp: beforeSend } }),
      arrival,
      deviceTimeSec: beforeSend,
      ...extra,
    });
  const shortPayment = sale(paid(short()));
  equal(shortPayment.action, "later", "a short payment at the address is not sent again");
  equal(shortPayment.reason, "claim-window-opens", "the short payment waits for readyBy");
  const poolPayment = sale(paid(unknown(), { state: "pool", txid: "ff".repeat(32), amountAtomic: "1000" }));
  equal(poolPayment.action, "later", "a pool payment at the address is not sent again");
  const unverifiedPayment = sale(
    paid(short(), {
      amountAtomic: "0",
      outputs: [{ index: 0, key: "11".repeat(32), amountAtomic: null, amountVerified: false }],
    }),
  );
  equal(unverifiedPayment.action, "later", "a payment with an unverified amount is still not sent again");
  const errorPayment = sale(null, { arrivalError: { code: "xmr-underpaid" } });
  equal(errorPayment.action, "later", "an underpaid refusal keeps the send window closed");
  const txidOnly = sale({ ...unknown(), txid: "ff".repeat(32), amountAtomic: "1000" });
  equal(txidOnly.action, "sendXmr", "a txid without an output is not a payment");

  const afterReadyBy = READY_BY + 10;
  const unmarked = (arrival) =>
    decide({
      side: "sale",
      escrow: escrow({ block: { ...escrow().block, timestamp: afterReadyBy } }),
      arrival,
      deviceTimeSec: afterReadyBy,
    });
  equal(
    unmarked(arrived({ amountComparison: undefined })).reason,
    "claim-not-proven",
    "an arrived verdict without its comparison cannot claim",
  );
  for (const overage of [null, "0"]) {
    const fabricated = unmarked(
      arrived({
        amountRule: "sale-105",
        amountComparison: "over",
        amountAtomic: "100000000000000",
        overageAtomic: overage,
      }),
    );
    equal(
      fabricated.reason,
      "claim-not-proven",
      "an overpayment verdict without a positive excess opens no claim (" + String(overage) + ")",
    );
  }
  equal(
    unmarked(arrived({ amountRule: "at-least" })).reason,
    "claim-not-proven",
    "an at-least verdict cannot claim an exact sale",
  );
  const extraExact = unmarked({ ...arrived(), seenAtomic: "1500" });
  equal(extraExact.reason, "claim-not-proven", "a visible extra transfer blocks an exact unmarked claim");
  const extraBand = unmarked({
    ...arrived({ amountRule: "sale-105", amountComparison: "exact", amountAtomic: "1000" }),
    seenAtomic: "1051",
  });
  equal(
    extraBand.reason,
    "claim-not-proven",
    "a visible extra transfer above the acceptance band blocks the sale claim",
  );

  const near = READY_BY - 700;
  // AN UNKNOWN READ HAS NULL DISPLAY FIGURES. The agreed transfers still carry verified amounts; the decision
  // must use those, not an impossible `amountComparison` that `verifyArrival` never emits with `state: "unknown"`.
  const unknownPayment = (amount, signed) => ({
    state: "unknown",
    txid: null,
    amountAtomic: null,
    amountRule: "exact",
    amountComparison: null,
    signedAtomic: signed,
    transfers: [
      {
        txid: "aa".repeat(32),
        amountAtomic: amount,
        agreed: true,
        operators: ["a", "b"],
        outputs: [{ index: 0, key: "11".repeat(32), amountAtomic: amount, amountVerified: true }],
      },
    ],
  });
  const twoOperators = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: near } }),
    arrival: unknownPayment("1000", "1000"),
    deviceTimeSec: near,
  });
  equal(twoOperators.action, "later", "two required operators seeing the full amount are not refunded");
  equal(twoOperators.reason, "confirmations", "the two-operator payment waits for confirmations");

  // DUST IN AN UNKNOWN READ IS NOT A FULL PAYMENT. The agreed total is below the signed amount, so the buyer keeps
  // the protective refund offer.
  const dust = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: near } }),
    arrival: unknownPayment("1000000", "300000000000"),
    deviceTimeSec: near,
  });
  equal(dust.action, "refund", "dust in an unknown read still offers the refund");

  const twoOfThree = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: near } }),
    arrival: {
      state: "unknown",
      txid: "aa".repeat(32),
      amountAtomic: "1000",
      amountRule: "exact",
      amountComparison: "exact",
      operators: ["a", "b"],
      outputs: [{ index: 0, key: "11".repeat(32) }],
    },
    deviceTimeSec: near,
    requiredOperators: 3,
  });
  equal(twoOfThree.action, "refund", "two operators cannot stand in for a three-operator quorum");
  equal(twoOfThree.reason, "refund-window", "the short quorum is an unknown arrival, not a payment");

  const staleDevice = BLOCK + 601;
  const staleBuy = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: BLOCK } }),
    arrival: unknown(),
    deviceTimeSec: staleDevice,
    maxBlockAgeSec: 600,
  });
  equal(staleBuy.action, "unknown", "an old block closes the buy windows");
  equal(staleBuy.reason, "escrow-stale", "the stale refusal names the age rule");
  const staleSale = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: BLOCK } }),
    arrival: unknown(),
    deviceTimeSec: staleDevice,
    maxBlockAgeSec: 600,
  });
  equal(staleSale.action, "unknown", "an old block closes a marked sale claim");
  equal(staleSale.reason, "escrow-stale", "the sale refusal names the age rule");
  const oldMarked = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: BLOCK } }),
    arrival: unknown(),
    deviceTimeSec: BLOCK + 4_000,
    maxBlockAgeSec: 600,
  });
  equal(oldMarked.action, "unknown", "a marked escrow 4,000 s old is not a claim");
  const oldSend = decide({
    side: "sale",
    escrow: escrow({ block: { ...escrow().block, timestamp: BLOCK } }),
    arrival: unknown(),
    deviceTimeSec: BLOCK + 1_000,
    maxBlockAgeSec: 600,
    saleLeadSec: 1_200,
  });
  equal(oldSend.action, "unknown", "an old read closes the sale send window");
  equal(oldSend.reason, "escrow-stale", "the old read names the age rule");
  const boundaryBuy = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: BLOCK } }),
    arrival: unknown(),
    deviceTimeSec: BLOCK + 600,
    maxBlockAgeSec: 600,
  });
  equal(boundaryBuy.reason === "escrow-stale", false, "exactly maxBlockAgeSec is still a usable buy block");
  const boundarySale = decide({
    side: "sale",
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: BLOCK } }),
    arrival: unknown(),
    deviceTimeSec: BLOCK + 600,
    maxBlockAgeSec: 600,
  });
  equal(boundarySale.reason === "escrow-stale", false, "exactly maxBlockAgeSec is still a usable sale block");
  const late = decide({
    escrow: escrow({ block: { ...escrow().block, timestamp: T1 } }),
    arrival: unknown(),
    deviceTimeSec: T1 + 3_600,
    maxBlockAgeSec: 600,
  });
  equal(late.action, "refund", "a refund opened at t1 is not age-limited");

  const markedAt = READY_BY - 500;
  const markedNoLead = decide({
    side: "sale",
    saleLeadSec: null,
    escrow: escrow({ ready: true, block: { ...escrow().block, timestamp: markedAt } }),
    arrival: unknown(),
    deviceTimeSec: markedAt,
  });
  equal(markedNoLead.action, "claim", "a marked claim does not need the sale lead");
  const expiredNoLead = decide({
    side: "sale",
    saleLeadSec: undefined,
    escrow: escrow({ block: { ...escrow().block, timestamp: T1 } }),
    arrival: unknown(),
    deviceTimeSec: T1,
  });
  equal(expiredNoLead.action, "none", "an expired sale does not need the sale lead");
  equal(expiredNoLead.reason, "claim-window-closed", "the expired sale names its window");
}

console.log("=== 17) THE CLOSING SECOND USES THE LATER OF BLOCK AND DEVICE TIME ===");
{
  const refundClosesAt = READY_BY - 180;
  const refundAt = (arrival, blockTime, deviceTime) =>
    decide({
      escrow: escrow({ block: { ...escrow().block, timestamp: blockTime } }),
      arrival,
      deviceTimeSec: deviceTime,
    });
  for (const [name, arrival, reason] of [
    ["short", short(), "arrival-short"],
    ["locked", locked(), "arrival-locked"],
  ]) {
    const lastSafe = refundAt(arrival, refundClosesAt - 1, refundClosesAt - 1);
    check(
      lastSafe.action === "refund" && lastSafe.reason === reason && lastSafe.untilSec === refundClosesAt,
      `${name}: the last safe second is an early refund`,
      lastSafe,
    );
    const closing = refundAt(arrival, refundClosesAt, refundClosesAt);
    check(
      closing.action === "none" && closing.reason === "refund-margin",
      `${name}: the closing second is not an early refund`,
      closing,
    );
    const deviceAhead = refundAt(arrival, refundClosesAt - 1, refundClosesAt);
    check(
      deviceAhead.action === "none" && deviceAhead.reason === "refund-margin",
      `${name}: a device clock at the closing second closes the early refund`,
      deviceAhead,
    );
    const blockAhead = refundAt(arrival, refundClosesAt, refundClosesAt - 1);
    check(
      blockAhead.action === "none" && blockAhead.reason === "refund-margin",
      `${name}: a block at the closing second closes the early refund`,
      blockAhead,
    );
  }

  const claimClosesAt = T1 - 60;
  const claimAt = (blockTime, deviceTime) =>
    decide({
      side: "sale",
      escrow: escrow({ block: { ...escrow().block, timestamp: blockTime } }),
      arrival: arrived(),
      deviceTimeSec: deviceTime,
    });
  const lastSafeClaim = claimAt(claimClosesAt - 1, claimClosesAt - 1);
  check(
    lastSafeClaim.action === "claim" &&
      lastSafeClaim.reason === "claim-proof" &&
      lastSafeClaim.untilSec === claimClosesAt,
    "unmarked sale: the last safe second is a claim",
    lastSafeClaim,
  );
  const closingClaim = claimAt(claimClosesAt, claimClosesAt);
  check(
    closingClaim.action === "none" && closingClaim.reason === "claim-margin",
    "unmarked sale: the closing second is not a claim",
    closingClaim,
  );
  const deviceAheadClaim = claimAt(claimClosesAt - 1, claimClosesAt);
  check(
    deviceAheadClaim.action === "none" && deviceAheadClaim.reason === "claim-margin",
    "unmarked sale: a device clock at the closing second closes the claim",
    deviceAheadClaim,
  );
  const blockAheadClaim = claimAt(claimClosesAt, claimClosesAt - 1);
  check(
    blockAheadClaim.action === "none" && blockAheadClaim.reason === "claim-margin",
    "unmarked sale: a block at the closing second closes the claim",
    blockAheadClaim,
  );
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("FAILED: " + problems.length + " problem(s)");
  process.exit(1);
}
console.log("action decision: checks passed");
