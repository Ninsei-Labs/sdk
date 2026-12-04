// CODE TABLES. The single place where the codes are named: they are read by the SDK, by the check and by the README.
//
// Why codes and not texts: wording, translations and tone are the interface's business. The core must name a
// state so that it can be translated and coloured without parsing a string.

export const STEP_CODES = [
  "awaiting_funding",
  "funded",
  "maker_locking",
  "xmr_locked",
  "ready",
  "claimed",
  "swept",
];

// `declined` IS A TERMINAL STATE OF ITS OWN: the maker refused a funded order, so the whole balance -
// the fee included - is already back in the depositor's wallet and NO half was revealed. It is told apart from
// `refunded_eth`, which is the depositor taking the ETH back and DOES reveal a half (src/decline.mjs).
// `xmr_returned` WAS DECLARED HERE AND IS GONE (it had no writer anywhere): the maker's reclaim of the XMR does
// NOT end a swap - the depositor's ETH is still in the escrow - so it is a PHASE of a live swap (`xmr_reclaimed`,
// engine/core/swap.js), never a terminal state. A declared terminal nothing can produce reads as coverage.
export const TERMINAL_CODES = ["success", "refunded_eth", "closed", "declined"];

export const CHECK_CODES = [
  "balance",
  "gas",
  "allowance",
  "consent",
  "network",
  "settlement-network",
  "stale",
  "deadline",
  "range",
  "size",
  "escrow-state",
  "escrow-points",
  "counterparty",
  "slots",
  "unchecked",
  "unknown",
];

export const ERROR_CODES = [
  "not-implemented",
  "bad-input",
  "wallet-not-connected",
  "wallet-rejected",
  // A CALLER'S OWN REFUSAL THROWN INSIDE `wallet.send`. The code belongs to the client, not to the provider; the
  // original code is carried in `params.callerCode`. Without this, a site's `operation-changed` or
  // `wallet-unsupported-testnet` looked like a transport failure and told the person to reconnect the wallet.
  "caller-refused",
  "wrong-chain",
  // THE SENDER CHANGED BETWEEN THE ACTION GUARD AND eth_sendTransaction. A claim or refund reveals a half, so
  // signing from another account would publish the half without paying the claimer; the adapter refuses first.
  "wrong-account",
  "quote-unavailable",
  "quote-refused",
  // A NODE'S ADDRESS DENYLIST REFUSAL: the maker's node answers {ok:false, code:"denied-address", why}
  // before it prices the order, and that refusal reaches the app under THIS code - WITHOUT the node's `why` text
  // and WITHOUT the address, because the interface shows the person its own neutral message. It is its own code,
  // not "quote-refused": the advice to the interface differs ("this address is barred" vs "the quote was refused").
  "address-denied",
  "quote-stale",
  // THE ORDER-QUOTE SIGNATURE (EIP-712, quote format v7). Four different refusals, because the interface owes the
  // person a different piece of advice for each:
  //   quote-signature-invalid - the signature does not recover to any address: it is malformed or made for other bytes;
  //   quote-key-mismatch      - the signature is valid but belongs to a key other than the one the quote names;
  //   quote-field-unbound     - a field the signature must cover is absent, so nothing can be verified;
  //   quote-expired           - the quote's own validUntil has passed.
  "quote-signature-invalid",
  "quote-key-mismatch",
  "quote-field-unbound",
  "quote-expired",
  // THE QUOTE ARRIVED WITH LESS THAN THE START MARGIN LEFT. The lock would refuse it seconds later, after the proof
  // and the record work, so the answer is refused as soon as it arrives and the caller can ask again.
  "quote-too-short",
  // THE SALE'S CLAIMER CANNOT RECEIVE THE PAYOUT. A value-only read executes receive()/fallback before the firm
  // request; a refusal here means the claim would revert after the XMR moved. It is its own code because the advice
  // is "use another address", not "retry the quote".
  "quote-recipient-unreceivable",
  // WHO OWNS THE KEY - ASKED OF THE CHAIN (maker registry, providerOf). The signature alone proves only that
  // SOME key signed; these four name what the registry (and the interface's policy) said:
  //   quote-registry-unchecked  - there was no way to ask the chain, so the claim stays unproven;
  //   quote-key-unknown         - the registry has no provider for this key (nobody owns it);
  //   quote-provider-mismatch   - the registry maps the key to a DIFFERENT provider than the quote names;
  //   quote-provider-not-allowed - the chain confirms the provider, but this interface does not admit it (policy).
  "quote-registry-unchecked",
  "quote-key-unknown",
  "quote-provider-mismatch",
  "quote-provider-not-allowed",
  // THE FACTORY THAT WILL VERIFY THE QUOTE AND WHERE ITS FEE GOES. The factory is taken from
  // the provider's REGISTRY RECORD and its CODE is checked against the interface's known builds (extcodehash):
  //   quote-factory-unchecked    - no way to read the factory / its code, so the claim stays unproven;
  //   quote-factory-unknown      - the record names no factory (zero), or the manifest has no current factory;
  //   quote-factory-mismatch     - the quote/order does not name the manifest current factory, or two records disagree;
  //   quote-factory-code-unknown - the factory's code is not a build this interface knows.
  //   quote-cashier-mismatch - the signed quote names a cashier other than the network's vault.
  "quote-factory-unchecked",
  "quote-factory-unknown",
  "quote-factory-mismatch",
  "quote-factory-code-unknown",
  "quote-cashier-mismatch",
  "recovery-declined",
  "recovery-failed",
  "storage-unavailable",
  "server-unavailable",
  // A REFUSAL BY OUR SERVICE, AND IT DELIBERATELY DIFFERS FROM A CONNECTION FAILURE: the connection never got
  // through - server-unavailable, while the service answered and did not accept - server-refused (with the
  // status and its own reason). The advice to the interface differs: "retry" versus "investigate".
  "server-refused",
  // THE CLAIM WAS POSTED BUT NO REAL ANSWER CAME BACK. A timeout, a reset or a body without a usable transaction
  // hash leaves the outcome UNKNOWN: the relay may have sent the claim, and the half is already out of the client.
  // It is NOT `server-unavailable` (which would invite a blind retry) and NOT a success: the caller must read the
  // escrow before doing anything else. `params.why` names the lost part (`answer-lost`, `answer-txid`,...).
  "claim-unknown",
  // THE TRANSACTION WAS SENT BUT THE RECEIPT DOES NOT PROVE AN ESCROW: no receipt yet, no expected OrderCreated,
  // or a receipt from another factory. The tx hash is the handle for a retry read; nothing was saved as funded.
  "funding-pending",
  // A TIMEOUT WAITING FOR XMR TO ARRIVE - a separate code. "We did not wait long enough" is a state of the
  // money, not a breakdown and not an empty response: mixing it with other refusals, the interface could not
  // tell "not arrived yet" from "broken".
  "xmr-timeout",
  // XMR IS ON THE ADDRESS BUT BARRED BY THE TRANSACTION'S unlock_time. Distinct from `xmr-timeout`:
  // that one means "nothing arrived within the wait", this one means "money is there and CANNOT be spent until a
  // height or a date". Marking ready under it would hand the escrow to the maker for funds he cannot be paid from -
  // so the core refuses with its own code, and the `until` boundary travels in params.
  "xmr-locked",
  // THE XMR ARRIVAL CHECK ON TWO NODES. The decision "the XMR arrived" is made by the client, and a
  // single node is a single truth that can lie. Each code names a different reason the button must stay closed:
  //   xmr-nodes-disagree - a synced node has no such transaction in that block or a different block hash there;
  //   xmr-no-nodes       - every node in the list is unreachable, so nothing can be confirmed;
  //   xmr-underpaid      - the arrived amount is less than the expected one;
  //   xmr-too-late       - less time remains before the ready deadline than the required confirmations take.
  "xmr-nodes-disagree",
  "xmr-no-nodes",
  "xmr-underpaid",
  "xmr-too-late",
  "xmr-address-mismatch",
  "contract-reverted",
  "insufficient-funds",
  // A FEE REPORTED BY A WALLET/NODE IS DATA, NOT AN INSTRUCTION. Without a ceiling a malicious node can take
  // most of the withdrawal. The refusal names the fee and the limit so the interface does not present it as a
  // normal transfer.
  "sweep-fee-too-high",
  "sweep-fee-unknown",
  // THE WITHDRAWAL HAS NO COMPLETE SCAN OR NEEDS MORE THAN ONE TRANSACTION. Signing without a completed restore
  // is a blind spend; a split sweep pays several fees and turns one withdrawal into several transactions.
  "sweep-scan-incomplete",
  "sweep-split",
  // THE SIGNED TRANSACTION AND THE VERIFIED UNSPENT SET MUST NAME THE SAME INPUTS. A signed set that cannot be
  // read is unknown; a set that differs is refused before relay.
  "sweep-inputs-changed",
  "sweep-inputs-unknown",
  // THE WITHDRAWAL WAS SENT BUT THE WALLET DID NOT CONFIRM THE RESULT. A throw or an answer without a transaction
  // id leaves the signed set in the open session. The caller must check the chain before signing again; the same
  // token must not relay that set twice.
  "sweep-relay-unknown",
  // CLAIM GAS FOR THE XMR SELLER. The seller comes from Monero and has no coin on the EVM side to pay
  // for the claim, so the maker may send it - but only when asked for, and only after the core has CONFIRMED the
  // gas actually arrived. The three codes name the three states the interface must not blur together:
  //   gas-refused-by-maker - the maker declines to pay the claim gas, and the refusal is shown BEFORE the deal;
  //   gas-not-arrived      - the gas was ordered but the recipient's balance did not grow;
  //   gas-too-little       - gas arrived, but below what a claim costs (an unmeasured requirement counts here too).
  "gas-refused-by-maker",
  "gas-not-arrived",
  "gas-too-little",
  // THE TAKER'S DELIVERY RECEIPT (EIP-712, version 1). The verifier returns these as values, not exceptions;
  // each names the part the consumer must repair before the receipt can be accepted:
  //   delivery-receipt-bad            - malformed receipt, field set or domain;
  //   delivery-receipt-field-mismatch - a field differs from the facts the verifier was asked to bind;
  //   delivery-receipt-bad-signature  - malformed or high-s signature;
  //   delivery-receipt-signer-mismatch - a valid signature from a key the caller did not name;
  //   delivery-receipt-session-binding - the session key's public scope names another chain, factory or order.
  "delivery-receipt-bad",
  "delivery-receipt-field-mismatch",
  "delivery-receipt-bad-signature",
  "delivery-receipt-signer-mismatch",
  "delivery-receipt-session-binding",
  "unknown",
];

// WHAT EACH CODE MEANS FOR THE INTERFACE: may it offer "try again", and whose problem is it. The page kept two
// hand-written lists (retryable, and "which of these are ours") next to a code dictionary; a code added to the
// vocabulary and forgotten there showed the person the wrong advice. Here the table is beside the vocabulary, and a
// machine checks that they name exactly the same codes.
//
// `retryable` answers "would another attempt have a chance"; it is not "was it transient" and it is not permission
// to retry a payment. `side` names who can act:
//   caller   - the person or the caller fixes an input;
//   wallet   - the wallet's state or the person's decision in it;
//   chain    - the chain, a node or a transaction;
//   provider - a maker or a quote;
//   service  - our own service;
//   unknown  - the code is `unknown`, and pretending otherwise would be a guess.
export const ERROR_SIDES = ["caller", "wallet", "chain", "provider", "service", "unknown"];

export const ERROR_META = Object.freeze({
  "not-implemented": { retryable: false, side: "caller" },
  "bad-input": { retryable: false, side: "caller" },
  "wallet-not-connected": { retryable: false, side: "wallet" },
  "wallet-rejected": { retryable: false, side: "wallet" },
  "caller-refused": { retryable: false, side: "caller" },
  "wrong-chain": { retryable: false, side: "wallet" },
  "wrong-account": { retryable: false, side: "wallet" },
  "quote-unavailable": { retryable: true, side: "provider" },
  "quote-refused": { retryable: false, side: "provider" },
  "address-denied": { retryable: false, side: "caller" },
  "quote-stale": { retryable: true, side: "provider" },
  "quote-signature-invalid": { retryable: false, side: "provider" },
  "quote-key-mismatch": { retryable: false, side: "provider" },
  "quote-field-unbound": { retryable: false, side: "provider" },
  "quote-expired": { retryable: true, side: "provider" },
  "quote-too-short": { retryable: true, side: "provider" },
  "quote-recipient-unreceivable": { retryable: false, side: "caller" },
  "quote-registry-unchecked": { retryable: true, side: "chain" },
  "quote-key-unknown": { retryable: false, side: "chain" },
  "quote-provider-mismatch": { retryable: false, side: "chain" },
  "quote-provider-not-allowed": { retryable: false, side: "caller" },
  "quote-factory-unchecked": { retryable: true, side: "chain" },
  "quote-factory-unknown": { retryable: false, side: "chain" },
  "quote-factory-mismatch": { retryable: false, side: "chain" },
  "quote-factory-code-unknown": { retryable: false, side: "chain" },
  "quote-cashier-mismatch": { retryable: false, side: "chain" },
  "recovery-declined": { retryable: false, side: "wallet" },
  "recovery-failed": { retryable: false, side: "wallet" },
  "storage-unavailable": { retryable: true, side: "service" },
  "server-unavailable": { retryable: true, side: "service" },
  "server-refused": { retryable: false, side: "service" },
  "claim-unknown": { retryable: false, side: "chain" },
  "funding-pending": { retryable: true, side: "chain" },
  "xmr-timeout": { retryable: true, side: "chain" },
  "xmr-locked": { retryable: true, side: "chain" },
  "xmr-nodes-disagree": { retryable: true, side: "chain" },
  "xmr-no-nodes": { retryable: true, side: "chain" },
  "xmr-underpaid": { retryable: false, side: "chain" },
  "xmr-too-late": { retryable: false, side: "chain" },
  "xmr-address-mismatch": { retryable: false, side: "caller" },
  "contract-reverted": { retryable: false, side: "chain" },
  "insufficient-funds": { retryable: false, side: "wallet" },
  "sweep-fee-too-high": { retryable: false, side: "chain" },
  "sweep-fee-unknown": { retryable: true, side: "chain" },
  "sweep-scan-incomplete": { retryable: true, side: "chain" },
  "sweep-split": { retryable: false, side: "wallet" },
  "sweep-inputs-changed": { retryable: false, side: "chain" },
  "sweep-inputs-unknown": { retryable: false, side: "wallet" },
  "sweep-relay-unknown": { retryable: false, side: "chain" },
  "gas-refused-by-maker": { retryable: false, side: "provider" },
  "gas-not-arrived": { retryable: true, side: "chain" },
  "gas-too-little": { retryable: false, side: "provider" },
  "delivery-receipt-bad": { retryable: false, side: "caller" },
  "delivery-receipt-field-mismatch": { retryable: false, side: "caller" },
  "delivery-receipt-bad-signature": { retryable: false, side: "caller" },
  "delivery-receipt-signer-mismatch": { retryable: false, side: "caller" },
  "delivery-receipt-session-binding": { retryable: false, side: "caller" },
  "unknown": { retryable: false, side: "unknown" },
});

// GUARD KIND -> CHECK CODE. Kinds come from the engine (www/js/core/preSignGuards.js), codes are our public
// vocabulary. The table is checked by machine: every kind the engine can return must be here, otherwise the
// interface gets a code that is not in the contract.
export const KIND_TO_CHECK = {
  // size and range
  "in-range": "range",
  "above-max": "range",
  "below-min": "range",
  "range-unstated": "range",
  "size-unstated": "size",
  "amount-unstated": "size",
  "unit-mismatch": "range",
  // money
  "balance-enough": "balance",
  "balance-short": "balance",
  "balance-unchecked": "balance",
  "gas-enough": "gas",
  "gas-short": "gas",
  "reserve-unstated": "gas",
  "native-unchecked": "gas",
  // token allowance
  "not-needed": "allowance",
  "allowed": "allowance",
  "allowance-short": "allowance",
  "allowance-unchecked": "allowance",
  "consent-missing": "consent",
  // network
  "network-match": "network",
  "network-unknown": "network",
  "wallet-unknown": "network",
  "wallet-network": "network",
  "settlement-network": "settlement-network",
  // counterparty: a stand-in chain or a stand-in counterparty in the sandbox
  "real-provider": "counterparty",
  "stand-in-provider": "counterparty",
  "standin-on-production": "counterparty",
  // quote freshness
  "fresh": "stale",
  "stale": "stale",
  "no-ttl": "stale",
  "untimed": "stale",
  "expired": "stale",
  // deadlines
  "deadlines-ok": "deadline",
  "deadlines-unstated": "deadline",
  "ready-by-in-past": "deadline",
  "t1-not-after-ready-by": "deadline",
  "ready-window-too-short": "deadline",
  "claim-window-too-short": "deadline",
  // A DEADLINE TOO FAR AHEAD: the order's t1 is a year away, and the
  // ETH cannot be returned until then. It shares the `deadline` code with the other two extremes.
  "deadline-too-far": "deadline",
  // escrow state
  "new": "escrow-state",
  "already-funded": "escrow-state",
  "already-claimed": "escrow-state",
  "already-refunded": "escrow-state",
  "state-unchecked": "escrow-state",
  "off-step": "escrow-state",
  // points and halves
  "points-match": "escrow-points",
  "point-mismatch": "escrow-points",
  "commit-mismatch": "escrow-points",
  "points-unchecked": "escrow-points",
  // order book slots
  "slots-match": "slots",
  "slots-unchecked": "slots",
  // misc
  "unchecked": "unchecked",
};

export const checkCodeFor = (kind) => KIND_TO_CHECK[kind] || "unknown";
