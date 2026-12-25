// A REFUND NEEDS A POSITIVE "NOT THERE", NOT A WAITING ANSWER.
//
// `refundIfXmrMissing` used to treat every non-arrived verdict as an empty address. A payout with too few
// confirmations (`pending` with a txid) and a payout seen by one operator (`one-node`) are the opposite: the money
// is there. Refunding on either reverses a swap the maker has already paid.
//
// The helper now signs only when `verifyArrival` returns `absent: true` - the marker set only after a node completed
// the walk and found no matching transaction. Every other waiting answer is returned as `arrival-pending`, and a
// failure to check still throws before a signature.
import { SdkError } from "../src/errors.mjs";
import { createSwaps, recordInputOf } from "../src/swaps.mjs";
import { verifyArrival as verifyArrivalPublic, verifyArrivalLegacy as verifyArrival } from "../src/xmr-arrival.mjs";
import { encodeRead, encodeStatus, encodeT1 } from "../engine/evm/escrow.js";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { addressFromKeys } from "../engine/monero/address.js";

const now = 1_800_000_000;
const VIEW = 11n;
const SPEND = 13n;
const spendPub = ed25519.Point.BASE.multiply(SPEND).toHex();
const address = addressFromKeys(
  { network: "stagenet", kind: "primary", spendPub, viewPub: ed25519.Point.BASE.multiply(VIEW).toHex() },
  { keccak256 },
);
const slot = "0x" + "11".repeat(32);
const base = {
  escrow: "0x" + "aa".repeat(20),
  halfLocker: slot,
  address,
  viewSecret: VIEW,
  spendPub,
  expect: {
    edPointLocker: slot,
    edPointClaimer: slot,
    edViewPointLocker: slot,
    commitHalfLocker: slot,
    commitHalfClaimer: slot,
  },
  expectedAtomic: "1000000000000",
  fromHeight: 100,
  readyBySec: now + 50,
  nowSec: now,
  leadSec: 100,
};

async function run(verdict, { request = {}, throws = false, error = null, orderRead = null, refundError = null } = {}) {
  let refunds = 0;
  let checks = 0;
  let args = null;
  try {
    const result = await createSwaps({}).refundIfXmrMissing(
      { ...base, ...request },
      {
        verify: async (next) => {
          checks += 1;
          args = next;
          if (error) throw error;
          if (throws) throw new SdkError("xmr-no-nodes", { tried: ["node"] });
          return verdict;
        },
        refund: async () => {
          refunds += 1;
          if (refundError) throw refundError;
          return { hash: "0x" + "bb".repeat(32) };
        },
        now: () => now,
        ...(orderRead ? { orderRead } : {}),
      },
    );
    return { result, refunds, checks, args };
  } catch (runError) {
    return { error: runError, refunds, checks, args };
  }
}

export const refundIfMissingCheck = async () => {
  const problems = [];
  const check = (condition, message) => {
    if (!condition) problems.push(message);
  };

  // ONLY THE ABSENCE MARKER SIGNS, AND ONLY WITH THE ESCROW CUT THAT OWNS THE CLOSING WINDOW. The walk found no
  // transaction at all; the helper still must not call the wallet without the decision's cut.
  {
    const got = await run({ seen: false, state: "pending", absent: true, txid: null });
    check(
      got.result && got.result.refunded === false && got.result.state === "escrow-unknown",
      "an absent verdict without an escrow cut did not stop at unknown",
    );
    check(got.refunds === 0, "an absent verdict without an escrow cut called the refund");
  }

  // THE DECISION OWNS THE CLOSING WINDOW AND THE STALE CUT. The wallet is not called when the helper refuses.
  {
    const absent = { seen: false, state: "pending", absent: true, txid: null };
    const cut = (readyBy, blockTime = now) => ({
      status: { isFunded: true, isClaimed: false, isRefunded: false, balance: 1n },
      ready: false,
      readyBy,
      t1: readyBy + 1_000,
      block: { timestamp: blockTime },
    });
    const refunded = await run(absent, {
      request: { readyBySec: now + 250, leadSec: 300 },
      orderRead: async () => cut(now + 250),
    });
    check(
      refunded.result && refunded.result.refunded === true && refunded.refunds === 1,
      "an absent read inside the decision window did not refund",
    );
    const margin = await run(absent, {
      request: { readyBySec: now + 100, leadSec: 300 },
      orderRead: async () => cut(now + 100),
    });
    check(
      margin.result &&
        margin.result.refunded === false &&
        margin.refunds === 0 &&
        margin.result.state === "refund-margin",
      "the 180 s margin still called the wallet",
    );
    const unknownAbsent = await run(
      { ...absent, state: "unknown" },
      { request: { readyBySec: now + 250, leadSec: 300 }, orderRead: async () => cut(now + 250) },
    );
    check(
      unknownAbsent.result &&
        unknownAbsent.result.refunded === false &&
        unknownAbsent.refunds === 0 &&
        unknownAbsent.result.state === "arrival-pending",
      "unknown plus absent called the wallet",
    );
    const stale = await run(absent, {
      request: { readyBySec: now + 250, leadSec: 300 },
      orderRead: async () => cut(now + 250, now - 601),
    });
    check(
      stale.result && stale.result.refunded === false && stale.refunds === 0 && stale.result.state === "escrow-unknown",
      "a stale escrow cut called the wallet",
    );
    // THE OUTER DECISION IS RE-EVALUATED BY THE SIGNING PATH. If the second cut moved past the window, the helper
    // returns a state rather than rejecting; a real wallet/simulation error is not hidden by that catch.
    const moved = await run(absent, {
      request: { readyBySec: now + 250, leadSec: 300 },
      orderRead: async () => cut(now + 250),
      refundError: new SdkError("contract-reverted", { step: "refund", why: "too-early" }),
    });
    check(
      moved.result &&
        moved.result.refunded === false &&
        moved.result.state === "no-action" &&
        moved.result.reason === "too-early",
      "a moved inner refund window rejected the helper",
    );
  }

  // A PAYOUT WITH TOO FEW CONFIRMATIONS IS SEEN, NOT ABSENT. This is the regression that reversed paid swaps.
  for (const [name, verdict] of [
    ["pending with a txid", { seen: false, state: "pending", txid: "ab".repeat(32), height: 100 }],
    ["pending with a height", { seen: false, state: "pending", height: 100 }],
    ["one-node", { seen: false, state: "one-node", txid: "ab".repeat(32), height: 100 }],
    ["arrived", { seen: true, state: "arrived", txid: "ab".repeat(32), height: 100 }],
    ["no marker", { seen: false, state: "pending" }],
  ]) {
    const got = await run(verdict);
    check(!got.error && got.result && got.result.refunded === false, `${name} refunded`);
    check(got.refunds === 0, `${name} called the refund`);
    check(
      got.result && got.result.state === (verdict.seen ? "arrived" : "arrival-pending"),
      `${name} reported ${JSON.stringify(got.result && got.result.state)}`,
    );
  }
  {
    const got = await run(
      {
        seen: false,
        state: "confirming",
        txid: "ab".repeat(32),
        amountAtomic: "1000000000000",
        amountComparison: "exact",
        confirmations: 1,
        needConfirmations: 10,
        operators: ["a", "b"],
        outputs: [
          {
            index: 0,
            key: "11".repeat(32),
            amountAtomic: "1000000000000",
            amountVerified: true,
            derivation: "22".repeat(32),
          },
        ],
      },
      { request: { readyBySec: now + 600, leadSec: 780 } },
    );
    check(
      !got.error && got.result && got.result.refunded === false && got.result.state === "arrival-pending",
      "T-600 with 1 of 10 did not stay a pending arrival in refundIfXmrMissing",
    );
    check(got.refunds === 0, "T-600 with 1 of 10 called the refund from refundIfXmrMissing");
  }

  // A SHORT OR LOCKED PAYMENT IS NAMED AND SIGNS NOTHING. It is not an empty address and not an arrival.
  for (const [name, code, state] of [
    ["underpaid", "xmr-underpaid", "arrival-underpaid"],
    ["locked", "xmr-locked", "arrival-locked"],
  ]) {
    const got = await run(null, { error: new SdkError(code, { txid: "ab", height: 100 }) });
    check(
      !got.error && got.result && got.result.refunded === false && got.result.state === state,
      `${name} did not become ${state}`,
    );
    check(got.refunds === 0, `${name} called the refund`);
  }

  // THE DISPLAY AMOUNT IS NOT A SUBSTITUTE FOR THE SIGNED ONE.
  {
    const got = await run(
      { seen: false, state: "pending", absent: true },
      {
        request: { expectedAtomic: undefined, swap: { xmrAmount: 1 } },
      },
    );
    check(
      got.error && got.error.code === "bad-input" && got.error.params && got.error.params.why === "unsigned-amount",
      "an unsigned record amount refunded",
    );
    check(got.refunds === 0, "an unsigned record amount called the refund");
  }

  // THE ORDER AND THE SIGNED QUOTE MUST AGREE ON THE AMOUNT.
  {
    let refused = null;
    try {
      recordInputOf({ order: { xmrAmount: "1" }, orderQuote: { xmrAmount: "2" }, quote: {} });
    } catch (error) {
      refused = error;
    }
    check(
      refused && refused.code === "bad-input" && refused.params && refused.params.why === "order-vs-quote",
      "two XMR amounts reached the record without a refusal",
    );
  }

  // A FAILED CHECK SIGNS NOTHING.
  {
    const got = await run(null, { throws: true });
    check(got.error && got.error.code === "xmr-no-nodes", "a failed check did not keep its code");
    check(got.refunds === 0, "a failed check called the refund");
  }

  // THE ARRIVAL CHECK MARKS ONLY TWO OPERATORS' COMPLETED WALK WITH NO TRANSACTION. The marker is what lets the
  // refund rule above tell that apart from a payout that is merely still confirming.
  const emptyFetch =
    ({ busy = false, partial = false, mismatch = false, badJson = false } = {}) =>
    async (url, options) => {
      const body = JSON.parse(options.body);
      if (body.method === "get_info") {
        const isBusy = busy && String(url).includes("busy.example");
        return {
          ok: true,
          json: async () => ({
            result: isBusy ? { height: 3, status: "BUSY" } : { status: "OK", height: 3, synchronized: true },
          }),
        };
      }
      if (body.method === "get_block") {
        const height = Number(body.params && body.params.height);
        const hashes = partial ? ["aa", "bb"] : mismatch || badJson ? ["aa"] : [];
        return {
          ok: true,
          json: async () => ({
            result: { status: "OK", block_header: { height, orphan_status: false }, tx_hashes: hashes },
          }),
        };
      }
      if (String(url).endsWith("/get_transaction_pool_hashes")) {
        return { ok: true, json: async () => ({ status: "OK", tx_hashes: [] }) };
      }
      if (String(url).endsWith("/get_transactions") && (partial || mismatch || badJson)) {
        if (badJson)
          return {
            ok: true,
            json: async () => ({
              status: "OK",
              txs: [{ tx_hash: "aa", block_height: 1, confirmations: 1 }],
              txs_as_json: ["{"],
            }),
          };
        return {
          ok: true,
          json: async () => ({
            status: "OK",
            txs: [{ tx_hash: mismatch ? "cc" : "aa", block_height: 1, confirmations: 1 }],
            txs_as_json: [
              JSON.stringify({ version: 2, unlock_time: 0, extra: [], vout: [{ target: { key: "00".repeat(32) } }] }),
            ],
          }),
        };
      }
      throw new Error("unexpected monero call: " + body.method);
    };
  const request = (nodes, fetch) => ({
    nodes,
    address,
    viewSecret: base.viewSecret,
    spendPub: base.spendPub,
    expectedAtomic: "1",
    fromHeight: 1,
    blockRead: "single",
    fetch,
  });
  {
    const verdict = await verifyArrival(
      request(
        [
          { url: "http://one.example", operator: "one" },
          { url: "http://two.example", operator: "two" },
        ],
        emptyFetch(),
      ),
    );
    check(verdict && verdict.absent === true, "two empty operators did not carry absent: true");
    check(verdict && verdict.seen === false && !verdict.height, "an empty walk did not stay unseen");
  }
  {
    const verdict = await verifyArrival(request([{ url: "http://one.example", operator: "one" }], emptyFetch()));
    check(verdict && verdict.absent === false, "one operator's empty walk claimed absence");
  }
  {
    const verdict = await verifyArrival(
      request(
        [
          { url: "http://busy.example", operator: "busy" },
          { url: "http://one.example", operator: "one" },
        ],
        emptyFetch({ busy: true }),
      ),
    );
    check(verdict && verdict.absent === false, "a busy operator's empty walk claimed absence");
  }
  try {
    await verifyArrival(
      request([{ url: "http://partial.example", operator: "partial" }], emptyFetch({ partial: true })),
    );
    check(false, "a partial get_transactions answer became an absence");
  } catch (error) {
    const failures = error && error.params && Array.isArray(error.params.nodes) ? error.params.nodes : [];
    check(
      error && error.code === "xmr-no-nodes" && failures.some((n) => n.why === "partial-transactions"),
      "a partial get_transactions answer did not keep its refusal",
    );
  }

  // A PARTIAL ANSWER WITH ALL BODIES, BUT A FOREIGN HASH, IS STILL UNKNOWN. The response length passes; the
  // hash comparison is the second gate. A body that is not JSON is a named bad answer, not a raw syntax error.
  for (const [name, options] of [
    ["a foreign hash", { mismatch: true }],
    ["a malformed body", { badJson: true }],
  ]) {
    try {
      await verifyArrival(
        request([{ url: "http://" + name.replace(/\W/g, "") + ".example", operator: name }], emptyFetch(options)),
      );
      check(false, `${name} became an absence`);
    } catch (error) {
      const failures = error && error.params && Array.isArray(error.params.nodes) ? error.params.nodes : [];
      check(
        error &&
          error.code === "xmr-no-nodes" &&
          failures.some((n) => n.why === "partial-transactions" || n.why === "bad-json"),
        `${name} did not keep its refusal`,
      );
    }
  }

  // THE HEIGHT COMES FROM THE REQUEST OR THE RECORD; IT NEVER BECOMES GENESIS.
  {
    const fromRecord = await run(
      { seen: false, state: "pending", absent: true },
      {
        request: { fromHeight: undefined, swap: { restoreHeight: 1234 } },
      },
    );
    check(fromRecord.args && fromRecord.args.fromHeight === 1234, "the record height did not reach the walk");
    const missing = await run(
      { seen: false, state: "pending", absent: true },
      {
        request: { fromHeight: undefined, swap: {} },
      },
    );
    check(
      missing.error &&
        missing.error.code === "bad-input" &&
        missing.error.params &&
        missing.error.params.field === "fromHeight",
      "a missing height did not refuse",
    );
    check(missing.refunds === 0, "a missing height refunded");
  }

  // THE TIME RULES STAY IN FRONT OF THE CHECK.
  {
    const waiting = await run({ seen: false, state: "pending", absent: true }, { request: { readyBySec: now + 200 } });
    check(waiting.result && waiting.result.state === "waiting", "more than the lead did not wait");
    check(waiting.checks === 0 && waiting.refunds === 0, "more than the lead checked or refunded");
    const late = await run({ seen: false, state: "pending", absent: true }, { request: { readyBySec: now - 1 } });
    check(late.result && late.result.state === "claim-window", "a passed readyBy did not report claim-window");
    check(late.checks === 0 && late.refunds === 0, "a passed readyBy checked or refunded");
  }

  // THE WALLET'S PROVIDER IS THE ESCROW READER. With no `orderRead` and no explicit block seam the helper must
  // still ask the wallet for the block and the escrow fields, then reach the same refund decision.
  {
    const word = (value) => "0x" + BigInt(value).toString(16).padStart(64, "0");
    const funded = "0x" + [1, 0, 0, 0].map((value) => BigInt(value).toString(16).padStart(64, "0")).join("");
    let reads = 0;
    const provider = {
      request: async ({ method, params }) => {
        if (method === "eth_getBlockByNumber") {
          return { number: "0x1", timestamp: "0x" + Math.floor(now).toString(16), hash: "0x" + "44".repeat(32) };
        }
        if (method === "eth_call") {
          reads += 1;
          const data = params[0] && params[0].data;
          if (data === encodeStatus()) return funded;
          if (data === encodeRead("ready")) return word(0);
          if (data === encodeT1()) return word(now + 1_000);
          if (data === encodeRead("readyBy")) return word(now + 250);
          return "0x" + "00".repeat(32);
        }
        throw new Error("unexpected " + method);
      },
    };
    const wallet = { driver: () => provider };
    const got = await run(
      { seen: false, state: "pending", absent: true },
      {
        request: { wallet, readyBySec: now + 250, leadSec: 300 },
      },
    );
    check(
      got.result && got.result.refunded === true && got.refunds === 1 && reads > 0,
      "a wallet-only reader did not reach the refund through its own provider",
    );
  }

  // THE SAME CASES THROUGH THE PUBLIC REFUND HELPER. The pool answer and a height that moves after the pool
  // are not an absence; no wallet may be called. The verify seam is the public one-read function, not a canned
  // verdict.
  {
    const H = (height) => (height < 0 ? "00" : height.toString(16).padStart(2, "0")).repeat(32);
    const daemon = ({ busy = false, moved = false, witnessMoved = false } = {}) => {
      const tops = new Map([
        ["one.example", 6],
        ["two.example", 6],
      ]);
      return async (url, init) => {
        const body = JSON.parse(init.body);
        const parsed = new URL(url);
        const path = parsed.pathname;
        const host = parsed.hostname;
        if (body.method === "get_info") {
          return {
            ok: true,
            json: async () => ({
              result: { status: "OK", height: tops.get(host), synchronized: true, nettype: "stagenet" },
            }),
          };
        }
        if (body.method === "get_block") {
          const height = Number(body.params.height);
          return {
            ok: true,
            json: async () => ({
              result: {
                status: "OK",
                block_header: { height, hash: H(height), prev_hash: H(height - 1), num_txes: 0 },
                tx_hashes: [],
              },
            }),
          };
        }
        if (path.endsWith("/get_transaction_pool_hashes")) {
          // A BLOCK LANDS BETWEEN THE WALK AND THIS POOL ANSWER. The height changes only after the pool is
          // asked, so the initial tops stay equal and the case can only be closed by the post-pool re-read.
          if (moved) for (const name of tops.keys()) tops.set(name, 7);
          if (witnessMoved) tops.set("two.example", 7);
          return {
            ok: true,
            json: async () => (busy ? { status: "BUSY" } : { status: "OK", tx_hashes: [] }),
          };
        }
        if (path.endsWith("/get_transactions"))
          return { ok: true, json: async () => ({ status: "OK", txs: [], txs_as_json: [] }) };
        return { ok: false, status: 404 };
      };
    };
    for (const [name, options] of [
      ["a busy pool", { busy: true }],
      ["a height moved after the pool", { moved: true }],
      ["a witness height moved after the pool", { witnessMoved: true }],
    ]) {
      const fetch = daemon(options);
      let refunds = 0;
      const result = await createSwaps().refundIfXmrMissing(
        {
          ...base,
          fromHeight: 1,
          expectedAtomic: "1",
          nodes: [
            { url: "http://one.example", operator: "one" },
            { url: "http://two.example", operator: "two" },
          ],
          fetch,
        },
        {
          verify: (verifyRequest) => verifyArrivalPublic({ ...verifyRequest, fetch, blockRead: "single" }),
          refund: async () => {
            refunds += 1;
            return { hash: "0x" + "bb".repeat(32) };
          },
          now: () => now,
        },
      );
      check(
        result.refunded === false && result.state === "arrival-pending" && refunds === 0,
        `${name} did not stay a pending arrival`,
      );
      check(
        result.verdict && result.verdict.absent === false,
        `${name} did not stay not absent: ${JSON.stringify(result.verdict && { absent: result.verdict.absent, failed: result.verdict.failed })}`,
      );
      if (options.witnessMoved) {
        check(
          result.verdict && result.verdict.topMoved === true,
          `${name} did not name the witness top movement: ${JSON.stringify(result.verdict && { topMoved: result.verdict.topMoved })}`,
        );
      }
    }
  }

  return {
    note: "only two operators' completed walk with nothing refunds; pending, one-node, underpaid and locked do not",
    problems,
    notes: problems.length
      ? []
      : ["pending/one-node/arrived are kept apart from absent; busy and partial answers are refusals"],
  };
};
