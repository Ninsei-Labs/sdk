#!/usr/bin/env node
// A ONE-KEY SWAP MUST FUND THE ADDRESS THE TWELVE WORDS REBUILD.
//
// On the key path the maker's view half is derived from the words (domain, chain, index). If `start` accepts
// another view half from the quote, the funded Monero address differs from the one `sweep.fromOrder` rebuilds,
// and the buyer cannot withdraw after the funds are locked.
//
// Run: node tools/check-key-view.mjs
import { createHash } from "node:crypto";
import { createSwaps, recordInputOf } from "../src/swaps.mjs";
import { buildOwnSideFromHalves, buildOwnSideFromHalvesKnown } from "../src/order.mjs";
import { createRecord } from "../src/record.mjs";
import { primitives } from "../src/primitives.mjs";
import { quoteDigest, signQuoteDigest } from "../src/quoteEip712Spec.mjs";
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";
import { loadState, memoryStorage, saveState, setStorage } from "../engine/core/store.js";
import { FACTORY_METHODS, ORDER_CREATED_TOPIC } from "../engine/evm/factory.js";
import { encodeStatus } from "../engine/evm/escrow.js";
import { takerHalvesV2 } from "../src/recovery-key.mjs";

const XMR_TO = "59DnddZzVBCevVg9YB3zCs24DSRH4ByS2FMBafPpYxSEB6FMegQNEbtNzbLjrrEUPNAg9NhK5uMiiAZpAvENBS4D4mEPcRq";
// THE FUNDING WAIT IS WALL-CLOCK, THE KEY-VIEW RULES ARE NOT. `waitReceipt` polls for 12 x 1500 ms; the
// cases below deliberately return no receipt, so without a fast timer each one spends 18 seconds and the
// full suite reaches its 600-second gate. Collapse only that poll interval here; the branch is still
// exercised. The counter below makes a future change to the funding default fail this check instead of
// silently bringing the slow path back.
const realSetTimeout = globalThis.setTimeout;
let collapsedReceiptWaits = 0;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== 1500) return realSetTimeout(fn, ms, ...args);
  collapsedReceiptWaits += 1;
  return realSetTimeout(fn, 0, ...args);
};
const WORDS = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const addr = (b) => "0x" + b.repeat(20);
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const order = {
  chainId: 421614,
  factory: addr("11"),
  locker: addr("22"),
  claimer: addr("33"),
  amount: "1000000000000000000",
  readyBy: now + 7200,
  t1: now + 14400,
  salt: "0x" + "44".repeat(32),
};
const maker = buildOwnSideFromHalves(order, { spendHalf: "0x03", viewHalf: "0x04" });
const derived = takerHalvesV2({ mnemonic: WORDS, chainId: 421614, factory: order.factory, salt: order.salt });
const makerKey = "0x" + "11".repeat(32);
const pub = primitives.secp256k1.getPublicKey(Buffer.from(makerKey.slice(2), "hex"), false);
const quote = {
  ...order,
  provider: order.claimer,
  quoteKey: "0x" + Buffer.from(primitives.keccak256(pub.slice(1)).slice(12)).toString("hex"),
  registry: addr("55"),
  cashier: addr("66"),
  commitHalfClaimer: halfCommitmentHex(3n, primitives.secp256k1, primitives.keccak256),
  edPointClaimer: maker.spendPoint,
  feeBps: 0,
  fee: "0",
  feeRecipient: addr("77"),
  validUntil: now + 600,
  nonce: "1",
  xmrAmount: "1000000000000",
  claimTip: "0",
  commitHalfLocker: derived.spendCommitment,
  edPointLocker: derived.spendPoint,
  edViewPointLocker: derived.viewPoint,
};
quote.signature = signQuoteDigest({
  crypto: primitives,
  digest: quoteDigest({ crypto: primitives, quote }),
  privateKey: makerKey,
});
// A COPY OF THE SAME SIGNED QUOTE WITH ANOTHER LIFETIME. The lock check runs after the answer's preparation was paid;
// the case below needs a quote that is already inside the answer's combined window but outside the next-block margin.
const quoteForLock = (validUntil) => {
  const copy = { ...quote, validUntil };
  copy.signature = signQuoteDigest({
    crypto: primitives,
    digest: quoteDigest({ crypto: primitives, quote: copy }),
    privateKey: makerKey,
  });
  return copy;
};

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

async function startWith(view, salt = order.salt, extra = {}, autoSalt = false, options = {}) {
  if (options.fresh !== false) setStorage(memoryStorage());
  let sent = 0;
  let atSend = null;
  const sentTxs = [];
  const failure = options.failure || Object.assign(new Error("stop before broadcast"), { code: "wallet-rejected" });
  const wallet = {
    chainId: async () => order.chainId,
    address: async () => order.locker,
    send: async (tx) => {
      sent += 1;
      sentTxs.push(tx);
      atSend = loadState();
      throw failure;
    },
    receipt: async () => null,
  };
  const counterparty = {
    proof: maker.side.proof,
    edPointClaimer: maker.spendPoint,
    commitHalfClaimer: quote.commitHalfClaimer,
    ...extra,
  };
  if (view === "missing") delete counterparty.viewHalfClaimer;
  else counterparty.viewHalfClaimer = view;
  const activeOrder = options.order || order;
  const activeQuote = Object.hasOwn(options, "quote") ? options.quote : quote;
  const request = {
    quote: { id: "q", chain: "arbitrum-sepolia", asset: "ETH", amount: 1, size: 1, xmrAmount: quote.xmrAmount },
    order: activeOrder,
    orderQuote: activeQuote,
    counterparty,
    recoveryKey: WORDS,
    ...(autoSalt ? {} : { recoverySalt: salt }),
    receiveTo: XMR_TO,
    restoreHeight: 100,
    wallet,
    onRecoveryKey: async () => true,
  };
  const result = await createSwaps({
    mode: "live",
    xmrNetwork: "stagenet",
    logs: async () => [],
    chunkOptions: options.chunkOptions || null,
    createRecord: options.createRecord || undefined,
    now: options.nowMs === undefined ? () => NOW_MS : () => options.nowMs,
    call: async ({ data }) =>
      data.startsWith(FACTORY_METHODS.predict) ? "0x" + "0".repeat(24) + "88".repeat(20) : "0x",
  })
    .start(request)
    .catch((error) => error);
  return { result, sent, atSend, sentTxs };
}

console.log("=== 0) A NUMERIC SALT IS CANONICALISED, NOT A DIFFERENT SALT ===");
{
  const numeric = takerHalvesV2({ mnemonic: WORDS, chainId: 421614, factory: order.factory, salt: 123 });
  const textual = takerHalvesV2({
    mnemonic: WORDS,
    chainId: 421614,
    factory: order.factory,
    salt: "0x" + BigInt(123).toString(16).padStart(64, "0"),
  });
  if (
    numeric.spendHalf === textual.spendHalf &&
    numeric.viewHalf === textual.viewHalf &&
    numeric.makerViewHalf === textual.makerViewHalf &&
    numeric.salt === textual.salt
  ) {
    ok("a number salt derives the same halves as its bytes32 form");
  } else {
    bad("numeric salt: " + JSON.stringify({ numeric, textual }));
  }
}

console.log("=== 0) A SELL START IS REFUSED BEFORE ANY WALLET ===");
{
  const result = await createSwaps({})
    .start({ side: "sell" })
    .catch((error) => error);
  if (
    result &&
    result.code === "bad-input" &&
    result.params &&
    result.params.field === "side" &&
    result.params.why === "sell-not-supported"
  ) {
    ok("a sell start is refused by its side");
  } else bad("sell start -> " + JSON.stringify(result && (result.code || result)));
}

console.log("=== 0) THE PER-SWAP FILE PATH IS GONE ===");
{
  const result = await createSwaps({})
    .start({ quote: {}, order: {}, receiveTo: XMR_TO })
    .catch((error) => error);
  if (result && result.code === "bad-input" && result.params && result.params.field === "recoveryKey") {
    ok("a start without a recovery key is refused by name");
  } else bad("start without a key -> " + JSON.stringify(result && (result.code || result)));
}

console.log("=== 1) THE DERIVED VIEW HALF IS ACCEPTED ===");
{
  const { result, sent } = await startWith(derived.makerViewHalf);
  if (result && result.code === "wallet-rejected" && sent === 1) ok("the derived half reaches the wallet");
  else bad("derived half: " + JSON.stringify({ code: result && result.code, sent }));
}

console.log("=== 1a) A NUMERIC WALLET REFUSAL REACHES START AS A REFUSAL === ");
{
  const refusal = Object.assign(new Error("User rejected the request."), { code: 4001 });
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure: refusal });
  if (result && result.code === "wallet-rejected" && result.params && result.params.step === "lock" && sent === 1) {
    ok("a numeric 4001 at the funding send is still a wallet rejection");
  } else
    bad(
      "numeric 4001 at start: " +
        JSON.stringify({ code: result && result.code, params: result && result.params, sent }),
    );
}

console.log("=== 1a2) A CALLER'S OWN REFUSAL REACHES START AS CALLER-REFUSED ===");
{
  const refusal = Object.assign(new Error("the recovery key changed"), { code: "operation-changed" });
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure: refusal });
  if (
    result &&
    result.code === "caller-refused" &&
    result.params &&
    result.params.step === "lock" &&
    result.params.callerCode === "operation-changed" &&
    sent === 1
  ) {
    ok("a caller refusal at the funding send keeps its own code");
  } else
    bad(
      "caller refusal at start: " +
        JSON.stringify({ code: result && result.code, params: result && result.params, sent }),
    );
}

console.log("=== 1a2b) WALLETCONNECT 5000 IS STILL THE PERSON'S REFUSAL ===");
{
  const refusal = Object.assign(new Error("Request rejected"), { code: 5000 });
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure: refusal });
  const record = Object.values((loadState() && loadState().swaps) || {})[0];
  if (
    result &&
    result.code === "wallet-rejected" &&
    result.params &&
    result.params.step === "lock" &&
    sent === 1 &&
    record &&
    record.escrow &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason === "send-rejected" &&
    record.escrow.sendAttempted === false
  ) {
    ok("WalletConnect code 5000 is a person's refusal and clears the pending intent");
  } else
    bad(
      "WalletConnect 5000 at start: " +
        JSON.stringify({
          code: result && result.code,
          params: result && result.params,
          sent,
          record: record && record.escrow,
        }),
    );
}

console.log("=== 1b2) A START USES THE CHUNKED ORDER STEP ===");
{
  let yields = 0;
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, false, {
    chunkOptions: {
      yieldTo: async () => {
        yields += 1;
      },
    },
  });
  if (result && result.code === "wallet-rejected" && sent === 1 && yields > 0) {
    ok("the key start yields through the chunked order step");
  } else
    bad("key start did not reach the chunked path: " + JSON.stringify({ code: result && result.code, sent, yields }));
}

console.log("=== 1b3) A READY RECORD REUSES THE KNOWN HALVES WITHOUT A SECOND PROOF ===");
{
  let yields = 0;
  const ready = buildOwnSideFromHalvesKnown(order, { spendHalf: derived.spendHalf, viewHalf: derived.viewHalf });
  const readyOrder = {
    ...order,
    commitHalfLocker: ready.commitHalf,
    commitHalfClaimer: quote.commitHalfClaimer,
    edPointLocker: ready.spendPoint,
    edPointClaimer: quote.edPointClaimer,
    edViewPointLocker: ready.viewPoint,
  };
  const readyRecord = async (req) => {
    const made = createRecord(recordInputOf(req, "stagenet"), { order: req.order, side: ready.side });
    made.swapWallet = { address: "synthetic-ready-wallet" };
    return made;
  };
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, false, {
    order: readyOrder,
    createRecord: readyRecord,
    chunkOptions: {
      yieldTo: async () => {
        yields += 1;
      },
    },
  });
  if (result && result.code === "wallet-rejected" && sent === 1 && yields === 0) {
    ok("a ready record reuses the known halves and starts no chunked proof");
  } else
    bad(
      "ready record path: " +
        JSON.stringify({ code: result && result.code, params: result && result.params, sent, yields }),
    );
}

console.log("=== 1b) THE SALT-BASED KEY USES THE SAME CHECK ===");
{
  const { result, sent } = await startWith(derived.makerViewHalf);
  if (result && result.code === "wallet-rejected" && sent === 1)
    ok("a v2 salt start reaches the wallet with its own derived half");
  else bad("v2 salt start: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }));
}

console.log("=== 1b2) A NEW START DEFAULTS TO THE ORDER SALT, NOT A V1 INDEX ===");
{
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, true);
  if (result && result.code === "wallet-rejected" && sent === 1)
    ok("a start without recoverySalt derives the v2 half from the order salt");
  else
    bad(
      "default salt start: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }),
    );
}

console.log("=== 1c) A SALT THE QUOTE DID NOT CARRY IS REFUSED ===");
{
  const { result, sent } = await startWith(derived.makerViewHalf, "0x" + "55".repeat(32));
  if (
    result &&
    result.code === "bad-input" &&
    result.params &&
    result.params.field === "recoverySalt" &&
    result.params.why === "order-salt" &&
    sent === 0
  )
    ok("a salt different from order.salt is refused before the wallet");
  else bad("salt mismatch: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }));
}

console.log("=== 1c1) A MALFORMED SALT IS REFUSED BY NAME, NOT IGNORED ===");
{
  const { result, sent } = await startWith(derived.makerViewHalf, "not-a-salt");
  if (
    result &&
    result.code === "bad-input" &&
    result.params &&
    result.params.field === "recoverySalt" &&
    result.params.why === "unreadable" &&
    sent === 0
  ) {
    ok("a malformed recoverySalt is named before the pending lookup");
  } else
    bad("malformed salt: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }));
}

async function startPending({
  fresh = true,
  receipt = { status: "0x1", logs: [], blockNumber: 10 },
  funded = false,
  statusData = null,
  withId = true,
  withQuote = true,
  withSignature = true,
  escrow = null,
  recoverySalt = order.salt,
  orderSalt = order.salt,
  predictThrows = false,
  predictFromData = false,
  quotePatch = {},
  orderPatch = {},
  receiptProbe = null,
  nonce = null,
  retryUnknownSend = false,
  transaction = null,
  head = null,
  blockHash = null,
  statusThrows = false,
  orderQuote = null,
  sendFailure = null,
} = {}) {
  if (fresh) setStorage(memoryStorage());
  let sent = 0;
  let receiptCalls = 0;
  const wallet = {
    chainId: async () => order.chainId,
    address: async () => order.locker,
    send: async () => {
      sent += 1;
      if (sendFailure) throw sendFailure;
      return "0x" + "99".repeat(32);
    },
    receipt: async () => {
      receiptCalls += 1;
      if (receiptCalls === 1 && typeof receiptProbe === "function") receiptProbe(loadState());
      return receipt;
    },
    ...(nonce === null
      ? {}
      : {
          nonce: async (_block, account) => {
            if (account !== order.locker) throw new Error("wrong nonce account");
            return nonce;
          },
        }),
    ...(transaction === null ? {} : { transaction: async () => transaction }),
  };
  const counterparty = {
    proof: maker.side.proof,
    edPointClaimer: maker.spendPoint,
    commitHalfClaimer: quote.commitHalfClaimer,
    viewHalfClaimer: derived.makerViewHalf,
  };
  const baseQuote = withSignature ? quote : { ...quote, signature: undefined };
  const activeQuote = orderQuote || { ...baseQuote, ...quotePatch };
  const request = {
    quote: { ...(withId ? { id: "q" } : {}), chain: "arbitrum-sepolia", asset: "ETH", amount: 1, size: 1 },
    order: { ...order, salt: orderSalt, ...orderPatch },
    ...(withQuote ? { orderQuote: activeQuote } : {}),
    counterparty,
    recoveryKey: WORDS,
    recoverySalt,
    receiveTo: XMR_TO,
    restoreHeight: 100,
    wallet,
    onRecoveryKey: async () => true,
    ...(escrow ? { escrow } : {}),
    ...(retryUnknownSend ? { retryUnknownSend: true } : {}),
    ...(head ? { head } : {}),
    ...(blockHash ? { blockHash } : {}),
  };
  const fundedStatus = "0x" + [1, 0, 0, 0].map((value) => BigInt(value).toString(16).padStart(64, "0")).join("");
  const result = await createSwaps({
    mode: "live",
    xmrNetwork: "stagenet",
    logs: async () => [],
    call: async ({ data }) => {
      if (predictThrows && data.startsWith(FACTORY_METHODS.predict)) throw new Error("factory read failed");
      if (data === encodeStatus()) {
        if (statusThrows) throw new Error("status read failed");
        return statusData !== null ? statusData : funded ? fundedStatus : "0x";
      }
      if (data.startsWith(FACTORY_METHODS.predict)) {
        if (predictFromData)
          return "0x" + "0".repeat(24) + createHash("sha256").update(String(data)).digest("hex").slice(-40);
        return "0x" + "0".repeat(24) + "88".repeat(20);
      }
      return "0x";
    },
  })
    .start(request)
    .catch((error) => error);
  return { result, sent };
}

const SENT_HASH = "0x" + "99".repeat(32);
const predictedEscrow = "0x" + "88".repeat(20);
const createdReceipt = ({ status = "0x1", escrow = predictedEscrow } = {}) => {
  const pad = (v) => "0x" + String(v).replace(/^0x/, "").toLowerCase().padStart(64, "0");
  return {
    status,
    blockNumber: 11,
    blockHash: "0x" + "ab".repeat(32),
    logs:
      status === "0x1"
        ? [
            {
              address: order.factory,
              topics: [ORDER_CREATED_TOPIC, pad(escrow), pad(order.locker), pad(order.claimer)],
              data: "0x" + "00".repeat(12 * 32),
            },
          ]
        : [],
  };
};

console.log("=== 1c3) A RELOADED PENDING RETRY FINDS THE SAME ESCROW ===");
{
  const first = await startPending({ predictFromData: true });
  const second = await startPending({ fresh: false, predictFromData: true });
  const records = Object.keys((loadState() || {}).swaps || {});
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.step === "funding-pending" &&
    second.result.id === first.result.id &&
    second.sent === 0 &&
    records.length === 1
  ) {
    ok("a retry without an escrow field resumes the pending record and leaves one record");
  } else {
    bad(
      "pending retry: " +
        JSON.stringify({
          first: first.result && first.result.step,
          second: second.result && second.result.step,
          same: second.result && first.result && second.result.id === first.result.id,
          sent: second.sent,
          records,
        }),
    );
  }
}

console.log("=== 1c3b) A RESUMED RECEIPT NEEDS TWO CONFIRMATIONS ON THE SAME BRANCH ===");
{
  const first = await startPending();
  const receipt = createdReceipt();
  const shallow = await startPending({
    fresh: false,
    receipt,
    head: async () => 11,
    blockHash: async () => receipt.blockHash,
  });
  const good = await startPending({
    fresh: false,
    receipt,
    head: async () => 12,
    blockHash: async () => receipt.blockHash,
  });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    shallow.result &&
    shallow.result.step === "funding-pending" &&
    shallow.result.reason === "receipt-unconfirmed" &&
    shallow.sent === 0 &&
    good.result &&
    good.result.step === "xmr-incoming" &&
    good.sent === 0
  ) {
    ok("a resumed receipt one block deep stays pending and a two-block receipt funds");
  } else {
    bad(
      "resumed confirmations: " +
        JSON.stringify({
          first: first.result && first.result.step,
          shallow: shallow.result && { step: shallow.result.step, reason: shallow.result.reason },
          shallowSent: shallow.sent,
          good: good.result && { step: good.result.step, code: good.result.code },
          goodSent: good.sent,
        }),
    );
  }
}

console.log("=== 1c4) A DIFFERENT ESCROW ON RETRY IS REFUSED, NOT SENT AGAIN ===");
{
  const first = await startPending();
  const second = await startPending({ fresh: false, escrow: "0x" + "77".repeat(20) });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.code === "bad-input" &&
    second.result.params &&
    second.result.params.why === "escrow-mismatch" &&
    second.sent === 0
  ) {
    ok("a retry naming another escrow is refused by name");
  } else {
    bad(
      "wrong escrow retry: " +
        JSON.stringify({
          code: second.result && second.result.code,
          params: second.result && second.result.params,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1c5) A RETRY WITHOUT THE SIGNED QUOTE IS REFUSED, NOT SENT AGAIN ===");
{
  const first = await startPending();
  const second = await startPending({ fresh: false, withSignature: false });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.code === "bad-input" &&
    second.result.params &&
    second.result.params.why === "required-for-pending-funding" &&
    second.sent === 0
  ) {
    ok("a retry that cannot name the predicted escrow is refused by name");
  } else {
    bad(
      "missing quote retry: " +
        JSON.stringify({
          code: second.result && second.result.code,
          params: second.result && second.result.params,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1c6) A PENDING RECORD WRITTEN BEFORE THE IDENTITY FIELDS IS MATCHED BY ITS REMAINING FIELDS ===");
{
  const first = await startPending();
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  if (!record) bad("old-record fixture: no pending record");
  else {
    delete record.chainId;
    delete record.factory;
    if (record.order) {
      delete record.order.chainId;
      delete record.order.factory;
    }
    if (record.quote) {
      delete record.quote.chainId;
      delete record.quote.factory;
    }
    if (record.escrow) {
      delete record.escrow.chainId;
      delete record.escrow.factory;
    }
    saveState(state);
    const second = await startPending({ fresh: false });
    if (
      first.result &&
      first.result.step === "funding-pending" &&
      second.result &&
      second.result.step === "funding-pending" &&
      second.sent === 0
    ) {
      ok("an old pending record is matched by salt and predicted escrow");
    } else {
      bad(
        "old-record retry: " +
          JSON.stringify({
            code: second.result && second.result.code,
            params: second.result && second.result.params,
            step: second.result && second.result.step,
            sent: second.sent,
          }),
      );
    }
  }
}

console.log("=== 1c2) A PENDING ROW WITHOUT ITS SALT IS REFUSED, NOT STARTED AGAIN ===");
{
  const first = await startPending();
  const noSaltOrder = { ...order, salt: "", xmrAmount: quote.xmrAmount };
  const second = await startWith(derived.makerViewHalf, "", {}, false, {
    fresh: false,
    order: noSaltOrder,
    quote: null,
  });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.code === "bad-input" &&
    second.result.params &&
    second.result.params.field === "recoverySalt" &&
    second.sent === 0
  ) {
    ok("a pending quote id without a salt is refused instead of opening a second deposit");
  } else {
    bad(
      "salt-less pending retry: " +
        JSON.stringify({
          first: first.result && first.result.step,
          code: second.result && second.result.code,
          params: second.result && second.result.params,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1c3) A BIGINT SALT RESUMES THE SAME PENDING DEPOSIT ===");
{
  const first = await startPending();
  const second = await startPending({ fresh: false, recoverySalt: BigInt(order.salt) });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.step === "funding-pending" &&
    second.sent === 0
  ) {
    ok("a bigint recoverySalt is canonicalised before the pending lookup and sends nothing");
  } else {
    bad(
      "bigint salt retry: " +
        JSON.stringify({
          first: first.result && first.result.step,
          code: second.result && second.result.code,
          params: second.result && second.result.params,
          step: second.result && second.result.step,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1c3b) A FAILED PREDICT ON RETRY IS NOT A MISSING ESCROW ===");
{
  const first = await startPending();
  const second = await startPending({ fresh: false, predictThrows: true });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.code === "quote-factory-unchecked" &&
    second.result.params &&
    second.result.params.step === "factory" &&
    second.result.params.why === "predict-failed" &&
    second.sent === 0
  ) {
    ok("a factory read failure on retry is named as predict-failed, not as a missing escrow");
  } else {
    bad(
      "predict retry: " +
        JSON.stringify({
          first: first.result && first.result.step,
          code: second.result && second.result.code,
          params: second.result && second.result.params,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1c3c) A RETRY THAT PREDICTS A DIFFERENT ESCROW IS REFUSED ===");
{
  const first = await startPending({ predictFromData: true });
  const second = await startPending({
    fresh: false,
    predictFromData: true,
    quotePatch: { edPointLocker: "0x" + "a9".repeat(32) },
  });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.code === "bad-input" &&
    second.result.params &&
    second.result.params.field === "escrow" &&
    second.result.params.why === "pending-funding-unresolved" &&
    second.sent === 0
  ) {
    ok("a retry whose calldata predicts another escrow does not resume the pending row");
  } else {
    bad(
      "predict-from-data retry: " +
        JSON.stringify({
          first: first.result && first.result.step,
          code: second.result && second.result.code,
          params: second.result && second.result.params,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1d) A RECEIPT WITHOUT THE EVENT IS NOT xmr-incoming ===");
{
  const { result, sent } = await startPending();
  if (result && result.step === "funding-pending" && result.txHash && result.escrow && sent === 1) {
    ok("a status-1 receipt with no OrderCreated is funding-pending, not a funded escrow");
  } else
    bad("pending funding: " + JSON.stringify({ step: result && result.step, txHash: result && result.txHash, sent }));
}

console.log("=== 1d0) THE PENDING RECORD KEEPS THE SIGNED EXPIRY ===");
{
  const { result } = await startPending();
  const record = Object.values((loadState() && loadState().swaps) || {})[0];
  const pendingEscrow = record && record.escrow;
  if (result && result.step === "funding-pending" && pendingEscrow && pendingEscrow.validUntil === quote.validUntil) {
    ok("the signed expiry is saved on the pending record");
  } else {
    bad(
      "signed expiry: " +
        JSON.stringify({
          step: result && result.step,
          validUntil: pendingEscrow && pendingEscrow.validUntil,
          expected: quote.validUntil,
        }),
    );
  }
}

console.log("=== 1d1) THE PENDING RECORD IS WRITTEN BEFORE THE SEND ===");
{
  const { result, sent, atSend } = await startWith(derived.makerViewHalf, order.salt);
  const atSendRecords = Object.values((atSend && atSend.swaps) || {});
  const atSendPending = atSendRecords.find((item) => item && item.fundingPending === true);
  const after = Object.values((loadState() && loadState().swaps) || {}).some(
    (item) => item && item.fundingPending === true,
  );
  if (
    result &&
    result.code === "wallet-rejected" &&
    sent === 1 &&
    atSendPending &&
    atSendPending.escrow &&
    atSendPending.escrow.fundingReason === "not-sent" &&
    /^0x8{40}$/i.test(String(atSendPending.escrow.address || "")) &&
    !after
  ) {
    ok("the pending record exists at send time and a rejected wallet clears it for a retry");
  } else
    bad(
      "pre-send record: " +
        JSON.stringify({ code: result && result.code, sent, atSend: atSendPending && atSendPending.escrow, after }),
    );
}

console.log("=== 1d1b) THE LOCK RESERVES THE NEXT BLOCK, NOT THE PREPARATION AGAIN ===");
{
  // 35 s left: inside the answer's 45 s window, outside the lock's 30 s margin. The preparation was already spent
  // between the answer and this send, so the lock must not charge START_PREP_SEC a second time.
  const fixedSec = Math.floor(NOW_MS / 1000);
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, false, {
    quote: quoteForLock(fixedSec + 35),
    nowMs: fixedSec * 1000,
  });
  if (result && result.code === "wallet-rejected" && sent === 1) {
    ok("a quote with 35 s left reaches the lock after the answer already paid the preparation");
  } else {
    bad("lock life: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }));
  }
}

console.log("=== 1d1a1) THE WALLET SIZES THE DEPOSIT, NOT A FIXED GAS LIMIT ===");
{
  const { result, sent, sentTxs } = await startWith(derived.makerViewHalf, order.salt);
  const tx = sentTxs[0];
  if (
    result &&
    result.code === "wallet-rejected" &&
    sent === 1 &&
    tx &&
    tx.to === order.factory &&
    tx.chainId === order.chainId &&
    typeof tx.data === "string" &&
    tx.value &&
    tx.gas === undefined &&
    !("gas" in tx)
  ) {
    ok("the deposit is sent with the exact value and no gas limit, so the wallet sizes it");
  } else {
    bad("deposit request: " + JSON.stringify({ code: result && result.code, sent, tx }));
  }
}

console.log("=== 1d1a2) AN UNREADABLE WALLET ESTIMATE NAMES NEITHER GAS NOR REVERT AND ALLOWS A RETRY ===");
{
  const failure = Object.assign(
    new Error("cannot estimate gas; transaction may fail or may require manual gas limit"),
    {
      code: "UNPREDICTABLE_GAS_LIMIT",
    },
  );
  const first = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  const second = await startPending({ fresh: false, receipt: createdReceipt() });
  if (
    first.result &&
    first.result.code === "unknown" &&
    first.result.params &&
    first.result.params.why === "unclassified" &&
    first.result.params.preSend === true &&
    first.sent === 1 &&
    record &&
    record.escrow &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason === "send-rejected" &&
    record.escrow.sendAttempted === false &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.sent === 1
  ) {
    ok(
      "a wallet that cannot size the deposit sends nothing, names no reason it cannot tell, and the next attempt succeeds",
    );
  } else {
    bad(
      "estimate refusal: " +
        JSON.stringify({
          code: first.result && first.result.code,
          params: first.result && first.result.params,
          record: record && record.escrow,
          second: second.result && second.result.step,
          secondSent: second.sent,
        }),
    );
  }
}

console.log("=== 1d1a3) A GAS REFUSAL WITHOUT A PROVIDER CODE ALSO CLEARS THE INTENT ===");
{
  const failure = new Error("gas required exceeds allowance or always failing transaction");
  const first = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  const second = await startPending({ fresh: false, receipt: createdReceipt() });
  if (
    first.result &&
    first.result.code === "unknown" &&
    first.result.params &&
    first.result.params.why === "out-of-gas" &&
    record &&
    record.escrow &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason === "send-rejected" &&
    record.escrow.sendAttempted === false &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.sent === 1
  ) {
    ok("a plain gas refusal from the wallet is classified and retried as a new request");
  } else {
    bad(
      "plain gas refusal: " +
        JSON.stringify({
          code: first.result && first.result.code,
          params: first.result && first.result.params,
          record: record && record.escrow,
          second: second.result && second.result.step,
          secondSent: second.sent,
        }),
    );
  }
}

console.log("=== 1d1a4) A MINED OUT-OF-GAS DEPOSIT CLEARS THE INTENT AND THE NEXT ATTEMPT GOES THROUGH ===");
{
  const first = await startPending({
    receipt: { status: "0x0", gasUsed: "0x100", logs: [], blockNumber: 11 },
    transaction: { gas: "0x100" },
  });
  const record = Object.values((loadState() && loadState().swaps) || [])[0];
  const second = await startPending({ fresh: false, receipt: createdReceipt() });
  if (
    first.result &&
    first.result.code === "unknown" &&
    first.result.params &&
    first.result.params.why === "out-of-gas" &&
    first.sent === 1 &&
    record &&
    record.escrow &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason === "send-reverted" &&
    record.escrow.sendAttempted === false &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.sent === 1
  ) {
    ok("a reverted deposit reports the gas reason, locks nothing and the retry sizes a new transaction");
  } else {
    bad(
      "mined out-of-gas: " +
        JSON.stringify({
          code: first.result && first.result.code,
          params: first.result && first.result.params,
          record: record && record.escrow,
          second: second.result && second.result.step,
          secondSent: second.sent,
        }),
    );
  }
}

console.log("=== 1d1a5) A REVERTED DEPOSIT THAT LEFT GAS UNSPENT IS A CONTRACT REVERT ===");
{
  const first = await startPending({
    receipt: { status: "0x0", gasUsed: "0x100", logs: [], blockNumber: 11 },
    transaction: { gas: "0x200" },
  });
  const record = Object.values((loadState() && loadState().swaps) || [])[0];
  if (
    first.result &&
    first.result.code === "contract-reverted" &&
    first.result.params &&
    first.result.params.why === "revert" &&
    record &&
    record.escrow &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason === "send-reverted"
  ) {
    ok("a reverted receipt with unspent gas keeps the contract-revert reason");
  } else {
    bad(
      "short revert: " +
        JSON.stringify({
          code: first.result && first.result.code,
          params: first.result && first.result.params,
          record: record && record.escrow,
        }),
    );
  }
}

console.log("=== 1d1a5b) A REVERTED DEPOSIT WITHOUT GAS NUMBERS NAMES NEITHER REASON ===");
{
  const first = await startPending({
    receipt: { status: "0x0", gasUsed: "0x100", logs: [], blockNumber: 11 },
  });
  const record = Object.values((loadState() && loadState().swaps) || [])[0];
  const second = await startPending({ fresh: false, receipt: createdReceipt() });
  if (
    first.result &&
    first.result.code === "unknown" &&
    first.result.params &&
    first.result.params.why === "unclassified" &&
    first.sent === 1 &&
    record &&
    record.escrow &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason === "send-reverted" &&
    record.escrow.sendAttempted === false &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.sent === 1
  ) {
    ok("a reverted deposit without the transaction names neither gas nor revert and the next attempt succeeds");
  } else {
    bad(
      "undecidable mined revert: " +
        JSON.stringify({
          code: first.result && first.result.code,
          params: first.result && first.result.params,
          record: record && record.escrow,
          second: second.result && second.result.step,
          secondSent: second.sent,
        }),
    );
  }
}

console.log("=== 1d1a6) A RESUMED REVERTED DEPOSIT NAMES THE REASON AND THE NEXT START GOES THROUGH ===");
{
  const first = await startPending({ receipt: null });
  const second = await startPending({
    fresh: false,
    receipt: { status: "0x0", gasUsed: "0x100", logs: [], blockNumber: 11 },
    transaction: { gas: "0x100" },
  });
  const after = Object.values((loadState() && loadState().swaps) || {})[0];
  const third = await startPending({ fresh: false, receipt: createdReceipt() });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.code === "unknown" &&
    second.result.params &&
    second.result.params.why === "out-of-gas" &&
    second.sent === 0 &&
    after &&
    after.escrow &&
    after.escrow.fundingPending !== true &&
    after.escrow.fundingReason === "send-reverted" &&
    after.escrow.sendAttempted === false &&
    third.result &&
    third.result.step === "xmr-incoming" &&
    third.sent === 1
  ) {
    ok("a resumed reverted deposit clears the intent, shows the gas reason and the following start sends once");
  } else {
    bad(
      "resumed revert: " +
        JSON.stringify({
          first: first.result && first.result.step,
          secondCode: second.result && second.result.code,
          secondParams: second.result && second.result.params,
          record: after && after.escrow,
          third: third.result && third.result.step,
          thirdSent: third.sent,
        }),
    );
  }
}

console.log("=== 1d1a6b) A RESUMED REVERTED DEPOSIT WITHOUT GAS NUMBERS NAMES NEITHER REASON ===");
{
  const first = await startPending();
  const second = await startPending({
    fresh: false,
    receipt: { status: "0x0", gasUsed: "0x100", logs: [], blockNumber: 11 },
  });
  const record = Object.values((loadState() && loadState().swaps) || [])[0];
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.code === "unknown" &&
    second.result.params &&
    second.result.params.why === "unclassified" &&
    second.sent === 0 &&
    record &&
    record.escrow &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason === "send-reverted"
  ) {
    ok("a resumed reverted deposit without gas numbers names neither gas nor revert");
  } else {
    bad(
      "resumed undecidable revert: " +
        JSON.stringify({
          first: first.result && first.result.step,
          second: second.result && { code: second.result.code, params: second.result.params },
          secondSent: second.sent,
          record: record && record.escrow,
        }),
    );
  }
}

console.log("=== 1d2) A RETRY READS THE SAME HASH AND DOES NOT SEND AGAIN ===");
{
  const first = await startPending();
  const predicted = first.result && first.result.escrow;
  const pad = (v) => "0x" + String(v).replace(/^0x/, "").toLowerCase().padStart(64, "0");
  const created = {
    address: order.factory,
    topics: [ORDER_CREATED_TOPIC, pad(predicted), pad(order.locker), pad(order.claimer)],
    data: "0x" + "00".repeat(12 * 32),
  };
  const second = await startPending({
    fresh: false,
    receipt: { status: "0x1", logs: [created], blockNumber: 11 },
    escrow: predicted,
  });
  if (
    predicted &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.result.escrow === predicted &&
    second.sent === 0
  ) {
    ok("the retry reads the pending hash, saves the escrow and sends nothing");
  } else
    bad(
      "pending retry: " +
        JSON.stringify({
          ctor: second.result && second.result.constructor && second.result.constructor.name,
          code: second.result && second.result.code,
          params: second.result && second.result.params,
          msg: second.result && second.result.message,
          sent: second.sent,
        }),
    );
}

console.log("=== 1d2a) A CONFIRMED DEPOSIT KEEPS THE HASH, CLEARS PENDING AND LOCKS THE ROW ===");
{
  const { result } = await startPending({ receipt: createdReceipt() });
  const record = Object.values((loadState() && loadState().swaps) || {})[0];
  const shown = result && result.id ? await createSwaps({}).get(result.id) : null;
  if (
    result &&
    result.step === "xmr-incoming" &&
    result.escrow === predictedEscrow &&
    record &&
    record.escrow &&
    record.escrow.fundTx === SENT_HASH &&
    record.escrow.fundingPending !== true &&
    record.escrow.fundingReason !== "not-sent" &&
    record.fundingPending !== true &&
    shown &&
    shown.funds &&
    shown.funds.escrowLocked === true
  ) {
    ok("a confirmed deposit keeps its hash and reports a locked escrow");
  } else {
    bad(
      "confirmed deposit record: " +
        JSON.stringify({
          step: result && result.step,
          escrow: result && result.escrow,
          record: record && record.escrow,
          pending: record && record.fundingPending,
          locked: shown && shown.funds && shown.funds.escrowLocked,
        }),
    );
  }
}

console.log("=== 1d2a1) THE HASH IS SAVED BEFORE THE RECEIPT ARRIVES ===");
{
  let atReceipt = null;
  const { result } = await startPending({
    receipt: null,
    receiptProbe: (state) => {
      atReceipt = state;
    },
  });
  const record = Object.values((loadState() && loadState().swaps) || {})[0];
  const during = Object.values((atReceipt && atReceipt.swaps) || {})[0];
  const shown = result && result.id ? await createSwaps({}).get(result.id) : null;
  if (
    result &&
    result.step === "funding-pending" &&
    result.txHash === SENT_HASH &&
    during &&
    during.escrow &&
    during.escrow.fundTx === SENT_HASH &&
    during.escrow.fundingReason === "no-receipt" &&
    record &&
    record.escrow &&
    record.escrow.fundTx === SENT_HASH &&
    record.escrow.fundingReason === "no-receipt" &&
    shown &&
    shown.funds &&
    shown.funds.escrowLocked === true
  ) {
    ok("a pending receipt still records the hash and locks the escrow");
  } else {
    bad(
      "hash before receipt: " +
        JSON.stringify({
          step: result && result.step,
          txHash: result && result.txHash,
          during: during && during.escrow,
          record: record && record.escrow,
          locked: shown && shown.funds && shown.funds.escrowLocked,
        }),
    );
  }
}

console.log("=== 1d2a2) A RELOAD AFTER THE HASH READS THE RECEIPT AND DOES NOT SEND AGAIN ===");
{
  const first = await startPending({ receipt: null });
  const second = await startPending({ fresh: false, receipt: null });
  const record = Object.values((loadState() && loadState().swaps) || {})[0];
  const shown = second.result && second.result.id ? await createSwaps({}).get(second.result.id) : null;
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    second.result &&
    second.result.step === "funding-pending" &&
    second.sent === 0 &&
    record &&
    record.escrow &&
    record.escrow.fundTx === SENT_HASH &&
    shown &&
    shown.funds &&
    shown.funds.escrowLocked === true
  ) {
    ok("a reload keeps the hash and the locked escrow without a second send");
  } else {
    bad(
      "reload after hash: " +
        JSON.stringify({
          first: first.result && first.result.step,
          second: second.result && second.result.step,
          sent: second.sent,
          record: record && record.escrow,
          locked: shown && shown.funds && shown.funds.escrowLocked,
        }),
    );
  }
}

console.log("=== 1d2a3) A REVERTED RECEIPT DOES NOT UNLOCK A FUNDED ESCROW ===");
{
  const first = await startPending({ receipt: null });
  const predicted = first.result && first.result.escrow;
  const second = await startPending({
    fresh: false,
    escrow: predicted,
    funded: true,
    receipt: createdReceipt({ status: "0x0" }),
  });
  const record = Object.values((loadState() && loadState().swaps) || {})[0];
  const shown = second.result && second.result.id ? await createSwaps({}).get(second.result.id) : null;
  if (
    predicted &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    record &&
    record.escrow &&
    record.escrow.fundTx === SENT_HASH &&
    record.escrow.fundingPending !== true &&
    shown &&
    shown.funds &&
    shown.funds.escrowLocked === true
  ) {
    ok("a reverted receipt with a funded escrow stays locked and keeps the hash");
  } else {
    bad(
      "reverted receipt with funded escrow: " +
        JSON.stringify({
          step: second.result && second.result.step,
          escrow: second.result && second.result.escrow,
          record: record && record.escrow,
          locked: shown && shown.funds && shown.funds.escrowLocked,
        }),
    );
  }
}

console.log("=== 1d2a4) A SEND WITHOUT A SAVED HASH IS NOT RETRIED ===");
{
  const first = await startPending({ receipt: null });
  const predicted = first.result && first.result.escrow;
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  if (!record || !record.escrow) bad("send-attempt fixture: no pending record");
  else {
    delete record.escrow.fundTx;
    record.fundingPending = true;
    record.escrow = {
      ...record.escrow,
      fundingPending: true,
      fundingReason: "not-sent",
      sendAttempted: true,
      funded: false,
    };
    saveState(state);
    const second = await startPending({ fresh: false, escrow: predicted, receipt: null });
    const after = Object.values((loadState() && loadState().swaps) || {})[0];
    if (
      second.result &&
      second.result.step === "funding-pending" &&
      second.result.txHash === null &&
      second.result.reason === "hash-unrecorded" &&
      second.sent === 0 &&
      after &&
      after.escrow &&
      !after.escrow.fundTx &&
      after.escrow.fundingReason === "not-sent"
    ) {
      ok("a possible in-flight send with no recorded hash is not sent again");
    } else {
      bad(
        "send-attempt retry: " +
          JSON.stringify({
            step: second.result && second.result.step,
            reason: second.result && second.result.reason,
            sent: second.sent,
            record: after && after.escrow,
          }),
      );
    }
  }
}

console.log("=== 1d2a5) A FUNDED ESCROW RECOVERS EVEN WITHOUT A RECORDED HASH ===");
{
  const first = await startPending({ receipt: null });
  const predicted = first.result && first.result.escrow;
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  if (!record || !record.escrow) bad("funded-without-hash fixture: no pending record");
  else {
    delete record.escrow.fundTx;
    record.fundingPending = true;
    record.escrow = {
      ...record.escrow,
      fundingPending: true,
      fundingReason: "not-sent",
      sendAttempted: true,
      funded: false,
    };
    saveState(state);
    const second = await startPending({ fresh: false, escrow: predicted, funded: true, receipt: null });
    const after = Object.values((loadState() && loadState().swaps) || {})[0];
    const shown = second.result && second.result.id ? await createSwaps({}).get(second.result.id) : null;
    if (
      predicted &&
      second.result &&
      second.result.step === "xmr-incoming" &&
      second.sent === 0 &&
      after &&
      after.escrow &&
      after.escrow.funded === true &&
      shown &&
      shown.funds &&
      shown.funds.escrowLocked === true
    ) {
      ok("a funded escrow recovers with a locked row and no second send");
    } else {
      bad(
        "funded without hash: " +
          JSON.stringify({
            step: second.result && second.result.step,
            sent: second.sent,
            record: after && after.escrow,
            locked: shown && shown.funds && shown.funds.escrowLocked,
          }),
      );
    }
  }
}

console.log("=== 1d2a6) AN AMBIGUOUS SEND ERROR IS NOT A FREE RETRY ===");
{
  const failure = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  const first = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  const second = await startPending({ fresh: false, receipt: null });
  if (
    first.result &&
    first.result.code === "wallet-not-connected" &&
    record &&
    record.escrow &&
    record.escrow.sendAttempted === true &&
    record.escrow.fundingReason === "send-unknown" &&
    record.escrow.fundingPending === true &&
    second.result &&
    second.result.step === "funding-pending" &&
    second.result.reason === "hash-unrecorded" &&
    second.sent === 0
  ) {
    ok("an ambiguous wallet.send error keeps the send intent and does not retry blind");
  } else {
    bad(
      "ambiguous send error: " +
        JSON.stringify({
          code: first.result && first.result.code,
          record: record && record.escrow,
          step: second.result && second.result.step,
          reason: second.result && second.result.reason,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1d2a6a) A LOST WALLET ANSWER WITHOUT A CODE KEEPS THE SEND UNKNOWN AND RECONCILES ===");
{
  const failure = new Error("Request expired. Please try again.");
  const first = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  const id = record && (record.id || Object.keys(state.swaps)[0]);
  const second = await startPending({ fresh: false, receipt: null });
  const status = (funded) =>
    "0x" + [funded ? 1 : 0, 0, 0, 0].map((value) => BigInt(value).toString(16).padStart(64, "0")).join("");
  let funded = false;
  const api = createSwaps({
    mode: "live",
    xmrNetwork: "stagenet",
    logs: async () => [],
    call: async () => status(funded),
  });
  const before = id ? await api.reconcileFunding({ id }) : null;
  funded = true;
  const after = id ? await api.reconcileFunding({ id }) : null;
  if (
    first.result &&
    first.result.code === "unknown" &&
    first.result.params &&
    first.result.params.step === "lock" &&
    first.result.params.why === "unclassified" &&
    first.sent === 1 &&
    record &&
    record.escrow &&
    record.escrow.sendAttempted === true &&
    record.escrow.fundingReason === "send-unknown" &&
    record.escrow.fundingPending === true &&
    second.result &&
    second.result.step === "funding-pending" &&
    second.result.reason === "hash-unrecorded" &&
    second.sent === 0 &&
    before &&
    before.state === "unknown" &&
    before.reason === "hash-unrecorded" &&
    after &&
    after.state === "funded"
  ) {
    ok(
      "a wallet that sent and threw an error without a code stays unknown, finds the deposit once mined, and never sends twice",
    );
  } else {
    bad(
      "lost wallet answer: " +
        JSON.stringify({
          code: first.result && first.result.code,
          params: first.result && first.result.params,
          record: record && record.escrow,
          step: second.result && second.result.step,
          reason: second.result && second.result.reason,
          secondSent: second.sent,
          before: before && { state: before.state, reason: before.reason },
          after: after && { state: after.state, reason: after.reason },
        }),
    );
  }
}

console.log("=== 1d2a6b) STRING-CODED TRANSPORT ERRORS FROM THE WALLET AFTER SENDING KEEP THE SEND UNKNOWN ===");
{
  const cases = [
    ["ERR_BAD_RESPONSE", "Request failed with status code 502"],
    ["ERR_NETWORK", "Network Error"],
  ];
  let allOk = true;
  const details = [];
  for (const [providerCode, message] of cases) {
    const failure = Object.assign(new Error(message), { code: providerCode });
    const first = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
    const state = loadState();
    const record = Object.values((state && state.swaps) || {})[0];
    const second = await startPending({ fresh: false, receipt: null });
    const good =
      first.result &&
      first.result.code === "wallet-not-connected" &&
      first.result.params &&
      first.result.params.step === "lock" &&
      first.result.params.why === "transport" &&
      first.result.params.providerCode === providerCode &&
      first.sent === 1 &&
      record &&
      record.escrow &&
      record.escrow.sendAttempted === true &&
      record.escrow.fundingReason === "send-unknown" &&
      record.escrow.fundingPending === true &&
      second.result &&
      second.result.step === "funding-pending" &&
      second.result.reason === "hash-unrecorded" &&
      second.sent === 0;
    if (!good) {
      allOk = false;
      details.push({
        providerCode,
        code: first.result && first.result.code,
        params: first.result && first.result.params,
        record: record && record.escrow,
        step: second.result && second.result.step,
        reason: second.result && second.result.reason,
        sent: second.sent,
      });
    }
  }
  if (allOk) {
    ok("ERR_BAD_RESPONSE and ERR_NETWORK after the wallet send keep the pending intent and do not retry blind");
  } else {
    bad("string-coded send: " + JSON.stringify(details));
  }
}

console.log("=== 1d2a7) AN EXPLICIT RETRY RELEASES ONLY AFTER THE CALLER ASKS ===");
{
  const first = await startPending({ receipt: null, nonce: 5 });
  const predicted = first.result && first.result.escrow;
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  if (!record || !record.escrow || record.escrow.sendNonce !== 5)
    bad("explicit-retry fixture: no pending record or nonce");
  else {
    delete record.escrow.fundTx;
    record.fundingPending = true;
    record.escrow = {
      ...record.escrow,
      fundingPending: true,
      fundingReason: "send-unknown",
      sendAttempted: true,
      sendNonce: 5,
      funded: false,
    };
    saveState(state);
    const second = await startPending({
      fresh: false,
      escrow: predicted,
      receipt: createdReceipt(),
      nonce: 5,
      retryUnknownSend: true,
    });
    const after = second.result && second.result.id ? (loadState().swaps || {})[second.result.id] : null;
    if (
      predicted &&
      second.result &&
      second.result.step === "xmr-incoming" &&
      second.sent === 1 &&
      after &&
      after.escrow &&
      after.escrow.fundTx === SENT_HASH &&
      after.escrow.funded === true &&
      after.escrow.sendNonce === 5
    ) {
      ok("an explicit retry sends once and keeps the recorded nonce");
    } else {
      bad(
        "explicit retry: " +
          JSON.stringify({
            step: second.result && second.result.step,
            sent: second.sent,
            record: after && after.escrow,
          }),
      );
    }
  }
}

console.log("=== 1d2b) A RETRY WITHOUT AN ORDER ID FINDS THE SALT-KEYED PENDING RECORD ===");
{
  const first = await startPending();
  const predicted = first.result && first.result.escrow;
  const pad = (v) => "0x" + String(v).replace(/^0x/, "").toLowerCase().padStart(64, "0");
  const created = {
    address: order.factory,
    topics: [ORDER_CREATED_TOPIC, pad(predicted), pad(order.locker), pad(order.claimer)],
    data: "0x" + "00".repeat(12 * 32),
  };
  const second = await startPending({
    fresh: false,
    withId: false,
    receipt: { status: "0x1", logs: [created], blockNumber: 11 },
    escrow: predicted,
  });
  if (
    predicted &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.result.escrow === predicted &&
    second.sent === 0
  ) {
    ok("the salt identifies the pending record when the relay answer has no order id");
  } else
    bad(
      "salt-keyed retry: " +
        JSON.stringify({
          predicted,
          step: second.result && second.result.step,
          escrow: second.result && second.result.escrow,
          sent: second.sent,
          code: second.result && second.result.code,
        }),
    );
}

console.log("=== 1d2c) A STALE not-sent RECORD IS CLEARED WHEN THE ESCROW IS NOT FUNDED ===");
{
  const first = await startWith(derived.makerViewHalf, order.salt);
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  const predicted = record && record.escrow && record.escrow.address;
  if (!record || !predicted)
    bad("stale not-sent fixture: " + JSON.stringify({ code: first.result && first.result.code }));
  else {
    record.fundingPending = true;
    record.escrow = { ...record.escrow, fundingPending: true, fundingReason: "not-sent" };
    delete record.escrow.fundTx;
    delete record.fundTx;
    saveState(state);
    const pad = (v) => "0x" + String(v).replace(/^0x/, "").toLowerCase().padStart(64, "0");
    const created = {
      address: order.factory,
      topics: [ORDER_CREATED_TOPIC, pad(predicted), pad(order.locker), pad(order.claimer)],
      data: "0x" + "00".repeat(12 * 32),
    };
    const second = await startPending({ fresh: false, receipt: { status: "0x1", logs: [created], blockNumber: 11 } });
    if (
      second.result &&
      second.result.step === "xmr-incoming" &&
      second.result.escrow === predicted &&
      second.sent === 1
    ) {
      ok("a not-sent record with an unfunded escrow is cleared and the retry sends once");
    } else
      bad(
        "stale not-sent retry: " +
          JSON.stringify({
            step: second.result && second.result.step,
            escrow: second.result && second.result.escrow,
            predicted,
            sent: second.sent,
            code: second.result && second.result.code,
          }),
      );
  }
}

console.log("=== 1d2c1) A NONEMPTY WRONG-LENGTH STATUS IS UNKNOWN, NOT AN EMPTY ESCROW ===");
{
  const first = await startPending();
  const state = loadState();
  const record = Object.values((state && state.swaps) || {})[0];
  const predicted = record && record.escrow && record.escrow.address;
  if (!record || !predicted)
    bad("short-status fixture: " + JSON.stringify({ code: first.result && first.result.code }));
  else {
    record.fundingPending = true;
    record.escrow = { ...record.escrow, fundingPending: true, fundingReason: "not-sent" };
    delete record.escrow.fundTx;
    delete record.fundTx;
    saveState(state);
    // One nonempty word is neither four status words nor an empty answer from an address with no code. It must
    // leave the record pending: a caller that reads it as "not funded" would clear the not-sent mark and send again.
    const second = await startPending({
      fresh: false,
      statusData: "0x" + "11".repeat(32),
      receipt: { status: "0x1", logs: [], blockNumber: 11 },
    });
    if (second.result && second.result.step === "funding-pending" && second.sent === 0) {
      ok("a nonempty wrong-length status leaves the pending record and sends nothing");
    } else
      bad(
        "short nonempty status: " +
          JSON.stringify({
            step: second.result && second.result.step,
            code: second.result && second.result.code,
            sent: second.sent,
          }),
      );
  }
}

console.log("=== 1d3) A FUNDED STATUS RESCUES A MISSING RECEIPT ===");
{
  const first = await startPending();
  const predicted = first.result && first.result.escrow;
  const second = await startPending({ fresh: false, receipt: null, funded: true, escrow: predicted });
  if (
    predicted &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.result.escrow === predicted &&
    second.sent === 0
  ) {
    ok("a funded status saves the predicted escrow when the receipt is gone");
  } else
    bad(
      "funded status fallback: " +
        JSON.stringify({
          step: second.result && second.result.step,
          escrow: second.result && second.result.escrow,
          predicted,
          sent: second.sent,
          code: second.result && second.result.code,
        }),
    );
}

console.log("=== 1d4) A FAILED REQUEST AFTER THE FIRST DEPOSIT LANDED RESUMES THE FUNDED PURCHASE ===");
{
  const failures = [
    ["person rejected", Object.assign(new Error("User rejected the request."), { code: 4001 })],
    ["gas required exceeds allowance", new Error("gas required exceeds allowance or always failing transaction")],
    [
      "cannot estimate gas ... execution reverted",
      Object.assign(
        new Error("cannot estimate gas; transaction may fail or may require manual gas limit: execution reverted"),
        { code: "UNPREDICTABLE_GAS_LIMIT" },
      ),
    ],
    [
      "insufficient funds",
      Object.assign(new Error("insufficient funds for gas * price + value"), { code: "INSUFFICIENT_FUNDS" }),
    ],
    ["wallet request pending", Object.assign(new Error("already pending"), { code: -32002 })],
  ];
  for (const [name, failure] of failures) {
    const first = await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
    const second = await startPending({ fresh: false, funded: true });
    const saved = second.result && second.result.id ? loadState().swaps[second.result.id] : null;
    if (
      first.result &&
      first.sent === 1 &&
      !first.result.step &&
      second.result &&
      second.result.step === "xmr-incoming" &&
      second.sent === 0 &&
      saved &&
      saved.escrow &&
      saved.escrow.funded === true
    ) {
      ok(name + ": a funded escrow resumes with no second send");
    } else {
      bad(
        name +
          ": " +
          JSON.stringify({
            first: first.result && (first.result.code || first.result.step),
            second: second.result && (second.result.code || second.result.step),
            reason: second.result && second.result.reason,
            sent: second.sent,
            saved: saved && saved.escrow,
          }),
      );
    }
  }
}

console.log("=== 1d4a) A MINED REVERT AFTER THE FIRST DEPOSIT LANDED RESUMES THE FUNDED PURCHASE ===");
{
  const first = await startPending({ receipt: { status: "0x0", gasUsed: "0x100", logs: [], blockNumber: 11 } });
  const second = await startPending({ fresh: false, funded: true });
  const saved = second.result && second.result.id ? loadState().swaps[second.result.id] : null;
  if (
    first.result &&
    first.result.code &&
    first.result.step === undefined &&
    second.result &&
    second.result.step === "xmr-incoming" &&
    second.sent === 0 &&
    saved &&
    saved.escrow &&
    saved.escrow.funded === true
  ) {
    ok("a reverted second deposit does not hide the first funded deposit");
  } else {
    bad(
      "reverted second deposit: " +
        JSON.stringify({
          first: first.result && (first.result.code || first.result.step),
          second: second.result && (second.result.code || second.result.step),
          reason: second.result && second.result.reason,
          sent: second.sent,
          saved: saved && saved.escrow,
        }),
    );
  }
}

console.log("=== 1d4b) A FUNDED PURCHASE RESUMES AFTER THE QUOTE EXPIRED ON A NEW CLIENT ===");
{
  const failure = Object.assign(new Error("User rejected the request."), { code: 4001 });
  await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
  const second = await startPending({ fresh: false, funded: true, orderQuote: quoteForLock(now - 120) });
  if (second.result && second.result.step === "xmr-incoming" && second.sent === 0) {
    ok("an expired quote does not stop a funded purchase from resuming after a client restart");
  } else {
    bad(
      "expired funded resume: " +
        JSON.stringify({
          second: second.result && (second.result.code || second.result.step),
          reason: second.result && second.result.reason,
          sent: second.sent,
        }),
    );
  }
}

console.log("=== 1d4c) AN UNREADABLE ESCROW HOLDS THE FUNDED PURCHASE WITHOUT A TRANSACTION ===");
{
  const failure = Object.assign(new Error("User rejected the request."), { code: 4001 });
  await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
  const unread = await startPending({ fresh: false, statusThrows: true });
  const readable = await startPending({ fresh: false, funded: true });
  if (
    unread.result &&
    unread.result.step === "funding-pending" &&
    unread.result.reason === "escrow-unreadable" &&
    unread.sent === 0 &&
    readable.result &&
    readable.result.step === "xmr-incoming" &&
    readable.sent === 0
  ) {
    ok("an unreadable escrow holds start and a later readable funded escrow resumes");
  } else {
    bad(
      "unreadable funded resume: " +
        JSON.stringify({
          unread: unread.result && (unread.result.code || unread.result.step),
          unreadReason: unread.result && unread.result.reason,
          unreadSent: unread.sent,
          readable: readable.result && (readable.result.code || readable.result.step),
          readableSent: readable.sent,
        }),
    );
  }
}

console.log("=== 1d4d) A PENDING ROW WITH AN UNREADABLE ESCROW STAYS PENDING AND RESUMES WHEN READABLE ===");
{
  const first = await startPending();
  const unread = await startPending({
    fresh: false,
    statusThrows: true,
    receipt: { status: "0x0", logs: [], blockNumber: 11 },
  });
  const readable = await startPending({ fresh: false, funded: true, receipt: null });
  if (
    first.result &&
    first.result.step === "funding-pending" &&
    unread.result &&
    unread.result.step === "funding-pending" &&
    unread.result.reason === "escrow-unreadable" &&
    unread.sent === 0 &&
    readable.result &&
    readable.result.step === "xmr-incoming" &&
    readable.sent === 0
  ) {
    ok("a reverted receipt with an unreadable escrow does not clear the pending row");
  } else {
    bad(
      "pending unreadable resume: " +
        JSON.stringify({
          first: first.result && (first.result.code || first.result.step),
          unread: unread.result && (unread.result.code || unread.result.step),
          unreadReason: unread.result && unread.result.reason,
          unreadSent: unread.sent,
          readable: readable.result && (readable.result.code || readable.result.step),
          readableSent: readable.sent,
        }),
    );
  }
}

console.log("=== 1d4e) THE LOST ANSWER, RETRY REFUSAL AND LANDED DEPOSIT SEQUENCE RESUMES THE PURCHASE ===");
{
  const lost = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  const first = await startPending({ sendFailure: lost });
  const refusal = Object.assign(new Error("User rejected the request."), { code: 4001 });
  const second = await startPending({ fresh: false, retryUnknownSend: true, sendFailure: refusal });
  const third = await startPending({ fresh: false, funded: true });
  const saved = third.result && third.result.id ? loadState().swaps[third.result.id] : null;
  if (
    first.result &&
    first.sent === 1 &&
    second.result &&
    second.sent === 1 &&
    third.result &&
    third.result.step === "xmr-incoming" &&
    third.sent === 0 &&
    saved &&
    saved.escrow &&
    saved.escrow.funded === true
  ) {
    ok("a lost answer, a refused retry and a deposit that landed resume the same purchase");
  } else {
    bad(
      "lost-answer sequence: " +
        JSON.stringify({
          first: first.result && (first.result.code || first.result.step),
          second: second.result && (second.result.code || second.result.step),
          third: third.result && (third.result.code || third.result.step),
          sent: [first.sent, second.sent, third.sent],
          saved: saved && saved.escrow,
        }),
    );
  }
}

console.log("=== 1d4f) A CLAIMED OR REFUNDED ESCROW IS NOT RESUMED AS OPEN FUNDING ===");
{
  const failure = Object.assign(new Error("User rejected the request."), { code: 4001 });
  await startWith(derived.makerViewHalf, order.salt, {}, false, { failure });
  const word = (v) => BigInt(v).toString(16).padStart(64, "0");
  const statusFor = (claimed, refunded) => "0x" + [1, claimed ? 1 : 0, refunded ? 1 : 0, 0].map(word).join("");
  const claimed = await startPending({ fresh: false, statusData: statusFor(1, 0) });
  const refunded = await startPending({ fresh: false, statusData: statusFor(0, 1) });
  if (
    claimed.result &&
    claimed.result.step !== "xmr-incoming" &&
    claimed.sent === 0 &&
    refunded.result &&
    refunded.result.step !== "xmr-incoming" &&
    refunded.sent === 0
  ) {
    ok("a claimed or refunded escrow is refused, not resumed as xmr-incoming");
  } else {
    bad(
      "closed escrow resume: " +
        JSON.stringify({
          claimed: claimed.result && (claimed.result.code || claimed.result.step),
          claimedSent: claimed.sent,
          refunded: refunded.result && (refunded.result.code || refunded.result.step),
          refundedSent: refunded.sent,
        }),
    );
  }
}

console.log("=== 1f) A HALF AND A DIFFERENT POINT ARE REFUSED ===");
{
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, { viewPoint: maker.viewPoint });
  if (
    result &&
    result.code === "bad-input" &&
    result.params &&
    result.params.why === "view-half-point-mismatch" &&
    sent === 0
  ) {
    ok("a point that is not the half's point is refused");
  } else
    bad(
      "half/point mismatch: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }),
    );
}

console.log("=== 1g) CONFLICTING VIEW ALIASES ARE REFUSED ===");
{
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, { viewHalf: "0x05" });
  if (
    result &&
    result.code === "bad-input" &&
    result.params &&
    result.params.why === "conflicting-view-half" &&
    sent === 0
  ) {
    ok("two different view halves are refused");
  } else
    bad(
      "conflicting halves: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }),
    );
}

console.log("=== 1h) A QUOTE WITH ANOTHER LOCKER HALF IS REFUSED BEFORE THE SEND ===");
{
  const changed = { ...quote, commitHalfLocker: "0x" + "a1".repeat(32) };
  changed.signature = signQuoteDigest({
    crypto: primitives,
    digest: quoteDigest({ crypto: primitives, quote: changed }),
    privateKey: makerKey,
  });
  const { result, sent } = await startWith(derived.makerViewHalf, order.salt, {}, false, { quote: changed });
  if (
    result &&
    result.code === "bad-input" &&
    result.params &&
    result.params.step === "fund-order" &&
    String(result.params.why || "").includes("commitHalfLocker") &&
    sent === 0
  ) {
    ok("a quote whose locker commitment differs from the built side is refused at the money boundary");
  } else {
    bad(
      "locker-half mismatch: " + JSON.stringify({ code: result && result.code, params: result && result.params, sent }),
    );
  }
}

console.log("=== 2) ANOTHER VIEW HALF IS REFUSED BEFORE FUNDING ===");
{
  const { result, sent } = await startWith("0x04");
  if (
    result &&
    result.code === "quote-refused" &&
    result.params &&
    result.params.step === "viewHalfClaimer" &&
    sent === 0
  ) {
    ok("a foreign view half is refused before the wallet");
  } else bad("foreign half: " + JSON.stringify({ code: result && result.code, sent }));
}

console.log("=== 3) A MISSING VIEW HALF IS REFUSED, NOT INVENTED ===");
{
  const { result, sent } = await startWith("missing");
  if (result && result.code === "quote-field-unbound" && sent === 0) ok("a missing half is named");
  else bad("missing half: " + JSON.stringify({ code: result && result.code, sent }));
}

if (collapsedReceiptWaits === 0) {
  bad("the receipt poll was not observed: update the fast timer or the funding wait default");
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "key view: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
