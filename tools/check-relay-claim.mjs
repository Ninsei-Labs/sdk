// A SELLER WITH NO WALLET CAN STILL CLAIM THROUGH AN ORDERED LIST OF SENDERS.
//
// The seller holds XMR and no ETH. The client passes the relay's own sender first, then other listed makers; the SDK
// tries them one at a time, reads the escrow during each slot and only reports a claim when the escrow says claimed.
// A refusal moves on at once, a txid is not success, and an exhausted list tells the seller to claim before t1.
import { pathToFileURL } from "node:url";
import { createRecoveryKey, takerHalvesV2 } from "../src/recovery-key.mjs";
import { buildOwnSideFromHalves, jointAddress } from "../src/order.mjs";
import { keccak256, secp256k1 } from "../src/primitives.mjs";
import { quoteDigest, signQuoteDigest } from "../src/quoteEip712Spec.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { postRelayClaim } from "../src/relayClaim.mjs";
import { createNinsei } from "../src/index.mjs";
import * as engine from "../src/engine.mjs";
import { createStore, memoryStorage } from "../engine/core/store.js";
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
  readyBy: 2_000_000_000,
  t1: 2_000_003_600,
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
const claimTip = "1000000000000000";
const dealMaker = order.locker;
const quoteKeyPrivate = "0x" + "11".repeat(32);
const quoteKeyPub = secp256k1.getPublicKey(Buffer.from(quoteKeyPrivate.slice(2), "hex"), false);
const quoteKeyOwner = "0x" + Buffer.from(keccak256(quoteKeyPub.slice(1)).slice(12)).toString("hex");
const storedSender = "0x" + "c3".repeat(20);
const relaySender = "0x" + "f1".repeat(20);
const secondSender = "0x" + "f2".repeat(20);
// THE MAKER'S DLEQ PROOF IS PART OF A VALID OFFER. The quote alone binds the point; the proof binds the half.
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
const baseQuote = {
  id: "oq_relay_claim",
  provider: dealMaker,
  quoteKey: quoteKeyOwner,
  registry: "0x" + "aa".repeat(20),
  cashier: "0x" + "bb".repeat(20),
  locker: dealMaker,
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
  claimTip,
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
  context: "relay-claim",
  recovery: { kind: "salt-v2", salt: order.salt },
  viewHalfClaimer: derived.makerViewHalf,
  relayUrl: "https://relay.example/",
  readyWindow: { side: "bid", readyMinSeconds: 2400, readyMaxSeconds: 3000 },
};

const word = (value) => BigInt(value).toString(16).padStart(64, "0");
const bytes = (value) => String(value).replace(/^0x/, "").padStart(64, "0");
const lower = (value) => String(value || "").toLowerCase();
const TEST_SLOT_MS = 20_000;
const TEST_SLOT_SEC = TEST_SLOT_MS / 1000;
const slotReads = {
  [encodeRead("termsHash")]: "00".repeat(32),
  [encodeRead("edPointLocker")]: bytes(offer.nodeHalf.edPoint),
  [encodeRead("edPointClaimer")]: bytes(quote.edPointClaimer),
  [encodeRead("edViewPointLocker")]: bytes(offer.edViewPointLocker),
  [encodeRead("commitHalfLocker")]: bytes(offer.nodeHalf.commitHalf),
  [encodeRead("commitHalfClaimer")]: bytes(quote.commitHalfClaimer),
};
let clockMs = 1_900_000_000_000;
let chainTimestamp = null;
let readyMark = 1;
let t1Sec = order.t1;
let readyBySec = order.readyBy;
let statusUnreadable = false;
let statusReads = 0;
let claimOnReady = false;
let statusUnreadableOnReady = false;
let chainStatus = { funded: true, claimed: false, refunded: false, balance: 1_000_000_000_000_000_000n };
const resetChain = (overrides = {}) => {
  chainStatus = { funded: true, claimed: false, refunded: false, balance: 1_000_000_000_000_000_000n, ...overrides };
  chainTimestamp = null;
  claimOnReady = false;
  statusUnreadableOnReady = false;
};
const read = async ({ data }) => {
  if (data === encodeStatus()) {
    if (statusUnreadable) throw new Error("escrow status is unreadable");
    statusReads += 1;
    return (
      "0x" +
      word(chainStatus.funded ? 1 : 0) +
      word(chainStatus.claimed ? 1 : 0) +
      word(chainStatus.refunded ? 1 : 0) +
      word(chainStatus.balance)
    );
  }
  if (data === encodeRead("ready")) {
    if (statusUnreadableOnReady) {
      statusUnreadable = true;
      statusUnreadableOnReady = false;
    }
    if (claimOnReady) {
      chainStatus.claimed = true;
      claimOnReady = false;
    }
    return "0x" + word(readyMark);
  }
  if (data === encodeRead("t1")) return "0x" + word(t1Sec);
  if (data === encodeRead("readyBy")) return "0x" + word(readyBySec);
  const answer = slotReads[data];
  if (!answer) throw new Error("unexpected chain read " + data);
  return "0x" + answer;
};
const sharedStorage = memoryStorage();
const store = createStore(sharedStorage);
const swaps = createSwaps({
  config: {},
  call: read,
  store,
  now: () => clockMs,
  evmBlock: async () => ({
    number: 1,
    timestamp: Number.isFinite(chainTimestamp) ? chainTimestamp : Math.floor(clockMs / 1000),
    hash: "0x" + "11".repeat(32),
  }),
  sleep: async (ms) => {
    clockMs += ms;
  },
});
const accept = async () => true;

let sequence = 0;
const seed = async (overrides = {}) => {
  sequence += 1;
  const escrowAddress = overrides.escrow || "0x" + String(sequence).padStart(2, "0") + "e".repeat(38);
  const made = {
    ...offer,
    ...overrides,
    escrow: escrowAddress,
    quote: signQuote({ ...(overrides.quote || {}), id: "oq_relay_claim_" + sequence }),
    orderQuote: signQuote({ ...(overrides.quote || {}), id: "oq_relay_claim_" + sequence }),
    jointAddress: offer.jointAddress,
  };
  if (overrides.withoutRelay) {
    delete made.withoutRelay;
    delete made.relayUrl;
  }
  if (overrides.offerClaimSender) made.claimSender = overrides.offerClaimSender;
  const request = { offer: made, recoveryKey: mnemonic, onRecoveryKey: accept };
  if (Array.isArray(overrides.claimSenders)) request.claimSenders = overrides.claimSenders;
  else if (!overrides.omitClaimSender) request.claimSenders = [storedSender];
  // A RECORD IS STARTED BEFORE THE MAKER'S READY MARK. The claim cases below set the mark themselves; keeping it
  // set here would make the send gate refuse the seed as an order that already has nothing to send.
  const priorReady = readyMark;
  readyMark = 0;
  try {
    return await swaps.startSell(request);
  } finally {
    readyMark = priorReady;
  }
};

const answer = (sender, txid, at = escrow) => ({
  ok: true,
  status: 200,
  json: async () => ({
    version: 1,
    provider: sender,
    escrow: at,
    txid,
    from: sender,
    tipWei: claimTip,
  }),
});
const refusal = (code) => ({ ok: false, status: 409, json: async () => ({ version: 1, code }) });

export const relayClaimCheck = async () => {
  const problems = [];
  const notes = [];
  const check = (condition, message) => {
    if (!condition) problems.push(message);
  };
  // THE TIP IS PAID ONLY WITH PROOF. Every result names the signed tip separately; the paid field is null because
  // this method has no direct-claim `{ to, from }` that would satisfy the #409 rule.
  const checkTip = (result, label) => {
    check(
      result && result.tipWei === null,
      `${label}: a tip was reported paid without proof: ${JSON.stringify(result && result.tipWei)}`,
    );
    check(
      result && result.promisedTipWei === claimTip,
      `${label}: the signed tip was not named: ${JSON.stringify(result && result.promisedTipWei)}`,
    );
  };

  const record = await seed({ escrow });
  const resetAttempts = () => {
    const current = engine.swap.getSwap(record.id, store);
    if (current && current.claimAttempts) {
      delete current.claimAttempts;
      engine.swap.saveSwap(current, store);
    }
  };
  const stored = engine.swap.getSwap(record.id, store);
  check(stored && stored.relayUrl === "https://relay.example", "startSell did not store the relay origin");
  check(
    stored && Array.isArray(stored.claimSenders) && stored.claimSenders[0] === lower(storedSender),
    "startSell did not store the sender list",
  );
  check(
    stored && stored.claimTip === claimTip && stored.escrow && stored.escrow.half,
    "the sale record does not carry the positive tip and the half",
  );

  // A FIRM ANSWER MAY NAME THE SIGNATURE `quoteSignature`. The same offer must resume without a manual copy;
  // a changed signature is still refused.
  {
    const signatureOnly = { ...quote };
    delete signatureOnly.signature;
    signatureOnly.quoteSignature = quote.signature;
    let resumed = null;
    try {
      resumed = await swaps.startSell({
        offer: { ...offer, escrow, jointAddress: stored.escrow.moneroAddress, quote: signatureOnly, orderQuote: quote },
        recoveryKey: mnemonic,
        onRecoveryKey: accept,
      });
    } catch (error) {
      resumed = error;
    }
    check(
      resumed && resumed.resumed === true && resumed.id === record.id,
      "startSell refused a firm answer that names the signature quoteSignature: " +
        JSON.stringify(resumed && (resumed.code || resumed.params || resumed.message)),
    );
    let changed = null;
    try {
      await swaps.startSell({
        offer: {
          ...offer,
          escrow,
          jointAddress: stored.escrow.moneroAddress,
          quote: { ...signatureOnly, signature: "0x" + "00".repeat(65) },
          orderQuote: quote,
        },
        recoveryKey: mnemonic,
        onRecoveryKey: accept,
      });
    } catch (error) {
      changed = error;
    }
    check(changed && changed.code === "quote-refused", "startSell accepted a changed signature");
  }

  // (0b) THE LIST IS STORED AT START AND USED WITHOUT REPEATING IT AT CLAIM.
  {
    const listed = await seed({ claimSenders: [secondSender, relaySender], omitClaimSender: true });
    check(
      listed &&
        Array.isArray(listed.claimSenders) &&
        listed.claimSenders[0] === lower(secondSender) &&
        listed.claimSenders[1] === lower(relaySender),
      "startSell did not store the ordered sender list: " + JSON.stringify({ listed }),
    );
    const urls = [];
    const claimed = await swaps.claimViaRelay({
      id: listed.id,
      fetchImpl: async (url) => {
        urls.push(url);
        chainStatus.claimed = true;
        return answer(secondSender, "0x" + "af".repeat(32), listed.escrow);
      },
    });
    check(
      claimed &&
        claimed.state === "claimed" &&
        claimed.provider === lower(secondSender) &&
        urls.length === 1 &&
        urls[0].includes(lower(secondSender)),
      "claimViaRelay did not use the startSell list: " + JSON.stringify({ claimed, urls }),
    );
    checkTip(claimed, "the startSell list claim");
  }

  // (0c) THE RELAY'S PUBLISHED SENDER FILLS A RECORD THAT HAS NO LIST.
  {
    resetChain();
    const offered = await seed({ offerClaimSender: secondSender, omitClaimSender: true });
    check(
      offered &&
        Array.isArray(offered.claimSenders) &&
        offered.claimSenders.length === 1 &&
        offered.claimSenders[0] === lower(secondSender),
      "an offer-only sender was not stored as the list: " + JSON.stringify({ offered }),
    );
    const priorReady = readyMark;
    readyMark = 0;
    let again = null;
    try {
      again = await swaps.startSell({
        offer: {
          ...offer,
          escrow: offered.escrow,
          quote: signQuote({ id: "oq_offer_only_again" }),
          orderQuote: signQuote({ id: "oq_offer_only_again" }),
          jointAddress: offered.address,
        },
        recoveryKey: mnemonic,
        onRecoveryKey: accept,
      });
    } finally {
      readyMark = priorReady;
    }
    check(
      again &&
        again.resumed === true &&
        Array.isArray(again.claimSenders) &&
        again.claimSenders[0] === lower(secondSender),
      "a resume replaced the client's stored sender list: " + JSON.stringify({ again }),
    );
  }
  // THE OWN-WALLET PATH IS THE ORACLE FOR THE RELAY: at the same state and clock it must sign exactly when the
  // relay path is allowed to publish the half.
  const selfClaimSigns = async (atSec, arrival = null) => {
    const signatures = [];
    const wallet = {
      chainId: async () => order.chainId,
      address: async () => order.claimer,
      driver: () => ({
        request: async ({ method }) => {
          if (method === "eth_getBlockByNumber")
            return { number: "0x1", timestamp: "0x" + Math.floor(atSec).toString(16), hash: "0x" + "12".repeat(32) };
          throw new Error("unexpected provider method " + method);
        },
      }),
      send: async (tx) => {
        signatures.push(tx);
        return "0x" + "ee".repeat(32);
      },
      receipt: async () => ({ status: "0x1" }),
    };
    try {
      await swaps.sellClaim({ id: record.id, arrival }, wallet);
      return signatures.length === 1;
    } catch {
      return false;
    }
  };

  // (0a) THE DEAL'S MAKER AND THE QUOTE-KEY OWNER ARE REFUSED BEFORE ANY REQUEST.
  for (const [label, sender, why] of [
    ["deal maker", dealMaker, "is-deal-maker"],
    ["quote key owner", quoteKeyOwner, "is-quote-key"],
  ]) {
    resetChain();
    resetAttempts();
    let called = 0;
    try {
      await swaps.claimViaRelay({
        id: record.id,
        claimSenders: [sender],
        fetchImpl: async () => {
          called += 1;
          throw new Error("must not be called");
        },
      });
      check(false, "the " + label + " was accepted as a sender");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "claimSenders" &&
          error.params.why === why,
        "the " + label + " was not refused by name",
      );
    }
    check(called === 0, "the " + label + " reached the relay");
  }

  // (0b) THE LIST IS REQUIRED; A MISSING LIST IS NOT A GUESS.
  {
    const noSender = await seed({ omitClaimSender: true });
    try {
      await swaps.claimViaRelay({
        id: noSender.id,
        fetchImpl: async () => {
          throw new Error("must not be called");
        },
      });
      check(false, "a record without senders was claimed");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "claimSenders" &&
          error.params.why === "not-in-record",
        "a missing sender list was not refused by name",
      );
    }
    try {
      await swaps.claimViaRelay({
        id: noSender.id,
        claimSenders: [],
        fetchImpl: async () => {
          throw new Error("must not be called");
        },
      });
      check(false, "an empty sender list was claimed");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "claimSenders" &&
          error.params.why === "empty",
        "an empty sender list was not refused by name",
      );
    }
  }

  // (0c) A RESUMED OFFER MAY NAME ANOTHER SENDER. THE STORED LIST IS NOT A PIN; THE CLIENT'S LIST AT CLAIM TIME
  // IS THE AUTHORITY.
  {
    const priorReady = readyMark;
    readyMark = 0;
    let resumed = null;
    try {
      resumed = await swaps.startSell({
        offer: {
          ...offer,
          escrow,
          jointAddress: stored.escrow.moneroAddress,
          quote: { ...stored.quote },
          orderQuote: stored.orderQuote,
        },
        recoveryKey: mnemonic,
        onRecoveryKey: accept,
        claimSenders: [secondSender],
      });
    } finally {
      readyMark = priorReady;
    }
    const after = engine.swap.getSwap(record.id, store);
    check(
      resumed &&
        resumed.resumed === true &&
        after &&
        Array.isArray(after.claimSenders) &&
        after.claimSenders[0] === lower(secondSender),
      "a resumed sell still pinned the earlier sender",
    );
  }

  // (0d) THE RETIRED SCALAR IS REFUSED BEFORE A RECORD IS MADE.
  {
    let retired = null;
    try {
      await swaps.startSell({
        offer: { ...offer },
        recoveryKey: mnemonic,
        onRecoveryKey: accept,
        claimSender: storedSender,
      });
    } catch (error) {
      retired = error;
    }
    check(
      retired &&
        retired.code === "bad-input" &&
        retired.params &&
        retired.params.field === "claimSender" &&
        retired.params.why === "retired",
      "startSell accepted the retired scalar sender: " + JSON.stringify(retired && retired.params),
    );
  }

  // (1) THE FIRST SENDER IS THE RELAY'S OWN; THE ESCROW SAYS CLAIMED.
  {
    resetChain();
    resetAttempts();
    const calls = [];
    const transport = async (url, init) => {
      calls.push({ url, init });
      chainStatus.claimed = true;
      return answer(relaySender, "0x" + "ab".repeat(32));
    };
    const claimed = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: transport,
    });
    check(
      claimed &&
        claimed.state === "claimed" &&
        claimed.provider === lower(relaySender) &&
        claimed.txid === "0x" + "ab".repeat(32),
      "the first sender did not claim: " + JSON.stringify(claimed),
    );
    checkTip(claimed, "the first sender's claim");
    check(
      calls.length === 1 && calls[0].url === "https://relay.example/v1/claims/" + lower(relaySender) + "/" + escrow,
      "the first sender path is not the ordered first entry: " + JSON.stringify(calls.map((entry) => entry.url)),
    );
    if (calls.length === 1) {
      const body = JSON.parse((calls[0].init && calls[0].init.body) || "{}");
      check(calls[0].init && calls[0].init.method === "POST", "the claim was not a POST");
      check(calls[0].init && calls[0].init.redirect === "error", "the claim transport did not refuse redirects");
      check(
        body.version === 1 && body.halfClaimer === stored.escrow.half && Object.keys(body).length === 2,
        "the claim body is not exactly {version:1, halfClaimer}",
      );
      check(
        !JSON.stringify(claimed).toLowerCase().includes(String(stored.escrow.half).replace(/^0x/, "")),
        "the result echoed the half",
      );
    }
  }

  // A REDIRECT IS NOT A CLAIM HOP. The transport must refuse it; a fetch double that would return a valid answer
  // only when redirects are allowed proves the old path could have accepted it.
  {
    let calls = 0;
    let refused = null;
    try {
      await postRelayClaim({
        relayUrl: "https://relay.example",
        provider: relaySender,
        escrow,
        halfClaimer: stored.escrow.half,
        expectedTipWei: claimTip,
        fetchImpl: async (url, init) => {
          calls += 1;
          if (init.redirect !== "error") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                version: 1,
                txid: "0x" + "ab".repeat(32),
                from: relaySender,
                provider: relaySender,
                escrow,
                tipWei: claimTip,
              }),
            };
          }
          throw new TypeError("redirect refused");
        },
      });
    } catch (error) {
      refused = error;
    }
    check(
      refused && refused.code === "claim-unknown" && calls === 1,
      "a redirect-capable claim transport was not refused: " + JSON.stringify({ code: refused && refused.code, calls }),
    );
  }

  // (2) A REFUSAL MOVES TO THE NEXT SENDER AT ONCE.
  {
    resetChain();
    resetAttempts();
    const calls = [];
    const transport = async (url) => {
      calls.push(url);
      if (url.includes(lower(relaySender))) return refusal("claim-tip-too-small");
      chainStatus.claimed = true;
      return answer(secondSender, "0x" + "bc".repeat(32));
    };
    const claimed = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: transport,
    });
    check(
      claimed && claimed.state === "claimed" && claimed.provider === lower(secondSender),
      "a refused first sender did not move to the second: " + JSON.stringify(claimed),
    );
    check(
      calls.length === 2 && calls[0].includes(lower(relaySender)) && calls[1].includes(lower(secondSender)),
      "the sender order was not tried in order: " + JSON.stringify(calls),
    );
    check(
      claimed &&
        claimed.tried &&
        claimed.tried[0] &&
        claimed.tried[0].outcome === "refused" &&
        claimed.tried[0].code === "quote-refused" &&
        claimed.tried[0].params &&
        claimed.tried[0].params.code === "claim-tip-too-small" &&
        claimed.tried[0].params.status === 409,
      "the refusal was not recorded with its code and status",
    );
  }

  // (2a) AN ESCROW-LEVEL REFUSAL STOPS THE LIST. The order itself is closed, so the next sender must not receive
  // the half; this is not a temporary sender failure and must cost exactly one POST.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: async () => {
        calls += 1;
        return refusal("claim-not-ready");
      },
    });
    check(
      result && result.state === "claim-window" && result.reason === "escrow-refused" && calls === 1,
      "an escrow-level refusal did not stop the list after one POST: " + JSON.stringify({ result, calls }),
    );
    clockMs = 1_900_000_000_000;
    readyMark = 1;
    chainTimestamp = null;
  }

  // (2b) RELAY-LEVEL ANSWERS ARE NOT A SENDER REFUSAL. A rate limit, malformed request, version problem or missing
  // quote belongs to the hop; the half has not necessarily been forwarded, so the sender gets its slot and the list
  // continues instead of recording a permanent refusal.
  for (const code of ["rate_limited", "bad_request", "unsupported_version", "no_quote"]) {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    let calls = 0;
    const currentChain = chainStatus;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      slotMs: 15_000,
      pollMs: 2_000,
      fetchImpl: async (url) => {
        calls += 1;
        if (url.includes(lower(relaySender))) return refusal(code);
        currentChain.claimed = true;
        return answer(secondSender, "0x" + "f0".repeat(32));
      },
    });
    check(
      result &&
        result.state === "claimed" &&
        calls === 2 &&
        result.tried[0] &&
        result.tried[0].outcome === "unknown" &&
        result.tried[0].code === "claim-unknown" &&
        result.tried[0].params &&
        result.tried[0].params.code === code,
      code + " was treated as a sender refusal or lost its relay code: " + JSON.stringify({ result, calls }),
    );
    const saved = engine.swap.getSwap(record.id, store);
    const firstAttempt = saved && Array.isArray(saved.claimAttempts) ? saved.claimAttempts[0] : null;
    check(
      firstAttempt &&
        firstAttempt.outcome === "unknown" &&
        firstAttempt.code === "claim-unknown" &&
        firstAttempt.params &&
        firstAttempt.params.code === code,
      code + " was not kept with its relay code in the durable attempt: " + JSON.stringify(firstAttempt),
    );
  }

  // A 200 ANSWER WITH A RELAY-LEVEL CODE IS THE SAME HOP-LEVEL ANSWER. The second interception must not fall
  // through to the generic quote-refused branch.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      slotMs: 15_000,
      pollMs: 2_000,
      fetchImpl: async (url) => {
        calls += 1;
        if (url.includes(lower(relaySender))) {
          return { ok: true, status: 200, json: async () => ({ version: 1, code: "rate_limited" }) };
        }
        chainStatus.claimed = true;
        return answer(secondSender, "0x" + "f1".repeat(32));
      },
    });
    check(
      result &&
        result.state === "claimed" &&
        calls === 2 &&
        result.tried[0] &&
        result.tried[0].outcome === "unknown" &&
        result.tried[0].code === "claim-unknown" &&
        result.tried[0].params &&
        result.tried[0].params.code === "rate_limited",
      "a 200 relay-level answer was treated as a sender refusal or lost its relay code: " +
        JSON.stringify({ result, calls }),
    );
  }
  clockMs = 1_900_000_000_000;
  readyMark = 1;
  chainTimestamp = null;

  // (3) A TXID IS NOT SUCCESS: THE ESCROW MUST READ CLAIMED.
  {
    resetChain();
    resetAttempts();
    let calls = 0;
    const transport = async () => {
      calls += 1;
      if (calls === 1) return answer(relaySender, "0x" + "cd".repeat(32));
      chainStatus.claimed = true;
      return answer(secondSender, "0x" + "de".repeat(32));
    };
    const claimed = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: transport,
      slotMs: 15_000,
      pollMs: 2_000,
    });
    check(
      claimed && claimed.state === "claimed" && claimed.provider === lower(secondSender) && calls === 2,
      "an unconfirmed txid from the first sender was treated as done: " + JSON.stringify({ claimed, calls }),
    );
    check(
      claimed && claimed.tried && claimed.tried[0].outcome === "unconfirmed",
      "the unconfirmed first slot was not recorded",
    );
  }

  // (4) AN UNKNOWN ANSWER GETS ITS SLOT, THEN THE NEXT SENDER.
  {
    resetChain();
    resetAttempts();
    let calls = 0;
    const transport = async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("lost answer"), { code: "claim-unknown" });
      chainStatus.claimed = true;
      return answer(secondSender, "0x" + "ef".repeat(32));
    };
    const claimed = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: transport,
      slotMs: 15_000,
      pollMs: 2_000,
    });
    check(
      claimed && claimed.state === "claimed" && claimed.provider === lower(secondSender) && calls === 2,
      "an unknown first answer did not move after its slot: " + JSON.stringify({ claimed, calls }),
    );
    check(
      claimed && claimed.tried && claimed.tried[0].outcome === "unknown",
      "the unknown first slot was not recorded",
    );
  }

  // (5) WHEN THE LIST RUNS OUT, NAME THE TIME LEFT BEFORE t1.
  {
    resetChain();
    resetAttempts();
    let calls = 0;
    const transport = async () => {
      calls += 1;
      return refusal("claim-tip-too-small");
    };
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: transport,
    });
    check(
      result &&
        result.state === "claim-yourself" &&
        result.reason === "senders-exhausted" &&
        result.txid === null &&
        result.provider === null &&
        calls === 2,
      "an exhausted list did not return claim-yourself: " + JSON.stringify({ result, calls }),
    );
    check(
      result && Number.isSafeInteger(result.secondsLeft) && result.secondsLeft > 0,
      "the exhausted result does not carry the time left before t1",
    );
    check(
      result && result.tried.length === 2 && result.tried.every((entry) => entry.outcome === "refused"),
      "the exhausted result does not name both attempts",
    );
    checkTip(result, "an exhausted sender list");
  }

  // (5a) AN ESCROW THAT IS ALREADY CLAIMED IS NOT A REASON TO SEND THE HALF OR TO SAY CLAIM-YOURSELF.
  {
    resetChain({ claimed: true });
    resetAttempts();
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        return answer(relaySender, "0x" + "a1".repeat(32));
      },
    });
    check(
      result && result.state === "claimed" && result.provider === null && result.txid === null && calls === 0,
      "an already claimed escrow was sent again or reported as claim-yourself: " + JSON.stringify({ result, calls }),
    );
    checkTip(result, "a claim known by the status alone");
  }

  // (5b) A CLAIM LANDING WHILE THE NEXT SENDER REFUSES IS STILL CLAIMED, NOT CLAIM-YOURSELF.
  {
    resetChain();
    resetAttempts();
    let calls = 0;
    const transport = async () => {
      calls += 1;
      if (calls === 1) return answer(relaySender, "0x" + "a2".repeat(32));
      chainStatus.claimed = true;
      return refusal("claim-tip-too-small");
    };
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: transport,
      slotMs: 15_000,
      pollMs: 2_000,
    });
    check(
      result && result.state === "claimed" && result.provider === null && calls === 2,
      "a late claim was reported as claim-yourself: " + JSON.stringify({ result, calls }),
    );
    checkTip(result, "a claim that landed during the next sender's slot");
  }

  // (5c) A REFUNDED ESCROW IS NAMED, NOT SENT TO SELLCLAIM AS IF IT WERE STILL OPEN.
  {
    resetChain({ refunded: true });
    resetAttempts();
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        return refusal("claim-tip-too-small");
      },
    });
    check(
      result && result.state === "claim-window" && result.reason === "escrow-refunded" && calls === 0,
      "a refunded escrow was not named as a closed claim window: " + JSON.stringify({ result, calls }),
    );
    checkTip(result, "a refunded claim window");
  }

  // (5d) EVERY LOST-ANSWER SHAPE ENDS IN CLAIM-YOURSELF AFTER THE SENDER'S SLOT.
  for (const [label, transport] of [
    [
      "a thrown transport",
      async () => {
        throw new TypeError("connection reset");
      },
    ],
    ["a success body without a txid", async () => ({ ok: true, status: 200, json: async () => ({ version: 1 }) })],
    [
      "a 503 claim-unknown",
      async () => ({ ok: false, status: 503, json: async () => ({ version: 1, code: "claim-unknown" }) }),
    ],
  ]) {
    resetChain();
    resetAttempts();
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: transport,
      slotMs: 15_000,
      pollMs: 2_000,
    });
    check(
      result && result.state === "claim-yourself" && result.tried[0] && result.tried[0].outcome === "unknown",
      "a lost answer (" + label + ") was not kept in its slot: " + JSON.stringify({ result }),
    );
  }

  // (5e) THE LIST SHAPE AND THE LEGACY FALLBACKS ARE NAMED.
  {
    let called = 0;
    try {
      await swaps.claimViaRelay({
        id: record.id,
        claimSenders: "not-an-array",
        fetchImpl: async () => {
          called += 1;
          throw new Error("must not be called");
        },
      });
      check(false, "a non-array sender list was accepted");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "claimSenders" &&
          error.params.why === "not-an-array",
        "a non-array sender list was not refused",
      );
    }
    check(called === 0, "a non-array sender list reached the relay");
    try {
      await swaps.claimViaRelay({
        id: record.id,
        claimSender: storedSender,
        fetchImpl: async () => {
          called += 1;
          throw new Error("must not be called");
        },
      });
      check(false, "a retired scalar sender was accepted");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "claimSender" &&
          error.params.why === "retired",
        "a retired scalar sender was not refused by name",
      );
    }
    check(called === 0, "a retired scalar sender reached the relay");

    // A RECORD WRITTEN BEFORE THE LIST EXISTED IS MIGRATED ON ITS FIRST CLAIM. The scalar is a stored fallback,
    // never a request input; after the claim the record carries the list and the scalar is gone.
    const legacy = await seed({ omitClaimSender: true });
    const legacyRecord = engine.swap.getSwap(legacy.id, store);
    legacyRecord.claimSender = lower(storedSender);
    delete legacyRecord.claimSenders;
    engine.swap.saveSwap(legacyRecord, store);
    resetChain();
    resetAttempts();
    const legacyResult = await swaps.claimViaRelay({
      id: legacy.id,
      fetchImpl: async () => {
        chainStatus.claimed = true;
        return answer(storedSender, "0x" + "a4".repeat(32));
      },
    });
    const migrated = engine.swap.getSwap(legacy.id, store);
    check(
      legacyResult &&
        legacyResult.state === "claimed" &&
        Array.isArray(migrated.claimSenders) &&
        migrated.claimSenders[0] === lower(storedSender) &&
        migrated.claimSender === undefined,
      "a pre-list record was not migrated on its first claim: " + JSON.stringify({ legacyResult, migrated }),
    );

    // A LIST THAT ALREADY MATCHES IS STILL A MIGRATION POINT: the stale scalar must not survive a no-op list save.
    const sameList = engine.swap.getSwap(legacy.id, store);
    sameList.claimSenders = [lower(storedSender)];
    sameList.claimSender = lower(storedSender);
    engine.swap.saveSwap(sameList, store);
    resetChain();
    resetAttempts();
    const sameListResult = await swaps.claimViaRelay({
      id: legacy.id,
      fetchImpl: async () => {
        chainStatus.claimed = true;
        return answer(storedSender, "0x" + "a5".repeat(32));
      },
    });
    const cleaned = engine.swap.getSwap(legacy.id, store);
    check(
      sameListResult && sameListResult.state === "claimed" && cleaned.claimSender === undefined,
      "a matching list kept the retired scalar: " + JSON.stringify({ sameListResult, cleaned }),
    );

    resetChain();
    resetAttempts();
    const deduped = [];
    const shared = async (url) => {
      deduped.push(url);
      chainStatus.claimed = true;
      return answer(relaySender, "0x" + "a3".repeat(32));
    };
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, relaySender],
      fetchImpl: shared,
    });
    check(result && result.state === "claimed" && deduped.length === 1, "a duplicated sender was tried twice");

    resetChain();
    resetAttempts();
    const storedResult = await swaps.claimViaRelay({
      id: record.id,
      fetchImpl: async () => {
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "a5".repeat(32));
      },
    });
    check(
      storedResult && storedResult.state === "claimed" && storedResult.provider === lower(relaySender),
      "the stored sender list was not used as a fallback: " + JSON.stringify(storedResult),
    );
  }

  // (5f) A RECORD WITHOUT THE RELAY ORIGIN IS STILL REFUSED BEFORE THE SENDER LOOP.
  {
    resetChain();
    resetAttempts();
    const noRelay = await seed({ withoutRelay: true });
    let called = 0;
    try {
      await swaps.claimViaRelay({
        id: noRelay.id,
        claimSenders: [relaySender],
        fetchImpl: async () => {
          called += 1;
          throw new Error("must not be called");
        },
      });
      check(false, "a record without a relay origin was claimed");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "relayUrl" &&
          error.params.why === "not-in-record",
        "a missing relay origin was not refused by name",
      );
    }
    check(called === 0, "a record without a relay origin reached the network");
  }

  // (6) A SOLO TIP IS STILL REFUSED, AND A FOREIGN ORIGIN IS REFUSED BEFORE ANY SENDER.
  {
    const zero = await seed({ quote: { claimTip: "0" } });
    try {
      await swaps.claimViaRelay({
        id: zero.id,
        fetchImpl: async () => {
          throw new Error("must not be called");
        },
      });
      check(false, "a zero tip was claimed");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "claimTip" &&
          error.params.why === "not-positive",
        "a zero tip was not refused by name",
      );
    }
  }
  {
    resetChain();
    resetAttempts();
    let called = 0;
    try {
      await swaps.claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        relayUrl: "https://other.example",
        fetchImpl: async () => {
          called += 1;
          return answer(relaySender, "0x" + "aa".repeat(32));
        },
      });
      check(false, "a foreign relay origin was accepted");
    } catch (error) {
      check(
        error &&
          error.code === "bad-input" &&
          error.params &&
          error.params.field === "relayUrl" &&
          error.params.why === "foreign-relay",
        "a foreign relay origin was not refused by name",
      );
    }
    check(called === 0, "a foreign relay origin reached the network");
  }

  // (7) THE INSTANCE FETCH IS STILL THE DEFAULT.
  {
    resetChain();
    resetAttempts();
    const calls = [];
    const defaultFetch = async (url) => {
      calls.push(url);
      chainStatus.claimed = true;
      return answer(relaySender, "0x" + "fa".repeat(32));
    };
    try {
      const client = createNinsei({
        settlement: { chain: "arbitrum-sepolia" },
        xmrNetwork: "stagenet",
        storage: sharedStorage,
        fetch: defaultFetch,
        evmCall: read,
        evmBlock: async () => ({ number: 1, timestamp: Math.floor(clockMs / 1000), hash: "0x" + "11".repeat(32) }),
      });
      const result = await client.swaps.claimViaRelay({ id: record.id, claimSenders: [relaySender] });
      check(
        result && result.state === "claimed" && calls.length === 1,
        "the instance fetch was not used by the ordered claim",
      );
    } catch (error) {
      problems.push(
        "the instance fetch claim refused: " +
          JSON.stringify({ code: error && error.code, params: error && error.params }),
      );
    }
  }

  // (8) THE OWN-WALLET PATH IS UNCHANGED.
  {
    resetChain();
    resetAttempts();
    const signatures = [];
    const clock = {
      request: async ({ method }) => {
        if (method === "eth_getBlockByNumber")
          return {
            number: "0x1",
            timestamp: "0x" + Math.floor(order.readyBy - 100).toString(16),
            hash: "0x" + "11".repeat(32),
          };
        throw new Error("unexpected provider method " + method);
      },
    };
    const wallet = {
      chainId: async () => order.chainId,
      address: async () => order.claimer,
      driver: () => clock,
      send: async (tx) => {
        signatures.push(tx);
        return "0x" + "ee".repeat(32);
      },
      receipt: async () => ({ status: "0x1" }),
    };
    const result = await swaps.sellClaim({ id: record.id }, wallet);
    check(result && result.hash === "0x" + "ee".repeat(32), "sellClaim did not return the signed hash");
    check(
      signatures.length === 1 && signatures[0].to === escrow,
      "sellClaim did not sign the claim against the escrow",
    );
    check(
      signatures.length === 1 &&
        signatures[0].data.startsWith("0xbd66528a") &&
        signatures[0].data.toLowerCase().endsWith(String(stored.escrow.half).replace(/^0x/, "").toLowerCase()),
      "sellClaim did not present the record's half to claim()",
    );
  }

  // (9) THE CLAIM WINDOW IS NOT THE RELAY'S TO WIDEN. Every boundary is checked BEFORE the half is posted, and a
  // boundary refusal names the window instead of asking the seller to claim.
  {
    const cases = [
      ["before readyBy without the mark", { ready: 0, nowSec: order.readyBy - 100 }, "not-ready"],
      ["at t1", { ready: 1, nowSec: order.t1 }, "window-closed"],
      ["inside the settlement margin", { ready: 1, nowSec: order.t1 - 100 }, "settlement-margin"],
      [
        "unfunded escrow",
        { ready: 1, nowSec: Math.floor(1_900_000_000_000 / 1000), chain: { funded: false } },
        "not-funded",
      ],
    ];
    for (const [label, options, reason] of cases) {
      resetChain(options.chain || {});
      resetAttempts();
      readyMark = options.ready;
      t1Sec = order.t1;
      readyBySec = order.readyBy;
      statusUnreadable = false;
      clockMs = options.nowSec * 1000;
      const signed = await selfClaimSigns(options.nowSec);
      let calls = 0;
      const currentChain = chainStatus;
      const result = await swaps.claimViaRelay({
        id: record.id,
        claimSenders: [relaySender, secondSender],
        fetchImpl: async () => {
          calls += 1;
          currentChain.claimed = true;
          return answer(relaySender, "0x" + "f0".repeat(32));
        },
      });
      check(
        result && result.state === "claim-window" && result.reason === reason && calls === 0,
        label + " did not stop before the relay: " + JSON.stringify({ result, calls }),
      );
      check(result && result.tried && result.tried.length === 0, label + " recorded a sender it never tried");
      check(calls === 0 || signed, label + ": the half left the client where sellClaim would not sign");
    }

    // AFTER readyBy THE CONTRACT ALLOWS A CLAIM WITHOUT THE MARK. The client must not turn that into a blanket
    // not-ready refusal: this is the legal no-mark branch.
    resetChain();
    resetAttempts();
    readyMark = 0;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    // WITHOUT THE EXACT PROOF THE CLOCK ALONE DOES NOT OPEN THE CLAIM.
    let noProofCalls = 0;
    const noProof = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        noProofCalls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f0".repeat(32));
      },
    });
    check(
      noProof && noProof.state === "claim-window" && noProof.reason === "arrival-unknown" && noProofCalls === 0,
      "an unmarked claim after readyBy without the exact proof did not stop: " +
        JSON.stringify({ noProof, noProofCalls }),
    );
    check(
      (await selfClaimSigns(order.readyBy + 10)) === false,
      "sellClaim signed an unmarked claim without the exact proof",
    );

    // WITH THE EXACT PROOF THE LEGAL NO-MARK BRANCH IS OPEN ON BOTH PATHS.
    const arrival = {
      state: "arrived",
      amountRule: "exact",
      amountComparison: "exact",
      amountAtomic: "1",
      txid: "ab".repeat(32),
      outputs: [{}],
    };
    const selfSigned = await selfClaimSigns(order.readyBy + 10, arrival);
    let calls = 0;
    const open = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      arrival,
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f1".repeat(32));
      },
    });
    check(
      open && open.state === "claimed" && calls === 1,
      "a claim with the exact proof was refused: " + JSON.stringify({ open, calls }),
    );
    check(selfSigned === true && calls > 0, "the relay posted where sellClaim would sign with the exact proof");

    // A FAILED ESCROW READ BEFORE ANY SEND IS A PRE-SEND REFUSAL, NOT "THE CLAIM MAY HAVE LANDED".
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = true;
    clockMs = 1_900_000_000_000;
    let unreadCalls = 0;
    const unread = await swaps
      .claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        fetchImpl: async () => {
          unreadCalls += 1;
          chainStatus.claimed = true;
          return answer(relaySender, "0x" + "f2".repeat(32));
        },
      })
      .catch((error) => error);
    check(
      unread && unread.state === "claim-window" && unread.reason === "unreadable",
      "an unread escrow before any send did not return claim-window/unreadable: " + JSON.stringify(unread),
    );
    check(unreadCalls === 0, "an unread escrow still posted the half");
    // WITH A PRIOR ATTEMPT THE HALF MAY ALREADY BE OUT; THAT REMAINS CLAIM-UNKNOWN.
    const current = engine.swap.getSwap(record.id, store);
    current.claimAttempts = [{ sender: lower(relaySender), at: Math.floor(clockMs / 1000), outcome: "sending" }];
    engine.swap.saveSwap(current, store);
    let priorUnreadCalls = 0;
    try {
      await swaps.claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        fetchImpl: async () => {
          priorUnreadCalls += 1;
          return answer(relaySender, "0x" + "f3".repeat(32));
        },
      });
      check(false, "a prior attempt with an unread escrow was not claim-unknown");
    } catch (error) {
      check(
        error && error.code === "claim-unknown" && error.params && error.params.why === "escrow-unread",
        "a prior attempt with an unread escrow was not claim-unknown/escrow-unread",
      );
    }
    check(priorUnreadCalls === 0, "a prior attempt with an unread escrow still posted the half");
    statusUnreadable = false;
    resetChain();
    resetAttempts();
    readyMark = 1;
    clockMs = 1_900_000_000_000;
  }

  // (9f) A START AT t1 - 215 STILL HAS ONE POST'S WORTH OF ROOM. The per-sender gate must not stop this before the
  // first POST, and it must stop the next sender if that slot crosses into the settlement margin.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.t1 - 215) * 1000;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        return refusal("claim-tip-too-small");
      },
    });
    check(
      result && result.state === "claim-yourself" && calls === 1,
      "a window at t1 - 215 did not post exactly once: " + JSON.stringify({ result, calls }),
    );
    clockMs = 1_900_000_000_000;
    readyMark = 1;
  }

  // (9f2) A SLOT THAT CROSSES INTO THE SETTLEMENT MARGIN STOPS THE NEXT SENDER. The gate is re-read for every
  // sender, not once for the whole list.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.t1 - 215) * 1000;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      slotMs: 20_000,
      pollMs: 2_000,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("lost answer"), { code: "claim-unknown" });
        chainStatus.claimed = true;
        return answer(secondSender, "0x" + "f8".repeat(32));
      },
    });
    check(
      result && result.state === "claim-window" && result.reason === "settlement-margin" && calls === 1,
      "a slot crossing the margin did not stop the next sender: " + JSON.stringify({ result, calls }),
    );
    clockMs = 1_900_000_000_000;
    readyMark = 1;
  }

  // (9g) A THROW INSIDE A SLOT LEAVES A DURABLE sending ENTRY, AND THE NEXT CALL CAN RECOVER.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    let first = null;
    let posts = 0;
    try {
      first = await swaps.claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        slotMs: 15_000,
        pollMs: 1_000,
        fetchImpl: async () => {
          posts += 1;
          statusUnreadable = true;
          return answer(relaySender, "0x" + "f8".repeat(32));
        },
      });
    } catch (error) {
      first = { error };
    }
    check(
      first &&
        first.state === "claim-unknown" &&
        first.reason === "escrow-unread" &&
        first.relayAnswer &&
        first.relayAnswer.txid === "0x" + "f8".repeat(32) &&
        first.escrowError &&
        first.escrowError.why === "escrow-unread" &&
        first.escrowError.detail === "escrow status is unreadable" &&
        posts === 1,
      "a status read throw inside the slot did not keep the relay answer: " + JSON.stringify({ first, posts }),
    );
    const afterThrow = engine.swap.getSwap(record.id, store);
    const lastAttempt =
      afterThrow && Array.isArray(afterThrow.claimAttempts)
        ? afterThrow.claimAttempts[afterThrow.claimAttempts.length - 1]
        : null;
    check(
      lastAttempt && lastAttempt.outcome === "unknown" && lastAttempt.txid === "0x" + "f8".repeat(32),
      "a thrown slot did not persist its unknown attempt with the relay txid: " + JSON.stringify(lastAttempt),
    );
    statusUnreadable = false;
    let recovered = null;
    try {
      recovered = await swaps.claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        fetchImpl: async () => {
          chainStatus.claimed = true;
          return answer(relaySender, "0x" + "f9".repeat(32));
        },
      });
    } catch (error) {
      recovered = { error };
    }
    check(
      recovered && recovered.state === "claimed",
      "the next call did not recover a durable sending entry: " + JSON.stringify(recovered),
    );
  }

  // (9a) THE CHAIN'S CLOCK, NOT THE DEVICE'S, DECIDES WHETHER THE HALF MAY BE POSTED. A device that is behind
  // must not hand the half to a relay after the contract's t1.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.t1 - 600) * 1000;
    chainTimestamp = order.t1 + 50;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f3".repeat(32));
      },
    });
    check(
      result && result.state === "claim-window" && result.reason === "window-closed" && calls === 0,
      "a device clock behind the chain posted the half: " + JSON.stringify({ result, calls }),
    );
    check(
      result && result.secondsLeft === 0,
      "the closing window did not carry the chain-derived time left: " + JSON.stringify(result),
    );
  }

  // (9a2) A STALE ESCROW CUT CLOSES A MARKED CLAIM. Block 8,000 with a device clock at 8,601 is older than the
  // 600 s bound, even though the device time is still before t1 = 9,000.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = 9_000;
    readyBySec = 8_500;
    statusUnreadable = false;
    clockMs = 8_601 * 1000;
    chainTimestamp = 8_000;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f3".repeat(32));
      },
    });
    check(
      result && result.state === "claim-window" && result.reason === "escrow-stale" && calls === 0,
      "a stale marked escrow did not stop the relay claim: " + JSON.stringify({ result, calls }),
    );
  }

  // (9b) WITHOUT A CHAIN CLOCK AND WITHOUT AN EXPLICIT TEST SEAM, THE SEND IS REFUSED. It must not fall back to
  // Date.now() just because the device clock exists.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    const unclocked = createSwaps({ config: {}, call: read, store });
    let calls = 0;
    const result = await unclocked.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f4".repeat(32));
      },
    });
    check(
      result && result.state === "claim-window" && result.reason === "unreadable" && calls === 0,
      "a missing chain clock fell back to the device clock: " + JSON.stringify({ result, calls }),
    );

    const broken = createSwaps({
      config: {},
      call: read,
      store,
      now: () => clockMs,
      evmBlock: async () => ({ number: 1, timestamp: Number.NaN, hash: "0x" + "11".repeat(32) }),
    });
    let brokenCalls = 0;
    const brokenResult = await broken.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        brokenCalls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f4".repeat(32));
      },
    });
    check(
      brokenResult &&
        brokenResult.state === "claim-window" &&
        brokenResult.reason === "unreadable" &&
        brokenCalls === 0,
      "a configured but unreadable chain clock fell back to the device clock: " +
        JSON.stringify({ brokenResult, brokenCalls }),
    );
  }

  // (9c) THE SLOT IS CLAMPED TO 15-30 s; A SLOT VALUE IS NOT AN UNBOUNDED SLEEP.
  for (const [slotMs, atLeast] of [
    [1, 15_000],
    [1_000_000_000, 30_000],
  ]) {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    chainTimestamp = null;
    const started = clockMs;
    let calls = 0;
    const currentChain = chainStatus;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      slotMs,
      pollMs: 2_000,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("lost answer"), { code: "claim-unknown" });
        currentChain.claimed = true;
        return answer(secondSender, "0x" + "f5".repeat(32));
      },
    });
    check(
      result && result.state === "claimed" && calls === 2 && clockMs - started >= atLeast,
      "slot " +
        slotMs +
        " did not get its bounded window: " +
        JSON.stringify({ result, calls, moved: clockMs - started }),
    );
  }

  // (9d) A SENDER THAT MAY HAVE THE HALF IS NOT A PERMANENT SKIP. A recorded "sending" entry is waited out and
  // then retried; this is the reload case that used to end in claim-yourself forever.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    const current = engine.swap.getSwap(record.id, store);
    current.claimAttempts = [{ sender: lower(relaySender), at: Math.floor(clockMs / 1000), outcome: "sending" }];
    engine.swap.saveSwap(current, store);
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f6".repeat(32));
      },
    });
    check(
      result && result.state === "claimed" && calls === 1,
      "a recorded in-flight sender was never retried: " + JSON.stringify({ result, calls }),
    );
  }

  // (9e) A FUTURE-DATED `at` FROM AN OLD DEVICE CLOCK IS WAITED AT MOST ONE SLOT, NOT DAYS.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    clockMs = (order.readyBy + 10) * 1000;
    const current = engine.swap.getSwap(record.id, store);
    current.claimAttempts = [
      { sender: lower(relaySender), at: Math.floor(clockMs / 1000) + 3_600, outcome: "sending" },
    ];
    engine.swap.saveSwap(current, store);
    const started = clockMs;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "f7".repeat(32));
      },
    });
    check(
      result && result.state === "claimed" && calls === 1,
      "a future-dated attempt was never retried: " + JSON.stringify({ result, calls }),
    );
    check(
      clockMs - started <= 20_000,
      "a future-dated attempt stalled the resume path: " + JSON.stringify({ moved: clockMs - started }),
    );
  }

  // (9h) A CLAIM LANDING AFTER THE LAST SLOT IS FOUND BEFORE A WINDOW STOP. The gate closes, but the escrow is
  // read once more; a late claim must win over a closing-window report.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    claimOnReady = false;
    clockMs = (order.t1 - 215) * 1000;
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      slotMs: 20_000,
      pollMs: 2_000,
      fetchImpl: async () => {
        calls += 1;
        claimOnReady = true;
        throw Object.assign(new Error("lost answer"), { code: "claim-unknown" });
      },
    });
    check(
      result && result.state === "claimed" && calls === 1,
      "a late claim was reported as a closing window: " + JSON.stringify({ result, calls }),
    );
    clockMs = 1_900_000_000_000;
    readyMark = 1;
  }

  // (9i) A FAILED FINAL STATUS READ DOES NOT TURN A WINDOW STOP INTO AN EXCEPTION. The window result keeps its
  // named reason even when the extra escrow read is unreadable.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    statusUnreadable = false;
    statusUnreadableOnReady = false;
    clockMs = (order.t1 - 215) * 1000;
    let calls = 0;
    const result = await swaps
      .claimViaRelay({
        id: record.id,
        claimSenders: [relaySender, secondSender],
        slotMs: 20_000,
        pollMs: 2_000,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            statusUnreadableOnReady = true;
            throw Object.assign(new Error("lost answer"), { code: "claim-unknown" });
          }
          chainStatus.claimed = true;
          return answer(secondSender, "0x" + "fa".repeat(32));
        },
      })
      .catch((error) => error);
    check(
      result && result.state === "claim-window" && result.reason === "settlement-margin" && calls === 1,
      "an unreadable final escrow replaced the window result with an exception: " +
        JSON.stringify({ code: result && result.code, state: result && result.state, calls }),
    );
    statusUnreadable = false;
    clockMs = 1_900_000_000_000;
    readyMark = 1;
  }

  // (9j) THE RESUME GATE USES THE SAME LATE-READ RULE. A prior `sending` attempt whose slot has passed must not
  // report a closing window without reading the escrow once more.
  {
    resetChain();
    resetAttempts();
    readyMark = 1;
    t1Sec = order.t1;
    readyBySec = order.readyBy;
    clockMs = (order.t1 - 215) * 1000;
    const resumed = engine.swap.getSwap(record.id, store);
    resumed.claimAttempts = [{ sender: lower(relaySender), outcome: "sending", at: Math.floor(clockMs / 1000) }];
    engine.swap.saveSwap(resumed, store);
    claimOnReady = true;
    let calls = 0;
    const result = await swaps
      .claimViaRelay({
        id: record.id,
        claimSenders: [relaySender, secondSender],
        slotMs: 20_000,
        pollMs: 2_000,
        fetchImpl: async () => {
          calls += 1;
          return answer(secondSender, "0x" + "fb".repeat(32));
        },
      })
      .catch((error) => error);
    check(
      result && result.state === "claimed" && calls === 0,
      "a resumed late claim was reported as a closing window: " +
        JSON.stringify({ code: result && result.code, state: result && result.state, calls }),
    );
    claimOnReady = false;
    clockMs = 1_900_000_000_000;
    readyMark = 1;
  }

  // (10) A SENDER IS WRITTEN BEFORE ITS SLOT, SO A RELOAD CAN SEE THE IN-FLIGHT ATTEMPT AND WAIT IT OUT.
  {
    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    let firstCalls = 0;
    const first = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => {
        firstCalls += 1;
        return refusal("claim-tip-too-small");
      },
    });
    check(
      first && first.state === "claim-yourself" && firstCalls === 1,
      "a refused sender did not end the first list: " + JSON.stringify({ first, firstCalls }),
    );
    const recorded = engine.swap.getSwap(record.id, store);
    check(
      recorded &&
        recorded.claimAttempts &&
        recorded.claimAttempts[0] &&
        recorded.claimAttempts[0].sender === lower(relaySender) &&
        recorded.claimAttempts[0].outcome === "refused",
      "the refused sender was not written before the next call",
    );

    const urls = [];
    const secondStarted = clockMs;
    const second = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async (url) => {
        urls.push(url);
        if (url.includes(lower(relaySender))) return refusal("claim-tip-too-small");
        chainStatus.claimed = true;
        return answer(secondSender, "0x" + "aa".repeat(32));
      },
    });
    check(
      second &&
        second.state === "claimed" &&
        second.provider === lower(secondSender) &&
        urls.length === 2 &&
        urls[0].includes(lower(relaySender)) &&
        urls[1].includes(lower(secondSender)),
      "a reload did not retry the refused sender before the next one: " + JSON.stringify({ second, urls }),
    );
    check(
      clockMs - secondStarted >= TEST_SLOT_MS,
      "a refused sender was retried inside its slot: " + JSON.stringify({ moved: clockMs - secondStarted }),
    );

    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    let lostCalls = 0;
    const lost = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        lostCalls += 1;
        throw Object.assign(new Error("lost answer"), { code: "claim-unknown" });
      },
    });
    check(
      lost && lost.state === "claim-yourself" && lostCalls === 1,
      "an unknown sender answer did not finish its slot",
    );
    let retryCalls = 0;
    const recovered = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender, secondSender],
      fetchImpl: async (url) => {
        retryCalls += 1;
        if (url.includes(lower(relaySender))) {
          chainStatus.claimed = true;
          return answer(relaySender, "0x" + "ab".repeat(32));
        }
        return answer(secondSender, "0x" + "ac".repeat(32));
      },
    });
    check(
      recovered && recovered.state === "claimed" && recovered.provider === lower(relaySender) && retryCalls === 1,
      "an unknown sender was not retried after its slot: " + JSON.stringify({ recovered, retryCalls }),
    );

    // A RESUME WHOSE SENDERS ARE ALL TRIED MUST NOT TURN A LATER REFUND INTO A CLAIM INSTRUCTION.
    resetAttempts();
    resetChain();
    const refusedFirst = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => refusal("claim-tip-too-small"),
    });
    check(
      refusedFirst && refusedFirst.state === "claim-yourself",
      "the resume-refund fixture did not record a refused sender",
    );
    resetChain({ refunded: true });
    let refundPosts = 0;
    const refundedResume = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      fetchImpl: async () => {
        refundPosts += 1;
        return refusal("claim-tip-too-small");
      },
    });
    check(
      refundedResume &&
        refundedResume.state === "claim-window" &&
        refundedResume.reason === "escrow-refunded" &&
        refundPosts === 0,
      "a refunded escrow on resume was reported as claim-yourself: " + JSON.stringify({ refundedResume, refundPosts }),
    );
  }

  // (11) A SLOW POST DOES NOT EXTEND ITS SLOT.
  {
    resetAttempts();
    resetChain();
    statusReads = 0;
    clockMs = 1_900_000_000_000;
    let posts = 0;
    await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: 20_000,
      pollMs: 2_000,
      fetchImpl: async () => {
        posts += 1;
        clockMs += 20_000;
        return answer(relaySender, "0x" + "ac".repeat(32));
      },
    });
    check(
      posts === 1 && statusReads <= 3,
      "a slow POST stretched the sender slot: " + JSON.stringify({ posts, statusReads }),
    );
  }

  // (10a) EACH NAMED REFUSAL IS RETRIED ON THE NEXT CALL, NOT TREATED AS A PERMANENT SKIP.
  for (const code of ["rate_limited", "bad_request", "unsupported_version", "no_quote", "claim-tip-too-small"]) {
    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    const first = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => refusal(code),
    });
    check(
      first && first.state === "claim-yourself",
      "the " + code + " fixture did not refuse: " + JSON.stringify(first),
    );
    const started = clockMs;
    const dbg = engine.swap.getSwap(record.id, store);
    const priorAt =
      dbg &&
      dbg.claimAttempts &&
      dbg.claimAttempts[dbg.claimAttempts.length - 1] &&
      Number(dbg.claimAttempts[dbg.claimAttempts.length - 1].at);
    let calls = 0;
    const currentChain = chainStatus;
    const second = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => {
        calls += 1;
        currentChain.claimed = true;
        return answer(relaySender, "0x" + "ab".repeat(32));
      },
    });
    check(
      second && second.state === "claimed" && calls === 1,
      "a " + code + " refusal was not retried: " + JSON.stringify({ second, calls }),
    );
    check(
      Number.isFinite(priorAt) && clockMs >= (priorAt + TEST_SLOT_SEC) * 1000,
      "a " + code + " refusal was retried inside its slot: " + JSON.stringify({ moved: clockMs - started, priorAt }),
    );
  }

  // (10b) AN UNKNOWN SENDER IS RETRIED AFTER ITS SLOT, NOT LEFT AS A PERMANENT SKIP.
  {
    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    let firstCalls = 0;
    const first = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => {
        firstCalls += 1;
        throw Object.assign(new Error("lost"), { code: "claim-unknown" });
      },
    });
    check(
      first && first.state === "claim-yourself" && firstCalls === 1,
      "the unknown fixture did not finish its first slot: " + JSON.stringify({ first, firstCalls }),
    );
    const started = clockMs;
    const resumed = engine.swap.getSwap(record.id, store);
    const priorAt =
      resumed &&
      resumed.claimAttempts &&
      resumed.claimAttempts[resumed.claimAttempts.length - 1] &&
      Number(resumed.claimAttempts[resumed.claimAttempts.length - 1].at);
    let secondCalls = 0;
    const second = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => {
        secondCalls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "ac".repeat(32));
      },
    });
    check(
      second && second.state === "claimed" && secondCalls === 1,
      "an unknown sender was not retried: " + JSON.stringify({ second, secondCalls }),
    );
    check(
      Number.isFinite(priorAt) && clockMs >= (priorAt + TEST_SLOT_SEC) * 1000,
      "an unknown sender was retried inside its slot: " + JSON.stringify({ moved: clockMs - started, priorAt }),
    );
  }

  // (10c) A FAILED FIRST READ IS NOT A DEAD END.
  {
    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    statusUnreadable = true;
    const first = await swaps
      .claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        slotMs: TEST_SLOT_MS,
        fetchImpl: async () => answer(relaySender, "0x" + "ad".repeat(32)),
      })
      .catch((error) => error);
    check(
      first && first.state === "claim-window" && first.reason === "unreadable",
      "a failed first escrow read was not named: " + JSON.stringify(first),
    );
    statusUnreadable = false;
    let calls = 0;
    const second = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "ae".repeat(32));
      },
    });
    check(
      second && second.state === "claimed" && calls === 1,
      "a failed first read blocked the next claim: " + JSON.stringify({ second, calls }),
    );
  }

  // (10d) A THROW DURING THE SLOT LEAVES THE SENDER RECORDED AND RETRIES IT.
  {
    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    let firstCalls = 0;
    const first = await swaps
      .claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        slotMs: TEST_SLOT_MS,
        fetchImpl: async () => {
          firstCalls += 1;
          statusUnreadable = true;
          return answer(relaySender, "0x" + "af".repeat(32));
        },
      })
      .catch((error) => error);
    check(
      first &&
        first.state === "claim-unknown" &&
        first.reason === "escrow-unread" &&
        first.relayAnswer &&
        first.relayAnswer.txid === "0x" + "af".repeat(32),
      "a failed slot read lost its relay answer: " + JSON.stringify(first),
    );
    check(firstCalls === 1, "the failed slot did not post once");
    statusUnreadable = false;
    const resumed = engine.swap.getSwap(record.id, store);
    const priorAt =
      resumed &&
      resumed.claimAttempts &&
      resumed.claimAttempts[resumed.claimAttempts.length - 1] &&
      Number(resumed.claimAttempts[resumed.claimAttempts.length - 1].at);
    let secondCalls = 0;
    const second = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => {
        secondCalls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "b0".repeat(32));
      },
    });
    check(
      second && second.state === "claimed" && secondCalls === 1,
      "a failed slot blocked the next claim: " + JSON.stringify({ second, secondCalls }),
    );
    check(
      Number.isFinite(priorAt) && clockMs >= (priorAt + TEST_SLOT_SEC) * 1000,
      "a failed slot was retried inside its slot: " + JSON.stringify({ priorAt }),
    );
  }

  // (10e) AN UNCONFIRMED ATTEMPT ALSO OWNS ITS SLOT.
  {
    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    const current = engine.swap.getSwap(record.id, store);
    current.claimAttempts = [{ sender: lower(relaySender), at: Math.floor(clockMs / 1000), outcome: "unconfirmed" }];
    engine.swap.saveSwap(current, store);
    const priorAt = Math.floor(clockMs / 1000);
    let calls = 0;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: TEST_SLOT_MS,
      fetchImpl: async () => {
        calls += 1;
        chainStatus.claimed = true;
        return answer(relaySender, "0x" + "b1".repeat(32));
      },
    });
    check(
      result && result.state === "claimed" && calls === 1,
      "an unconfirmed sender was not retried: " + JSON.stringify({ result, calls }),
    );
    check(
      clockMs >= (priorAt + TEST_SLOT_SEC) * 1000,
      "an unconfirmed sender was retried inside its slot: " + JSON.stringify({ priorAt }),
    );
  }

  // (12) A TINY POLL IS FLOORED, SO ONE SLOT CANNOT BURN THE CHAIN.
  {
    resetAttempts();
    resetChain();
    statusReads = 0;
    clockMs = 1_900_000_000_000;
    const result = await swaps.claimViaRelay({
      id: record.id,
      claimSenders: [relaySender],
      slotMs: 15_000,
      pollMs: 1,
      fetchImpl: async () => answer(relaySender, "0x" + "ad".repeat(32)),
    });
    check(
      result && result.state === "claim-yourself" && statusReads <= 70,
      "a one-millisecond poll was not floored: " + JSON.stringify({ statusReads }),
    );
  }

  // (13) A HUGE TIMEOUT IS CAPPED BEFORE IT REACHES THE HTTP TIMER. The timer is the only observable seam;
  // if the HTTP layer moves to AbortSignal.timeout, this probe moves with it.
  {
    resetAttempts();
    resetChain();
    clockMs = 1_900_000_000_000;
    const originalSetTimeout = globalThis.setTimeout;
    const delays = [];
    globalThis.setTimeout = (fn, ms, ...args) => {
      delays.push(Number(ms));
      return originalSetTimeout(fn, ms, ...args);
    };
    try {
      await swaps.claimViaRelay({
        id: record.id,
        claimSenders: [relaySender],
        timeoutMs: 999_999,
        fetchImpl: async () => answer(relaySender, "0x" + "ae".repeat(32)),
      });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    check(
      delays.includes(120_000) && !delays.some((ms) => ms > 120_000),
      "the HTTP timeout was not capped at 120 s: " + JSON.stringify({ delays }),
    );
  }

  // (14) A WATCH MAY NOT REDIRECT THE RECORD. A request escrow or verify address that disagrees with the stored
  // record is refused before any chain read; otherwise a caller could watch another order under the same id.
  {
    const badEscrow = await swaps
      .watch({
        id: record.id,
        escrow: "0x" + "ff".repeat(20),
        verify: { address: record.escrow.moneroAddress, network: "stagenet" },
      })
      .catch((error) => error);
    check(
      badEscrow &&
        badEscrow.code === "bad-input" &&
        badEscrow.params &&
        badEscrow.params.field === "escrow" &&
        badEscrow.params.why === "record-mismatch",
      "a watch accepted another escrow: " + JSON.stringify(badEscrow && (badEscrow.params || badEscrow.code)),
    );
    const badMonero = await swaps
      .watch({
        id: record.id,
        escrow: record.escrow.address,
        readyWindow: { side: "ask", readyMinSeconds: 2400, readyMaxSeconds: 3000 },
        verify: { address: "59not-the-record", network: "stagenet" },
      })
      .catch((error) => error);
    check(
      badMonero &&
        badMonero.code === "bad-input" &&
        badMonero.params &&
        badMonero.params.field === "verify.address" &&
        badMonero.params.why === "record-mismatch",
      "a watch accepted another Monero address: " + JSON.stringify(badMonero && (badMonero.params || badMonero.code)),
    );
  }

  notes.push(
    "the client list is tried in order; a refusal moves on, a txid waits for the escrow, and exhaustion asks for the seller's own claim",
  );
  notes.push("the relay origin and the instance fetch rules are unchanged; sellClaim remains the own-wallet path");
  return { note: "the ordered relay claim reads the escrow and names the sender that landed it", problems, notes };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error(
    "Run this check through node tools/check.mjs --only=" +
      (import.meta.url.includes("action-state") ? "action-state" : "relay-claim") +
      "; standalone execution is a no-op.",
  );
  process.exit(2);
}
