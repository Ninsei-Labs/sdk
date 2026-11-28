#!/usr/bin/env node
// A SELL HAS A RECORD BEFORE THE PERSON SENDS XMR.
//
// `startSell` takes the verified relay offer, derives the same half the offer names, and stores the one-time
// address, escrow, half and expectations. A retry of the same offer returns the same record; a mismatched
// commitment is refused. Nothing is sent here.
import { createRecoveryKey, takerHalvesV2 } from "../src/recovery-key.mjs";
import { buildOwnSideFromHalves } from "../src/order.mjs";
import { keccak256, secp256k1 } from "../src/primitives.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { encodeRead, encodeStatus } from "../engine/evm/escrow.js";

const order = {
  chainId: 421614,
  factory: "0x" + "11".repeat(20),
  locker: "0x" + "a1".repeat(20),
  claimer: "0x" + "b2".repeat(20),
  amount: "1000000000000000000",
  readyBy: 1_800_000_000,
  t1: 1_800_003_600,
  salt: "0x" + "44".repeat(32),
  asset: "ETH",
};
const mnemonic = createRecoveryKey().mnemonic;
const derived = takerHalvesV2({ mnemonic, chainId: order.chainId, factory: order.factory, salt: order.salt });
const own = buildOwnSideFromHalves(order, { spendHalf: derived.spendHalf, viewHalf: derived.viewHalf });
const ownCommit = "0x" + Buffer.from(keccak256(secp256k1.Point.fromHex(own.side.proof.XA).toBytes(false).slice(1))).toString("hex");
const escrow = "0x" + "dd".repeat(20);
const quote = {
  id: "oq_sell_record", provider: order.locker, factory: order.factory,
  locker: order.locker, claimer: order.claimer, chainId: order.chainId,
  amount: order.amount, xmrAmount: "1000000000000", claimTip: "0", commitHalfLocker: "0x" + "a1".repeat(32), edPointLocker: "0x" + "a2".repeat(32), edViewPointLocker: "0x" + "a3".repeat(32),
  edPointClaimer: own.spendPoint, commitHalfClaimer: ownCommit,
};
const offer = {
  order,
  quote,
  orderQuote: { ...quote, signature: "0x" + "55".repeat(65) },
  nodeHalf: { commitHalf: "0x" + "77".repeat(32), edPoint: "0x" + "88".repeat(32) },
  edViewPointClaimer: own.viewPoint,
  edViewPointLocker: "0x" + "99".repeat(32),
  jointAddress: "52TsoaDECj3P6WFzmChWEq6WMLf9gYp831b76bRNzFN4EMDgNXuxDQXY8hRcmncmMMF3o5bYqFeTEbzPQ3joqdABAeGwY3z",
  escrow,
  context: "sell-record",
  recovery: { kind: "salt-v2", salt: order.salt },
  viewHalfClaimer: derived.makerViewHalf,
};
const problems = [];
const check = (condition, message) => { if (condition) console.log("  ok    " + message); else problems.push(message); };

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
const swaps = createSwaps({ config: {}, call: read });
const accept = async () => true;
try {
  const first = await swaps.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(first.side === "sell" && first.escrow === escrow && first.address === offer.jointAddress,
    "the record carries the escrow and the one-time address");
  check(first.xmrAmount === quote.xmrAmount && first.next === "send-xmr", "the amount and the next step are named");
  const again = await swaps.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(again.resumed === true && again.id === first.id, "the same offer resumes the same record");
  // A QUOTE ID IS NOT THE ORDER IDENTITY. A different escrow with the same maker-chosen id must be a new record,
  // not a resume of the first one.
  const sameIdOtherEscrow = { ...offer, escrow: "0x" + "ee".repeat(20), jointAddress: "5" + "A".repeat(94) };
  const third = await swaps.startSell({ offer: sameIdOtherEscrow, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(third.resumed !== true && third.id !== first.id && third.escrow === sameIdOtherEscrow.escrow,
    "the same quote id with another escrow is a new record");
} catch (error) {
  check(false, "startSell failed: " + JSON.stringify(error && (error.code || error.message)) + " " + JSON.stringify(error && error.params));
}

try {
  await swaps.startSell({ offer: { ...offer, quote: { ...quote, commitHalfClaimer: "0x" + "00".repeat(32) } }, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(false, "a changed offer passed a retry");
} catch (error) {
  check(error && error.code === "quote-refused" && error.params && error.params.why === "offer-changed",
    "a changed offer is refused instead of resumed");
}

try {
  const other = { ...offer, quote: { ...quote, id: "oq_sell_other", commitHalfClaimer: "0x" + "00".repeat(32) },
    escrow: "0x" + "e0".repeat(20), jointAddress: "5" + "A".repeat(94) };
  await swaps.startSell({ offer: other, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(false, "a foreign commitment passed");
} catch (error) {
  check(error && error.code === "quote-refused" && error.params && error.params.why === "commitment",
    "a foreign commitment is refused");
}

// THE WHOLE COMMITMENT IS THE IDENTITY. A quote that matches only the low 160 bits is a different commitment;
// `findSwaps` compares all 32 bytes, so accepting this record would make the sale invisible to a words search.
{
  const sameLow = "0x" + "ff".repeat(12) + ownCommit.slice(2).slice(24);
  try {
    await swaps.startSell({ offer: { ...offer, escrow: "0x" + "f1".repeat(20),
      quote: { ...quote, id: "oq_high_bits", commitHalfClaimer: sameLow } }, recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "a high-bit commitment passed");
  } catch (error) {
    check(error && error.code === "quote-refused" && error.params && error.params.why === "commitment",
      "a commitment that differs above the low 160 bits is refused");
  }
}

// A RELAY ANSWER IS NOT A FUNDED ESCROW: the gate must refuse before the person sees "send-xmr".
const gateRead = (statusWord, slotOverride = {}) => async ({ data }) => {
  if (data === encodeStatus()) return "0x" + word(statusWord) + word(0) + word(0) + word(0);
  const answer = slotOverride[data] || slotReads[data];
  if (!answer) throw new Error("unexpected chain read " + data);
  return "0x" + answer;
};
const gateOffer = { ...offer, escrow: "0x" + "ef".repeat(20), quote: { ...quote, id: "oq_gate" },
  jointAddress: "5" + "B".repeat(94) };
try {
  const unfunded = createSwaps({ config: {}, call: gateRead(0) });
  await unfunded.startSell({ offer: gateOffer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(false, "an unfunded escrow passed the send gate");
} catch (error) {
  check(error && error.code === "quote-refused" && error.params && error.params.why === "escrow-not-open",
    "an unfunded escrow is refused before send-xmr");
}
// THE SALE GATE READS ONE BLOCK AND USES THE CHAIN'S TIME. A device clock far from the chain must not make a
// close deadline look open, and status, deadlines and slots must all be read at the same block.
{
  const seenBlocks = [];
  const atBlock = async ({ data, block }) => {
    seenBlocks.push(block);
    return read({ data });
  };
  const chainGate = createSwaps({
    config: {},
    call: atBlock,
    evmBlock: async () => ({ number: 123, timestamp: order.readyBy - 100 }),
  });
  try {
    await chainGate.startSell({ offer: { ...gateOffer, escrow: "0x" + "fb".repeat(20),
      quote: { ...gateOffer.quote, id: "oq_gate_clock" }, jointAddress: "5" + "D".repeat(94) },
      recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "a close deadline passed under the chain clock");
  } catch (error) {
    check(error && error.code === "quote-refused" && error.params && error.params.why === "deadline-too-close",
      "the chain timestamp closes the sale deadline");
  }
  check(seenBlocks.length > 0 && seenBlocks.every((block) => block === "0x7b"),
    "status, deadlines and slots were read at one block");
}
// A MARKED ORDER HAS NOTHING TO SEND, and a device clock ahead of the chain narrows the same send window.
{
  const marked = createSwaps({ config: {}, call: gateRead(1, { [encodeRead("ready")]: word(1) }) });
  const markedResult = await marked.startSell({ offer: { ...gateOffer, escrow: "0x" + "fe".repeat(20),
    quote: { ...gateOffer.quote, id: "oq_gate_ready" }, jointAddress: "5" + "G".repeat(94) },
    recoveryKey: mnemonic, onRecoveryKey: accept });
  check(markedResult && markedResult.next === "claim",
    "an already marked order keeps its record and moves to the claim");
  const fastDevice = createSwaps({ config: {}, call: read, now: () => (order.readyBy - 1_000) * 1000,
    evmBlock: async () => ({ number: 123, timestamp: order.readyBy - 1_500 }) });
  try {
    await fastDevice.startSell({ offer: { ...gateOffer, escrow: "0x" + "ff".repeat(20),
      quote: { ...gateOffer.quote, id: "oq_gate_device" }, jointAddress: "5" + "H".repeat(94) },
      recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "a fast device clock passed the sale send gate");
  } catch (error) {
    check(error && error.code === "quote-refused" && error.params && error.params.why === "deadline-too-close",
      "a device clock ahead of the chain closes the send window");
  }
  const stale = createSwaps({ config: {}, call: read, now: () => (order.readyBy - 1_000) * 1000,
    evmBlock: async () => ({ number: 123, timestamp: order.readyBy - 2_000 }) });
  try {
    await stale.startSell({ offer: { ...gateOffer, escrow: "0x" + "f0".repeat(20),
      quote: { ...gateOffer.quote, id: "oq_gate_stale" }, jointAddress: "5" + "I".repeat(94) },
      recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "a stale escrow passed the sale send gate");
  } catch (error) {
    check(error && error.code === "quote-refused" && error.params && error.params.why === "escrow-stale",
      "a stale escrow is named instead of passing");
  }
  const readyBroken = async ({ data }) => {
    if (data === encodeRead("ready")) throw new Error("rpc unavailable");
    return read({ data });
  };
  try {
    await createSwaps({ config: {}, call: readyBroken }).startSell({
      offer: { ...gateOffer, escrow: "0x" + "f1".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_ready_unread" }, jointAddress: "5" + "J".repeat(94) },
      recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "an unreadable ready mark passed the sale send gate");
  } catch (error) {
    check(error && error.code === "quote-refused" && error.params && error.params.why === "ready-unreadable",
      "an unreadable ready mark is a named refusal");
  }
}

// THE WALLET'S PROVIDER IS THE OTHER PATH TO THE SAME SNAPSHOT. No `evmBlock` seam: the block number comes from
// the EIP-1193 provider the wallet handed over, and the same tag goes to every escrow read.
{
  const provider = {
    request: async ({ method }) => {
      if (method === "eth_blockNumber") return "0x7b";
      if (method === "eth_getBlockByNumber") return { number: "0x7b", timestamp: order.readyBy - 3_000 };
      throw new Error("unexpected provider method " + method);
    },
  };
  const wallet = { driver: () => provider };
  const walletGate = createSwaps({ config: {}, call: read });
  try {
    const result = await walletGate.startSell({ offer: { ...gateOffer, escrow: "0x" + "fc".repeat(20),
      quote: { ...gateOffer.quote, id: "oq_gate_wallet" }, jointAddress: "5" + "E".repeat(94) },
      recoveryKey: mnemonic, wallet, onRecoveryKey: accept });
    check(result.next === "send-xmr", "the wallet provider supplies the one-block gate");
  } catch (error) {
    check(false, "wallet provider gate failed: " + JSON.stringify(error && (error.code || error.message)));
  }
}

// A CLOCK THAT IS NOT A NUMBER IS NOT A DEVICE CLOCK. The old fallback turned a NaN injected `now()` into
// Date.now(), so a caller's broken clock silently became a valid one.
{
  const nanClock = createSwaps({ config: {}, call: read, now: () => Number.NaN });
  try {
    await nanClock.startSell({ offer: { ...gateOffer, escrow: "0x" + "fd".repeat(20),
      quote: { ...gateOffer.quote, id: "oq_gate_nan" }, jointAddress: "5" + "F".repeat(94) },
      recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "a NaN clock passed the sale gate");
  } catch (error) {
    check(error && error.code === "quote-refused" && error.params && error.params.why === "clock-unreadable",
      "a NaN clock is refused, not replaced with Date.now()");
  }
}

try {
  const slotsRead = gateRead(1, { [encodeRead("commitHalfLocker")]: bytes("0x" + "00".repeat(32)) });
  const wrongSlots = createSwaps({ config: {}, call: slotsRead });
  await wrongSlots.startSell({ offer: { ...gateOffer, escrow: "0x" + "fa".repeat(20),
    quote: { ...gateOffer.quote, id: "oq_gate_slots" }, jointAddress: "5" + "C".repeat(94) }, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(false, "a foreign locker commitment passed the send gate");
} catch (error) {
  check(error && error.code === "contract-reverted" && error.params && error.params.step === "send-xmr",
    "a mismatch between escrow slots and the verified offer is refused");
}

// A SELL MUST NOT HAND OUT THE ONE-TIME ADDRESS BEFORE THE KEY IS SAVED. A fresh mnemonic and a fresh storage make
// the backup prompt unavoidable; a declined answer stops before any record reaches send-xmr.
{
  const { setStorage, memoryStorage } = await import("../engine/core/store.js");
  setStorage(memoryStorage());
  const fresh = createRecoveryKey();
  try {
    await createSwaps({ config: {}, call: read }).startSell({ offer, recoveryKey: fresh.mnemonic,
      onRecoveryKey: async () => false });
    check(false, "a declined sell backup passed");
  } catch (error) {
    check(error && error.code === "recovery-declined", "a declined sell backup is refused");
  }
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("FAILED: " + problems.length + " problem(s)");
  process.exit(1);
}
console.log("PASSED: a sell record is made from the verified offer and survives a retry");
