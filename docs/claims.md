# Sell XMR and claim ETH

## Selling and claiming

A bid is a sale of XMR. `quotes.firmRelay({ side: "bid", claimTip, ... })` returns the signed quote, the escrow,
the one-time address, the `relayUrl` that answered and the node's `readyWindow`. The bid proof uses the
`ninsei-order-v4` context: it binds the exact `xmrAmount` the seller entered, in place of the ETH `amount`. The
ETH amount in the request is the seller's floor; the signed quote may name a higher ETH amount, never a lower one,
and its fee is calculated from that actual amount. A v3 bid proof is refused. `swaps.startSell` stores all of
them, including the relay origin and the window, and sends nothing. The window's `readyMinSeconds` and
`readyMaxSeconds` drive the sale watch, the late-arrival boundary and the refund lead; a record without it is
refused by name when the watch or the refund needs it. The send-xmr gate uses only the node's signed window. A record without one is
refused as `sale-lead-unknown` before any send; a sighted payment waits for the claim window instead.

## Claim from a wallet

A seller who has their own EVM wallet uses the own-wallet path. It signs the claim from that wallet and therefore
needs ETH for gas:

```js
await sdk.swaps.sellClaim({ id }, wallet);
```

## Claim through a relay

A seller who has XMR but no ETH uses the relay path. The escrow pays the signed `claimTip` to the sender, so the
relay submits the half and is paid from the claim itself. No wallet is created or used, and no chain transaction is
signed by the client:

```js
const sell = await sdk.swaps.startSell({ offer });
const relaySender = offer.claimSender; // GET /v1/relay; the relay origin that answered
const claimed = await sdk.swaps.claimViaRelay({ id: sell.id,
  claimSenders: [...(relaySender ? [relaySender] : []), ...otherListedMakers] });
if (claimed.state === "claimed") {
  claimed.provider; // the sender whose slot found the claim; a relay fact, not a proven msg.sender
  claimed.txid;     // the relay-reported txid; not proof that this transaction landed
  claimed.from;     // the relay-reported sender; diagnostic only
  claimed.tipWei;   // always null: this path has no proven claimer, so no tip is called paid
  claimed.promisedTipWei; // the tip signed in the order
} else if (claimed.state === "claim-window") {
  claimed.reason;  // not-ready | window-closed | settlement-margin | not-funded | unreadable | escrow-refused | escrow-refunded
} else if (claimed.state === "claim-unknown") {
  claimed.relayAnswer; // the half may already have reached a sender
  claimed.escrowError; // read the escrow again before taking another action
} else {
  claimed.secondsLeft; // no sender landed it: claim yourself before t1
}
```

`tipWei` is the tip the chain actually paid, not the signed tip. `claimViaRelay` has no claimer fact: the escrow
status alone does not name one, and a relay's answer is not proof that its transaction is the one that landed.
Only a confirmed direct claim with `{ to, from }` proves the sender, so this method reports
`tipWei: null` and names the signed value separately as `promisedTipWei`. A seller's own claim pays none.
`provider`, `txid` and `from` describe the relay attempt; they are not proof of the contract's `msg.sender`.

## Senders and the claim window

`claimSenders` is the client's ordered list: the relay's own sender first, then other listed makers. `startSell`
stores a list only when the caller passes `claimSenders`; otherwise the offer's published `claimSender` becomes a
one-element list. An explicit list replaces that published sender; it is never prepended. `claimViaRelay({ id })`
uses the stored list, while a request `claimSenders` replaces it. The old scalar `claimSender` is retired and
refused by name; the claim result names the sender that landed it as `provider`. The SDK tries one sender at a
time for a 15-30 s slot. A refusal moves on at once; a txid is not success - the SDK reads the escrow until it
says `claimed` or the slot ends. The deal's maker and its quote-key owner are refused before the half leaves the
client. When the list is exhausted the result is `state: "claim-yourself"` with `t1` and `secondsLeft`.

The claim window is the escrow's, not the relay's. Before every sender the SDK reads `ready`, `readyBy` and `t1`
from the chain. Without the ready mark before `readyBy`, at or after `t1`, or inside the 120 s settlement margin
(plus the sender's slot and time for the seller's own claim), it returns `state: "claim-window"` with a named
`reason` and posts nothing. An escrow read that fails before any send is `claim-window` / `unreadable`; if an earlier
attempt may already have sent the half, it is `claim-unknown` with `why: "escrow-unread"`. It is never reported as
`claim-yourself`. A relay answer such as `claim-not-ready` or `claim-window-closed` stops the list instead of
passing the half to the next sender. Relay-level answers (`rate_limited`, `bad_request`, `unsupported_version`,
`no_quote`) are `claim-unknown`, not a sender refusal; the sender keeps its slot and the list continues.

`claimViaRelay` reads the sell record made by `startSell` and requires a positive `claimTip`, the escrow and the
half. It posts to the relay origin stored with the record; an optional `relayUrl` may repeat that origin but a
different one is refused. A node refusal keeps its code under `quote-refused.params.code`. A timeout or a body
without a real transaction hash is `claim-unknown`: the claim may have been sent, so the SDK reads the escrow and
moves on only after the slot. Only an escrow that reads `claimed` is success.

## Attempts and retries

Each sender is written to the record before its POST. The log is diagnostic, not a skip list: a later call starts
at the first sender again. The latest attempt is waited out for its slot and then retried, whatever its outcome;
a `refused` or `unconfirmed` entry is retried after that slot, not before it. This is what makes a temporary relay failure, a restart or
a closed tab recoverable. A sender's slot starts when it is entered, not when its POST returns; `pollMs` has a
250 ms floor and `timeoutMs` a 120 s ceiling. The relay gate also reserves the settlement margin, so `sellWatch` can
still report its own-wallet `claim-open` while `claimViaRelay` has already stopped. A refunded escrow is
`claim-window` with `reason: "escrow-refunded"`, not a request to claim; recovery is the next step.

`claimAttempts` is append-only and the SDK does not prune it: a long-lived record can grow with every retry. The
journal is diagnostic, not a spendable state. A host may trim older entries, but it must keep the latest
`sending` or `unknown` entry: that slot is waited out before the sender is tried again. Do not use the journal as
proof that a sender is finished.

The claim window uses the escrow's chain time, read with `evmBlock` (or the wallet's block provider), not the
device clock. If neither clock is available, the client refuses with `claim-window` / `unreadable` before the half
leaves; it does not fall back to `Date.now()`. `secondsLeft` is derived from that same chain time.

`actions.claim` is unchanged: it still sends only from the claimer's own wallet, because the half is revealed by
whoever sends the claim.
