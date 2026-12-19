#!/usr/bin/env node
// LOCAL LIFECYCLE SCENARIOS - fast, deterministic, no Docker or live chain.
//
// The scheduled local-stand owns the full cross-repository lifecycle. This check owns the SDK-side state that is
// cheap to drive in-process: a sell record survives a restart and a retry, a changed offer is still refused, and
// an unreadable store stops the start before a record is reported as created.
import { createRecoveryKey, takerHalvesV2 } from "../src/recovery-key.mjs";
import { buildOwnSideFromHalves, jointAddress } from "../src/order.mjs";
import { keccak256, secp256k1 } from "../src/primitives.mjs";
import { quoteDigest, signQuoteDigest } from "../src/quoteEip712Spec.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { memoryStorage, setStorage } from "../engine/core/store.js";
import { encodeRead, encodeStatus } from "../engine/evm/escrow.js";
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";

const XMR_NETWORK = "stagenet";
const order = {
  chainId: 421614,
  factory: "0x" + "11".repeat(20),
  locker: "0x" + "a1".repeat(20),
  claimer: "0x" + "b2".repeat(20),
  amount: "1000000000000000000",
  xmrAmount: "1000000000000",
  readyBy: 1_800_000_000,
  t1: 1_800_003_600,
  salt: "0x" + "44".repeat(32),
  moneroNetwork: XMR_NETWORK,
  asset: "ETH",
};
const mnemonic = createRecoveryKey().mnemonic;
const derived = takerHalvesV2({ mnemonic, chainId: order.chainId, factory: order.factory, salt: order.salt });
const own = buildOwnSideFromHalves(
  order,
  { spendHalf: derived.spendHalf, viewHalf: derived.viewHalf },
  { side: "bid", xmrAmount: order.xmrAmount },
);
const ownCommit =
  "0x" + Buffer.from(keccak256(secp256k1.Point.fromHex(own.side.proof.XA).toBytes(false).slice(1))).toString("hex");
const escrow = "0x" + "dd".repeat(20);
// A VALID OFFER CARRIES THE MAKER'S DLEQ PROOF; a hand-written point is the unproved sale the SDK must refuse.
const makerSide = buildOwnSideFromHalves(
  order,
  { spendHalf: "0x3039", viewHalf: "0x10932" },
  { side: "bid", xmrAmount: order.xmrAmount },
);
const nodeHalf = {
  commitHalf: halfCommitmentHex(12_345n, secp256k1, keccak256),
  edPoint: makerSide.spendPoint,
  proof: makerSide.side.proof,
};
const edViewPointLocker = makerSide.viewPoint;
const joint = jointAddress({
  ownSpendHalf: derived.spendHalf,
  ownViewHalf: derived.viewHalf,
  otherSpendPoint: nodeHalf.edPoint,
  otherViewPoint: edViewPointLocker,
  network: XMR_NETWORK,
});
const jointText = joint && joint.address ? joint.address : joint;
const quoteKeyPrivate = "0x" + "11".repeat(32);
const quoteKeyPub = secp256k1.getPublicKey(Buffer.from(quoteKeyPrivate.slice(2), "hex"), false);
const quoteKey = "0x" + Buffer.from(keccak256(quoteKeyPub.slice(1)).slice(12)).toString("hex");
const baseQuote = {
  id: "oq_lifecycle",
  provider: order.locker,
  quoteKey,
  registry: "0x" + "aa".repeat(20),
  cashier: "0x" + "bb".repeat(20),
  locker: order.locker,
  claimer: order.claimer,
  factory: order.factory,
  chainId: order.chainId,
  amount: order.amount,
  readyBy: order.readyBy,
  t1: order.t1,
  salt: order.salt,
  feeBps: 0,
  fee: "0",
  feeRecipient: "0x" + "cc".repeat(20),
  validUntil: order.readyBy + 600,
  nonce: "1",
  xmrAmount: "1000000000000",
  claimTip: "0",
  commitHalfLocker: nodeHalf.commitHalf,
  edPointLocker: nodeHalf.edPoint,
  edViewPointLocker,
  edPointClaimer: own.spendPoint,
  commitHalfClaimer: ownCommit,
};
const signQuote = (changes = {}) => {
  const unsigned = { ...baseQuote, ...changes };
  delete unsigned.signature;
  return {
    ...unsigned,
    signature: signQuoteDigest({
      crypto: { keccak256, secp256k1 },
      digest: quoteDigest({ crypto: { keccak256, secp256k1 }, quote: unsigned }),
      privateKey: quoteKeyPrivate,
    }),
  };
};
const quote = signQuote();
const offer = {
  order,
  quote,
  orderQuote: quote,
  nodeHalf,
  edViewPointClaimer: own.viewPoint,
  edViewPointLocker,
  jointAddress: jointText,
  escrow,
  readyWindow: { side: "bid", readyMinSeconds: 2_400, readyMaxSeconds: 3_000 },
  context: "sell-record",
  recovery: { kind: "salt-v2", salt: order.salt },
  viewHalfClaimer: derived.makerViewHalf,
};

const word = (value) => BigInt(value).toString(16).padStart(64, "0");
const bytes = (value) => String(value).replace(/^0x/, "").padStart(64, "0");
const slotReads = {
  [encodeRead("t1")]: word(order.t1),
  [encodeRead("readyBy")]: word(order.readyBy),
  [encodeRead("ready")]: word(0),
  [encodeRead("termsHash")]: "00".repeat(32),
  [encodeRead("edPointLocker")]: bytes(offer.nodeHalf.edPoint),
  [encodeRead("edPointClaimer")]: bytes(quote.edPointClaimer),
  [encodeRead("edViewPointLocker")]: bytes(offer.edViewPointLocker),
  [encodeRead("commitHalfLocker")]: bytes(offer.nodeHalf.commitHalf),
  [encodeRead("commitHalfClaimer")]: bytes(quote.commitHalfClaimer),
  [encodeStatus()]: word(1) + word(0) + word(0) + word(1_000_000_000_000_000_000n),
};
const read = async ({ data }) => {
  const answer = slotReads[data];
  if (!answer) throw new Error("unexpected chain read " + data);
  return "0x" + answer;
};

const problems = [];
const ok = (condition, message) => {
  if (condition) console.log("  ok    " + message);
  else problems.push(message);
};
const codeOf = async (work) => {
  try {
    await work();
    return null;
  } catch (error) {
    return error && error.code ? { code: error.code, params: error.params } : { code: null };
  }
};

const originalStore = memoryStorage();
setStorage(originalStore);
const firstSwaps = createSwaps({ config: {}, call: read });
const accept = async () => true;
let first = null;
try {
  first = await firstSwaps.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept });
  ok(first && first.side === "sell" && first.escrow === escrow, "the first start records the sell");
} catch (error) {
  ok(false, "first start failed: " + JSON.stringify(error && (error.code || error.message)));
}

// A RESTART IS A NEW FACADE OVER THE SAME STORAGE. It must find the durable record and resume it, not create a
// second promise for the same one-time address.
if (first) {
  const restarted = createSwaps({ config: {}, call: read });
  const again = await codeOf(async () => {
    const result = await restarted.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept });
    ok(result.resumed === true && result.id === first.id, "a restarted client resumes the same record");
    const list = await restarted.list();
    ok(list.length === 1, "a restart did not create a second record");
  });
  if (again) ok(false, "restart resume failed: " + JSON.stringify(again));
}

// THE SELL START READS THE ESCROW AND SLOTS IT WILL RELY ON. A golden trace makes the read set explicit: a
// dropped slot read is a guard that no longer checks the order.
{
  setStorage(memoryStorage());
  const trace = [];
  const tracedRead = async ({ data }) => {
    trace.push(data);
    return read({ data });
  };
  const traced = createSwaps({ config: {}, call: tracedRead });
  try {
    await traced.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept });
    const required = [
      encodeStatus(),
      encodeRead("t1"),
      encodeRead("readyBy"),
      encodeRead("ready"),
      encodeRead("termsHash"),
      encodeRead("edPointLocker"),
      encodeRead("edPointClaimer"),
      encodeRead("edViewPointLocker"),
      encodeRead("commitHalfLocker"),
      encodeRead("commitHalfClaimer"),
    ];
    const missing = required.filter((data) => !trace.includes(data));
    ok(missing.length === 0, "the sell start reads the status, deadlines and every expected slot");
  } catch (error) {
    ok(
      false,
      "traced sell start failed: " + JSON.stringify({ code: error && error.code, params: error && error.params }),
    );
  }
}

// A FAILURE IN THE ESCROW READ IS A REFUSAL BEFORE THE RECORD IS PERSISTED. The person must not see a saved
// send-xmr record for an order the SDK could not check.
{
  setStorage(memoryStorage());
  const failingRead = async ({ data }) => {
    if (data === encodeStatus()) throw new Error("rpc unavailable");
    return read({ data });
  };
  const failed = createSwaps({ config: {}, call: failingRead });
  const got = await codeOf(() => failed.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept }));
  ok(
    got && got.code === "quote-refused" && got.params && got.params.why === "escrow-unreadable",
    "an unreadable escrow is a named refusal",
  );
  const list = await failed.list();
  ok(list.length === 0, "an unreadable escrow did not leave a send-xmr record");
  setStorage(memoryStorage());
}

// A changed commitment in the same offer is not a retry: it must be refused, not silently resumed.
if (first) {
  setStorage(originalStore);
  const changedQuote = signQuote({ commitHalfClaimer: "0x" + "00".repeat(32) });
  const changed = { ...offer, quote: changedQuote, orderQuote: changedQuote };
  const got = await codeOf(() =>
    createSwaps({ config: {}, call: read }).startSell({ offer: changed, recoveryKey: mnemonic, onRecoveryKey: accept }),
  );
  ok(
    got && got.code === "quote-refused" && got.params && got.params.why === "offer-changed",
    "a changed offer is refused after a restart",
  );
}

// AN UNREADABLE STORE IS NOT AN EMPTY STORE. The start must name the failure before it can return a record.
{
  setStorage({
    get() {
      throw new Error("denied");
    },
    set() {},
    remove() {},
  });
  const unreadable = createSwaps({ config: {}, call: read });
  const got = await codeOf(() => unreadable.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept }));
  ok(
    got && got.code === "storage-unavailable" && got.params && got.params.step === "read",
    "an unreadable store is a named storage refusal",
  );
  setStorage(memoryStorage());
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("FAILED: " + problems.length + " problem(s)");
  process.exit(1);
}
console.log("PASSED: local sell lifecycle scenarios");
