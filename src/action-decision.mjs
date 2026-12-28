// ONE DECISION FOR REFUND, CLAIM, READY MARK AND THE SALE'S SEND WINDOW.
//
// This module is deliberately pure. It receives the escrow cut and the two clocks as data; it never calls Date.now()
// and never reads a wallet, a chain or a configuration. The SDK paths that sign, the site and the recovery page can
// therefore agree on one answer before any of them asks a person to confirm.
import { SdkError } from "./errors.mjs";
import { SALE_AMOUNT_RULE, saleAcceptanceLimit } from "./saleAmount.mjs";

export const ACTION_DECISION_DEFAULTS = Object.freeze({
  refundLeadSec: 780,
  refundMarginSec: 180,
  claimMarginSec: 60,
  markReadyMarginSec: 60,
  maxBlockAgeSec: 600,
});

const bad = (field, why = null) => new SdkError("bad-input", why ? { field, why } : { field });
const int = (value, field, { min = 0 } = {}) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw bad(field);
  return n;
};
const bool = (value, field) => {
  if (typeof value !== "boolean") throw bad(field);
  return value;
};
const optionalInt = (value, field, fallback) => (value === undefined || value === null ? fallback : int(value, field));

function readEscrow(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object") throw bad("escrow");
  const status = value.status;
  if (!status || typeof status !== "object") throw bad("escrow.status");
  const isFunded = bool(status.isFunded, "escrow.status.isFunded");
  const isClaimed = bool(status.isClaimed, "escrow.status.isClaimed");
  const isRefunded = bool(status.isRefunded, "escrow.status.isRefunded");
  const ready = bool(value.ready, "escrow.ready");
  const readyBy = int(value.readyBy, "escrow.readyBy", { min: 1 });
  const t1 = int(value.t1, "escrow.t1", { min: 1 });
  const block = value.block;
  if (!block || typeof block !== "object") throw bad("escrow.block");
  const blockTimeSec = int(block.timestamp, "escrow.block.timestamp", { min: 1 });
  return { status: { isFunded, isClaimed, isRefunded }, ready, readyBy, t1, blockTimeSec };
}

// A TXID WITHOUT AN OUTPUT IS NOT A PAYMENT. The sale's send rule and the buy's confirming rule both need to know
// whether the address already holds money; the verdict's `outputs` (or its transfers) is what proves that.
function paymentEvidence(arrival) {
  if (!arrival || typeof arrival !== "object") return null;
  const transfers = Array.isArray(arrival.transfers) ? arrival.transfers : [];
  const outputs = [
    ...(Array.isArray(arrival.outputs) ? arrival.outputs : []),
    ...transfers.flatMap((transfer) => (Array.isArray(transfer.outputs) ? transfer.outputs : [])),
  ];
  const txid = arrival.txid || transfers.find((transfer) => transfer.txid)?.txid || null;
  // THE AMOUNT MAY BE UNVERIFIED OR UNREAD; ITS OUTPUT IS STILL A PAYMENT. A txid alone is not, because a txid can
  // be reported without any output the swap address owns.
  if (!txid || !outputs.length) return null;
  const operators = new Set([
    ...(Array.isArray(arrival.operators) ? arrival.operators : []),
    ...transfers.flatMap((transfer) => (Array.isArray(transfer.operators) ? transfer.operators : [])),
  ]);
  // AN INCOMPLETE READ HAS NO amountAtomic, BUT ITS AGREED TRANSFERS STILL HAVE VERIFIED FIGURES. Use the explicit
  // agreed sum (or the same sum from the transfers) and the signed amount, rather than treating null as zero.
  let agreed =
    arrival.agreedAtomic === undefined || arrival.agreedAtomic === null ? null : Number(arrival.agreedAtomic);
  if (agreed === null) {
    let sum = 0n;
    let known = true;
    for (const transfer of transfers) {
      if (transfer.agreed !== true) continue;
      for (const output of transfer.outputs || []) {
        if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) {
          known = false;
          continue;
        }
        sum += BigInt(output.amountAtomic);
      }
    }
    agreed = known ? Number(sum) : null;
  }
  return {
    amount: Number(arrival.amountAtomic),
    agreed,
    signed: arrival.signedAtomic === undefined || arrival.signedAtomic === null ? null : Number(arrival.signedAtomic),
    operators: operators.size,
    comparison: arrival.amountComparison,
  };
}

// The arrival's kind is the part the decision needs. An error code is kept as the same kind the returned verdict
// would carry, so a caller that still catches `xmr-underpaid`/`xmr-locked` gets the same rule.
function arrivalKindOf(arrival, arrivalError, requiredOperators) {
  const code = arrivalError && typeof arrivalError === "object" ? arrivalError.code : null;
  if (code === "xmr-underpaid") return "short";
  if (code === "xmr-locked") return "locked";
  if (code) return "unknown";
  if (!arrival || typeof arrival !== "object") return "unknown";
  const state = String(arrival.state || "");
  // A BUSY ANSWER CANNOT PROVE A SHORT PAYMENT OR AN UNKNOWN PAYMENT. The shown part stays visible in the
  // verdict, but an unknown/short conclusion while an operator was busy must not become arrival-short.
  if (arrival.busy === true && (state === "short" || state === "unknown")) return "unknown";
  // AN UNKNOWN READ THAT ALSO CLAIMS ABSENCE IS STILL UNKNOWN: the flag cannot turn a partial read into a
  // complete absence.
  if (state === "unknown") {
    if (arrival.absent === true) return "unknown";
    const payment = paymentEvidence(arrival);
    // The required operators saw the amount while confirmations accrue. An incomplete extra node does not turn
    // that into a refund offer; a single operator does. An unknown read with no verified comparison has no amount
    // evidence at all: a dust transfer there must not become `seen` and close the buyer's refund.
    if (payment && payment.operators >= requiredOperators) {
      const comparison =
        payment.comparison ??
        (Number.isFinite(payment.agreed) && Number.isFinite(payment.signed) && payment.signed > 0
          ? payment.agreed === payment.signed
            ? "exact"
            : payment.agreed > payment.signed
              ? "over"
              : "short"
          : null);
      if (comparison === "short") return "short";
      if (comparison === "exact" || comparison === "over" || comparison === "in-band") return "seen";
    }
    return "unknown";
  }
  if (arrival.absent === true) return "absent";
  if (state === "arrived") return "arrived";
  // `over` is a payment that passed the signed amount. A buy may mark it ready. A sale accepts only the band its
  // own rule names: exact for an old sale, the signed amount through 105% for a new one.
  if (state === "over") return "arrived";
  if (state === "short") return "short";
  if (state === "locked") return "locked";
  if (state === "pool") return "pool";
  if (state === "one-node") return "one";
  if (state === "confirming" || state === "pending") {
    // A PAYMENT SEEN BY ONE OPERATOR IS NOT A CONFIRMING PAYMENT. The amount is real only after the required
    // operator quorum agrees; otherwise the protective refund window must stay open. The operator count is read
    // from the verdict itself, so a txid/amount pair without outputs cannot bypass the guard.
    const seenOperators = new Set([
      ...(Array.isArray(arrival.operators) ? arrival.operators : []),
      ...(Array.isArray(arrival.transfers)
        ? arrival.transfers.flatMap((transfer) => (Array.isArray(transfer.operators) ? transfer.operators : []))
        : []),
    ]);
    if (seenOperators.size > 0 && seenOperators.size < requiredOperators) return "unknown";
    const payment = paymentEvidence(arrival);
    if (payment && payment.operators < requiredOperators) return "unknown";
    const amount = String(arrival.amountAtomic ?? "");
    if (arrival.txid && amount && amount !== "0") {
      if (arrival.amountComparison === "short") {
        if (
          arrival.busy === true &&
          !splitSaleStillConfirming(arrival, "short") &&
          !splitBuyStillConfirming(arrival, "short")
        )
          return "unknown";
        return "short";
      }
      return "seen";
    }
    return state === "pending" ? "unknown" : "confirming";
  }
  return "unknown";
}

// THE UNMARKED CLAIM NEEDS THE SALE'S OWN AMOUNT PROOF. An `at-least` verdict can also sum to the signed amount,
// and a legacy verdict may carry no comparison. The exact rule takes `exact`; a sale signed under the 105% rule
// takes `exact` or an `over` inside that bound. A hand-built verdict cannot widen the band without the figures.
const saleArrivalProof = (arrival, kind) => {
  if (kind !== "arrived" || !arrival || typeof arrival !== "object") return false;
  if (arrival.amountRule === "exact") {
    if (arrival.amountComparison !== "exact") return false;
    // A VISIBLE FURTHER PAYMENT IS NOT SETTLED MONEY. When the read names no visible amount there is no extra
    // transfer to account for; the exact comparison above is the whole proof. A named amount needs the signed
    // total, and a missing or malformed total refuses rather than widening the claim.
    const rawSeen = arrival.seenAtomic === undefined || arrival.seenAtomic === null ? null : arrival.seenAtomic;
    if (rawSeen === null) return true;
    try {
      const seen = BigInt(rawSeen);
      return seen <= BigInt(arrival.amountAtomic);
    } catch {
      return false;
    }
  }
  if (arrival.amountRule !== SALE_AMOUNT_RULE) return false;
  if (arrival.amountComparison !== "exact" && arrival.amountComparison !== "over") return false;
  // AN OVERPAYMENT MUST NAME ITS EXCESS. Without the figure, `signed := total` and any amount would look exact;
  // the read always fills it for `over`, so this only refuses a hand-built or truncated verdict.
  if (arrival.amountComparison === "over" && (arrival.overageAtomic === undefined || arrival.overageAtomic === null))
    return false;
  try {
    const total = BigInt(arrival.amountAtomic);
    const overage = BigInt(
      arrival.overageAtomic === undefined || arrival.overageAtomic === null ? 0 : arrival.overageAtomic,
    );
    const signed = total - overage;
    const limit = saleAcceptanceLimit(signed);
    // A VISIBLE FURTHER PAYMENT IS NOT SETTLED MONEY. The confirmed subtotal can be exact (or inside the 105% band)
    // while another transfer is still confirming or in the pool; that transfer could take the sweep above the limit.
    // `seenAtomic` is the read's whole visible amount, so it must fit the rule before an unmarked claim opens.
    const seen = arrival.seenAtomic === undefined || arrival.seenAtomic === null ? null : BigInt(arrival.seenAtomic);
    const seenLimit = arrival.amountRule === "exact" ? signed : limit;
    return (
      overage >= 0n &&
      signed > 0n &&
      total >= signed &&
      limit !== null &&
      total <= limit &&
      (arrival.amountComparison !== "over" || overage > 0n) &&
      (seen === null || seen <= seenLimit)
    );
  } catch {
    return false;
  }
};

// A SALE PAID IN PARTS IS NOT SHORT WHILE THE REST IS STILL CONFIRMING. The counted amount is the confirmed,
// unlocked, agreed part; the seen amount includes the rest. When the seen amount reaches the signed amount, the
// sale waits for confirmations instead of refusing the claim as unproven. The pool case stays unchanged.
const splitSaleStillConfirming = (arrival, kind) => {
  if (
    kind !== "short" ||
    !arrival ||
    arrival.state !== "confirming" ||
    (arrival.amountRule !== "exact" && arrival.amountRule !== SALE_AMOUNT_RULE)
  )
    return false;
  if (arrival.seenAtomic === null || arrival.seenAtomic === undefined) return false;
  // `amountAtomic` is the displayed (counted or confirming) amount and `shortfallAtomic` is measured from it, so
  // their sum is the signed amount. `countedAtomic` is 0 before the first confirmation and cannot be used here.
  if (
    arrival.amountAtomic === null ||
    arrival.amountAtomic === undefined ||
    arrival.shortfallAtomic === null ||
    arrival.shortfallAtomic === undefined
  )
    return false;
  try {
    return BigInt(arrival.seenAtomic) >= BigInt(arrival.amountAtomic) + BigInt(arrival.shortfallAtomic);
  } catch {
    return false;
  }
};

// A BUY PAID IN PARTS IS NOT AN EMPTY ADDRESS. The confirmed part is below the signed amount while the rest is
// still confirming; `seenAtomic` already covers the signed amount, so this is not a refund case.
const splitBuyStillConfirming = (arrival, kind) => {
  if (kind !== "short" || !arrival || arrival.state !== "confirming") return false;
  if (arrival.seenAtomic === null || arrival.seenAtomic === undefined) return false;
  if (
    arrival.amountAtomic === null ||
    arrival.amountAtomic === undefined ||
    arrival.shortfallAtomic === null ||
    arrival.shortfallAtomic === undefined
  )
    return false;
  try {
    return BigInt(arrival.seenAtomic) >= BigInt(arrival.amountAtomic) + BigInt(arrival.shortfallAtomic);
  } catch {
    return false;
  }
};

const confirmationCount = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

// A PAYMENT ON ITS WAY IS NAMED WITH ITS CONFIRMATIONS. The top-level count is the lowest count still waiting;
// `waiting` names each part that is short of its target (a pool part has zero confirmations and `pool: true`).
const paymentOnItsWayDetails = (arrival, kind) => {
  const rawNeed = confirmationCount(arrival && arrival.needConfirmations);
  const needConfirmations = rawNeed !== null && rawNeed > 0 ? rawNeed : null;
  const transfers =
    arrival && Array.isArray(arrival.transfers)
      ? arrival.transfers.filter((transfer) => transfer && typeof transfer === "object" && transfer.agreed !== false)
      : [];
  const waiting = [];
  let confirmedPart = false;
  for (const transfer of transfers) {
    const pool = transfer.pool === true;
    const confirmations = pool ? 0 : confirmationCount(transfer.confirmations);
    const done =
      !pool &&
      (transfer.confirmed === true ||
        (needConfirmations !== null && confirmations !== null && confirmations >= needConfirmations));
    if (done) {
      confirmedPart = true;
      continue;
    }
    waiting.push({
      txid: transfer.txid === undefined || transfer.txid === null ? null : String(transfer.txid),
      confirmations,
      needConfirmations,
      pool,
    });
  }
  if (!transfers.length) {
    const pool = kind === "pool" || arrival.pool === true || arrival.state === "pool";
    const confirmations = pool ? 0 : confirmationCount(arrival.confirmations);
    const done = !pool && needConfirmations !== null && confirmations !== null && confirmations >= needConfirmations;
    if (done) {
      confirmedPart = true;
    } else {
      waiting.push({
        txid: arrival.txid === undefined || arrival.txid === null ? null : String(arrival.txid),
        confirmations,
        needConfirmations,
        pool,
      });
    }
  }
  const split = splitBuyStillConfirming(arrival, kind);
  const poolOnly = waiting.length > 0 && waiting.every((entry) => entry.pool) && !confirmedPart && !split;
  const partial = !poolOnly && (confirmedPart || split || waiting.some((entry) => entry.pool));
  const confirmations = (() => {
    if (!waiting.length) return confirmationCount(arrival && arrival.confirmations);
    const counts = waiting.map((entry) => entry.confirmations);
    return counts.some((count) => count === null) ? null : Math.min(...counts);
  })();
  return {
    payment: poolOnly ? "pool" : partial ? "partly-confirming" : "confirming",
    confirmations,
    needConfirmations,
    waiting,
  };
};

const knownArrival = (kind) => ["arrived", "short", "locked", "absent"].includes(kind);

export function actionDecision(request) {
  if (!request || typeof request !== "object") throw bad("request");
  if (request.side !== "buy" && request.side !== "sale") throw bad("side");
  const deviceTimeSec = int(request.deviceTimeSec, "deviceTimeSec", { min: 1 });
  const requiredOperators =
    request.requiredOperators === undefined || request.requiredOperators === null
      ? 2
      : int(request.requiredOperators, "requiredOperators", { min: 1 });
  const escrow = readEscrow(request.escrow === undefined ? null : request.escrow);
  const arrival = request.arrival === undefined ? null : request.arrival;
  const kind = arrivalKindOf(arrival, request.arrivalError, requiredOperators);
  const read = knownArrival(kind) ? "complete" : "unknown";
  const answer = (action, reason, untilSec = null, payment = null) => ({
    action,
    reason,
    untilSec,
    blockTimeSec: escrow ? escrow.blockTimeSec : null,
    deviceTimeSec,
    read,
    payment: payment ? payment.payment : null,
    confirmations: payment ? payment.confirmations : null,
    needConfirmations: payment ? payment.needConfirmations : null,
    waiting: payment ? payment.waiting : [],
  });

  if (!escrow) return answer("unknown", "escrow-unread");
  const { status, ready, readyBy, t1, blockTimeSec } = escrow;
  // A DEVICE CLOCK MAY CLOSE A WINDOW, NEVER OPEN ONE. Every closing boundary uses the later of the read block and
  // the device; every opening boundary uses the read block.
  const closingNow = Math.max(blockTimeSec, deviceTimeSec);

  if (status.isClaimed || status.isRefunded) return answer("none", "closed");
  if (!status.isFunded) return answer("none", "not-funded");
  if (!(readyBy < t1)) return answer("unknown", "bad-deadlines");

  const refundLeadSec = optionalInt(request.refundLeadSec, "refundLeadSec", ACTION_DECISION_DEFAULTS.refundLeadSec);
  const refundMarginSec = optionalInt(
    request.refundMarginSec,
    "refundMarginSec",
    ACTION_DECISION_DEFAULTS.refundMarginSec,
  );
  const claimMarginSec = optionalInt(request.claimMarginSec, "claimMarginSec", ACTION_DECISION_DEFAULTS.claimMarginSec);
  const markReadyMarginSec = optionalInt(
    request.markReadyMarginSec,
    "markReadyMarginSec",
    ACTION_DECISION_DEFAULTS.markReadyMarginSec,
  );
  // A CLOSING WINDOW MAY NOT REST ON AN OLD BLOCK. The age is measured against the device clock, which can only
  // narrow a closing window; a refund opened by a block at `t1` is not age-limited. A device clock that runs more
  // than `maxBlockAgeSec` ahead is deliberately indistinguishable from an old read: both close the windows rather
  // than sign on a cut the caller cannot prove is current.
  const maxBlockAgeSec = optionalInt(request.maxBlockAgeSec, "maxBlockAgeSec", ACTION_DECISION_DEFAULTS.maxBlockAgeSec);
  const staleEscrow = deviceTimeSec - blockTimeSec > maxBlockAgeSec;
  const earlyRefundClosesAt = readyBy - refundMarginSec;
  const claimClosesAt = t1 - claimMarginSec;

  if (request.side === "buy") {
    // The settlement deadline is a read-block fact. A device clock at or after t1 must not open it.
    if (blockTimeSec >= t1) return answer("refund", "late-refund");
    if (staleEscrow) return answer("unknown", "escrow-stale");
    if (blockTimeSec >= readyBy) return answer("none", "claim-window");
    if (ready) return answer("none", "ready-marked");

    if (kind === "arrived") {
      const markClosesAt = readyBy - markReadyMarginSec;
      if (blockTimeSec < markClosesAt && closingNow < markClosesAt) {
        return answer("markReady", "arrival-verified", markClosesAt);
      }
      return answer("none", "ready-window-closed");
    }

    // Both operators see the full amount; its confirmations are still accruing. A refund would cut a swap that is
    // going fine, and a ready mark is not allowed until the arrival is complete. In the last part of the refund
    // window the payment stays visible in the answer, but the person may take the way out before its confirmations
    // complete; the protective margin still closes that offer.
    const visiblePayment = kind === "pool" || kind === "confirming" ? paymentEvidence(arrival) : null;
    const paymentOnItsWay =
      kind === "seen" ||
      splitBuyStillConfirming(arrival, kind) ||
      ((kind === "pool" || kind === "confirming") &&
        visiblePayment !== null &&
        visiblePayment.operators >= requiredOperators);
    if (paymentOnItsWay) {
      const payment = paymentOnItsWayDetails(arrival, kind);
      const paymentRefundOpensAt = Math.max(readyBy - refundLeadSec, readyBy - ACTION_DECISION_DEFAULTS.refundLeadSec);
      if (blockTimeSec >= paymentRefundOpensAt && closingNow < earlyRefundClosesAt) {
        return answer("refund", "arrival-confirming", earlyRefundClosesAt, payment);
      }
      return answer("later", "confirmations", null, payment);
    }

    // A short or locked payment is already a reason to offer the way out. The protective margin still closes it.
    if (kind === "short" || kind === "locked") {
      if (closingNow < earlyRefundClosesAt)
        return answer("refund", kind === "short" ? "arrival-short" : "arrival-locked", earlyRefundClosesAt);
      return answer("none", "refund-margin");
    }

    // An unknown, absent or one-operator read is not a payment. It waits for the warning window, then is offered
    // as a refund with the uncertainty still visible; the caller decides whether to ask the person.
    const refundOpensAt = readyBy - refundLeadSec;
    // A device clock may close the window even when the read block is still early; it may never open one.
    if (closingNow >= earlyRefundClosesAt) return answer("none", "refund-margin");
    if (blockTimeSec < refundOpensAt) return answer("later", "refund-window-opens", refundOpensAt);
    return answer("refund", "refund-window", earlyRefundClosesAt);
  }

  // Sale: the seller may start sending XMR until the node's lead before readyBy. The same deadline is used when a
  // card is reopened; the decision does not sign or send.
  if (blockTimeSec >= t1) return answer("none", "claim-window-closed");
  if (staleEscrow) return answer("unknown", "escrow-stale");
  const payment = paymentEvidence(arrival);
  if (ready) {
    if (closingNow < claimClosesAt) return answer("claim", "claim-ready", claimClosesAt);
    return answer("none", "claim-margin");
  }
  if (blockTimeSec >= readyBy) {
    if (saleArrivalProof(arrival, kind)) {
      if (closingNow < claimClosesAt) return answer("claim", "claim-proof", claimClosesAt);
      return answer("none", "claim-margin");
    }
    if (kind === "unknown" || kind === "one" || kind === "confirming" || kind === "pool") {
      return answer("unknown", "arrival-unknown");
    }
    if (kind === "seen" || splitSaleStillConfirming(arrival, kind)) return answer("later", "confirmations");
    return answer("none", "claim-not-proven");
  }

  // THE ADDRESS ALREADY HOLDS MONEY. A reopened card must not ask for the same XMR again, whether the read is
  // full, short, locked, in the pool, seen by one operator or still unknown: wait for the claim window instead.
  if (payment || ["seen", "arrived", "short", "locked", "pool", "one"].includes(kind)) {
    return answer("later", "claim-window-opens", readyBy);
  }
  // The lead is required only when XMR may still be sent. A marked claim, an exact unmarked one and an expired sale
  // must answer without it; a lead that is missing where a send is still possible is an unknown answer, never a
  // request to send.
  const saleLeadSec =
    request.saleLeadSec === undefined || request.saleLeadSec === null || request.saleLeadSec === ""
      ? null
      : int(request.saleLeadSec, "saleLeadSec");
  if (saleLeadSec === null) return answer("unknown", "sale-lead-unknown");
  const sendClosesAt = readyBy - saleLeadSec;
  if (blockTimeSec < sendClosesAt && closingNow < sendClosesAt) return answer("sendXmr", "send-window", sendClosesAt);
  // The ring is closed, but the claim may still open at readyBy if the exact amount is proven by then.
  return answer("later", "claim-window-opens", readyBy);
}
