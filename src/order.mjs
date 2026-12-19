// THE COUNTERPARTY'S SIDE AND THE JOINT ADDRESS.
//
// THREE CHECKS, ALL MANDATORY BEFORE SIGNING - after it there is nothing to fix:
//
//   1) the DLEQ proof stands in the CONTEXT OF THIS order: the counterparty proved for our terms, not for others.
//      The context is the same one the quote signature is bound to (see quotes.firmRelay);
//   2) the proven ed25519 point is THE VERY ONE that will go into the contract and from which the address is
//      assembled. Without this check the counterparty could prove one thing and substitute another: on our side
//      everything would look sound, and the discrepancy would surface when claiming the XMR, with nothing left to
//      fix;
//   3) the proven secp256k1 point matches `commitHalfClaimer`, the commitment the contract compares on claim and
//      refund. A proof without this comparison binds the wrong half and the escrow rejects it after the other side
//      has paid.
//
// All three are done by the engine (order.js: the verifying code is the same for us and for the counterparty). The
// core has no cryptography of its own and should not: a copy would silently drift from the original.
import { SdkError } from "./errors.mjs";
import { primitives } from "./primitives.mjs";
import * as engine from "./engine.mjs";

const builder = () => engine.order.createOrderBuilder(primitives);

/** The order context: the string the proof and the quote signature are both bound to. `side` and `xmrAmount` select
 * the bid-only v4 context; without them a chain order whose side is `claimer` is a bid, and every other order is v3. */
export function contextOf(order, options = {}) {
  if (!order || typeof order !== "object") throw new SdkError("bad-input", { field: "order" });
  try {
    return engine.orderContext.orderContextString(order, options);
  } catch {
    throw new SdkError("bad-input", { field: "order" });
  }
}

/**
 * The quote's claimer half must be the half this recovery key actually produces. Both `firmRelay` (producer) and
 * `startSell` (consumer) use this one comparison; a copy in each place would drift exactly where the escrow checks.
 * Returns `null` when it matches, otherwise the field that differs.
 */
export function claimerHalfMismatch(quote, own) {
  const bare = (value) =>
    String(value === undefined || value === null ? "" : value)
      .replace(/^0x/, "")
      .toLowerCase();
  if (!quote || !own || !own.commitHalf || bare(quote.commitHalfClaimer) !== bare(own.commitHalf)) {
    return "commitment";
  }
  if (bare(quote.edPointClaimer) !== bare(own.spendPoint)) return "spend-point";
  return null;
}

/**
 * Check the counterparty's side in the order context. It passed - return the side itself; it did not - a refusal
 * with a CODE (`quote-refused { step: "proof" }`). "Probably fine" does not exist here: the side is either proven
 * or it is not.
 */
export function verifyCounterparty({ side, order, sealed = null, ownEncPriv = null, contextOptions = {} }) {
  if (!side || typeof side !== "object") throw new SdkError("bad-input", { field: "side" });
  const context = contextOf(order, contextOptions);
  let verdict = null;
  try {
    verdict = builder().verifySide(side, context, sealed, ownEncPriv);
  } catch {
    throw new SdkError("bad-input", { field: "side" });
  }
  if (!verdict || verdict.ok !== true) {
    throw new SdkError("quote-refused", { step: "proof", why: verdict && verdict.reason ? "rejected" : "unknown" });
  }
  return side;
}

/**
 * The shared Monero address: your own spend half and the other's POINT (the same for the view key). We take the
 * same encoder the wallet uses: a second one would drift from the first where the error is visible only by
 * sending XMR.
 */
export function jointAddress({ ownSpendHalf, ownViewHalf, otherSpendPoint, otherViewPoint, network }) {
  const need = { ownSpendHalf, ownViewHalf, otherSpendPoint, otherViewPoint };
  const missing = Object.keys(need).filter((k) => need[k] === undefined || need[k] === null || need[k] === "");
  if (missing.length) throw new SdkError("bad-input", { field: "jointAddress", missing });
  try {
    return builder().jointAddress({ ownSpendHalf, ownViewHalf, otherSpendPoint, otherViewPoint, network });
  } catch {
    throw new SdkError("bad-input", { field: "jointAddress" });
  }
}

// --- THE ORDER STEP: FROM OUR SIDE TO THE JOINT ADDRESS -----------------------------------------
//
// WHY THIS IS A SINGLE CALL AND NOT THREE SEPARATE ONES. The order here IS the rule: your own side -> the
// counterparty's side (accepted and verified in THIS SAME context) -> the joint address. The address is assembled
// from YOUR half and the OTHER's point, so before the counterparty's side appears it simply does not exist - and
// refusing here is cheaper than discovering the discrepancy when claiming the XMR, with nothing left to fix.
//
// THERE IS NOT A SINGLE FORMULA OF OUR OWN HERE. The halves, the points, the DLEQ proof, the encryption key and
// the address are computed by the engine's builder (www/js/atomic/order.js) on the core's primitives. The core
// names the order and translates the result into the record's fields - exactly the names the engine reads
// (core/swap.js, halvesWalletOf).

export const norm = (h) => "0x" + String(h).replace(/^0x/i, "").toLowerCase();
// A HALF AT THE BOUNDARY IS A HEX STRING: a BigInt survives neither storage nor the recovery file
// (www/js/recovery/recoveryFile.js, bigintSafe). One form at every boundary, otherwise JSON silently loses the key.
export const halfHex = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");
const isPoint = (h) => /^0x[0-9a-f]{64}$/.test(String(h));
// THE PROVEN POINT AND THE POINT IN THE ORDER MUST BE WRITTEN IDENTICALLY. The engine compares them AS STRINGS
// (order.js, verifySide), so the record's form is part of the check, not cosmetics: without bringing both to one
// form, a correct proof would look like a discrepancy. The page does the same
// (sdk/src/swap-flow.mjs: it normalises both proof.XB and the point). One normalisation for both sides.
const sameFormAsPoint = (proof) =>
  proof && typeof proof === "object" && proof.XB ? { ...proof, XB: norm(proof.XB) } : proof;
// A POINT AT THE BOUNDARY IS IN CANONICAL FORM (0x + lowercase). The engine's points arrive WITHOUT the 0x prefix
// (that is how www/js/atomic/halves.js stores them), while the proof check compares points AS STRINGS. The
// normalisation must be SYMMETRIC: the proven point of the proof is already normalised by sameFormAsPoint, so the
// counterparty's declared point is normalised the same way - otherwise the same number written once with 0x and
// once without would give a false quote-refused { step: "proof" } on a matching proof. The page does the same
// (sdk/src/swap-flow.mjs, with0x). Not a string - then there is no point: we leave it as is, this is a refusal
// "no point", not "point in another form".
const pointForm = (v) => (typeof v === "string" && v ? norm(v) : v);

// THE COUNTERPARTY'S VIEW MATERIAL HAS TWO SPELLINGS, AND THEY MUST AGREE. A quote carries `viewHalfClaimer`
// (and sometimes `viewHalf`), a point as `viewPoint` or `viewPub`. The guard and the builder used to prefer
// different names: the guard took the half first and ignored the point, the builder took the point first. A
// counterparty could then supply a half and a different point, the address was built from one and the recovery
// words from the other. Normalise once, refuse conflicting aliases, and derive the point from the half when only
// the half is present.
export function normalizeCounterpartyView(counterparty) {
  const cp = counterparty && typeof counterparty === "object" ? counterparty : {};
  const halves = [cp.viewHalf, cp.viewHalfClaimer].filter((v) => v !== undefined && v !== null && v !== "");
  let half = null;
  if (halves.length) {
    try {
      half = BigInt(String(halves[0]));
    } catch {
      throw new SdkError("bad-input", { field: "counterparty", why: "view-half" });
    }
    for (const other of halves.slice(1)) {
      let n = null;
      try {
        n = BigInt(String(other));
      } catch {
        n = null;
      }
      if (n === null || n !== half)
        throw new SdkError("bad-input", { field: "counterparty", why: "conflicting-view-half" });
    }
  }
  const points = [cp.viewPoint, cp.viewPub].filter((v) => v !== undefined && v !== null && v !== "");
  let point = null;
  if (points.length) {
    point = pointForm(points[0]);
    if (!isPoint(point)) throw new SdkError("bad-input", { field: "counterparty", why: "view-point" });
    for (const other of points.slice(1)) {
      if (pointForm(other) !== point)
        throw new SdkError("bad-input", { field: "counterparty", why: "conflicting-view-point" });
    }
  }
  if (half !== null) {
    let derived = null;
    try {
      derived = pointForm(builder().pointOf(half));
    } catch {
      derived = null;
    }
    if (!derived) throw new SdkError("bad-input", { field: "counterparty", why: "view-half" });
    if (point !== null && point !== derived)
      throw new SdkError("bad-input", { field: "counterparty", why: "view-half-point-mismatch" });
    point = derived;
  }
  return { half: half === null ? null : halves[0], point };
}

/**
 * Our side of the order. It is built by the engine's builder: two halves, their points, the DLEQ PROOF (it is
 * bound to the order terms and so is not computed without the context) and the side's encryption key.
 * The long proof computation lives here - one side, one computation.
 */
export function buildOwnSide(order, onBit, options = {}) {
  const context = contextOf(order, options);
  const side = builder().newSide(context, false, onBit);
  return { context, side, spendPoint: norm(side.pub.ed), viewPoint: norm(side.viewPub), encPub: norm(side.enc.pub) };
}

/**
 * The same side, with the proof yielding between chunks. The synchronous `buildOwnSide` remains the entry for
 * callers that cannot await; both drain the same engine builder.
 */
export async function buildOwnSideChunked(order, options = {}) {
  const context = contextOf(order, options);
  const side = await builder().newSideChunked(context, false, options);
  return { context, side, spendPoint: norm(side.pub.ed), viewPoint: norm(side.viewPub), encPub: norm(side.enc.pub) };
}

/**
 * OUR SIDE FROM HALVES WE ALREADY HAVE - the one recovery key case. A random side would be a second secret,
 * which is exactly what one key removes. The proof is still bound to this order and built by the same engine
 * builder; only the source of the two numbers changes.
 */
function knownHalves(builderInstance, { spendHalf, viewHalf } = {}) {
  const scalar = (value, name) => {
    const n = BigInt(value);
    if (n <= 0n || n >= BigInt(builderInstance.halves.LIMIT)) throw new SdkError("bad-input", { field: name });
    return n;
  };
  const half = scalar(spendHalf, "spendHalf");
  const view = scalar(viewHalf, "viewHalf");
  return {
    half,
    view,
    pub: builderInstance.halves.publicHalves(half),
    viewPub: builderInstance.halves.publicHalves(view).ed,
    encPair: builderInstance.enc.recipientKeyPair(),
  };
}

function sideFromKnown({ half, view, pub, viewPub, encPair }, proof) {
  const side = { half, pub, viewHalf: view, viewPub, enc: encPair, proof, standIn: false };
  return { side, spendPoint: norm(pub.ed), viewPoint: norm(viewPub), encPub: norm(encPair.pub) };
}

export function buildOwnSideFromHalves(order, { spendHalf, viewHalf } = {}, contextOptions = {}) {
  const context = contextOf(order, contextOptions);
  const b = builder();
  const inputs = knownHalves(b, { spendHalf, viewHalf });
  const proof = b.dleq.prove(inputs.half, context);
  const { side, spendPoint, viewPoint, encPub } = sideFromKnown(inputs, proof);
  return { context, side, spendPoint, viewPoint, encPub };
}

/** The same known-halves side, with the DLEQ proof yielding between chunks. */
export async function buildOwnSideFromHalvesChunked(order, { spendHalf, viewHalf } = {}, options = {}) {
  const context = contextOf(order, options);
  const b = builder();
  const inputs = knownHalves(b, { spendHalf, viewHalf });
  const proof = await b.dleq.proveChunked(inputs.half, context, options);
  const { side, spendPoint, viewPoint, encPub } = sideFromKnown(inputs, proof);
  return { context, side, spendPoint, viewPoint, encPub, commitHalf: norm(b.halfCommitment(inputs.half)) };
}

/**
 * THE SAME LOCAL SIDE WITHOUT A SECOND PROOF. A path that already received a verified proof in the firm request
 * (or in the quote) only needs this side's points, view point, encryption key and half for the record and the
 * commitment. Running `prove` again costs ~3 s and its result is never sent. The returned side deliberately has
 * `proof: null`: callers that need a proof must build it, not receive a plausible-looking empty object.
 */
export function buildOwnSideFromHalvesKnown(order, { spendHalf, viewHalf } = {}, contextOptions = {}) {
  const context = contextOf(order, contextOptions);
  const b = builder();
  const inputs = knownHalves(b, { spendHalf, viewHalf });
  const { side, spendPoint, viewPoint, encPub } = sideFromKnown(inputs, null);
  return { context, side, spendPoint, viewPoint, encPub, commitHalf: norm(b.halfCommitment(inputs.half)) };
}

/**
 * The counterparty's side: accept and verify. The check is ONE for both sides and is done by the engine
 * (order.js, verifySide): the proof stands in the CONTEXT OF THIS order, the proven point matches the one that
 * will go into the contract, and if a sealed package arrived it is opened with OUR encryption key and checked
 * against its point. The sandbox stand-in is built here too and marked: it must not be passed off as a real
 * provider.
 */
function acceptedCounterparty({ context, side = null, counterparty = null, standIn = false, mock = null }) {
  let accepted = null;
  if (counterparty && typeof counterparty === "object") {
    const pub = counterparty.pub && typeof counterparty.pub === "object" ? counterparty.pub : {};
    // THE ORDER-QUOTE FIELD NAMES ARE THE ONES THE CORE ITSELF RETURNS (a defect found). The counterparty's side
    // comes from `firmRelay`, and there the point is called `edPointClaimer`, the view half - `viewHalfClaimer`
    // (rfq/orderQuote.mjs). While only `edPub`/`viewPub` were accepted, the facade's own side was NOT accepted:
    // start answered bad-input { field: "counterparty", missing: ["edPub"] } to its own answer. The engine knew
    // this mapping (sdk/src/swap-flow.mjs: edPub: quote.edPointClaimer). We accept BOTH names.
    const view = normalizeCounterpartyView(counterparty);
    accepted = {
      proof: sameFormAsPoint(counterparty.proof),
      edPub: pointForm(counterparty.edPub || counterparty.edPoint || counterparty.edPointClaimer || pub.ed || null),
      viewPoint: view.point,
      viewHalf: view.half,
      // THE COUNTERPARTY'S SPEND HALF: HIS commitment (commitHalfClaimer) is computed from it where it did not
      // arrive ready-made. Without the half the commitment cannot be obtained - and that is named null, not invented.
      half: counterparty.half !== undefined ? counterparty.half : null,
      commitHalfClaimer: counterparty.commitHalfClaimer || null,
      sealed: counterparty.sealed || null,
      providerId: counterparty.providerId || null,
      standIn: false,
    };
  } else if (standIn === true) {
    // THE STAND-IN IS COMPUTED IN THE SAME CONTEXT AS THE ORDER: the string gets nothing appended. The same path
    // as the flow (sdk/src/swap-flow.mjs, buildOwnSide) and the check - otherwise what would be checked is
    // not what the page runs on. A chunked caller passes the mock it already built.
    const built = mock || builder().newSide(context, true);
    accepted = {
      proof: sameFormAsPoint(built.proof),
      edPub: norm(built.pub.ed),
      viewPoint: norm(built.viewPub),
      viewHalf: built.viewHalf,
      half: built.half,
      // THE STAND-IN DOES CARRY A COMMITMENT: it is derived from the half it just built, by the same formula
      // the contract uses. The proof check below is therefore the real one, not a path that skips it.
      commitHalfClaimer: norm(builder().halfCommitment(built.half)),
      sealed: null,
      providerId: null,
      standIn: true,
      mock: built,
    };
  } else {
    throw new SdkError("bad-input", { field: "counterparty" });
  }
  const missing = [];
  if (!accepted.proof) missing.push("proof");
  if (!accepted.edPub) missing.push("edPub");
  // THE COMMITMENT IS NOT OPTIONAL. Without it the proof says nothing about the half the contract will compare.
  if (!accepted.commitHalfClaimer) missing.push("commitHalfClaimer");
  if (missing.length) throw new SdkError("bad-input", { field: "counterparty", missing });
  // OPENING THE SEALED PACKAGE - BY THE SAME ENGINE CALL, and the key is OURS (the package is addressed to us).
  // The envelope's composition is locked separately (www/js/atomic/halfenc.js, HALFENC_LOCK_REASON): in the live
  // flow the half arrives from the chain via the commit/reveal mechanism, so a locked package honestly answers
  // with a refusal rather than passing itself off as a working key handover.
  const ownEncPriv = accepted.sealed && side && side.enc ? side.enc.priv : null;
  return { accepted, ownEncPriv };
}

export function acceptCounterparty({ context, side = null, counterparty = null, standIn = false }) {
  const { accepted, ownEncPriv } = acceptedCounterparty({ context, side, counterparty, standIn });
  let verdict = null;
  try {
    verdict = builder().verifySide(
      { proof: accepted.proof, pub: { ed: accepted.edPub }, commitHalfClaimer: accepted.commitHalfClaimer },
      context,
      accepted.sealed,
      ownEncPriv,
    );
  } catch {
    throw new SdkError("bad-input", { field: "counterparty" });
  }
  if (!verdict || verdict.ok !== true) {
    throw new SdkError("quote-refused", { step: "proof", why: verdict && verdict.reason ? "rejected" : "unknown" });
  }
  return accepted;
}

export async function acceptCounterpartyChunked({
  context,
  side = null,
  counterparty = null,
  standIn = false,
  options = {},
}) {
  const mock = counterparty || standIn !== true ? null : await builder().newSideChunked(context, true, options);
  const { accepted, ownEncPriv } = acceptedCounterparty({ context, side, counterparty, standIn, mock });
  let verdict = null;
  try {
    verdict = await builder().verifySideChunked(
      { proof: accepted.proof, pub: { ed: accepted.edPub }, commitHalfClaimer: accepted.commitHalfClaimer },
      context,
      accepted.sealed,
      ownEncPriv,
      options,
    );
  } catch {
    throw new SdkError("bad-input", { field: "counterparty" });
  }
  if (!verdict || verdict.ok !== true) {
    throw new SdkError("quote-refused", { step: "proof", why: verdict && verdict.reason ? "rejected" : "unknown" });
  }
  return accepted;
}

/**
 * THE ORDER STEP AS A WHOLE: your own side (or one already built by the record), the counterparty's side and the
 * joint address. It hands out the fields the record and the recovery file are assembled from; NOT A SINGLE empty
 * value: an address is not assembled without the other's point, and that is a refusal, not an empty string.
 */
function ownSideOf({ order, side, context }) {
  return side
    ? {
        context,
        side,
        spendPoint: norm(side.pub && side.pub.ed),
        viewPoint: norm(side.viewPub),
        encPub: norm(side.enc && side.enc.pub ? side.enc.pub : null),
      }
    : buildOwnSide(order);
}

function checkOwnSide(own) {
  const lack = [];
  if (own.side.half === undefined || own.side.half === null) lack.push("half");
  if (own.side.viewHalf === undefined || own.side.viewHalf === null) lack.push("viewHalf");
  if (!isPoint(own.spendPoint)) lack.push("spendPoint");
  if (!isPoint(own.viewPoint)) lack.push("viewPoint");
  if (lack.length) throw new SdkError("bad-input", { field: "side", missing: lack });
}

function orderStepResult({ own, other, network }) {
  const otherViewPoint = other.viewPoint || (other.viewHalf ? norm(builder().pointOf(other.viewHalf)) : null);
  if (!otherViewPoint) throw new SdkError("bad-input", { field: "counterparty", missing: ["viewPoint"] });

  let joint = null;
  try {
    joint = builder().jointAddress({
      ownSpendHalf: own.side.half,
      ownViewHalf: own.side.viewHalf,
      otherSpendPoint: other.edPub,
      otherViewPoint,
      network,
    });
  } catch {
    throw new SdkError("bad-input", { field: "network" });
  }

  return {
    context: own.context,
    own: { spendPoint: own.spendPoint, viewPoint: own.viewPoint, encPub: own.encPub, proof: own.side.proof },
    side: own.side,
    counterparty: other,
    // READY-MADE RECORD AND FILE FIELDS: the names the engine reads (core/swap.js, halvesWalletOf) and the ones
    // recovery file version 3 requires. A file without the other's view half will not be assembled - and that is
    // named by the otherViewHalf field with the value null, not by an invented half.
    wallet: {
      spendHalf: halfHex(own.side.half),
      viewHalf: halfHex(own.side.viewHalf),
      otherSpendPoint: other.edPub,
      otherViewPoint: norm(otherViewPoint),
      otherViewHalf: other.viewHalf ? halfHex(other.viewHalf) : null,
      address: joint.address,
      spendPub: norm(joint.spendPub),
      viewPub: norm(joint.viewPub),
      otherCommitHalf: other.commitHalfClaimer || null,
      // THE COMMITMENTS FOR THE HALVES - FROM THESE SAME SIDES, by the same call as the contract
      // (keccak256(abi.encodePacked(bytes32 half))). One built side -> one commitment: there is no second half
      // computation here. The other's half may not arrive (the order brings it) - then the counterparty's
      // commitment is taken ready-made or stays null, not invented.
      commitHalfLocker: norm(builder().halfCommitment(own.side.half)),
      // THE COMMITMENT IS THE ONE THE PROOF WAS VERIFIED AGAINST. A `half` in the counterparty object is not a
      // second source: taking it here would fund a commitment nobody proved and leave the proven half unopened.
      commitHalfClaimer: other.commitHalfClaimer || null,
      network: network || null,
    },
  };
}

export function orderStep({
  order,
  side = null,
  counterparty = null,
  standIn = false,
  network = null,
  contextOptions = {},
}) {
  const context = contextOf(order, contextOptions);
  const own = ownSideOf({ order, side, context });
  checkOwnSide(own);
  const other = acceptCounterparty({ context: own.context, side: own.side, counterparty, standIn });
  return orderStepResult({ own, other, network });
}

/**
 * THE CHUNKED ORDER STEP. Same steps and same result object as `orderStep`, but the proof and the verification
 * yield to the event loop. It exists for a browser that must keep painting; it is not a second rule set.
 */
export async function orderStepChunked({
  order,
  side = null,
  counterparty = null,
  standIn = false,
  network = null,
  options = {},
}) {
  const context = contextOf(order, options);
  const own = side ? ownSideOf({ order, side, context }) : await buildOwnSideChunked(order, options);
  checkOwnSide(own);
  const other = await acceptCounterpartyChunked({
    context: own.context,
    side: own.side,
    counterparty,
    standIn,
    options,
  });
  return orderStepResult({ own, other, network });
}
