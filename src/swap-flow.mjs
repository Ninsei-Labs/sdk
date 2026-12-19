// THE ATOMIC ORDER FLOW: ONE SEQUENCE, ASSEMBLED IN ONE PLACE.
//
// WHY A SEPARATE MODULE. The rule "create the order -> lock the funds" used to be smeared across the interface:
// the UI called a simulation while the funding module waited for ready-made sealedCommitment and sealedHalf. Now
// the order is fixed here, and there is no step that can be skipped by accident:
//
//   1) build your own side (the half + the proof) with the engine's order builder;
//   2) assemble the counterparty's side (in the demo - a local stand-in, marked standIn);
//   3) CHECK the counterparty against the single mandatory condition - the DLEQ proof in the context of THIS
//      order (there is no envelope in the scheme any more, doc 27) - before any locking: after it, that would no
//      longer help. The item "the envelope that confirms the half" left together with the envelope itself;
//   4) obtain commitments on BOTH halves: our own is computed from our half, the counterparty's commitment
//      arrives in the quote. There is no longer any need to encrypt the half
//      and hand it to the counterparty: it is revealed on-chain at settlement (claim/refund);
//   5) and only now put the money in: with ONE createOrderAndFund transaction that creates the escrow together
//      with the money (the "lock" step below). The former name lock(sealedHalf) lied twice here: the contract has
//      no such function - the payable constructor moves the money - and there is no envelope in the order. Nor
//      does the escrow have a separate funding function: an order is either born with money or not born at all.
//
// THE CRYPTOGRAPHY LIVES UNDER engine/atomic/* AND IS CALLED ONLY THROUGH THE IN-PROCESS ORDER BUILDER.
// There is no crypto here - here is the order.
//
// WHY IT IS IN THE PACKAGE. The deal engine is business logic, so it belongs to the package (@ninsei-labs/sdk).
// The page reaches it through ONE seam (its bridge) by module name. The engine modules it needs are read through
//./engine.mjs; what lives here is the RULES, not the crypto.
import { SdkError } from "./errors.mjs";
import * as engine from "./engine.mjs";
// THE HALF'S COMMITMENT, COMPUTED LOCALLY. The escrow checks the low 160 bits of `keccak256(x||y)` of `half*G`
// (NinseiEscrow.halfMatchesCommit); the same formula runs here, so an action is compared with the order without
// the half ever leaving this process.
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";
import { keccak256, secp256k1 } from "./primitives.mjs";
// THE MAKER'S DECLINE - the escrow's `Declined` event and the neutral vocabulary the state is
// reported in. It is its own module because TWO surfaces ask the same question (this flow and the swaps watch)
// and a second implementation of the same event would be a second truth about it.
import { declinedFromLogs, logReaderOf, blockBoundaryOf, DECLINED_TOPIC0 } from "./decline.mjs";
// THE ORDER SIDE IS BUILT IN-PROCESS, by the same engine builder the record and the facade use. The old
// browser worker shipped its own copy of the crypto bundle. Its verifySide checked the DLEQ equation but not
// that the proven point matched the quote's commitment; the package no longer needs a second build of the same
// primitives.
import { buildOwnSideChunked, orderStepChunked } from "./order.mjs";
import { actionDecision } from "./action-decision.mjs";

// THE ENGINE SURFACES, TAKEN THROUGH THE ONE SEAM (./engine.mjs) - exactly as the rest of the core does.
const { chainById, DEFAULT_CHAIN, MONERO } = engine.config;
const { fundOrderLive, newSecret, sendTransaction, readContract } = engine.evm;
const {
  encodeClaim,
  encodeRefund,
  encodeMarkReady,
  encodeStatus,
  encodeT1,
  encodeTermsHash,
  encodeRead,
  decodeUint64,
  decodeBytes32,
  decodeStatus,
} = engine.escrow;
// THE COUNTERPARTY GUARDS: whether a stand-in may be signed on this chain.
const { liveOrderSlotsVerdict, counterpartyVerdict } = engine.guards;
// THE ORDER CONTEXT, THE ORDER QUOTE AND THE SHARED CLAIM GAS LIMIT - all through the engine seam, so the page
// and the package never keep a second copy of these rules.
const { orderContextString } = engine.orderContext;
const { requestOrderQuote, checkOrderQuoteShape } = engine.rfqSource;

// The factory address comes from the network registry: a second source of truth about addresses must not exist.
export function escrowFactoryAddress(chainSlug) {
  const chain = chainById(chainSlug || DEFAULT_CHAIN);
  const address = chain && chain.escrow && chain.escrow.address;
  if (!address)
    throw new SdkError("bad-input", { field: "factory", chain: typeof chainSlug === "string" ? chainSlug : null });
  return address;
}

// THE INTERFACE FEE CASHIER: the address comes from the network registry, like the factory. The factory
// no longer creates the cashier - it arrives in the ORDER TERMS, and without it no quote under the order can be
// assembled.
export function escrowCashierAddress(chainSlug) {
  const chain = chainById(chainSlug || DEFAULT_CHAIN);
  const cashier = chain && chain.escrow && chain.escrow.cashier;
  if (!cashier)
    throw new SdkError("bad-input", { field: "cashier", chain: typeof chainSlug === "string" ? chainSlug : null });
  return cashier;
}

// The full flow. onStage(stage, detail) is called on every step - the interface must show what is going on.
export async function runAtomicOrder({
  chainSlug,
  locker,
  claimer,
  amountWei,
  amountLabel,
  providerId = null,
  xmrNetwork = null,
  claimWindowSeconds = 3600,
  readyWindowSeconds = 14400,
  salt: providedSalt,
  onStage,
  // THE SUBSTITUTION POINTS FOR THE SAKE OF THE CHECK, and they are not decoration. The live flow reaches a
  // wallet and a chain; the check drives the same sequence with synthetic sides. The defaults here are real:
  // substitution is only in checks.
  deps = {},
}) {
  const buildSide = deps.buildOwnSide || buildOwnSideChunked;
  const stepOrder = deps.orderStep || orderStepChunked;
  const fundLive = deps.fundOrderLive || fundOrderLive;
  const askQuote = deps.requestOrderQuote || requestOrderQuote;
  const factory = escrowFactoryAddress(chainSlug);
  const cashier = escrowCashierAddress(chainSlug);
  const chain = chainById(chainSlug || DEFAULT_CHAIN);

  // The deadlines and the salt are decided here, before the proof. The proof is bound to the order terms, which
  // include both. Funding must not choose a different set later: the counterparty would reject the proof, while the
  // local side would look healthy.
  //
  // The salt determines the escrow address. A repeated order must use the previous salt, or it creates a second
  // escrow instead of the same one.
  const nowSec = Math.floor(Date.now() / 1000);
  const readyBy = nowSec + readyWindowSeconds;
  // t1 is the window after readyBy, not "from now". The claim window starts after the readiness deadline.
  const t1 = readyBy + claimWindowSeconds;
  const salt = providedSalt || newSecret();

  // The context is assembled from the order fields by the same rule a provider or verifier uses. The proof binds to
  // these terms, so there is one order object for the proof and the quote request. A second copy would diverge where
  // it costs the most.
  //
  // There is no claimer here. The contract pays the recorded claimer, and at claim time the half is revealed by
  // whoever claims. Only the provider can name the claimer: it holds the half and must receive the money. The claimer
  // therefore comes in the quote, and the context is assembled after the quote.
  const orderBase = {
    chainId: chain.chainId,
    factory,
    cashier,
    locker,
    amount: String(amountWei),
    readyBy: String(readyBy),
    t1: String(t1),
    salt,
    asset: "XMR", // what the user receives; not part of the context (it follows from the pair and network)
  };
  // The order carries both half commitments and both public ed25519 points. Settlement publishes the half. The secret
  // in the recovery file is my half: exactly what is needed to claim the XMR.
  const say = (stage, detail) => onStage?.(stage, detail);
  {
    // THE QUOTE FIRST, THEN YOUR OWN SIDE. The order of steps is set by the fact that the claimer is named by the
    // provider: the half binding includes the claimer's address, so our own half must be computed over the
    // context that is already fully known. It used to be the other way round, and the provider got an order with
    // the address the application had chosen.
    let counter = null;
    let standIn = true;
    let quote = null;
    if (providerId) {
      say("quote", "provider-quote");
      quote = await askQuote({ providerId, order: orderBase });
      checkOrderQuoteShape(quote);
      // THE CLAIMER'S ADDRESS COMES FROM THE PROVIDER, and it is the one that goes into the contract. We check
      // the shape here because it takes part in the binding further on: garbage in this field would break the
      // proof.
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(quote.claimer || ""))) {
        throw new SdkError("quote-refused", { step: "claimer" });
      }
      if (claimer && String(claimer).toLowerCase() !== String(quote.claimer).toLowerCase()) {
        // TWO DIFFERENT RECIPIENTS: the ETH would go not to whoever holds the half.
        throw new SdkError("quote-refused", { step: "claimer", why: "caller-mismatch" });
      }
    }
    const claimerResolved = (quote && quote.claimer) || claimer;
    if (!claimerResolved) {
      throw new SdkError("bad-input", { field: "claimer" });
    }
    const order = { ...orderBase, claimer: claimerResolved };
    const orderContext = orderContextString(order);

    say("half", "side");
    // THE PROOF AND THE VERIFICATION YIELD BETWEEN CHUNKS. `runAtomicOrder` is already async, so the browser can
    // paint while the same engine builder does the arithmetic.
    const chunkOptions = {
      onBit: (bit, total) => say("proof", `proving DLEQ proof: ${bit} of ${total} bits`),
      onProgress: (step) =>
        say(
          "verify",
          step.phase === "sum"
            ? `summing commitments: ${step.done} of ${step.total}`
            : `verifying DLEQ proof: ${step.done} of ${step.total}`,
        ),
      ...(typeof deps.yieldTo === "function" ? { yieldTo: deps.yieldTo } : {}),
    };
    const mine = await buildSide(order, chunkOptions);
    say("half", "side-ready");

    // The counterparty stand-in. Honestly: only a real counterparty with its own key gives a guarantee; a
    // stand-in by definition guarantees nothing. Here it is needed to run the whole path in the demo.
    // THE COUNTERPARTY SIDE: A REAL PROVIDER IF ONE IS SELECTED, otherwise the stand-in.
    //
    // WITH A REAL PROVIDER WE DO NOT LEARN ITS HALF - AND MUST NOT. Only the half commitment, the ed25519 point
    // and the proof arrive in the quote; the half itself stays with it and is revealed on-chain only when it
    // claims the ETH. That is exactly why the commitment is taken FROM THE QUOTE rather than computed by us:
    // there is nothing to compute it from.
    if (quote) {
      // THE CONTEXT STRING IS CHECKED EXPLICITLY, although the proof is bound to it anyway: a mismatch must be
      // called by its own name rather than look like "the proof did not agree".
      if (String(quote.context) !== orderContext) {
        throw new SdkError("quote-refused", { step: "context" });
      }
      // THE VIEW HALF COMES FROM THE PROVIDER: without it the shared address cannot be assembled and the arrival
      // cannot be seen. The point is derived from it below - there is no cryptography in the main flow.
      // THE PROVIDER'S POINTS COME WITHOUT THE "0x" PREFIX, WHILE THE CALLDATA ENCODER REQUIRES IT.
      // The encoder (factory.js: word) accepts a decimal number or hex WITH the prefix and refuses "not a number
      // and not hex" on 64 digits without one. So the points are normalised to one form HERE - at the boundary
      // where the provider's data enters the order. IMPORTANT: we normalise both pub.ed and proof.XB, because the
      // check compares them against each other, and different spellings of one point would look like a proof
      // mismatch.
      const with0x = (v) => (typeof v === "string" && v.length && !v.startsWith("0x") ? "0x" + v : v);
      const quoteProof =
        quote.proof && typeof quote.proof === "object"
          ? { ...quote.proof, ...(quote.proof.XB ? { XB: with0x(String(quote.proof.XB)) } : {}) }
          : quote.proof;
      counter = {
        proof: quoteProof,
        edPub: with0x(quote.edPointClaimer),
        commitHalfClaimer: quote.commitHalfClaimer,
        viewHalf: quote.viewHalfClaimer,
        providerId: quote.providerId,
      };
      standIn = false;
    } else {
      // THE STAND-IN IS COMPUTED OVER THE SAME CONTEXT AS THE ORDER. It used to append ":counterparty" to the
      // string, and that turned the check into a ritual: the stand-in's proof was bound to a different string,
      // that is, to nothing. Now exactly the path a real provider would take is checked.
      counter = null;
    }
    // THE COUNTERPARTY CHECK REMAINS ONE AND IT IS THE MAIN ONE: the DLEQ proof in the context of this order.
    // It confirms that both public points stand for ONE scalar - that is, that the half declared for the Monero
    // address and the half by which the chain will compute are the same number. There is no envelope in the
    // scheme any more, so there is nothing to open - and nothing to check except the proof.
    // TOGETHER WITH IT, the fact is checked that the proven ed25519 point IS THE VERY ONE the contract will
    // receive: without that check a correct proof would guarantee nothing about the chain.
    say("verify", "dleq");
    const step = await stepOrder({
      order,
      side: mine.side,
      counterparty: counter,
      standIn: !quote,
      network: xmrNetwork || (chain.monero && chain.monero.networkType) || MONERO.networkType,
      options: chunkOptions,
    });
    const accepted = step.counterparty;

    // COMMITMENTS ON BOTH HALVES: our own and the counterparty's are the ones the proof was verified against,
    // by the same builder the contract and the recovery file use. Exactly these values are checked by the
    // contract in claim and refund and are included in termsHash.
    const commitHalfLocker = step.wallet.commitHalfLocker;
    const commitHalfClaimer = step.wallet.commitHalfClaimer;

    // THE SHARED MONERO ADDRESS - FROM THE HALVES, AND IT IS COMPUTED BEFORE THE MONEY IS LOCKED. The address used
    // to be assembled from the maker's seed, that is, from the FULL key on its side: that is a custodial scheme,
    // in which the other side can take the XMR at any moment. Now each side has its own half, and the address is
    // their sum.
    //
    // We compute it BEFORE funding on purpose: the address is derived from the same points that will go into the
    // contract, and if it cannot be assembled (the counterparty has neither a point nor a view half), we must
    // learn about it before the user signs the deposit.
    const otherViewPoint = step.wallet.otherViewPoint;
    if (!otherViewPoint) {
      throw new SdkError("quote-refused", { step: "view-half" });
    }
    say("address", "joint-address");
    const joint = { address: step.wallet.address, spendPub: step.wallet.spendPub, viewPub: step.wallet.viewPub };

    // THE COUNTERPARTY STAND-IN ON A LIVE NETWORK IS A REFUSAL, NOT A SIGNATURE (the auditor's finding, review_02
    // section 6.3 and block D1, item 5). Without a provider the counterparty side is assembled locally, the proof
    // is checked against itself and proves nothing: this is the showcase mode. On a live network it would mean the
    // money went against a non-existent side. THE TRIGGER IS EXACTLY THE LIVE NETWORK: on a testnet and in the
    // local stand the stand-in is allowed and marked, otherwise the demonstration flow on arbitrum-sepolia would
    // stop working.
    // TWO DIFFERENT QUESTIONS THAT ARE EASY TO CONFUSE. "Is the escrow live" is about whether the deal is REAL
    // (on sepolia the escrow is deployed, the transactions are real - the deal is real). Here a different thing
    // is asked: whether the MONEY IN THE NETWORK IS REAL, that is, whether a made-up side can be slipped in. On
    // sepolia the contract is deployed but the money is play: the stand-in is fine there, otherwise the
    // demonstration flow would stall. On a live network the same trick would mean the funds are locked against a
    // side that does not exist. Hence the name: this is not "a live network in general" and not a network named
    // mainnet, but a network where the money is real.
    const realMoney = Boolean(chain.escrow && chain.escrow.mode === "live" && !chain.testnet);
    const counterparty = counterpartyVerdict({
      standIn,
      liveChain: realMoney,
      network: chain.name || chainSlug || null,
      chainId: chain.chainId || null,
    });
    if (!counterparty.ok) throw new SdkError("bad-input", { field: "counterparty", why: "stand-in-on-live-network" });

    // ONE TRANSACTION, NOT TWO: funding goes through createOrderAndFund, which creates the escrow together with
    // the deposit. The label on the button remained from the two-step path and lied about the number of
    // signatures.
    say("lock", "fund-order");
    const funded = await fundLive({
      // THE CLAIMER GOES INTO THE CONTRACT EXACTLY THE ONE THAT ENTERED THE BINDING: it came from the provider
      // (or from the caller in a simulation) and already participates in the context over which our half was
      // computed.
      factory,
      locker,
      claimer: order.claimer,
      // THE DEADLINES GO INTO THE CONTRACT EXACTLY THE ONES THAT ENTERED THE CONTEXT. This is not duplication but
      // a condition: diverge by even a second - and the proof by which the provider confirms the half stops
      // agreeing.
      readyBy,
      t1,
      readyWindowSeconds,
      claimWindowSeconds,
      commitHalfLocker,
      commitHalfClaimer,
      // The ed25519 points go into the order explicitly: the other side assembles the shared address from them
      // and checks the proof EXACTLY against the on-chain fields, not against what arrived in the quote (doc 27
      // section 11).
      edPointLocker: step.own.spendPoint,
      edPointClaimer: accepted.edPub,
      // THE DEPOSITOR'S VIEW POINT: from it the claimer assembles the address FROM THE ORDER FIELDS. Without it
      // it does not know where to send the XMR - and learns about it only after the money is deposited.
      edViewPointLocker: step.own.viewPoint,
      salt, // our swap salt: see funding.js
      amountLabel, // the ready amount string for the label: formatting lives in the UI
      amountWei,
      onStep: (text) => say("lock", text),
    });
    // WE HAND OUT OUR HALF: it is what claims the XMR and what must go into the recovery file. There used to be a
    // separate test secret here - along with the hashlock it left the scheme.
    // WE RETURN EVERYTHING NEEDED AFTER THE DEAL, and nothing extra.
    return {
      escrow: funded.escrow,
      // THE FUNDING TRANSACTION HASH: without it the swap record cannot show what exactly paid for the order, and
      // the run cannot verify that the VERY transaction it saw was paid.
      createHash: (funded && funded.createHash) || null,
      // The salt goes out: it determines the escrow address, and the swap record must keep it, otherwise
      // repeating the order creates a second escrow instead of the previous one.
      salt: (funded && funded.salt) || salt,
      // THE FEE ACTUALLY DEPOSITED OVER THE ORDER AMOUNT: it must be kept - from it the swap record shows how
      // much was actually deposited, and this is the only place where the value is known.
      feeWei: (funded && funded.feeWei) || 0n,
      feeTotalWei: (funded && funded.feeTotalWei) || null,
      feeBps: (funded && funded.feeBps) || 0,
      half: step.side.half,
      counterHalf: standIn ? accepted.half : null,
      // THE VIEW HALVES: our own and the counterparty's. Without them the address cannot be assembled and the
      // version 3 recovery file cannot be filled in, and without the file the user will not claim the XMR after
      // losing the tab.
      viewHalf: step.side.viewHalf,
      commitHalfLocker,
      commitHalfClaimer,
      edPointLocker: step.own.spendPoint,
      edPointClaimer: accepted.edPub,
      // THE DEPOSITOR'S VIEW POINT goes into the record: without it there is nothing to compare the chain slot
      // edViewPointLocker against before signing - and it is part of the address the claimer will see.
      edViewPointLocker: step.own.viewPoint,
      // THE COUNTERPARTY'S VIEW HALF: the stand-in has it, a real provider does NOT, and this is a known gap of
      // the protocol, not a trifle: without its view half the shared Monero address cannot be assembled. While
      // the address in the application is built the previous way, the path does not break, but a quote under the
      // order must carry the view point - written in doc 21, D14.3.
      // ONE KIND OF HALF ON THE OUTPUT, and this is not pedantry: the stand-in's half is a number, the provider's
      // arrives as a string, and the consumer (the recovery file and the sweep) must not guess which it was
      // given. Next to the spend half, which is also a number.
      counterViewHalf: accepted.viewHalf === null || accepted.viewHalf === undefined ? null : BigInt(accepted.viewHalf),
      counterViewPoint: otherViewPoint,
      // THE SHARED ADDRESS: where the maker sends the XMR. Nobody can spend from it before the half is revealed.
      moneroAddress: joint.address,
      moneroSpendPub: joint.spendPub,
      moneroViewPub: joint.viewPub,
      standIn,
      providerId: providerId || null,
      // THE QUOTE ID IS NEEDED OUTSIDE THE FLOW: the provider node links the created escrow to its own record by
      // it, and only after that can it claim the ETH. Without this link the half stays unclaimed and the node's
      // order_ref is empty (the regular payout does not reach the order).
      quoteId: (quote && quote.id) || null,
    };
  }
}

// --- The second half of the order's life: claim or refund ---------------------------------------
//
// Both operations are ordinary transactions in the user's wallet, and both are called ONLY from the interface:
// no automatic claiming of funds, because the secret grants the right to the money.

// The order state is read by a status() call, not from logs - and the previous explanation here was WRONG. It
// claimed that the escrow has a SealedHalf event but no "claimed"/"refunded" events. The contract has NO
// SealedHalf event at all, while the settlement events EXIST: HalfRevealed(bytes32 half, bool byClaimer)
// (NinseiEscrow.sol:109; the byClaimer flag distinguishes a claim from a refund), OrderTerms (:111-117) and
// Ready (:119). The reason for polling is different, and it is also in the contract:
//   * THE DEPOSIT HAS NO EVENT: the funded flag is set in the constructor together with OrderTerms, so there is
//     no separate "deposited" in the logs, and that is the first of the order's states;
//   * status() (:255-257) exists "for the front end and the watchtower" and returns all four values in one call -
//     funded, claimed, refunded, remainder - by the address already known from the swap record.
// Hence: subscribing to events is the business of whoever keeps the order journal, while the state of a
// particular order is read by a call.
export async function orderStatus(escrow, deps = {}) {
  if (!escrow) throw new SdkError("bad-input", { field: "escrow" });
  // READER SEAM: the caller may bring its own chain read (deps.call), exactly as the actions do. The default is
  // the engine read. The page goes through the bridge, which hands in the wallet's own reader, so the state is
  // read by the same wallet that will sign.
  const call = deps.call || readContract;
  const raw = await call({ to: escrow, data: encodeStatus(), block: deps.blockTag || "latest" });
  return decodeStatus(raw);
}

/**
 * THE ESCROW'S `Declined` EVENT - THE MAKER'S OWN CLOSING OF A FUNDED ORDER.
 *
 * WHY THE EVENT AND NOT `status()`. Read on its own, `status()` cannot tell a decline from an ordinary refund:
 * both set `refunded` and send the whole balance back to the locker. The escrow keeps NO getter that names a
 * decline (there is no `declined()` view), so the event is the on-chain fact that does - `decline()` emits
 * `Declined(claimer)` and a refund emits `HalfRevealed(half, false)` instead.
 *
 * THE SEAM IS THE READER, AS EVERYWHERE ELSE: `deps.logs` is `({ address, topics, fromBlock, toBlock }) -> logs`
 * and by default the chain is read through the page's wallet (`readDeclinedLogs`), so the wallet that reads is
 * the wallet that would sign. `deps.fromBlock` is the caller's: a caller that knows the escrow's birth height
 * scans from there instead of walking the whole chain.
 *
 * An answer that is not a list of logs is a REFUSAL (`bad-input`), never "no decline": an unread chain must not
 * be reported as an escrow that declined nothing.
 */
export async function orderDecline(escrow, deps = {}) {
  if (typeof escrow !== "string" || !escrow) throw new SdkError("bad-input", { field: "escrow" });
  const logs = logReaderOf(deps.logs);
  const fromBlock = deps.fromBlock === undefined ? "earliest" : blockBoundaryOf(deps.fromBlock);
  const answer = await logs({ address: escrow, topics: [DECLINED_TOPIC0], fromBlock, toBlock: "latest" });
  return declinedFromLogs(answer, { escrow, at: Number.isFinite(Number(deps.at)) ? Number(deps.at) : null });
}

// THE ORDER DEADLINE IS ONE - t1. Before it the claimer takes the ETH by its half and only with the ready mark
// (:215); from t1 claiming is forbidden (:216), and anyone may refund by PRESENTING THE DEPOSITOR'S HALF
// (:232-235) - the watchtower does not have it, and that limitation is named in doc 24 section 1. The deadline
// is read from the contract: it is immutable and exists only on-chain. It is needed for live deals created
// before we started storing the deadlines ourselves: without reading, the counter would show the time invented by
// the simulator. The contract no longer has t0() (decision 2026-09-16, doc 26).
// ONE CUT OF AN ESCROW. Every action decision needs the state, the ready mark and both deadlines from the SAME
// block; reading them separately lets a claim judge one block and its deadline another. `order.read` takes the
// caller's chain reader and block reader, fixes the block height first, asks every field at that height, and returns
// that block's number, hash and timestamp with the decoded values. A block that cannot be identified is a refusal,
// never a fabricated latest.
export async function orderRead(escrow, deps = {}) {
  if (typeof escrow !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(escrow)) {
    throw new SdkError("bad-input", { field: "escrow" });
  }
  const call = deps.call || readContract;
  const readBlock = deps.block || deps.evmBlock;
  if (typeof readBlock !== "function") throw new SdkError("bad-input", { field: "block" });
  const blockTag = deps.blockTag === undefined || deps.blockTag === null ? "latest" : deps.blockTag;
  // THE BLOCK IS FIXED BEFORE THE CALLS. Four reads at `latest` are four different cuts: the head can move between
  // them, so the fields would belong to different blocks even though each request named the same tag. Resolve the
  // tag once, then ask every field at that concrete height.
  let current = await blockIdentity(readBlock, blockTag);
  let raws;
  let block;
  let stable = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const at = "0x" + current.number.toString(16);
    raws = await Promise.all([
      call({ to: escrow, data: encodeStatus(), block: at }),
      call({ to: escrow, data: encodeRead("ready"), block: at }),
      call({ to: escrow, data: encodeT1(), block: at }),
      call({ to: escrow, data: encodeRead("readyBy"), block: at }),
    ]);
    // Read the same height again. If the hash changed, a reorg replaced the block while the calls were in flight, so
    // the fields may belong to the old block. Read them again at the same height and name the new canonical block.
    // A chain that moved on is not a refusal; a provider that answers a different height for a numeric tag is.
    block = await blockIdentity(readBlock, current.number);
    if (block.hash === current.hash) {
      stable = true;
      break;
    }
    current = block;
  }
  // THREE REORGS DURING ONE READ ARE NOT A CUT. Returning the previous fields with the newest block identity would
  // be exactly the mixture this read exists to prevent, so name the unstable block instead of pretending it settled.
  if (!stable) throw new SdkError("bad-input", { field: "block", why: "unstable", block });
  const [rawStatus, rawReady, rawT1, rawReadyBy] = raws;
  const answers = { status: rawStatus, ready: rawReady, t1: rawT1, readyBy: rawReadyBy };
  // A MISSING ANSWER IS NOT AN EMPTY CONTRACT. Only `0x` means no code at the address; null, undefined and an empty
  // string are a refusal that names the missing field. A malformed non-empty answer is a named decode refusal.
  const missing = Object.entries(answers).filter(([, value]) => value === null || value === undefined || value === "");
  if (missing.length) throw new SdkError("bad-input", { field: missing[0][0], why: "missing", block });
  const empty = Object.entries(answers).filter(
    ([, value]) => typeof value === "string" && value.replace(/^0x/i, "").length === 0,
  );
  if (empty.length === Object.keys(answers).length) {
    // NO CODE AT THE ADDRESS. This is the predicted-escrow case: the creation transaction did not land, so every
    // getter answers empty. Name it with the block that was read instead of decoding an empty status as a false one.
    throw new SdkError("bad-input", { field: "escrow", why: "no-contract", block });
  }
  if (empty.length) throw new SdkError("bad-input", { field: empty[0][0], why: "empty", block });
  let status, ready, readyBy, t1;
  try {
    status = decodeStatus(rawStatus);
    ready = decodeUint64(rawReady, "ready()") !== 0;
    readyBy = decodeUint64(rawReadyBy, "readyBy()");
    t1 = decodeUint64(rawT1, "t1()");
  } catch {
    throw new SdkError("bad-input", { field: "answer", why: "unreadable", block });
  }
  return { status, ready, readyBy, t1, block };
}

async function blockIdentity(readBlock, tag) {
  let block;
  try {
    block = await readBlock(tag);
  } catch {
    throw new SdkError("bad-input", { field: "block", why: "unreadable" });
  }
  const number = Number(block && block.number);
  const timestamp = Number(block && block.timestamp);
  const hash = String((block && block.hash) || "")
    .replace(/^0x/i, "")
    .toLowerCase();
  if (
    !Number.isSafeInteger(number) ||
    number < 0 ||
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    !/^[0-9a-f]{64}$/.test(hash)
  ) {
    throw new SdkError("bad-input", { field: "block", why: "incomplete" });
  }
  // A NUMERIC TAG IS A CLAIM ABOUT THE BLOCK. When the caller named a concrete height, the reader must return that
  // height; a provider that answered another block has not answered this read.
  const tagged =
    typeof tag === "number"
      ? tag
      : typeof tag === "string" && /^0x[0-9a-f]+$/i.test(tag)
        ? Number.parseInt(tag, 16)
        : null;
  if (tagged !== null && tagged !== number) throw new SdkError("bad-input", { field: "block", why: "wrong-height" });
  return { number, hash: "0x" + hash, timestamp };
}

export async function orderDeadlines(escrow, deps = {}) {
  if (!escrow) throw new SdkError("bad-input", { field: "escrow" });
  // THE SAME READER SEAM AS orderStatus: the deadline must be read by the wallet that will sign, not by a second
  // provider.
  const call = deps.call || readContract;
  const block = deps.blockTag || "latest";
  const [raw1, rawH, rawReadyBy] = await Promise.all([
    call({ to: escrow, data: encodeT1(), block }),
    call({ to: escrow, data: encodeTermsHash(), block }),
    // THE READY-MARK DEADLINE IS READ HERE TOO: without it the screen cannot say that the person is already in
    // the dead zone (the mark is closed, the claim is open, refunding is not open yet) - and that is exactly
    // where the deal hangs silently.
    call({ to: escrow, data: encodeRead("readyBy"), block }),
  ]);
  // An empty eth_call response means there is NO CODE at the address: the contract is not deployed. This happens
  // when the createOrder transaction did not go through (for example the wallet rejected it over the fee) while
  // the predicted address is already written into the swap and looks real. This is NOT a call error, and the
  // reason must be named, not "a short response".
  if (String(raw1 || "").replace(/^0x/, "").length === 0) {
    // NOT A CALL ERROR: the predicted address exists only on paper until the createOrder transaction is
    // confirmed. The refusal names the reason instead of "a short response".
    throw new SdkError("bad-input", { field: "escrow", why: "no-contract" });
  }
  return {
    t1: decodeUint64(raw1, "t1()"),
    // The terms hash from the chain: the recovery file is bound to a particular order by it.
    termsHash: decodeBytes32(rawH, "termsHash()"),
    // readyBy in seconds: the ready-mark boundary, one per order.
    readyBy: decodeUint64(rawReadyBy, "readyBy()"),
  };
}

// THE LIVE ORDER SLOTS: both sides' points and both halves' commitments, READ FROM THE ESCROW rather than taken
// from the swap record. The record is what we thought; the chain is what the order actually is, and before
// signing they must agree.
export async function orderLiveSlots(escrow, deps = {}) {
  // SEAM: the caller decides what reads the chain (`deps.call`), the default is the engine read. It is needed so
  // that the slot check goes through the same wallet as the signature rather than past it.
  const call = deps.call || readContract;
  if (!escrow) throw new SdkError("bad-input", { field: "escrow" });
  const keys = ["edPointLocker", "edPointClaimer", "edViewPointLocker", "commitHalfLocker", "commitHalfClaimer"];
  try {
    const block = deps.blockTag || "latest";
    const raws = await Promise.all(keys.map((k) => call({ to: escrow, data: encodeRead(k), block })));
    const slots = {};
    keys.forEach((k, i) => {
      slots[k] = decodeBytes32(raws[i], k + "()");
    });
    return { slots };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

// A REFUSAL BEFORE SIGNING: the on-chain order must hold exactly the points and commitments the page assembled
// and on which the proof agreed. The check costs one read, and without it the signature goes out under an
// unknown order: foreign points mean the shared Monero address was assembled from other halves, and the XMR
// cannot be claimed after settlement. Expectations are mandatory: a check without them verifies nothing, so this
// is an error, not a skip.
export async function assertOrderSlots(escrow, expect, what = "signature", deps = {}) {
  if (!expect) throw new SdkError("bad-input", { field: "expect" });
  const read = await orderLiveSlots(escrow, deps);
  const verdict = liveOrderSlotsVerdict({ slots: read.slots, readError: read.error, expect });
  if (verdict.blocks) throw new SdkError("contract-reverted", { step: what, why: "slots-mismatch" });
  return verdict;
}

// THE ORDER MUST STILL BE OPEN BEFORE A HALF IS REVEALED. A closed order (claimed or refunded) and an
// unfunded address have no action to take; the slot check alone cannot see that. The deadline rule is separate:
// this guard answers the state question, not the clock.
async function assertOrderOpen(escrow, what, deps) {
  const state = await orderStatus(escrow, deps);
  if (!state.isFunded || state.isClaimed || state.isRefunded) {
    throw new SdkError("contract-reverted", { step: what, why: "closed" });
  }
  return state;
}

// THE CONTRACT'S CLOCK RULE, READ FROM THE SAME CHAIN. The block time and the readiness bit are read once, so
// claim/refund/mark-ready cannot disagree about them; the pure action decision turns that one cut into the answer.
async function readActionWindow(escrow, what, deps) {
  // A HALF-REVEALING SEND NEEDS A READABLE CLOCK. Without it the deadline rule would be skipped, and a claim or
  // refund that lands after its window still publishes the half. The actions facade always brings this seam.
  if (typeof deps.blockTime !== "function") {
    throw new SdkError("contract-reverted", { step: what, why: "clock-unreadable" });
  }
  const call = deps.call || readContract;
  const block = deps.blockTag || "latest";
  const [readyRaw, deadlines] = await Promise.all([
    call({ to: escrow, data: encodeRead("ready"), block }),
    orderDeadlines(escrow, deps),
  ]);
  const marked = BigInt(readyRaw) !== 0n;
  const at = Number(await deps.blockTime());
  if (!Number.isSafeInteger(at) || at <= 0) {
    throw new SdkError("contract-reverted", { step: what, why: "clock-unreadable" });
  }
  return { marked, deadlines, at };
}

// ONE CUT FOR THE DECISION AND THE SIGNATURE. `orderRead` fixes the height, reads status, ready and both deadlines
// there, then proves the block did not change. A caller that provides a block seam gets that cut; a direct caller
// without one keeps the older split reads for compatibility, but the actions facade always brings the seam.
async function readActionCut(escrow, what, deps) {
  const blockReader = deps.block || deps.evmBlock;
  if (typeof blockReader !== "function") {
    const status = await assertOrderOpen(escrow, what, deps);
    const window = await readActionWindow(escrow, what, deps);
    return { status, window, blockTag: deps.blockTag || "latest", block: null };
  }
  let cut;
  try {
    cut = await orderRead(escrow, { call: deps.call, block: blockReader, blockTag: deps.blockTag });
  } catch (error) {
    if (error instanceof SdkError) throw error;
    throw new SdkError("contract-reverted", { step: what, why: "escrow-unread" });
  }
  if (!cut.status.isFunded || cut.status.isClaimed || cut.status.isRefunded) {
    throw new SdkError("contract-reverted", { step: what, why: "closed" });
  }
  return {
    status: cut.status,
    window: { marked: cut.ready, deadlines: { readyBy: cut.readyBy, t1: cut.t1 }, at: cut.block.timestamp },
    blockTag: "0x" + cut.block.number.toString(16),
    block: cut.block,
  };
}

async function deviceTimeOf(deps, what) {
  let raw = Math.floor(Date.now() / 1000);
  try {
    if (typeof deps.deviceTime === "function") raw = Number(await deps.deviceTime());
  } catch {
    /* the local clock is the fallback, as before */
  }
  if (!Number.isSafeInteger(raw) || raw <= 0) {
    throw new SdkError("contract-reverted", { step: what, why: "clock-unreadable" });
  }
  return raw;
}

// THE ONE DECISION, ON THE ONE CHAIN READ. Every signing path uses this helper; no path keeps a private margin or
// a second claim rule.
async function decisionAt({
  side,
  status,
  window,
  arrival,
  deps,
  what,
  requiredOperators = undefined,
  refundLeadSec = null,
  margins = null,
}) {
  const deviceTimeSec = await deviceTimeOf(deps, what);
  try {
    return actionDecision({
      side,
      escrow: {
        status,
        ready: window.marked,
        readyBy: Number(window.deadlines.readyBy),
        t1: Number(window.deadlines.t1),
        block: { timestamp: window.at },
      },
      arrival: arrival === undefined ? null : arrival,
      deviceTimeSec,
      requiredOperators,
      ...(refundLeadSec === null || refundLeadSec === undefined ? {} : { refundLeadSec }),
      ...(margins && typeof margins === "object" ? margins : {}),
    });
  } catch (error) {
    if (error instanceof SdkError) throw error;
    throw new SdkError("contract-reverted", { step: what, why: "decision-unread" });
  }
}

const decisionReason = (decision, what) => {
  if (!decision || !decision.reason) return "not-allowed";
  if (decision.reason === "claim-window-closed" || decision.reason === "claim-margin") return "window-closed";
  if (what === "mark-ready" && decision.reason === "ready-marked") return "already-ready";
  if (what === "mark-ready" && (decision.reason === "ready-window-closed" || decision.reason === "claim-window"))
    return "ready-window-closed";
  if (
    what === "mark-ready" &&
    ["refund-window", "refund-window-opens", "confirmations", "arrival-unknown", "sale-lead-unknown"].includes(
      decision.reason,
    )
  )
    return "arrival-unread";
  if (what === "refund" && decision.reason === "refund-window-opens") return "too-early";
  if (what === "refund" && decision.reason === "claim-window") return "too-early";
  if (what === "refund" && decision.reason === "refund-margin") return "too-early";
  return decision.reason;
};

// THE ACTION IS EXECUTED ON PAPER BEFORE IT IS SIGNED. `eth_call` runs the same call against the latest state
// from the same sender, so a revert becomes a named refusal instead of a mined transaction that changed nothing.
// The guards above answer the questions we know how to ask; this answers the contract itself, including its own
// deadlines. A caller without a call seam keeps the old behaviour.
//
// IT IS NOT USED FOR AN ACTION THAT CARRIES A HALF. A claim or a refund puts the half in the calldata, and the
// dry run would hand it to the RPC operator before any money moves; see assertHalfMatchesCommit below.
async function simulateAction(escrow, data, what, deps) {
  const call = deps.call;
  if (typeof call !== "function") return;
  try {
    await call({ to: escrow, data, from: deps.from });
  } catch (error) {
    const detail = error && (error.data || error.message);
    const message = String((error && error.message) || "");
    // A transport or wallet failure is not a revert. Keep it as it came: only a contract answer is turned into
    // this action's refusal.
    const reverted =
      (error && error.code === "contract-reverted") ||
      (error && typeof error.data === "string" && error.data.startsWith("0x")) ||
      /execution reverted|revert/i.test(message);
    if (!reverted) throw error;
    throw new SdkError("contract-reverted", {
      step: what,
      why: "simulation",
      detail: typeof detail === "string" ? detail.slice(0, 200) : null,
    });
  }
}

// A DRY RUN MUST NOT HAND THE HALF TO THE RPC. `eth_call` goes to a public endpoint by default, so simulating
// `claim(half)` or `refund(half)` publishes the half to a third party while the escrow is still open and the ETH
// has not moved. Whoever keeps that call holds both halves of the Monero key when the person declines the
// transaction in the wallet or the send never lands.
//
// The simulation added exactly one check, and it is arithmetic: the half's point commitment must equal the
// order's. The contract compares the LOW 160 BITS of `keccak256(x||y)` of `half*G`
// (NinseiEscrow.halfMatchesCommit); the same formula runs here over the half we hold, against the slot READ FROM
// THE ESCROW. Every other refusal the contract can give (closed, unfunded, not ready, window closed) is answered
// by the state and clock guards above, before this line.
const low160Hex = (value) =>
  String(value == null ? "" : value)
    .replace(/^0x/i, "")
    .toLowerCase()
    .slice(-40);
async function assertHalfMatchesCommit(escrow, half, slot, what, deps) {
  const field = what === "claim" ? "halfClaimer" : "halfLocker";
  let got;
  try {
    got = low160Hex(halfCommitmentHex(BigInt(half), secp256k1, keccak256));
  } catch {
    throw new SdkError("bad-input", { field });
  }
  const call = deps.call || readContract;
  let commit;
  try {
    commit = decodeBytes32(
      await call({ to: escrow, data: encodeRead(slot), block: deps.blockTag || "latest" }),
      slot + "()",
    );
  } catch {
    // AN UNREAD ORDER IS NOT A MATCHING ONE.
    throw new SdkError("contract-reverted", { step: what, why: "slots-unreadable" });
  }
  if (got !== low160Hex(commit)) {
    throw new SdkError("contract-reverted", { step: what, why: "half-mismatch" });
  }
}

// Claim the ETH by the CLAIMER'S half. The field name in the contract is halfClaimer (:213); the former word
// "secret" is a synonym of the same value (the half serves as the preimage of the commitment), while "hashlock"
// lied here: the current contract has NO hashlock field. Instead it has two half commitments -
// commitHalfClaimer and commitHalfLocker (:74-75), and claim compares the half against the first (:217).
// In production this is the second half of the Monero spend key, so claiming and revealing the half are one
// action: the half is published by whoever claims, and it is also obtained by the other side (HalfRevealed,:222).
export async function claimOrder({ escrow, halfClaimer, expect, arrival = null, onStep, deps = {}, margins = null }) {
  if (!escrow) throw new SdkError("bad-input", { field: "escrow" });
  if (!halfClaimer) throw new SdkError("bad-input", { field: "halfClaimer" });
  // STATE, TIME, SLOTS AND THE HALF BEFORE SIGNING: a claim reveals the half, and it must be revealed in the VERY
  // order whose commitments we know, while that order is open. The contract's ready rule is TIME-DEPENDENT: before
  // `readyBy` it requires the mark, after `readyBy` it allows a claim without it. Both are checked from the
  // chain's own timestamp when the actions facade brings one.
  const cut = await readActionCut(escrow, "claim", deps);
  const { status, window } = cut;
  // ONE DECISION, INCLUDING THE UNMARKED SALE. After readyBy the contract allows a claim without the mark, but the
  // SDK must not let that become a claim without proof that the exact XMR arrived. A marked order needs no arrival
  // read; an unmarked one needs the exact verdict and is refused when the read is missing or unfinished.
  const decision = await decisionAt({ side: "sale", status, window, arrival, deps, what: "claim", margins });
  if (decision.action !== "claim") {
    const why =
      decision.reason === "escrow-stale"
        ? "escrow-stale"
        : decision.reason !== "bad-deadlines" && !window.marked && window.at < Number(window.deadlines.readyBy)
          ? "not-ready"
          : decisionReason(decision, "claim");
    throw new SdkError("contract-reverted", { step: "claim", why });
  }
  const sameCut = { ...deps, blockTag: cut.blockTag };
  await assertOrderSlots(escrow, expect, "claim", sameCut);
  // THE HALF IS CHECKED HERE, NOT BY A DRY RUN: the escrow's own comparison, computed locally and read against
  // the order. No call carries the half until the send.
  await assertHalfMatchesCommit(escrow, halfClaimer, "commitHalfClaimer", "claim", sameCut);
  onStep?.("confirm-claim");
  // THE WALLET SIZES THE CLAIM AT ITS OWN REQUEST. A fixed limit ignored Arbitrum's variable L1 posting cost;
  // the signing wallet estimates the transaction it is about to show, including the calldata it already holds.
  // The SDK must not make a preliminary fee request with the half, so it passes no limit at all.
  const hash = await (deps.send || sendTransaction)({ to: escrow, data: encodeClaim(halfClaimer) });
  return { hash };
}

// THE REFUND IS DRY-RUN WITHOUT THE HALF. `refund(0)` reaches the contract's own state and clock checks, and a
// zero word never matches `commitHalfLocker`, so the only acceptable answer is `BadHalf`. Any other revert, a
// transport failure or no revert at all refuses before the wallet is asked. The real half stays out of `eth_call`.
const BAD_HALF_SELECTOR = "0x0911bd1c";
const REFUND_WITHOUT_HALF = encodeRefund("0x" + "00".repeat(32));
const revertSelectorOf = (error) => {
  const candidates = [
    error && error.data,
    error && error.data && error.data.data,
    error && error.cause && error.cause.data,
    error && error.cause && error.cause.data && error.cause.data.data,
    error && error.info && error.info.error && error.info.error.data,
    error && error.error && error.error.data,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && /^0x[0-9a-f]{8}/i.test(value)) return value.slice(0, 10).toLowerCase();
  }
  return null;
};
const isRevert = (error, selector) =>
  selector !== null || /execution reverted|revert/i.test(String((error && error.message) || ""));
async function simulateRefundWithoutHalf(escrow, deps) {
  const call = deps.call;
  // A direct caller without a reader keeps the old path; the actions facade always brings one.
  if (typeof call !== "function") return;
  try {
    await call({ to: escrow, data: REFUND_WITHOUT_HALF });
  } catch (error) {
    const selector = revertSelectorOf(error);
    if (selector === BAD_HALF_SELECTOR) return;
    if (!isRevert(error, selector)) throw error;
    throw new SdkError("contract-reverted", {
      step: "refund",
      why: "simulation",
      detail: selector || String((error && error.message) || "").slice(0, 200),
    });
  }
  throw new SdkError("contract-reverted", { step: "refund", why: "simulation", detail: "no-revert" });
}

// Refund after the settlement deadline t1. It requires the DEPOSITOR'S half: the contract compares its hash
// against the commitHalfLocker commitment (:235), publishes it and always sends the money to the depositor
// (:242). Hence a consequence to be aware of: it is not "anyone" who can refund, but whoever holds the
// depositor's half - the depositor itself or whoever it gave it to. The contract does not check the sender
// (:228-231), but the freedom to call is not the freedom to sign: the right to run the transaction is given by
// the half itself.
export async function refundOrder({
  escrow,
  halfLocker,
  onStep,
  expect = null,
  arrival = null,
  refundLeadSec = null,
  requiredOperators = undefined,
  deps = {},
  margins = null,
}) {
  if (!escrow) throw new SdkError("bad-input", { field: "escrow" });
  if (!halfLocker) throw new SdkError("bad-input", { field: "halfLocker" });
  // A CLOSED ORDER IS NOT A REFUND. The state, the clock and the arrival are read before the half is signed; the
  // early window and the late t1 boundary belong to the one action decision, not to a private rule here.
  const cut = await readActionCut(escrow, "refund", deps);
  const decision = await decisionAt({
    side: "buy",
    status: cut.status,
    window: cut.window,
    arrival,
    deps,
    what: "refund",
    refundLeadSec,
    requiredOperators,
    margins,
  });
  if (decision.action !== "refund") {
    throw new SdkError("contract-reverted", { step: "refund", why: decisionReason(decision, "refund") });
  }
  // THE SLOT CHECK HERE TOO, WHEN EXPECTATIONS ARE GIVEN. A refund REVEALS the half - that is, it is as
  // irreversible as a claim, and signing it under an order whose commitments we have not checked is forbidden
  // for the same reason. Expectations are optional for compatibility with previous calls (the page calls without
  // them); the core always passes them.
  const sameCut = { ...deps, blockTag: cut.blockTag };
  if (expect) await assertOrderSlots(escrow, expect, "refund", sameCut);
  // THE SAME LOCAL CHECK ON THE DEPOSITOR'S HALF. A refund reveals it exactly as a claim reveals the claimer's,
  // so it is compared with the escrow's `commitHalfLocker` before the signature and never sent to a dry run.
  await assertHalfMatchesCommit(escrow, halfLocker, "commitHalfLocker", "refund", sameCut);
  await simulateRefundWithoutHalf(escrow, deps);
  onStep?.("confirm-refund");
  const hash = await (deps.send || sendTransaction)({ to: escrow, data: encodeRefund(halfLocker) });
  return { hash };
}

// Readiness: "I saw the XMR on the shared address". Before `readyBy` the contract requires it for a claim and
// refuses a refund; after `readyBy` a claim is allowed even without it, while a refund opens only at `t1`
// (the mark itself can no longer be set). The party that deposited the ETH sets it, and only after it has itself
// seen the XMR lock. THE MARK WINDOW IS LIMITED: only on a funded order, only before readyBy and only once.
export async function markReadyOrder({ escrow, expect, onStep, arrival = null, deps = {}, margins = null }) {
  if (!escrow) throw new SdkError("bad-input", { field: "escrow" });
  // A MARK ON A CLOSED OR ALREADY MARKED ORDER IS REFUSED. Then the slot check: ready() grants the claimer
  // settlement at its own address, and the grant is given to the VERY order whose points and commitments we have
  // checked. A mark on a foreign order is a signature under what we did not assemble.
  const cut = await readActionCut(escrow, "mark-ready", deps);
  // THE WATCH'S ARRIVAL IS PART OF THE DECISION, NOT A SECOND OPINION. An unread, short or unknown payment is not
  // a mark; the same pure rule that answers the card answers this signing path.
  const decision = await decisionAt({
    side: "buy",
    status: cut.status,
    window: cut.window,
    arrival,
    deps,
    what: "mark-ready",
    margins,
  });
  if (decision.action !== "markReady") {
    throw new SdkError("contract-reverted", { step: "mark-ready", why: decisionReason(decision, "mark-ready") });
  }
  await assertOrderSlots(escrow, expect, "mark-ready", { ...deps, blockTag: cut.blockTag });
  await simulateAction(escrow, encodeMarkReady(), "mark-ready", deps);
  onStep?.("confirm-mark-ready");
  const hash = await (deps.send || sendTransaction)({ to: escrow, data: encodeMarkReady() });
  return { hash };
}
