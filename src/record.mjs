// THE SWAP RECORD: CREATION AND OUR SIDE OF THE ORDER.
//
// What is here and what is not - and why exactly so.
//
// PRESENT: the swap record (the engine's `createSwap` - a pure state record) and OUR side of the order. When the
// order terms are given, the side is built by the ENGINE'S BUILDER (www/js/atomic/order.js): two halves, their
// public points, the DLEQ PROOF and the side's encryption key. The core does not invent its own halves: the
// proof is bound to the order terms (how much, to whom, the deadlines, the salt, the factory, the chain), so
// without them there is nothing to bind it to - and the record refuses with a code naming the field.
//
// ABSENT: the counterparty's side. Its half and point come from the order (or a sandbox stand-in is built), and
// that is exactly why the record returns nextStep: "order" and missing: ["counterparty-half"]: a recovery file
// cannot be assembled without the other half.
import { SdkError } from "./errors.mjs";
import { primitives } from "./primitives.mjs";
import * as engine from "./engine.mjs";
import { buildOwnSide, buildOwnSideFromHalves, halfHex, norm } from "./order.mjs";

/**
 * Our side. Without order terms - only the halves and their points (a shape of the record; there is no proof and
 * there cannot be: there is nothing to prove). With terms - the whole side is built by the engine's builder.
 *
 * THE HALF NAMES ARE THE ENGINE'S: the half is returned in the engine's form (BigInt), and it goes into the
 * record as a hex string, because a BigInt survives neither storage nor the recovery file's JSON.
 */
export function ownSide(order = null, known = null) {
  if (known && known.spendHalf && known.viewHalf) {
    const built = buildOwnSideFromHalves(order, known);
    return built.side;
  }
  if (order !== null && order !== undefined) {
    const built = buildOwnSide(order);
    return built.side;
  }
  const halves = engine.halves.createHalves(primitives);
  const half = halves.newHalf();
  const viewHalf = halves.newHalf();
  return { half, viewHalf, pub: halves.publicHalves(half), viewPub: halves.publicHalves(viewHalf).ed };
}

/**
 * Create the swap record and put OUR side into it.
 * The record's field names are the ones the engine reads them by (`halvesWalletOf`: half, viewHalf,
 * edPointLocker, edViewPointLocker). The counterparty's half cannot and need not be put in: it will come from
 * the order.
 */
export function createRecord(input, { order = null, side: knownSide = null, store = null } = {}) {
  if (!input || typeof input !== "object") throw new SdkError("bad-input", { field: "input" });
  const side = knownSide || ownSide(order);
  let swap = null;
  try {
    swap = engine.swap.createSwap(input, store);
  } catch {
    throw new SdkError("bad-input", { field: "input" });
  }
  const escrow = {
    ...(swap.escrow || {}),
    // THE HALVES ARE A HEX STRING (a BigInt does not survive JSON), the points are in canonical form: that is how
    // both the slot check against the chain and the address check read them.
    half: halfHex(side.half),
    viewHalf: halfHex(side.viewHalf),
    edPointLocker: norm(side.pub.ed),
    edViewPointLocker: norm(side.viewPub),
  };
  // THE XMR AMOUNT THE PROVIDER SIGNED, IN ATOMIC UNITS. The record's `xmrAmount` is a display number rounded
  // from the quote; the signed order carries the exact integer. The arrival check compares against the signed
  // figure, so it must survive the record and the recovery file unchanged (never re-derived from the display
  // number). A malformed value is a refusal before anything is saved.
  if (input.expectedAtomic !== undefined && input.expectedAtomic !== null) {
    let atomic;
    try {
      atomic = BigInt(String(input.expectedAtomic));
    } catch {
      throw new SdkError("bad-input", { field: "expectedAtomic" });
    }
    if (atomic <= 0n) throw new SdkError("bad-input", { field: "expectedAtomic" });
    escrow.expectedAtomic = atomic.toString();
  }
  // THE ORDER IDENTITY SURVIVES A RELOAD. Pending funding is resumed only for the same chain, factory and predicted
  // escrow; the salt alone does not prove that a record belongs to this start.
  if (input.chainId !== undefined && input.chainId !== null) escrow.chainId = String(input.chainId);
  if (input.factory !== undefined && input.factory !== null) escrow.factory = String(input.factory);
  // THE SIDE'S ENCRYPTION KEY - only the public one: the private one stays with the side and never enters the record.
  if (side.enc && side.enc.pub) escrow.encPub = norm(side.enc.pub);
  const record = { ...swap, escrow };
  // THE ORDER-QUOTE ID (a defect found). The engine's createSwap builds the record BY A LIST OF FIELDS, and the
  // `orderQuoteId` field is not in it: the value brought by the request was silently lost. And our service uses
  // it to tie the created escrow to the provider node's record - without it the node will not take the ETH (the
  // mark body carried quoteId: null). The screen used to set this field itself
  // (www/js/ui/views/confirm.js: swap.orderQuoteId = flow.quoteId).
  const quoteId = input && input.orderQuoteId;
  if (quoteId !== undefined && quoteId !== null && quoteId !== "") record.orderQuoteId = quoteId;
  try {
    engine.swap.saveSwap(record, store);
  } catch {
    throw new SdkError("storage-unavailable", { step: "save-swap" });
  }
  return { swap: record, side, missing: ["counterparty-half"], nextStep: "order" };
}
