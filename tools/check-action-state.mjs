// AN ACTION MUST READ THE ORDER BEFORE IT REVEALS A HALF.
//
// A claimed or refunded order has nothing left to sign, and a claim without the ready mark reverts. The slot
// check answers a different question (are these the points and commitments we assembled?); this guard answers
// whether the action is still open.
import { pathToFileURL } from "node:url";
import { claimOrder, refundOrder, markReadyOrder } from "../src/swap-flow.mjs";
import { createActions, walletError } from "../src/actions.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { createNinsei } from "../src/index.mjs";
import * as engine from "../src/engine.mjs";
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";
import { keccak256, secp256k1 } from "../src/primitives.mjs";

const { encodeStatus, encodeRead, encodeClaim, encodeRefund, encodeMarkReady } = engine.escrow;
const slot = "0x" + "11".repeat(32);
const REFUND_WITHOUT_HALF = encodeRefund("0x" + "00".repeat(32));
// THE HALF AND ITS COMMITMENT ARE ONE PAIR. The escrow compares the low 160 bits of keccak256(x||y) of half*G,
// so the fixture computes the commitment with the same formula and lets the fake chain answer with it.
const commit = halfCommitmentHex(BigInt(slot), secp256k1, keccak256);
const word = (value) => BigInt(value).toString(16).padStart(64, "0");
const status = (funded, claimed, refunded) => "0x" + [funded, claimed, refunded, 0].map(word).join("");
const expect = {
  edPointLocker: slot,
  edPointClaimer: slot,
  edViewPointLocker: slot,
  commitHalfLocker: commit,
  commitHalfClaimer: commit,
};
// What every reader of a transaction will see: the half, left-padded to 32 bytes.
const paddedHalf = slot.replace(/^0x/, "");
const fake = ({
  state = status(1, 0, 0),
  ready = 1,
  now = 1300,
  readyBy = 2000,
  t1 = 3000,
  clock = true,
  revertAction = null,
  deviceNow = now,
  refundRevert = "0x0911bd1c",
  refundNoRevert = false,
  refundNested = false,
} = {}) => {
  const sent = [];
  const calls = [];
  const call = async ({ data, block }) => {
    calls.push({ data, block });
    if (data === REFUND_WITHOUT_HALF) {
      if (refundNoRevert) return slot;
      const error = new Error("execution reverted: BadHalf");
      error.data = refundNested ? { data: refundRevert } : refundRevert;
      throw error;
    }
    if (revertAction && data === revertAction) throw new Error("execution reverted: simulation");
    if (data === encodeStatus()) return state;
    if (data === encodeRead("ready")) return "0x" + word(ready);
    if (data === encodeRead("readyBy")) return "0x" + word(readyBy);
    if (data === encodeRead("commitHalfClaimer") || data === encodeRead("commitHalfLocker")) return commit;
    if (data === engine.escrow.encodeT1()) return "0x" + word(t1);
    if (data === engine.escrow.encodeTermsHash()) return slot;
    return slot;
  };
  return {
    sent,
    calls,
    call,
    deps: {
      call,
      send: async (tx) => {
        sent.push(tx);
        return "0x" + "ab".repeat(32);
      },
      blockTime: async () => (clock ? now : null),
      deviceTime: async () => deviceNow,
    },
  };
};
const why = async (work) => {
  try {
    await work();
    return null;
  } catch (error) {
    return error && error.params && error.params.why ? error.params.why : error && error.code;
  }
};

export const actionStateCheck = async () => {
  const problems = [];
  const closed = status(1, 0, 1);
  const unfunded = status(0, 0, 0);

  for (const [name, state, ready, expected] of [
    ["claim on a refunded order", closed, 1, "closed"],
    ["claim on an unfunded address", unfunded, 1, "closed"],
  ]) {
    const f = fake({ state, ready });
    const got = await why(() =>
      claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps: f.deps }),
    );
    if (got !== expected)
      problems.push(`${name} answered ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
    if (f.sent.length) problems.push(`${name} sent a transaction`);
  }

  // THE READY RULE IS TIME-DEPENDENT AND STAYS ON CHAIN. After `readyBy` the contract allows a claim without the
  // mark; before it, the same transaction reverts with NotReady. The SDK must not turn the time rule into a blanket
  // "not-ready" refusal.
  const claimFake = fake({ ready: 1 });
  const claimed = await claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps: claimFake.deps });
  if (claimFake.sent.length !== 1 || !claimed.hash) problems.push("an open claim after readyBy did not send");
  if (claimFake.sent[0] && claimFake.sent[0].gas !== undefined)
    problems.push("the claim still sends a fixed gas limit");
  const tooEarly = fake({ ready: 0, now: 1500, readyBy: 2000, t1: 3000 });
  const tooEarlyWhy = await why(() =>
    claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps: tooEarly.deps }),
  );
  if (tooEarlyWhy !== "not-ready" || tooEarly.sent.length)
    problems.push(`a claim before readyBy without the mark answered ${JSON.stringify(tooEarlyWhy)}`);
  const afterT1 = fake({ ready: 1, now: 3000, readyBy: 2000, t1: 3000 });
  const afterT1Why = await why(() =>
    claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps: afterT1.deps }),
  );
  if (afterT1Why !== "window-closed" || afterT1.sent.length)
    problems.push(`a claim at t1 answered ${JSON.stringify(afterT1Why)}`);
  // AN UNMARKED SALE CLAIM AFTER readyBy NEEDS THE EXACT PROOF. A marked claim needs none; this branch is the sale's
  // own rule, and the same actionDecision call owns it.
  const unmarkedProof = fake({ ready: 0, now: 2000, readyBy: 2000, t1: 3000 });
  const proofClaim = await claimOrder({
    escrow: "0x" + "aa".repeat(20),
    halfClaimer: slot,
    expect,
    arrival: { state: "arrived", amountRule: "exact", amountComparison: "exact" },
    deps: unmarkedProof.deps,
  });
  if (unmarkedProof.sent.length !== 1 || !proofClaim.hash) problems.push("an exact unmarked claim did not send");
  const unmarkedShort = fake({ ready: 0, now: 2000, readyBy: 2000, t1: 3000 });
  const shortClaimWhy = await why(() =>
    claimOrder({
      escrow: "0x" + "aa".repeat(20),
      halfClaimer: slot,
      expect,
      arrival: { state: "short", amountAtomic: "500" },
      deps: unmarkedShort.deps,
    }),
  );
  if (shortClaimWhy !== "claim-not-proven" || unmarkedShort.sent.length)
    problems.push(`a short unmarked claim answered ${JSON.stringify(shortClaimWhy)}`);

  const refundClosed = fake({ state: closed });
  const refundWhy = await why(() =>
    refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps: refundClosed.deps }),
  );
  if (refundWhy !== "closed" || refundClosed.sent.length)
    problems.push(`a refund on a closed order answered ${JSON.stringify(refundWhy)}`);

  const refundFake = fake({ ready: 0 });
  const refunded = await refundOrder({
    escrow: "0x" + "aa".repeat(20),
    halfLocker: slot,
    expect,
    deps: refundFake.deps,
  });
  if (refundFake.sent.length !== 1 || !refunded.hash)
    problems.push("an open refund did not send exactly one transaction");
  // THE SAME DECISION CLOSES THE DIRECT REFUND OUTSIDE ITS WARNING WINDOW. At 700 s before readyBy the early refund
  // is still waiting; only the decision's window may open it.
  const tooSoon = fake({ ready: 0, now: 1000, readyBy: 2000, t1: 3000 });
  const tooSoonWhy = await why(() =>
    refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps: tooSoon.deps }),
  );
  if (tooSoonWhy !== "too-early" || tooSoon.sent.length)
    problems.push(`a direct refund before its window answered ${JSON.stringify(tooSoonWhy)}`);
  const deadZone = fake({ ready: 0, now: 2500, readyBy: 2000, t1: 3000 });
  const deadWhy = await why(() =>
    refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps: deadZone.deps }),
  );
  if (deadWhy !== "too-early" || deadZone.sent.length)
    problems.push(`a refund between readyBy and t1 answered ${JSON.stringify(deadWhy)}`);

  const marked = fake({ ready: 1 });
  const markWhy = await why(() => markReadyOrder({ escrow: "0x" + "aa".repeat(20), expect, deps: marked.deps }));
  if (markWhy !== "already-ready" || marked.sent.length)
    problems.push(`a second ready mark answered ${JSON.stringify(markWhy)}`);
  const markFake = fake({ ready: 0 });
  const mark = await markReadyOrder({
    escrow: "0x" + "aa".repeat(20),
    expect,
    arrival: { state: "arrived", amountAtomic: "1000" },
    deps: markFake.deps,
  });
  if (markFake.sent.length !== 1 || !mark.hash)
    problems.push("an open ready mark did not send exactly one transaction");
  if (markFake.sent[0] && markFake.sent[0].gas !== undefined)
    problems.push("the ready mark still sends a fixed gas limit");
  // AN UNREAD ARRIVAL IS NOT A READY MARK. The signing path uses the same decision as the card; no arrival is
  // unknown, not a reason to grant settlement.
  const noArrival = fake({ ready: 0 });
  const noArrivalWhy = await why(() =>
    markReadyOrder({ escrow: "0x" + "aa".repeat(20), expect, deps: noArrival.deps }),
  );
  if (noArrivalWhy !== "arrival-unread" || noArrival.sent.length) {
    problems.push(`an unread arrival marked ready (${JSON.stringify(noArrivalWhy)}) and sent ${noArrival.sent.length}`);
  }
  const arrived = fake({ ready: 0 });
  const markedWithArrival = await markReadyOrder({
    escrow: "0x" + "aa".repeat(20),
    expect,
    arrival: { state: "arrived", amountAtomic: "1000" },
    deps: arrived.deps,
  });
  if (arrived.sent.length !== 1 || !markedWithArrival.hash)
    problems.push("an arrived watch verdict did not allow the ready mark");
  const shortArrival = fake({ ready: 0 });
  const shortWhy = await why(() =>
    markReadyOrder({
      escrow: "0x" + "aa".repeat(20),
      expect,
      arrival: { state: "short", amountAtomic: "500" },
      deps: shortArrival.deps,
    }),
  );
  if (shortWhy !== "arrival-short" || shortArrival.sent.length)
    problems.push(`a short watch verdict answered ${JSON.stringify(shortWhy)} and sent ${shortArrival.sent.length}`);
  const fastDevice = fake({ ready: 0, now: 1000, readyBy: 1500, t1: 3000, deviceNow: 1450 });
  const fastWhy = await why(() =>
    markReadyOrder({
      escrow: "0x" + "aa".repeat(20),
      expect,
      arrival: { state: "arrived", amountAtomic: "1000" },
      deps: fastDevice.deps,
    }),
  );
  if (fastWhy !== "ready-window-closed" || fastDevice.sent.length)
    problems.push(`a fast device clock answered ${JSON.stringify(fastWhy)} and sent ${fastDevice.sent.length}`);
  const lateMark = fake({ ready: 0, now: 2000, readyBy: 2000, t1: 3000 });
  const lateWhy = await why(() =>
    markReadyOrder({
      escrow: "0x" + "aa".repeat(20),
      expect,
      arrival: { state: "arrived", amountAtomic: "1000" },
      deps: lateMark.deps,
    }),
  );
  if (lateWhy !== "ready-window-closed" || lateMark.sent.length)
    problems.push(`a mark at readyBy answered ${JSON.stringify(lateWhy)}`);

  // A CLOCK THAT CANNOT BE READ CANNOT PROVE A WINDOW; THE HALF MUST STAY UNREVEALED.
  for (const [name, work, ready] of [
    ["claim", (deps) => claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps }), 1],
    ["refund", (deps) => refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps }), 0],
    ["mark-ready", (deps) => markReadyOrder({ escrow: "0x" + "aa".repeat(20), expect, deps }), 0],
  ]) {
    const f = fake({ ready, clock: false });
    const got = await why(() => work(f.deps));
    if (got !== "clock-unreadable" || f.sent.length)
      problems.push(`${name} with no clock answered ${JSON.stringify(got)} and sent ${f.sent.length}`);
  }

  {
    const inMargin = fake({ ready: 1, now: 2950, readyBy: 2000, t1: 3000 });
    const got = await why(() =>
      claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps: inMargin.deps }),
    );
    if (got !== "window-closed" || inMargin.sent.length)
      problems.push(`a claim inside the t1 margin answered ${JSON.stringify(got)} and sent ${inMargin.sent.length}`);
  }

  // A SEND LANDS IN A LATER BLOCK: THE LAST MINUTE BEFORE EACH DEADLINE IS NOT A SAFE WINDOW.
  for (const [name, work, ready, expected] of [
    [
      "claim",
      (deps) => claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps }),
      0,
      "not-ready",
    ],
    [
      "refund",
      (deps) => refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps }),
      0,
      "too-early",
    ],
    [
      "mark-ready",
      (deps) =>
        markReadyOrder({
          escrow: "0x" + "aa".repeat(20),
          expect,
          arrival: { state: "arrived", amountAtomic: "1000" },
          deps,
        }),
      0,
      "ready-window-closed",
    ],
  ]) {
    const f = fake({ ready, now: 1950, readyBy: 2000, t1: 3000 });
    const got = await why(() => work(f.deps));
    if (got !== expected || f.sent.length)
      problems.push(`${name} inside the margin answered ${JSON.stringify(got)} and sent ${f.sent.length}`);
  }

  // A DRY RUN MUST NOT CARRY THE HALF. An `eth_call` of claim or refund goes to a public endpoint by
  // default, so the half would reach the RPC operator while the escrow is still open and the ETH has not moved.
  // The transaction itself still carries it: that is where the reveal happens.
  for (const [name, work, ready] of [
    ["claim", (deps) => claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: slot, expect, deps }), 1],
    ["refund", (deps) => refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps }), 0],
  ]) {
    const f = fake({ ready });
    const done = await work(f.deps);
    if (!done || !done.hash) problems.push(`${name} with a matching half did not send`);
    const leaked = f.calls.filter((entry) => String(entry.data).includes(paddedHalf));
    if (leaked.length) problems.push(`${name}: ${leaked.length} read call(s) carried the half`);
    const sent = f.sent.length === 1 ? String(f.sent[0].data) : "";
    if (!sent.includes(paddedHalf)) problems.push(`${name} did not carry the half in its transaction`);
    if (f.calls.some((entry) => entry.data === encodeClaim(slot) || entry.data === encodeRefund(slot))) {
      problems.push(`${name} still simulated the action with the half`);
    }
  }

  // THE REFUND'S DRY RUN CARRIES NO HALF AND ACCEPTS ONLY BadHalf. `refund(0)` reaches the contract's own
  // state and clock checks without revealing the real half; every other answer refuses before the wallet.
  {
    const f = fake({ ready: 0 });
    const done = await refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps: f.deps });
    if (!done || !done.hash) problems.push("a refund with a BadHalf dry run did not send");
    if (f.sent[0] && f.sent[0].gas !== undefined) problems.push("the refund still sends a fixed gas limit");
    if (!f.calls.some((entry) => entry.data === REFUND_WITHOUT_HALF))
      problems.push("the refund did not dry-run refund(0)");
  }
  {
    // Providers may wrap the revert body one level deeper. `BadHalf` is still the only accepted answer.
    const f = fake({ ready: 0, refundNested: true });
    const done = await refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps: f.deps });
    if (!done || !done.hash || f.sent.length !== 1) problems.push("a nested BadHalf dry run did not send once");
    if (!f.calls.some((entry) => entry.data === REFUND_WITHOUT_HALF))
      problems.push("the nested dry run did not call refund(0)");
  }
  for (const [name, options] of [
    ["another revert", { refundRevert: "0x085de625" }],
    ["no revert", { refundNoRevert: true }],
  ]) {
    const f = fake({ ready: 0, ...options });
    const got = await why(() =>
      refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps: f.deps }),
    );
    if (got !== "simulation" || f.sent.length)
      problems.push(`a refund dry run with ${name} answered ${JSON.stringify(got)} and sent ${f.sent.length}`);
  }
  {
    // A TRANSPORT FAILURE IS NOT A REVERT: it must reach the caller unchanged and must not sign.
    const f = fake({ ready: 0 });
    const read = f.deps.call;
    const transport = new Error("socket hang up");
    f.deps.call = async (call) => {
      if (call.data === REFUND_WITHOUT_HALF) throw transport;
      return read(call);
    };
    let caught = null;
    try {
      await refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect, deps: f.deps });
    } catch (error) {
      caught = error;
    }
    if (caught !== transport || f.sent.length)
      problems.push("a refund dry-run transport error was not kept or sent a transaction");
  }

  // THE ESCROW'S OWN COMPARISON, RUN LOCALLY: a foreign half and a value that is not a half both stop before the
  // wallet is asked, and an unread commitment is a refusal, not a pass.
  for (const [name, work, ready] of [
    ["claim", (deps, half) => claimOrder({ escrow: "0x" + "aa".repeat(20), halfClaimer: half, expect, deps }), 1],
    ["refund", (deps, half) => refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: half, expect, deps }), 0],
  ]) {
    const foreign = fake({ ready });
    const got = await why(() => work(foreign.deps, "0x" + "22".repeat(32)));
    if (got !== "half-mismatch" || foreign.sent.length)
      problems.push(`${name} with a foreign half answered ${JSON.stringify(got)} and sent ${foreign.sent.length}`);
    const malformed = fake({ ready });
    const bad = await why(() => work(malformed.deps, "not-a-half"));
    if (bad !== "bad-input" || malformed.sent.length)
      problems.push(`${name} with a malformed half answered ${JSON.stringify(bad)} and sent ${malformed.sent.length}`);
  }
  // WITHOUT EXPECTATIONS THERE IS NO SLOT CHECK, SO THE HALF READ IS THE ONLY GUARD LEFT: an unread commitment is
  // a refusal, never a pass. With expectations the slot check answers first, and that answer is `slots-mismatch`.
  {
    const unreadable = fake({ ready: 0, revertAction: encodeRead("commitHalfLocker") });
    const unread = await why(() =>
      refundOrder({ escrow: "0x" + "aa".repeat(20), halfLocker: slot, deps: unreadable.deps }),
    );
    if (unread !== "slots-unreadable" || unreadable.sent.length)
      problems.push(
        `a refund without expectations and an unread commitment answered ${JSON.stringify(unread)} and sent ${unreadable.sent.length}`,
      );
  }

  // A SIMULATION REVERT MUST NOT BECOME A SENT TRANSACTION. The mark carries no half, so its dry run stays: the
  // guards above are a subset of the contract's rules, and the eth_call answers with the contract itself.
  {
    const f = fake({ ready: 0, revertAction: encodeMarkReady() });
    const got = await why(() =>
      markReadyOrder({
        escrow: "0x" + "aa".repeat(20),
        expect,
        arrival: { state: "arrived", amountAtomic: "1000" },
        deps: f.deps,
      }),
    );
    if (got !== "simulation" || f.sent.length)
      problems.push(`mark-ready simulation revert answered ${JSON.stringify(got)} and sent ${f.sent.length}`);
  }

  // AN OUT-OF-GAS WALLET ERROR KEEPS ITS REASON. The wallet sizes the transaction; a limit that is too small
  // must not be reported as a transport failure.
  {
    const error = Object.assign(new Error("out of gas"), { code: "CALL_EXCEPTION" });
    const named = walletError(error, "claim");
    if (named.code !== "unknown" || !named.params || named.params.why !== "out-of-gas") {
      problems.push("an out-of-gas wallet error did not keep its reason: " + JSON.stringify(named && named.params));
    }
  }

  // A WALLET THAT CANNOT SIZE THE CALL WITHOUT A REASON NAMES NEITHER GAS NOR REVERT. Provider libraries name
  // this UNPREDICTABLE_GAS_LIMIT with a "cannot estimate gas" message; it is not a contract refusal and not a gas fact.
  {
    const error = Object.assign(
      new Error("cannot estimate gas; transaction may fail or may require manual gas limit"),
      {
        code: "UNPREDICTABLE_GAS_LIMIT",
      },
    );
    const named = walletError(error, "lock");
    if (
      named.code !== "unknown" ||
      !named.params ||
      named.params.why !== "unclassified" ||
      named.params.preSend !== true
    ) {
      problems.push(
        "an unreadable wallet estimate did not stay unclassified: " + JSON.stringify(named && named.params),
      );
    }
  }

  // A FAILED ESTIMATE THAT CARRIES THE CONTRACT'S REVERT IS A CONTRACT REFUSAL, NOT OUT OF GAS. This is the
  // shape ethers/MetaMask return for a call the contract rejected. It must not tell the person to add ETH.
  {
    const error = Object.assign(
      new Error(
        "cannot estimate gas; transaction may fail or may require manual gas limit: execution reverted: BadHalf",
      ),
      {
        code: "UNPREDICTABLE_GAS_LIMIT",
      },
    );
    const named = walletError(error, "claim");
    if (named.code !== "contract-reverted" || !named.params || named.params.why !== "revert") {
      problems.push(
        "a failed estimate with a revert reason was not a contract revert: " +
          JSON.stringify(named && { code: named.code, params: named.params }),
      );
    }
  }

  // A STATUS-0 RECEIPT IN AN ACTION ERROR KEEPS THE CONTRACT-REVERT NAME.
  {
    const receipt = { status: 0 };
    const named = walletError(Object.assign(new Error("transaction failed"), { receipt }), "lock");
    if (named.code !== "contract-reverted" || !named.params || named.params.why !== "revert") {
      problems.push(
        "a status-0 receipt without gas numbers did not stay a contract revert: " +
          JSON.stringify(named && named.params),
      );
    }
  }

  // A WRAPPED PROVIDER ERROR IS STILL A GAS REFUSAL. WalletConnect and MetaMask nest the node's message under
  // error.data.originalError; reading only the outer "Internal JSON-RPC error" would leave the purchase pending.
  {
    const wrapped = Object.assign(new Error("Internal JSON-RPC error."), {
      code: -32603,
      data: { originalError: { code: -32000, message: "gas required exceeds allowance (0)" } },
    });
    const named = walletError(wrapped, "lock");
    if (named.code !== "unknown" || !named.params || named.params.why !== "out-of-gas") {
      problems.push("a wrapped gas error did not keep its reason: " + JSON.stringify(named && named.params));
    }
  }

  // THE OUTER DECISION AND THE SIGNING PATH MUST USE THE SAME LEAD. `refundIfXmrMissing` decides with the record's
  // window and then calls the real actions.refund; a second decision with the default 780 s used to turn that valid
  // offer into a rejected promise. This runs the actual refund path end to end against the fake chain.
  {
    const now = 1300;
    const chain = fake({ ready: 0, now, readyBy: now + 1_000, t1: now + 2_000 });
    const actionApi = createActions({ call: chain.call, blockTime: async () => now, deviceTime: async () => now });
    const sent = [];
    const wallet = {
      address: async () => "0x" + "11".repeat(20),
      chainId: async () => 421613,
      send: async () => {
        sent.push("refund");
        return "0x" + "cd".repeat(32);
      },
      receipt: async () => ({ status: 1 }),
    };
    const result = await createSwaps({}).refundIfXmrMissing(
      {
        escrow: "0x" + "aa".repeat(20),
        halfLocker: slot,
        address: "59DnddZzVBCevVg9YB3zCs24DSRH4ByS2FMBafPpYxSEB6FMegQNEbtNzbLjrrEUPNAg9NhK5uMiiAZpAvENBS4D4mEPcRq",
        viewSecret: "0x" + "22".repeat(32),
        spendPub: "0x" + "33".repeat(32),
        expect: { ...expect, chainId: 421613 },
        expectedAtomic: "1",
        fromHeight: 1,
        readyBySec: now + 1_000,
        nowSec: now,
        leadSec: 2_000,
        wallet,
      },
      {
        verify: async () => ({ absent: true, seen: false }),
        refund: (request, chosen) => actionApi.refund(request, chosen),
        orderRead: async () => ({
          status: { isFunded: true, isClaimed: false, isRefunded: false },
          ready: false,
          readyBy: now + 1_000,
          t1: now + 2_000,
          block: { timestamp: now },
        }),
        now: () => now,
      },
    );
    if (!result.refunded || sent.length !== 1) {
      problems.push(`the composition of refundIfXmrMissing and actions.refund did not send: ${JSON.stringify(result)}`);
    }
  }

  // ONE BLOCK FOR THE WHOLE SIGNING DECISION. The actions facade now brings a block seam; status, ready, both
  // deadlines, the slots and the half commitment must all be read at that one height.
  {
    const now = 1300;
    const chain = fake({ ready: 1, now, readyBy: now + 1_000, t1: now + 2_000 });
    const actionApi = createActions({
      call: chain.call,
      blockTime: async () => now,
      deviceTime: async () => now,
      block: async () => ({ number: 123, timestamp: now, hash: "0x" + "22".repeat(32) }),
    });
    const wallet = {
      address: async () => "0x" + "11".repeat(20),
      chainId: async () => 421613,
      send: async () => "0x" + "cd".repeat(32),
      receipt: async () => ({ status: 1 }),
    };
    await actionApi.claim(
      {
        escrow: "0x" + "aa".repeat(20),
        halfClaimer: slot,
        expect: { ...expect, chainId: 421613, claimer: "0x" + "11".repeat(20) },
      },
      wallet,
    );
    const blocks = chain.calls.filter((entry) => entry.block !== undefined);
    if (!blocks.length || !blocks.every((entry) => entry.block === "0x7b")) {
      problems.push(`the wallet provider reads used more than one block: ${JSON.stringify(blocks)}`);
    }
  }

  // THE FACADE MUST NOT MIX THE CALLER'S READER WITH THE WALLET'S CLOCK. A wallet provider several blocks ahead
  // used to supply the block for an escrow read that went through the caller's evmCall, so the action could read a
  // height the caller's node did not have. The facade now passes evmBlock to the same action object.
  {
    const now = Math.floor(Date.now() / 1000);
    const chain = fake({ ready: 0, now, readyBy: now + 500, t1: now + 2_000 });
    let walletBlockReads = 0;
    const wallet = {
      driver: () => ({
        request: async ({ method }) => {
          if (method === "eth_getBlockByNumber") {
            walletBlockReads += 1;
            throw new Error("wallet provider must not choose the action block");
          }
          throw new Error("unexpected provider call " + method);
        },
      }),
      address: async () => "0x" + "11".repeat(20),
      chainId: async () => 421613,
      send: async () => "0x" + "cd".repeat(32),
      receipt: async () => ({ status: 1 }),
    };
    const sdk = createNinsei({
      settlement: { chain: "arbitrum-sepolia" },
      xmrNetwork: "stagenet",
      evmCall: chain.call,
      evmBlock: async () => ({ number: 123, timestamp: now, hash: "0x" + "55".repeat(32) }),
    });
    await sdk.actions.refund(
      { escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect: { ...expect, chainId: 421613 } },
      wallet,
    );
    const reads = chain.calls.filter((entry) => entry.block !== undefined);
    if (walletBlockReads || !reads.length || !reads.every((entry) => entry.block === "0x7b")) {
      problems.push(
        `the facade mixed the wallet block with the caller reader: ${JSON.stringify({ walletBlockReads, reads })}`,
      );
    }
  }

  // A CALLER READER WITHOUT A BLOCK SEAM MUST NOT BORROW THE WALLET'S BLOCK. The action keeps the caller's reads
  // at `latest` and the explicit clock; the wallet provider is never asked for a height.
  {
    const now = 1300;
    const chain = fake({ ready: 0, now, readyBy: now + 500, t1: now + 2_000 });
    let walletBlockReads = 0;
    const wallet = {
      driver: () => ({
        request: async ({ method }) => {
          if (method === "eth_getBlockByNumber") {
            walletBlockReads += 1;
            throw new Error("wallet block must not be used");
          }
          throw new Error("unexpected provider call " + method);
        },
      }),
      address: async () => "0x" + "11".repeat(20),
      chainId: async () => 421613,
      send: async () => "0x" + "cd".repeat(32),
      receipt: async () => ({ status: 1 }),
    };
    const actionApi = createActions({ call: chain.call, blockTime: async () => now, deviceTime: async () => now });
    await actionApi.refund(
      { escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect: { ...expect, chainId: 421613 } },
      wallet,
    );
    if (walletBlockReads) problems.push("a caller reader without a block seam asked the wallet for a block");
  }

  // THE FACADE'S OWN PROVIDER MUST USE THE CUT'S BLOCK. The explicit-call test above proves the cut; this one drives
  // the wallet provider path that production uses.
  {
    const now = 1300;
    const chain = fake({ ready: 0, now, readyBy: now + 500, t1: now + 2_000 });
    const blocks = [];
    const provider = {
      request: async ({ method, params }) => {
        if (method === "eth_getBlockByNumber") {
          return { number: "0x7b", timestamp: "0x" + now.toString(16), hash: "0x" + "33".repeat(32) };
        }
        if (method === "eth_call") {
          blocks.push({ block: params[1], data: params[0].data });
          return await chain.call({ data: params[0].data, block: params[1] });
        }
        throw new Error("unexpected provider call " + method);
      },
    };
    const wallet = {
      driver: () => provider,
      address: async () => "0x" + "11".repeat(20),
      chainId: async () => 421613,
      send: async () => "0x" + "cd".repeat(32),
      receipt: async () => ({ status: 1 }),
    };
    const actionApi = createActions({ blockTime: async () => now, deviceTime: async () => now });
    await actionApi.refund(
      { escrow: "0x" + "aa".repeat(20), halfLocker: slot, expect: { ...expect, chainId: 421613 } },
      wallet,
    );
    const decisionBlocks = blocks.filter((entry) => entry.block !== "latest");
    const simulation = blocks.filter((entry) => entry.block === "latest");
    if (
      !decisionBlocks.length ||
      !decisionBlocks.every((entry) => entry.block === "0x7b") ||
      simulation.length !== 1 ||
      simulation[0].data !== REFUND_WITHOUT_HALF
    ) {
      problems.push(`the wallet provider reads used more than one block: ${JSON.stringify(blocks)}`);
    }
  }

  // THE CALLER'S MARGIN REACHES THE SIGNER. At 250 s before readyBy, the default 180 s margin opens the early
  // refund; a caller that asked for 300 s must get the refusal, not the default.
  {
    const now = 1300;
    const readyBy = now + 250;
    const chain = fake({ ready: 0, now, readyBy, t1: now + 2_000 });
    const actionApi = createActions({
      call: chain.call,
      blockTime: async () => now,
      deviceTime: async () => now,
      block: async () => ({ number: 123, timestamp: now, hash: "0x" + "44".repeat(32) }),
    });
    const wallet = {
      address: async () => "0x" + "11".repeat(20),
      chainId: async () => 421613,
      send: async () => "0x" + "cd".repeat(32),
      receipt: async () => ({ status: 1 }),
    };
    try {
      await actionApi.refund(
        {
          escrow: "0x" + "aa".repeat(20),
          halfLocker: slot,
          expect: { ...expect, chainId: 421613 },
          arrival: { state: "unknown" },
          refundMarginSec: 300,
        },
        wallet,
      );
      problems.push("a 300 s caller margin did not reach the refund signer");
    } catch (error) {
      if (!(error.params && error.params.why === "too-early")) {
        problems.push(`a 300 s caller margin answered ${JSON.stringify(error.params || error.code)}`);
      }
    }
  }

  // AT T-600 A PAYMENT WITH 1 OF 10 CONFIRMATIONS IS NAMED BY THE DECISION AND THE SIGNED REFUND IS NOT REFUSED.
  {
    const now = 1300;
    const chain = fake({ ready: 0, now, readyBy: now + 600, t1: now + 1_200 });
    const actionApi = createActions({
      call: chain.call,
      blockTime: async () => now,
      deviceTime: async () => now,
      block: async () => ({ number: 123, timestamp: now, hash: "0x" + "66".repeat(32) }),
    });
    const sent = [];
    const wallet = {
      address: async () => "0x" + "11".repeat(20),
      chainId: async () => 421613,
      send: async () => {
        sent.push("refund");
        return "0x" + "cd".repeat(32);
      },
      receipt: async () => ({ status: 1 }),
    };
    const arrival = {
      seen: false,
      state: "confirming",
      txid: "dd".repeat(32),
      amountAtomic: "1000",
      amountRule: "exact",
      amountComparison: "exact",
      confirmations: 1,
      needConfirmations: 10,
      operators: ["a", "b"],
      outputs: [
        {
          index: 0,
          key: "11".repeat(32),
          amountAtomic: "1000",
          amountVerified: true,
          derivation: "22".repeat(32),
        },
      ],
    };
    let failure = null;
    try {
      await actionApi.refund(
        {
          escrow: "0x" + "aa".repeat(20),
          halfLocker: slot,
          expect: { ...expect, chainId: 421613 },
          arrival,
        },
        wallet,
      );
    } catch (error) {
      failure = error;
    }
    if (failure) {
      problems.push(`T-600 with 1 of 10 refused the refund signer: ${JSON.stringify(failure.params || failure.code)}`);
    }
    if (sent.length !== 1) {
      problems.push(`T-600 with 1 of 10 sent ${sent.length} refund transactions`);
    }
  }

  return {
    note: "claim, refund and mark-ready check the order and the chain clock before signing",
    problems,
    notes: problems.length ? [] : ["closed, ready and deadline states are read before the half is signed"],
  };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error(
    "Run this check through node tools/check.mjs --only=" +
      (import.meta.url.includes("action-state") ? "action-state" : "relay-claim") +
      "; standalone execution is a no-op.",
  );
  process.exit(2);
}
