// CANONICAL ORDER CONTEXT - what the DLEQ proof binds to.
// It is built FROM THE ORDER FIELDS and identically everywhere (app, provider node, any verifier), so a
// proof can be checked from the on-chain order alone (docs 27, section 11).
// It holds only the ORDER CONDITIONS known before any proof: network, factory, depositor, claimer, amount,
// deadlines and salt. Commitments and points are NOT here - they appear only WITH the proof, so binding them
// would make the order circular. They are pinned separately in the order's termsHash.
// The escrow address is not here either: it is a CREATE2 consequence, not an input.
// CONTEXT VERSION. The prefix separates the context from any other signature or proof; the field set may change
// only together with the version. v2 changed the field set; v3 changed the DLEQ call hash (SHA3-512 wide
// reduction instead of keccak256), so a v2 proof does not verify under v3. v4 is bid-only: it replaces `amount`
// with the exact `xmrAmount`, so a v3 bid proof never verifies under it.
export const ORDER_CONTEXT_VERSION = "ninsei-order-v3";
// A BID BINDS THE XMR THE SELLER ENTERED, NOT THE ETH THE MAKER WILL FUND. The floor is a request field and a check,
// not part of this proof: a client rebuilding the context from the funded chain order sees the actual ETH in
// `amount`, while the exact XMR is what the chain records in `xmrAmount`. Ask/buy keeps v3 byte for byte.
export const ORDER_CONTEXT_VERSION_BID = "ninsei-order-v4";

const norm = (v) => String(v === undefined || v === null ? "" : v).trim().toLowerCase();
const dec = (v) => {
  // Numbers are turned into decimal strings: "0x10" and "16" are the same number, and leaving them as
  // received would give different contexts for one order and break the proof for no reason.
  if (typeof v === "bigint") return v.toString(10);
  if (typeof v === "number") return String(Math.trunc(v));
  const s = norm(v);
  if (s.startsWith("0x")) return BigInt(s).toString(10);
  return s;
};

// Fields are listed EXPLICITLY in a fixed order. The order is part of the protocol: rearranging it
// invalidates all issued quotes for the order at once.
const FIELDS = [
  "chainId",            // network: the same order on different networks is a different order
  "factory",            // which factory creates the escrow
  "locker",             // who deposits ETH
  "claimer",            // whom the contract pays
  "amount",             // amount in wei
  "readyBy",            // readiness deadline
  "t1",                 // settlement deadline
  "salt",               // order salt
];

// A BID HAS NO SEPARATE ETH FIELD IN THE PROOF. `xmrAmount` replaces `amount` in the same position; the request's
// ETH floor and the maker's actual ETH are checked outside the proof.
const BID_FIELDS = [
  "chainId",
  "factory",
  "locker",
  "claimer",
  "xmrAmount",
  "readyBy",
  "t1",
  "salt",
];

export function orderContextString(order, { side = null, xmrAmount = null } = {}) {
  if (!order || typeof order !== "object") throw new Error("order context needs an object with the order fields");
  // The chain order names its side as locker/claimer; a caller knows the wire side as ask/bid. An explicit side
  // wins, so a bid can be built before the order exists on chain, and an ask can never be mistaken for one.
  const bid = side === null || side === undefined
    ? String(order.side || "").trim().toLowerCase() === "claimer"
    : String(side).toLowerCase() === "bid";
  const fields = bid ? BID_FIELDS : FIELDS;
  const values = bid
    ? { ...order, xmrAmount: xmrAmount === null || xmrAmount === undefined ? order.xmrAmount : xmrAmount }
    : order;
  const missing = fields.filter((f) => values[f] === undefined || values[f] === null || values[f] === "");
  if (missing.length) throw new Error("order context is missing fields: " + missing.join(", "));
  if (bid && BigInt(dec(values.xmrAmount)) <= 0n) throw new Error("order context needs a positive xmrAmount");
  return (bid ? ORDER_CONTEXT_VERSION_BID : ORDER_CONTEXT_VERSION) + "|" + fields.map((f) => dec(values[f])).join("|");
}
