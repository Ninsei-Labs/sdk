#!/usr/bin/env node
// A SELL HAS A RECORD BEFORE THE PERSON SENDS XMR.
//
// `startSell` takes the verified relay offer, derives the same half the offer names, and stores the one-time
// address, escrow, half and expectations. A retry of the same offer returns the same record; a mismatched
// commitment is refused. Nothing is sent here.
import { createRecoveryKey, takerHalvesV2 } from "../src/recovery-key.mjs";
import { buildOwnSideFromHalves, jointAddress } from "../src/order.mjs";
import { keccak256, secp256k1 } from "../src/primitives.mjs";
import { quoteDigest, signQuoteDigest } from "../src/quoteEip712Spec.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { createRecord } from "../src/record.mjs";
import { encodeRead, encodeStatus } from "../engine/evm/escrow.js";
import { loadState, memoryStorage, saveState, setStorage } from "../engine/core/store.js";
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";
import { FACTORY_METHODS } from "../engine/evm/factory.js";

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
// THE MAKER'S DLEQ PROOF IS PART OF A VALID OFFER. A hand-written commitment without the proof is exactly the
// unproved sale #501 refuses; the fixture now builds the side that can be verified for this order.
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

// THE QUOTE IS A REAL SIGNED OBJECT, NOT A HANDBUILT LOOKALIKE. `startSell` now re-recovers the quote key from
// these fields; a fixture signed by nobody would only prove that the check runs, not that a valid offer passes.
const quoteKeyPrivate = "0x" + "11".repeat(32);
const quoteKeyPub = secp256k1.getPublicKey(Buffer.from(quoteKeyPrivate.slice(2), "hex"), false);
const quoteKey = "0x" + Buffer.from(keccak256(quoteKeyPub.slice(1)).slice(12)).toString("hex");
const baseQuote = {
  id: "oq_sell_record",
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
const problems = [];
const check = (condition, message) => {
  if (condition) console.log("  ok    " + message);
  else problems.push(message);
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
const swaps = createSwaps({ config: {}, call: read });
const accept = async () => true;
const refuseOffer = async (label, badOffer, wanted) => {
  const before = (await swaps.list()).length;
  try {
    await swaps.startSell({ offer: badOffer, recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, `${label} passed`);
  } catch (error) {
    check(wanted(error), `${label} is refused by the offer boundary`);
  }
  check((await swaps.list()).length === before, `${label} left no record`);
};
try {
  const first = await swaps.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(
    first.side === "sell" && first.escrow === escrow && first.address === offer.jointAddress,
    "the record carries the escrow and the one-time address",
  );
  check(first.xmrAmount === quote.xmrAmount && first.next === "send-xmr", "the amount and the next step are named");
  const again = await swaps.startSell({ offer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(again.resumed === true && again.id === first.id, "the same offer resumes the same record");
  // A QUOTE ID IS NOT THE ORDER IDENTITY. A different escrow with the same maker-chosen id must be a new record,
  // not a resume of the first one.
  const sameIdOtherEscrow = { ...offer, escrow: "0x" + "ee".repeat(20), jointAddress: jointText };
  const third = await swaps.startSell({ offer: sameIdOtherEscrow, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(
    third.resumed !== true && third.id !== first.id && third.escrow === sameIdOtherEscrow.escrow,
    "the same quote id with another escrow is a new record",
  );
} catch (error) {
  check(
    false,
    "startSell failed: " +
      JSON.stringify(error && (error.code || error.message)) +
      " " +
      JSON.stringify(error && error.params),
  );
}

// EACH FIELD THE RECORD COPIES FROM THE OFFER IS RE-CHECKED AT THE RECORD BOUNDARY. The relay may have verified
// these once, but the object is caller-supplied: a mutation after that verification must not become a record.
await refuseOffer(
  "a malformed joint address",
  { ...offer, jointAddress: "not-an-address" },
  (error) => error && error.code === "bad-input" && error.params && error.params.field === "offer.jointAddress",
);
await refuseOffer(
  "a valid but different joint address",
  {
    ...offer,
    escrow: "0x" + "e5".repeat(20),
    jointAddress: "59DnddZzVBCevVg9YB3zCs24DSRH4ByS2FMBafPpYxSEB6FMegQNEbtNzbLjrrEUPNAg9NhK5uMiiAZpAvENBS4D4mEPcRq",
  },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "joint-address",
);
await refuseOffer(
  "a sale offer without the maker proof",
  {
    ...offer,
    escrow: "0x" + "fa".repeat(20),
    quote: { ...quote, id: "oq_unproved_maker" },
    jointAddress: jointText,
    nodeHalf: { ...nodeHalf, proof: undefined },
  },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "maker-proof",
);
// A PROOF WITH ONE CHANGED BYTE IS THE SAME REFUSAL AS NO PROOF. The chunked verifier must reach the same verdict
// and expose no address or record.
{
  const tamperedProof = JSON.parse(JSON.stringify(nodeHalf.proof));
  const eA = String(tamperedProof.proofs[0].sig.eA);
  const last = eA.slice(-1);
  tamperedProof.proofs[0].sig.eA = eA.slice(0, -1) + (last.toLowerCase() === "0" ? "1" : "0");
  await refuseOffer(
    "a sale offer whose maker proof has one changed byte",
    {
      ...offer,
      escrow: "0x" + "fb".repeat(20),
      jointAddress: jointText,
      nodeHalf: { ...nodeHalf, proof: tamperedProof },
    },
    (error) => error && error.code === "quote-refused" && error.params && error.params.why === "maker-proof",
  );
}
// THE MAKER'S PROOF IS VERIFIED IN CHUNKS, so a sale does not freeze the page. The yield seam must be called.
{
  let turns = 0;
  const yielding = createSwaps({
    config: {},
    call: read,
    chunkOptions: {
      yieldTo: async () => {
        turns += 1;
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    },
  });
  const chunkedOffer = {
    ...offer,
    escrow: "0x" + "f2".repeat(20),
    jointAddress: jointText,
    nodeHalf,
  };
  try {
    const result = await yielding.startSell({ offer: chunkedOffer, recoveryKey: mnemonic, onRecoveryKey: accept });
    check(
      result.side === "sell" && turns >= 20,
      "the sell proof check yields through the chunked verifier before the record is returned",
    );
  } catch (error) {
    check(
      false,
      "the chunked sell start failed: " +
        JSON.stringify(error && (error.code || error.message)) +
        " " +
        JSON.stringify(error && error.params),
    );
  }
}
await refuseOffer(
  "a sale offer without the exact XMR",
  { ...offer, order: { ...order, xmrAmount: undefined }, quote: { ...quote, id: "oq_no_xmr" } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
await refuseOffer(
  "a changed order amount",
  { ...offer, order: { ...order, amount: "1000000000000000001" } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
await refuseOffer(
  "a changed order locker",
  { ...offer, order: { ...order, locker: "0x" + "a9".repeat(20) } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
await refuseOffer(
  "a changed order claimer",
  { ...offer, order: { ...order, claimer: "0x" + "b9".repeat(20) } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
await refuseOffer(
  "a changed order factory",
  { ...offer, order: { ...order, factory: "0x" + "19".repeat(20) } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
// A NEW SALE MAY ONLY USE THE FACTORY THE MANIFEST NAMES. A valid offer for another factory is not a new order;
// the refusal is named before a record or an XMR instruction exists.
{
  const foreignFactory = "0x" + "12".repeat(20);
  const foreign = createSwaps({
    config: { settlement: { chain: { escrow: { address: foreignFactory } } } },
    call: read,
  });
  let refused = null;
  try {
    await foreign.startSell({
      offer: {
        ...offer,
        escrow: "0x" + "fc".repeat(20),
        quote: { ...quote, id: "oq_foreign_factory" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
  } catch (error) {
    refused = error;
  }
  check(
    refused && refused.code === "quote-factory-mismatch" && refused.params && refused.params.step === "factory",
    "a new sale at a factory outside the manifest is refused",
  );
  // The same offer at the manifest factory passes only when the factory predicts THIS escrow for the order.
  const pinned = createSwaps({
    config: { settlement: { chain: { escrow: { address: order.factory } } } },
    call: async (args) =>
      args.data.startsWith(FACTORY_METHODS.predict) ? "0x" + bytes("0x" + "fd".repeat(20)) : read(args),
  });
  const pinnedOffer = {
    ...offer,
    escrow: "0x" + "fd".repeat(20),
    quote: { ...quote, id: "oq_current_factory" },
    jointAddress: jointText,
  };
  const accepted = await pinned.startSell({ offer: pinnedOffer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(
    accepted && accepted.next === "send-xmr" && accepted.escrow === pinnedOffer.escrow,
    "a sale at the manifest factory passes with its predicted escrow",
  );
  let wrongEscrow = null;
  const wrongPredict = createSwaps({
    config: { settlement: { chain: { escrow: { address: order.factory } } } },
    call: async (args) =>
      args.data.startsWith(FACTORY_METHODS.predict) ? "0x" + bytes("0x" + "ee".repeat(20)) : read(args),
  });
  try {
    await wrongPredict.startSell({
      offer: {
        ...offer,
        escrow: "0x" + "fb".repeat(20),
        quote: { ...quote, id: "oq_wrong_factory_escrow" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
  } catch (error) {
    wrongEscrow = error;
  }
  check(
    wrongEscrow &&
      wrongEscrow.code === "quote-refused" &&
      wrongEscrow.params &&
      wrongEscrow.params.why === "escrow-not-from-factory",
    "a funded escrow the current factory did not predict is refused",
  );
}
// THE BUY PATH HAS THE SAME GATE. A buyer that obtained a quote out of band must not fund an order whose factory
// the manifest does not name.
{
  const foreignFactory = "0x" + "12".repeat(20);
  const buyer = createSwaps({
    config: { settlement: { chain: { escrow: { address: order.factory } } } },
    xmrNetwork: XMR_NETWORK,
    call: read,
  });
  let refused = null;
  try {
    await buyer.start({
      side: "buy",
      receiveTo: jointText,
      quote,
      orderQuote: quote,
      recoveryKey: mnemonic,
      recoverySalt: order.salt,
      order: { ...order, factory: foreignFactory },
    });
  } catch (error) {
    refused = error;
  }
  check(
    refused && refused.code === "quote-factory-mismatch" && refused.params && refused.params.step === "factory",
    "a new buy at a factory outside the manifest is refused",
  );
}
await refuseOffer(
  "a changed order deadline",
  { ...offer, order: { ...order, readyBy: order.readyBy + 1 } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
await refuseOffer(
  "a changed order t1",
  { ...offer, order: { ...order, t1: order.t1 + 1 } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
await refuseOffer(
  "a changed recovery salt",
  { ...offer, recovery: { ...offer.recovery, salt: "0x" + "55".repeat(32) } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "terms",
);
await refuseOffer(
  "a replaced quote signature",
  { ...offer, orderQuote: null, quote: { ...quote, signature: "0x" + "55".repeat(65) } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "signature",
);
await refuseOffer(
  "a signed copy that disagrees",
  { ...offer, orderQuote: { ...quote, amount: "2" } },
  (error) => error && error.code === "quote-refused" && error.params && error.params.why === "offer-changed",
);
await refuseOffer(
  "a signed copy with another factory",
  { ...offer, orderQuote: { ...quote, factory: "0x" + "19".repeat(20) } },
  (error) =>
    error &&
    error.code === "quote-refused" &&
    error.params &&
    error.params.why === "offer-changed" &&
    error.params.field === "factory",
);

try {
  const changedQuote = signQuote({ commitHalfClaimer: "0x" + "00".repeat(32) });
  await swaps.startSell({
    offer: { ...offer, quote: changedQuote, orderQuote: changedQuote },
    recoveryKey: mnemonic,
    onRecoveryKey: accept,
  });
  check(false, "a changed offer passed a retry");
} catch (error) {
  check(
    error && error.code === "quote-refused" && error.params && error.params.why === "offer-changed",
    "a changed offer is refused instead of resumed",
  );
}
try {
  const otherQuote = signQuote({ id: "oq_sell_other", commitHalfClaimer: "0x" + "00".repeat(32) });
  const other = {
    ...offer,
    quote: otherQuote,
    orderQuote: otherQuote,
    escrow: "0x" + "e0".repeat(20),
    jointAddress: jointText,
  };
  await swaps.startSell({ offer: other, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(false, "a foreign commitment passed");
} catch (error) {
  check(
    error && error.code === "quote-refused" && error.params && error.params.why === "commitment",
    "a foreign commitment is refused",
  );
}

// THE WHOLE COMMITMENT IS THE IDENTITY. A quote that matches only the low 160 bits is a different commitment;
// `findSwaps` compares all 32 bytes, so accepting this record would make the sale invisible to a words search.
{
  const sameLow = "0x" + "ff".repeat(12) + ownCommit.slice(2).slice(24);
  try {
    const highQuote = signQuote({ id: "oq_high_bits", commitHalfClaimer: sameLow });
    await swaps.startSell({
      offer: { ...offer, escrow: "0x" + "f1".repeat(20), quote: highQuote, orderQuote: highQuote },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "a high-bit commitment passed");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "commitment",
      "a commitment that differs above the low 160 bits is refused",
    );
  }
}

// A RELAY ANSWER IS NOT A FUNDED ESCROW: the gate must refuse before the person sees "send-xmr".
const gateRead =
  (statusWord, slotOverride = {}) =>
  async ({ data }) => {
    if (data === encodeStatus()) return "0x" + word(statusWord) + word(0) + word(0) + word(0);
    const answer = slotOverride[data] || slotReads[data];
    if (!answer) throw new Error("unexpected chain read " + data);
    return "0x" + answer;
  };
const gateOffer = {
  ...offer,
  escrow: "0x" + "ef".repeat(20),
  quote: { ...quote, id: "oq_gate" },
  jointAddress: jointText,
};
try {
  const unfunded = createSwaps({ config: {}, call: gateRead(0) });
  await unfunded.startSell({ offer: gateOffer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(false, "an unfunded escrow passed the send gate");
} catch (error) {
  check(
    error && error.code === "quote-refused" && error.params && error.params.why === "escrow-not-open",
    "an unfunded escrow is refused before send-xmr",
  );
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
    await chainGate.startSell({
      offer: {
        ...gateOffer,
        escrow: "0x" + "fb".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_clock" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "a close deadline passed under the chain clock");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "deadline-too-close",
      "the chain timestamp closes the sale deadline",
    );
  }
  check(
    seenBlocks.length > 0 && seenBlocks.every((block) => block === "0x7b"),
    "status, deadlines and slots were read at one block",
  );
}
// THE NODE'S LEAD, NOT THE LOCAL 1200 s. A quote that advertises 2400..3000 s leaves 1800 s; 1500 s left is
// already inside the node's lead and must not produce send-xmr.
{
  const nodeWindow = { side: "bid", readyMinSeconds: 2_400, readyMaxSeconds: 3_000 };
  const windowed = createSwaps({ config: {}, call: gateRead(1), now: () => (order.readyBy - 1_500) * 1000 });
  try {
    await windowed.startSell({
      offer: {
        ...gateOffer,
        escrow: "0x" + "f9".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_node_lead" },
        readyWindow: nodeWindow,
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "a 1500 s window passed under the node's 1800 s lead");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "deadline-too-close",
      "the node's lead closes the sale send window",
    );
  }
}
// A MISSING NODE WINDOW IS NOT A LOCAL LEAD. A fresh sale with no signed window must refuse by name before send-xmr.
{
  const missing = {
    ...offer,
    escrow: "0x" + "f8".repeat(20),
    quote: { ...quote, id: "oq_gate_no_window" },
    jointAddress: jointText,
  };
  delete missing.readyWindow;
  const noWindow = createSwaps({ config: {}, call: gateRead(1), now: () => (order.readyBy - 1_500) * 1000 });
  try {
    await noWindow.startSell({ offer: missing, recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "a sale without the node's window produced send-xmr");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "sale-lead-unknown",
      "a missing node lead is refused by name",
    );
  }
  check(!(await noWindow.list()).some((swap) => swap.escrow === missing.escrow), "a missing lead left no record");
}

// A SIGHTING CLOSES THE SEND INSTRUCTION, fresh or resumed. The decision already has the payment; no second send.
{
  const arrival = {
    seen: true,
    state: "arrived",
    txid: "ab".repeat(32),
    amountAtomic: order.amount,
    amountRule: "exact",
    amountComparison: "exact",
    confirmations: 10,
    needConfirmations: 10,
  };
  const sighted = createSwaps({ config: {}, call: gateRead(1), now: () => (order.readyBy - 2_000) * 1000 });
  const sightedOffer = {
    ...offer,
    escrow: "0x" + "f7".repeat(20),
    quote: { ...offer.quote, id: "oq_gate_sighted" },
    jointAddress: jointText,
  };
  const first = await sighted.startSell({ offer: sightedOffer, recoveryKey: mnemonic, onRecoveryKey: accept });
  check(first.next === "send-xmr", "a sale without a sighting still asks for the first send");
  try {
    await sighted.startSell({ offer: sightedOffer, arrival, recoveryKey: mnemonic, onRecoveryKey: accept });
    check(false, "a resumed sighted sale produced send-xmr");
  } catch (error) {
    check(
      error &&
        error.code === "quote-refused" &&
        error.params &&
        error.params.why === "claim-window-opens" &&
        error.params.decision &&
        error.params.decision.untilSec === order.readyBy,
      "a resumed sighted sale waits for the claim window",
    );
  }
  const fresh = createSwaps({ config: {}, call: gateRead(1), now: () => (order.readyBy - 2_000) * 1000 });
  try {
    await fresh.startSell({
      offer: {
        ...offer,
        escrow: "0x" + "f5".repeat(20),
        quote: { ...offer.quote, id: "oq_gate_fresh_sighted" },
        jointAddress: jointText,
      },
      arrival,
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "a fresh sighted sale produced send-xmr");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "claim-window-opens",
      "a fresh sighted sale waits for the claim window",
    );
  }
}

// A MARKED ORDER HAS NOTHING TO SEND, and a device clock ahead of the chain narrows the same send window.
{
  const marked = createSwaps({ config: {}, call: gateRead(1, { [encodeRead("ready")]: word(1) }) });
  const markedResult = await marked.startSell({
    offer: {
      ...gateOffer,
      escrow: "0x" + "fe".repeat(20),
      quote: { ...gateOffer.quote, id: "oq_gate_ready" },
      jointAddress: jointText,
    },
    recoveryKey: mnemonic,
    onRecoveryKey: accept,
  });
  check(
    markedResult && markedResult.next === "claim",
    "an already marked order keeps its record and moves to the claim",
  );
  const fastDevice = createSwaps({
    config: {},
    call: read,
    now: () => (order.readyBy - 1_000) * 1000,
    evmBlock: async () => ({ number: 123, timestamp: order.readyBy - 1_500 }),
  });
  try {
    await fastDevice.startSell({
      offer: {
        ...gateOffer,
        escrow: "0x" + "ff".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_device" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "a fast device clock passed the sale send gate");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "deadline-too-close",
      "a device clock ahead of the chain closes the send window",
    );
  }
  const stale = createSwaps({
    config: {},
    call: read,
    now: () => (order.readyBy - 1_000) * 1000,
    evmBlock: async () => ({ number: 123, timestamp: order.readyBy - 2_000 }),
  });
  try {
    await stale.startSell({
      offer: {
        ...gateOffer,
        escrow: "0x" + "f0".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_stale" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "a stale escrow passed the sale send gate");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "escrow-stale",
      "a stale escrow is named instead of passing",
    );
  }
  const readyBroken = async ({ data }) => {
    if (data === encodeRead("ready")) throw new Error("rpc unavailable");
    return read({ data });
  };
  try {
    await createSwaps({ config: {}, call: readyBroken }).startSell({
      offer: {
        ...gateOffer,
        escrow: "0x" + "f1".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_ready_unread" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "an unreadable ready mark passed the sale send gate");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "ready-unreadable",
      "an unreadable ready mark is a named refusal",
    );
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
    const result = await walletGate.startSell({
      offer: {
        ...gateOffer,
        escrow: "0x" + "fc".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_wallet" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      wallet,
      onRecoveryKey: accept,
    });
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
    await nanClock.startSell({
      offer: {
        ...gateOffer,
        escrow: "0x" + "fd".repeat(20),
        quote: { ...gateOffer.quote, id: "oq_gate_nan" },
        jointAddress: jointText,
      },
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    check(false, "a NaN clock passed the sale gate");
  } catch (error) {
    check(
      error && error.code === "quote-refused" && error.params && error.params.why === "clock-unreadable",
      "a NaN clock is refused, not replaced with Date.now()",
    );
  }
}

try {
  const slotsRead = gateRead(1, { [encodeRead("commitHalfLocker")]: bytes("0x" + "00".repeat(32)) });
  const wrongSlots = createSwaps({ config: {}, call: slotsRead });
  await wrongSlots.startSell({
    offer: {
      ...gateOffer,
      escrow: "0x" + "fa".repeat(20),
      quote: { ...gateOffer.quote, id: "oq_gate_slots" },
      jointAddress: jointText,
    },
    recoveryKey: mnemonic,
    onRecoveryKey: accept,
  });
  check(false, "a foreign locker commitment passed the send gate");
} catch (error) {
  check(
    error && error.code === "contract-reverted" && error.params && error.params.step === "send-xmr",
    "a mismatch between escrow slots and the verified offer is refused",
  );
}

// A SELL MUST NOT HAND OUT THE ONE-TIME ADDRESS BEFORE THE KEY IS SAVED. A fresh mnemonic and a fresh storage make
// the backup prompt unavoidable; a declined answer stops before any record reaches send-xmr.
{
  setStorage(memoryStorage());
  const fresh = createRecoveryKey();
  try {
    await createSwaps({ config: {}, call: read }).startSell({
      offer,
      recoveryKey: fresh.mnemonic,
      onRecoveryKey: async () => false,
    });
    check(false, "a declined sell backup passed");
  } catch (error) {
    check(error && error.code === "recovery-declined", "a declined sell backup is refused");
  }
}

// A SALE SHOWS ITS OWN TWO AMOUNTS IN WHOLE COINS, WITH EXACT ATOMS BESIDE THEM.
{
  setStorage(memoryStorage());
  const saleQuote = signQuote({
    id: "oq_sell_own_amounts",
    fee: "5000000000000000",
    claimTip: "1000000000000000",
  });
  const amountsOffer = {
    ...offer,
    escrow: "0x" + "e9".repeat(20),
    quote: saleQuote,
    orderQuote: saleQuote,
    jointAddress: jointText,
  };
  const checkSale = (label, state) =>
    check(
      state &&
        state.direction === "sell" &&
        state.pay &&
        state.pay.token === "XMR" &&
        state.pay.amount === 1 &&
        state.pay.atoms === "1000000000000" &&
        state.get &&
        state.get.xmr === null &&
        state.get.eth === 0.994 &&
        state.get.atoms === "994000000000000000",
      label,
    );
  try {
    const first = await createSwaps({ config: {}, call: read }).startSell({
      offer: amountsOffer,
      recoveryKey: mnemonic,
      onRecoveryKey: accept,
    });
    const stored = loadState();
    const record = stored.swaps[first.id];
    check(
      record && record.payToken === "XMR" && record.payAmount === 1 && record.xmrAmount === 1,
      "the sale record stores XMR as the paid amount",
    );
    checkSale(
      "a sale says 1 XMR given and 0.994 ETH received in get",
      await createSwaps({ config: {}, call: read }).get(first.id),
    );
    const listed = (await createSwaps({ config: {}, call: read }).list()).find((item) => item.id === first.id);
    checkSale("a sale says the same amounts in list", listed);
    checkSale(
      "a sale keeps the same amounts after a reload",
      await createSwaps({ config: {}, call: read }).get(first.id),
    );
    // A RECORD SAVED BEFORE THE CHANGE (0.68.1): ETH token and wei payAmount, with its signed quote.
    record.payToken = "ETH";
    record.payAmount = saleQuote.amount;
    saveState(stored);
    checkSale(
      "an old sale record with its signed quote shows the corrected amounts",
      await createSwaps({ config: {}, call: read }).get(first.id),
    );
    // WITHOUT A QUOTE OR EXACT XMR FIELDS THE OLD RECORD SHOWS NO AMOUNTS; IT NEVER SHOWS THE OLD WEI PAY SIDE.
    delete record.quote;
    delete record.orderQuote;
    if (record.escrow) {
      delete record.escrow.xmrAmount;
      delete record.escrow.expectedAtomic;
    }
    if (record.order) delete record.order.xmrAmount;
    delete record.expectedAtomic;
    record.xmrAmount = null;
    record.payToken = "ETH";
    record.payAmount = saleQuote.amount;
    saveState(stored);
    const bare = await createSwaps({ config: {}, call: read }).get(first.id);
    check(
      bare &&
        bare.pay &&
        bare.pay.token === "XMR" &&
        bare.pay.amount === null &&
        bare.pay.atoms === null &&
        bare.get &&
        bare.get.xmr === null &&
        bare.get.eth === null &&
        bare.get.atoms === null,
      "an old sale record without a quote shows no amounts instead of the old wei value",
    );
  } catch (error) {
    check(
      false,
      "sale amounts failed: " +
        JSON.stringify(error && (error.code || error.message)) +
        " " +
        JSON.stringify(error && error.params),
    );
  }
}

// A PURCHASE KEEPS ITS EXISTING WHOLE-COIN VALUES AND GAINS EXACT ATOMS.
{
  setStorage(memoryStorage());
  const purchase = createRecord(
    {
      side: "buy",
      chainMode: "live",
      network: "421614",
      moneroNetwork: XMR_NETWORK,
      payToken: "eth",
      payAmount: 1.005,
      xmrAmount: 1,
      expectedAtomic: "1000000000000",
      rate: 0,
      fee: 0,
      createdAt: new Date(0).toISOString(),
    },
    { side: own.side },
  );
  const state = await createSwaps({ config: {}, call: read }).get(purchase.swap.id);
  check(
    state &&
      state.direction === "buy" &&
      state.pay &&
      state.pay.token === "eth" &&
      state.pay.amount === 1.005 &&
      state.pay.atoms === "1005000000000000000" &&
      state.get &&
      state.get.xmr === 1 &&
      state.get.atoms === "1000000000000",
    "a purchase says 1.005 ETH given and 1 XMR received, with exact atoms",
  );
  const lossy = createRecord(
    {
      side: "buy",
      chainMode: "live",
      network: "421614",
      moneroNetwork: XMR_NETWORK,
      payToken: "eth",
      payAmount: "0.12345678901234567890",
      xmrAmount: 1,
      expectedAtomic: "1000000000000",
      rate: 0,
      fee: 0,
      createdAt: new Date(0).toISOString(),
    },
    { side: own.side },
  );
  const lossyState = await createSwaps({ config: {}, call: read }).get(lossy.swap.id);
  check(
    lossyState && lossyState.pay && lossyState.pay.atoms === null,
    "a purchase pay amount that lost digits does not claim exact atoms",
  );
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("FAILED: " + problems.length + " problem(s)");
  process.exit(1);
}
console.log("PASSED: a sell record is made from the verified offer and survives a retry");
