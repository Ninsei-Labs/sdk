// THE SIGNED ANSWER A RELAY RETURNS.
//
// The relay's outer `quote` frame is signed by the maker's quote key in the selected relay key's domain. Its
// `payload` is a JSON string with the factory, the signed `OrderQuote`, the node half and both view points. This
// module checks both signatures and binds the answer to the request terms before the caller can fund anything.
import { SdkError } from "./errors.mjs";
import { keccak256, secp256k1 } from "./primitives.mjs";
import { recoverOrderQuoteKey } from "./quoteEip712.mjs";
import { xmrAmountVerdict } from "./xmrAmountPolicy.mjs";
import { requireRelayKey, relayDomainSeparator } from "./relayDomain.mjs";
import * as engine from "./engine.mjs";

export const RELAY_QUOTE_TYPE =
  "Quote(string relayId,address provider,bytes32 session,bytes32 requestId,uint64 counter,bytes32 requestHash,string payload,uint64 time)";

const wireText = (value, field) => {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return String(value);
  throw new SdkError("bad-input", { field });
};
const wireNumber = (value, field) => {
  let n = null;
  try {
    n = Number(value);
  } catch {
    n = null;
  }
  if (!Number.isFinite(n)) throw new SdkError("bad-input", { field });
  return n;
};
const utf8 = (value, field = "text") => new TextEncoder().encode(wireText(value, field));
const concat = (...arrays) => {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
};
const hexBytes = (value, field, width) => {
  const text = wireText(value === undefined || value === null ? "" : value, field).replace(/^0x/, "");
  if (!new RegExp("^[0-9a-fA-F]{" + width * 2 + "}$").test(text)) throw new SdkError("bad-input", { field });
  const out = new Uint8Array(width);
  for (let i = 0; i < width; i += 1) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const wordAddress = (value, field) => {
  const out = new Uint8Array(32);
  out.set(hexBytes(value, field, 20), 12);
  return out;
};
const wordBytes32 = (value, field) => hexBytes(value, field, 32);
const wordUint = (value, field) => {
  let n = null;
  try {
    n = BigInt(value);
  } catch {
    n = null;
  }
  if (n === null || n < 0n) throw new SdkError("bad-input", { field });
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && n > 0n; i -= 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
};
const wordString = (value, field) => keccak256(utf8(value === undefined || value === null ? "" : value, field));

export function relayQuoteStructHash(answer) {
  if (!answer || typeof answer !== "object") throw new SdkError("bad-input", { field: "answer" });
  return keccak256(
    concat(
      keccak256(utf8(RELAY_QUOTE_TYPE)),
      wordString(answer.relayId, "answer.relayId"),
      wordAddress(answer.provider, "answer.provider"),
      wordBytes32(answer.session, "answer.session"),
      wordBytes32(answer.requestId, "answer.requestId"),
      wordUint(answer.counter, "answer.counter"),
      wordBytes32(answer.requestHash, "answer.requestHash"),
      wordString(answer.payload, "answer.payload"),
      wordUint(answer.time, "answer.time"),
    ),
  );
}

export function relayQuoteDomainSeparator(relayKey) {
  return relayDomainSeparator({ keccak256 }, relayKey);
}

export function relayQuoteDigest(answer, relayKey) {
  return keccak256(
    concat(Uint8Array.from([0x19, 0x01]), relayQuoteDomainSeparator(relayKey), relayQuoteStructHash(answer)),
  );
}

export const RELAY_REQUEST_TYPE =
  "QuoteRequest(string relayId,address provider,bytes32 session,bytes32 requestId,uint64 counter,uint64 expiry,string payload,uint256 feeBps,address feeRecipient)";

export function relayRequestStructHash(request) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "forwarded" });
  return keccak256(
    concat(
      keccak256(utf8(RELAY_REQUEST_TYPE)),
      wordString(request.relayId, "forwarded.relayId"),
      wordAddress(request.provider, "forwarded.provider"),
      wordBytes32(request.session, "forwarded.session"),
      wordBytes32(request.requestId, "forwarded.requestId"),
      wordUint(request.counter, "forwarded.counter"),
      wordUint(request.expiry, "forwarded.expiry"),
      wordString(request.payload, "forwarded.payload"),
      wordUint(request.feeBps, "forwarded.feeBps"),
      wordAddress(request.feeRecipient, "forwarded.feeRecipient"),
    ),
  );
}

export function relayRequestDigest(request, relayKey) {
  return keccak256(
    concat(Uint8Array.from([0x19, 0x01]), relayQuoteDomainSeparator(relayKey), relayRequestStructHash(request)),
  );
}

/**
 * THE FORWARDED REQUEST IS THE RELAY'S OWN SIGNED FRAME. The answer's `requestHash` is the digest of this
 * object; without recomputing it, a relay could forward a different payload or maker while returning a
 * correctly signed answer. The client always passes the answer's hash; a missing value becomes an empty
 * string and fails the comparison.
 *
 * The frame's expiry and counter are not checked here. A fresh salt per request binds the payload, so a
 * replayed old frame fails the payload comparison; the hash comparison then rejects a substituted one.
 */
export function verifyRelayForwarded({ forwarded, relayKey, payload, provider, requestHash = null } = {}) {
  if (
    !forwarded ||
    typeof forwarded !== "object" ||
    forwarded.type !== "quote_request" ||
    wireNumber(forwarded.version, "forwarded.version") !== 1
  ) {
    throw new SdkError("quote-refused", { step: "answer", why: "forwarded" });
  }
  let key = null;
  try {
    key = requireRelayKey(relayKey);
  } catch {
    throw new SdkError("quote-refused", { step: "relay-info", why: "key" });
  }
  if (
    wireText(
      forwarded.payload === undefined || forwarded.payload === null ? "" : forwarded.payload,
      "forwarded.payload",
    ) !== payload
  ) {
    throw new SdkError("quote-refused", { step: "answer", why: "forwarded-payload" });
  }
  if (!same(forwarded.provider, provider)) {
    throw new SdkError("quote-refused", { step: "answer", why: "forwarded-provider" });
  }
  const recovered = recoverAddress(relayRequestDigest(forwarded, key), forwarded.signature);
  if (recovered === null || recovered !== key) {
    throw new SdkError("quote-refused", { step: "answer", why: "forwarded-signature" });
  }
  if (requestHash !== null && requestHash !== undefined) {
    const digest = hex(relayRequestDigest(forwarded, key));
    if (!same(digest, requestHash)) {
      throw new SdkError("quote-refused", { step: "answer", why: "forwarded-hash" });
    }
  }
  return forwarded;
}

const hex = (bytes) => {
  let out = "0x";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
};
function recoverAddress(digest, signature) {
  const sig = wireText(signature === undefined || signature === null ? "" : signature, "signature").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{130}$/.test(sig)) return null;
  let v = parseInt(sig.slice(128, 130), 16);
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  try {
    const parsedSignature = secp256k1.Signature.fromBytes(
      concat(hexBytes(sig.slice(0, 64), "signature", 32), hexBytes(sig.slice(64, 128), "signature", 32)),
    );
    // LOW-S IS THE CONTRACT'S RULE FOR EVERY RECOVERED SIGNATURE. A high-s twin recovers the same key only with
    // the flipped recovery bit, and the router rejects it; the relay frame must not admit a signature the order
    // path would refuse.
    if (parsedSignature.hasHighS()) return null;
    const publicKey = parsedSignature.addRecoveryBit(v).recoverPublicKey(digest);
    return hex(keccak256(publicKey.toBytes(false).slice(1)).slice(12));
  } catch {
    return null;
  }
}

// The outer frame: signed by the quote key in the relay domain.
export function verifyRelayQuoteFrame(answer, quoteKey, relayKey) {
  if (
    !answer ||
    typeof answer !== "object" ||
    answer.type !== "quote" ||
    wireNumber(answer.version, "answer.version") !== 1
  ) {
    throw new SdkError("quote-refused", { step: "answer", why: "frame" });
  }
  const recovered = recoverAddress(relayQuoteDigest(answer, relayKey), answer.signature);
  if (recovered === null || recovered !== String(quoteKey || "").toLowerCase()) {
    throw new SdkError("quote-refused", { step: "answer", why: "signature" });
  }
  return answer;
}

const ZERO = "0x" + "00".repeat(20);
const lower = (value) => wireText(value === undefined || value === null ? "" : value, "field").toLowerCase();
const same = (a, b) => lower(a) === lower(b);

export function checkOrderQuote(quote, terms, nowSec) {
  const order = terms.order;
  const bid = terms.side === "bid";
  if (!quote || typeof quote !== "object") throw new SdkError("quote-refused", { step: "answer", why: "quote" });
  const pairs = [
    ["chainId", String(order.chainId)],
    ["factory", order.factory],
    ["locker", order.locker],
    ["claimer", order.claimer],
    ["readyBy", String(order.readyBy)],
    ["t1", String(order.t1)],
    ["salt", order.salt],
    ["claimTip", String(terms.claimTip)],
    ["provider", terms.maker],
    ["registry", terms.registry],
  ];
  for (const [field, want] of pairs) {
    if (!same(quote[field], want)) throw new SdkError("quote-refused", { step: "answer", why: "field", field });
  }
  // THE ETH SIDE IS A FLOOR ON A BID, EXACT ON AN ASK. v4's proof binds the exact XMR, not the floor: the maker
  // signs the ETH its current walk yields, and the client checks that it is at least the floor the seller entered.
  let quoteAmount = null;
  let floor = null;
  try {
    quoteAmount = BigInt(String(quote.amount));
    floor = BigInt(String(order.amount));
  } catch {
    throw new SdkError("quote-refused", { step: "answer", why: "amount" });
  }
  if (bid ? quoteAmount < floor : quoteAmount !== floor) {
    throw new SdkError("quote-refused", { step: "answer", why: "field", field: "amount" });
  }
  // THE XMR SIDE IS EXACT ON A BID AND AT LEAST THE REQUESTED AMOUNT ON AN ASK. The v4 proof binds the exact XMR;
  // accepting a smaller amount here would let a funded order prove a different order.
  const xmr = xmrAmountVerdict({ side: terms.side, requested: terms.xmrAmount, signed: quote.xmrAmount });
  if (!xmr.ok) throw new SdkError("quote-refused", { step: "answer", why: "field", field: "xmrAmount" });
  if (same(quote.feeRecipient, ZERO)) {
    throw new SdkError("quote-refused", { step: "answer", why: "fee-recipient" });
  }
  const bps = Number(quote.feeBps);
  let fee = null;
  const feeBase = bid ? quoteAmount : floor;
  try {
    fee = BigInt(String(quote.fee));
  } catch {
    throw new SdkError("quote-refused", { step: "answer", why: "fee" });
  }
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 200) {
    throw new SdkError("quote-refused", { step: "answer", why: "fee" });
  }
  if (fee !== (feeBase * BigInt(bps)) / 10000n) throw new SdkError("quote-refused", { step: "answer", why: "fee" });
  const validUntil = wireNumber(quote.validUntil, "quote.validUntil");
  // A quote must expire before readyBy. After readyBy, its signed price must not authorize a new deposit.
  if (!Number.isSafeInteger(validUntil) || validUntil <= nowSec) {
    throw new SdkError("quote-expired", { step: "answer", validUntil: quote.validUntil });
  }
  const readyBy = wireNumber(order.readyBy, "order.readyBy");
  const t1 = wireNumber(order.t1, "order.t1");
  if (!Number.isSafeInteger(readyBy) || !Number.isSafeInteger(t1) || readyBy >= t1 || validUntil >= readyBy) {
    throw new SdkError("quote-refused", { step: "answer", why: "validity", field: "validUntil" });
  }
}

/**
 * Verify an answer against the request terms and the verified features. `request` is the result of
 * `buildFirmRequest`: it carries the normalised terms and both view points.
 */
export function verifyFirmAnswer({ answer, features, request, now = null, relayKey } = {}) {
  if (!request || !request.terms) throw new SdkError("bad-input", { field: "request" });
  verifyRelayQuoteFrame(answer, features && features.quoteKey, relayKey);
  if (!answer.relayId || !same(answer.relayId, features && features.relayId)) {
    throw new SdkError("quote-refused", { step: "answer", why: "relay" });
  }
  let payload = null;
  try {
    payload = JSON.parse(answer.payload);
  } catch {
    throw new SdkError("quote-refused", { step: "answer", why: "payload" });
  }
  if (!payload || typeof payload !== "object" || !payload.quote) {
    throw new SdkError("quote-refused", { step: "answer", why: "payload" });
  }
  const expectedVersion = request.terms.side === "bid" ? "ninsei-order-v4" : "ninsei-order-v3";
  if (payload.contextVersion !== expectedVersion || wireNumber(payload.quoteVersion, "payload.quoteVersion") !== 10) {
    throw new SdkError("quote-refused", { step: "answer", why: "version" });
  }
  if (!same(payload.factory, request.terms.order.factory)) {
    throw new SdkError("quote-refused", { step: "answer", why: "factory" });
  }
  if (!same(answer.provider, request.terms.maker)) {
    throw new SdkError("quote-refused", { step: "answer", why: "provider" });
  }
  const quote = { ...payload.quote, factory: request.terms.order.factory };
  if (!quote.quoteSignature) quote.quoteSignature = payload.quoteSignature;
  // BOTH NAMES CARRY THE NODE'S SIGNATURE. `firmRelay` historically exposed `quoteSignature` while `startSell`
  // read `signature`; normalising here lets the same verified answer feed a sale without a manual copy.
  if (!quote.signature) quote.signature = payload.quoteSignature;
  let context = null;
  try {
    context = engine.orderContext.orderContextString(request.terms.order, {
      side: request.terms.side,
      xmrAmount: request.terms.xmrAmount,
    });
  } catch {
    context = null;
  }
  if (!context || payload.context !== context)
    throw new SdkError("quote-refused", { step: "context", why: "other-terms" });
  const recovered = recoverOrderQuoteKey({ ...quote, signature: payload.quoteSignature });
  if (recovered === null) throw new SdkError("quote-refused", { step: "signature", why: "invalid" });
  if (!same(recovered, quote.quoteKey)) throw new SdkError("quote-refused", { step: "signature", why: "key" });
  const nowSec = Math.floor((now === null ? Date.now() : now) / 1000);
  checkOrderQuote(quote, request.terms, nowSec);
  const side = request.terms.side;
  const lockerPoint = side === "ask" ? request.edViewPointClient : request.edViewPointNode;
  const claimerPoint = side === "ask" ? request.edViewPointNode : request.edViewPointClient;
  if (!same(payload.edViewPointLocker, lockerPoint) || !same(payload.edViewPointClaimer, claimerPoint)) {
    throw new SdkError("quote-refused", { step: "answer", why: "view-points" });
  }
  // A BID'S LOCKER VIEW POINT IS SIGNED TOO. The escrow and joint address are predicted from
  // `payload.edViewPointLocker`; accepting an unsigned value there would let the answer name a different view point
  // than the one the maker signed, before `startSell` ever sees the slots.
  if (side === "bid" && !same(payload.edViewPointLocker, quote.edViewPointLocker)) {
    throw new SdkError("quote-refused", { step: "answer", why: "view-points" });
  }
  const nodeHalf = payload.nodeHalf;
  if (!nodeHalf || typeof nodeHalf !== "object" || !nodeHalf.proof) {
    throw new SdkError("quote-refused", { step: "answer", why: "node-half" });
  }
  if (side === "ask") {
    if (!same(nodeHalf.commitHalf, quote.commitHalfClaimer) || !same(nodeHalf.edPoint, quote.edPointClaimer)) {
      throw new SdkError("quote-refused", { step: "answer", why: "node-half" });
    }
  } else if (!same(nodeHalf.commitHalf, quote.commitHalfLocker) || !same(nodeHalf.edPoint, quote.edPointLocker)) {
    // A BID'S NODE IS THE LOCKER. `quotes.firmRelay` builds the predicted escrow and joint address from these
    // fields before `startSell` sees the slots, so a half that does not match the signed quote is refused here.
    throw new SdkError("quote-refused", { step: "answer", why: "node-half" });
  }
  return {
    quote,
    orderQuote: { ...quote, factory: payload.factory, signature: payload.quoteSignature },
    nodeHalf,
    edViewPointLocker: payload.edViewPointLocker,
    edViewPointClaimer: payload.edViewPointClaimer,
    context,
  };
}
