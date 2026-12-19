// ONE HTTP HOP TO A RELAY FIRM QUOTE.
//
// The three crypto layers are already separate: features, request and answer. This module joins them to the
// wire: it builds the exact payload, sends it, retries a transient failure with the exact same bytes, maps a
// refusal to a named code and verifies the answer before returning anything a caller could fund. The payload
// string is never re-serialised.
import { SdkError } from "./errors.mjs";
import { createHttp } from "./http.mjs";
import { buildFirmRequest } from "./relayRequest.mjs";
import { requireRelayKey } from "./relayDomain.mjs";
import { verifyFirmAnswer, verifyRelayForwarded } from "./relayQuote.mjs";

// Named refusals: the node's seven quote codes and the relay's own rate limit. A 429 with
// `code: "rate_limited"` is a refusal the caller can show, not a transient relay failure.
const REFUSAL_CODES = new Set([
  "compliance",
  "no_liquidity",
  "size",
  "paused",
  "unavailable",
  "bad_request",
  "price_changed",
  "rate_limited",
]);
// A GATEWAY OR A RELAY WHOSE BUDGET ENDED ANSWERS WITHOUT A NAMED REFUSAL. The firm request is idempotent by
// its same bytes (the node returns the issued quote for the same order context), so those temporary answers are
// retried; a refusal the relay signed or mapped is not.
const RETRYABLE_HTTP = new Set([502, 503, 504]);
const retryableResponse = (response, code) =>
  Boolean(response && !response.ok && RETRYABLE_HTTP.has(response.status) && !(code && REFUSAL_CODES.has(code)));
const retryableFailure = (error) =>
  Boolean(
    error &&
    error.code === "server-unavailable" &&
    error.params &&
    (error.params.why === "timeout" || error.params.why === "fetch" || error.params.why === "body"),
  );
const wireText = (value, field) => {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return String(value);
  throw new SdkError("bad-input", { field });
};
const sameRelay = (a, b) =>
  (a === undefined || a === null ? "" : wireText(a, "relay")) ===
  (b === undefined || b === null ? "" : wireText(b, "relay"));

/**
 * Request a firm quote from a relay.
 *
 * `relayUrl` is the relay origin (for example `https://relay.example`), `partner` is the optional partner
 * label and every other option is passed to `buildFirmRequest`. A transport error is
 * `server-unavailable`; a relay refusal keeps its code in `quote-refused`, including the relay's HTTP 429
 * `rate_limited`. A transient failure (timeout, transport
 * failure, or HTTP 502/503/504 without a named refusal) is retried up to `retryTimeouts` times with the same bytes
 * (the same salt, proof, payload and view envelope), after `retryDelayMs` unless fewer than a second is left before
 * `readyBy`; a named refusal is not. Replaying the bytes is safe because a node returns the quote already issued for
 * that order context instead of signing another one. A `503 no_quote` can also be a persistent relay-side refusal
 * (closed admission, registry read failure, a dead maker); the retry is bounded to one attempt by default and each
 * attempt counts in the relay's ordinary IP, partner and maker limits.
 */
export async function requestFirmQuote({
  relayUrl,
  partner = null,
  fetchImpl = null,
  timeoutMs = 20_000,
  retryTimeouts = 1,
  retryDelayMs = 750,
  now = () => Date.now(),
  ...request
} = {}) {
  const base = String(relayUrl === undefined || relayUrl === null ? "" : relayUrl)
    .trim()
    .replace(/\/+$/, "");
  if (!base) throw new SdkError("bad-input", { field: "relayUrl" });
  // A QUOTE IS SIGNED FOR A RELAY ORIGIN, NOT FOR A PLAIN-TEXT HOP. An http:// base would let any middlebox read
  // the sealed view material and change the relay's answer before the signature check.
  if (!/^https:\/\//i.test(base)) throw new SdkError("bad-input", { field: "relayUrl", why: "not-https" });

  const http = createHttp({ apiBase: base, fetchImpl, timeoutMs });
  // THE SELECTED RELAY'S KEY COMES BEFORE ANY SIGNED CHECK. `GET /v1/relay` publishes the key that owns every
  // relay-domain signature; without it this client cannot distinguish the relay's features from another
  // relay's, so the request is refused before the expensive proof is built or sent.
  // THE RELAY'S PUBLISHED FEE IS PART OF THE VERDICT. `GET /v1/relay` is unauthenticated and names the operator's
  // recipient and rate; without comparing the signed quote with it, a relay can put an arbitrary fee recipient into
  // the escrow terms. Partner rates are private, so only the recipient is compared when a partner key is used.
  let published = null;
  try {
    const info = await http.tryJson("/v1/relay");
    if (!info || info.ok !== true || !info.body || typeof info.body !== "object") {
      throw new SdkError("quote-refused", { step: "relay-info", why: "unavailable" });
    }
    published = info.body;
  } catch (error) {
    if (error instanceof SdkError) throw error;
    throw new SdkError("quote-refused", { step: "relay-info", why: "unavailable" });
  }
  let publishedKey = null;
  try {
    publishedKey = requireRelayKey(published.relayKey);
  } catch {
    throw new SdkError("quote-refused", { step: "relay-info", why: "key" });
  }

  const built = await buildFirmRequest({ ...request, relayKey: publishedKey });
  const body = JSON.stringify({
    version: 1,
    payload: built.payload,
    ...(partner ? { partner: String(partner) } : {}),
  });

  const sendQuote = () =>
    http.tryJson("/v1/quote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  const retryLimit =
    Number.isFinite(Number(retryTimeouts)) && Number(retryTimeouts) > 0 ? Math.floor(Number(retryTimeouts)) : 0;
  const retryDelay = Number.isFinite(Number(retryDelayMs)) ? Math.max(0, Number(retryDelayMs)) : 750;
  const clockAtStart = typeof now === "function" ? now() : now;
  const startedWall = Date.now();
  const orderReadyByMs =
    request && request.terms && request.terms.order ? Number(request.terms.order.readyBy) * 1000 : NaN;
  // A RETRY IS BOUNDED BY THE ORDER'S READY WINDOW. The chain clock is the caller's `now` (a number or a
  // function); advance it by the wall time spent here, so a retry is not sent when the order is about to close.
  const readyRoomMs = () => {
    if (!Number.isFinite(orderReadyByMs) || orderReadyByMs <= 0) return Infinity;
    const chainNow = Number(clockAtStart) + (Date.now() - startedWall);
    return Number.isFinite(chainNow) ? orderReadyByMs - chainNow : Infinity;
  };
  const waitBeforeRetry = async () => {
    if (retryDelay <= 0) return;
    const room = readyRoomMs();
    const waitMs = Number.isFinite(room) ? Math.min(retryDelay, Math.max(0, room - 1000)) : retryDelay;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  };
  let response;
  let retried = 0;
  // A RETRY SENDS THE EXACT SAME BYTES. The salt and proof are already in `body`; reusing them is what makes the
  // retry idempotent for a node that keys the quote by its order context. A relay timeout or a gateway 502/503/504
  // can arrive after the node signed or funded the order, so the next attempt must recover that answer - not build
  // a second quote with moved terms. A short wait lets a briefly paused relay or a reconnecting maker settle; a
  // named refusal is final and is never retried.
  for (;;) {
    try {
      response = await sendQuote();
    } catch (error) {
      if (retried < retryLimit && retryableFailure(error) && readyRoomMs() > 1000) {
        retried += 1;
        await waitBeforeRetry();
        continue;
      }
      throw error;
    }
    if (response.ok) break;
    const code = response.body && response.body.code ? String(response.body.code) : null;
    if (retried < retryLimit && retryableResponse(response, code) && readyRoomMs() > 1000) {
      retried += 1;
      await waitBeforeRetry();
      continue;
    }
    break;
  }

  if (!response.ok) {
    const code = response.body && response.body.code ? String(response.body.code) : null;
    if (code && REFUSAL_CODES.has(code)) {
      throw new SdkError("quote-refused", { step: "relay", code, status: response.status });
    }
    throw new SdkError("server-unavailable", { step: "relay", status: response.status });
  }

  const answer = response.body && response.body.answer;
  let envelopeVersion = null;
  try {
    envelopeVersion = response.body ? Number(response.body.version) : null;
  } catch {
    envelopeVersion = null;
  }
  if (!response.body || envelopeVersion !== 1 || !answer) {
    throw new SdkError("quote-refused", { step: "answer", why: "envelope" });
  }
  if (
    typeof response.body.relay !== "string" ||
    !response.body.relay ||
    !response.body.forwarded ||
    response.body.forwarded.relayId !== response.body.relay
  ) {
    throw new SdkError("quote-refused", { step: "answer", why: "relay" });
  }
  if (!sameRelay(answer.relayId, response.body.relay)) {
    throw new SdkError("quote-refused", { step: "answer", why: "relay" });
  }

  // THE RELAY'S OWN FORWARDED FRAME IS SIGNED AND BOUND TO THE CLIENT'S EXACT PAYLOAD. Checking it here, before
  // the answer is used, closes the gap where a relay changed the forwarded payload/provider but returned a valid
  // answer for another request.
  verifyRelayForwarded({
    forwarded: response.body.forwarded,
    relayKey: publishedKey,
    payload: built.payload,
    provider: request.features.provider,
    requestHash: answer.requestHash === undefined || answer.requestHash === null ? "" : answer.requestHash,
  });
  const verified = verifyFirmAnswer({
    answer,
    features: request.features,
    request: built,
    relayKey: publishedKey,
    // THE VERIFICATION USES THE CALLER'S CLOCK. A real Date.now here turns a slow run into `quote-expired`
    // even when the caller injected a fixed clock for the rest of the quote path.
    now: typeof now === "function" ? now() : now,
  });
  const publishedRecipient = wireText(
    published.feeRecipient === undefined || published.feeRecipient === null ? "" : published.feeRecipient,
    "relay.feeRecipient",
  ).toLowerCase();
  const quoteRecipient = wireText(
    verified.quote.feeRecipient === undefined || verified.quote.feeRecipient === null
      ? ""
      : verified.quote.feeRecipient,
    "quote.feeRecipient",
  ).toLowerCase();
  if (!publishedRecipient || publishedRecipient !== quoteRecipient) {
    throw new SdkError("quote-refused", { step: "fee", why: "fee-recipient" });
  }
  if (
    !partner &&
    wireText(published.feeBps === undefined || published.feeBps === null ? "" : published.feeBps, "relay.feeBps") !==
      wireText(
        verified.quote.feeBps === undefined || verified.quote.feeBps === null ? "" : verified.quote.feeBps,
        "quote.feeBps",
      )
  ) {
    throw new SdkError("quote-refused", { step: "fee", why: "fee-bps" });
  }
  // THE RELAY MUST NAME ITSELF. A missing id on GET /v1/relay is not "nothing to compare": the answer's relay
  // label would then be accepted without the one check that binds it.
  if (
    published.relayId === undefined ||
    published.relayId === null ||
    wireText(published.relayId, "relay.relayId") !== wireText(response.body.relay, "relay")
  ) {
    throw new SdkError("quote-refused", { step: "relay-info", why: "relay" });
  }
  // THE OPERATOR'S OWN CLAIM SENDER. `GET /v1/relay` publishes the address the relay submits claims from; it is the
  // first entry in the seller's ordered list. A malformed value is refused here rather than handed to a claim path.
  let claimSender = null;
  const publishedSender = published.claimSender;
  if (publishedSender !== undefined && publishedSender !== null) {
    // A NON-STRING IS NOT AN ADDRESS. Check the type before any coercion: `String({toString: null})` throws before
    // the refusal can be named, and the caller would see a raw TypeError instead of quote-refused/claim-sender.
    if (typeof publishedSender !== "string") {
      throw new SdkError("quote-refused", { step: "relay-info", why: "claim-sender" });
    }
    if (publishedSender.trim() !== "") {
      claimSender = publishedSender.trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(claimSender)) {
        throw new SdkError("quote-refused", { step: "relay-info", why: "claim-sender" });
      }
    }
  }
  return {
    ...verified,
    // THE ORIGIN THAT ANSWERED, KEPT FOR THE LATER CLAIM. The seller has no wallet, so the claim goes back to the
    // same relay through `swaps.claimViaRelay`; the record stores this value and a different origin is refused.
    relayUrl: base,
    relay: response.body.relay ?? null,
    claimSender,
    offered: response.body.offered ?? null,
    forwarded: response.body.forwarded ?? null,
    answer,
  };
}
