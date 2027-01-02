# Request and check a quote

## Quotes

The SDK has one quote path: a relay. `quotes.firmRelay` derives the client half and both view points from one
recovery key, sends the firm request, verifies the relay answer and the on-chain registry/factory binding, and
returns the signed `orderQuote` with its `startRequest`. A transient timeout, transport failure or relay HTTP
502/503/504 without a named refusal is retried once after a short pause with the exact same bytes (same salt,
proof, envelope and order), so a node that already issued or funded the order returns that same quote instead of a
second one; the retry counts against the relay's normal limits and a persistent `no_quote` still ends the call. A
signed refusal is not retried, and a relay HTTP 429 `rate_limited` is returned as `quote-refused` with
`{step:"relay", code:"rate_limited", status:429}`. There is no direct node client, no quote book and no route table in the package; a host that
needs an indicative book keeps it in the host.

```js
const offer = await sdk.quotes.firmRelay({ relayUrl, features, order, side: "ask", recoveryKey, xmrAmount });
offer.orderQuote;   // the signed quote the factory takes
offer.startRequest; // quote, order, orderQuote, counterparty, recovery salt and predicted escrow for swaps.start
```

## Quote lifetime and signed windows

A buy quote must keep `LOCK_START_MARGIN_SEC` (30 s) plus `START_PREP_SEC` (15 s) after the relay answer has been
verified. `quotes.firmRelay` refuses a shorter one with `quote-too-short` before a confirmation is shown, and returns
`remainingSec` / `confirmBySec` so the host can show the time left and disable its button. A bid quote is checked only
for its own expiry: the node has already funded the escrow and the client opens no wallet. The lock step then checks only
the 30 s margin: the preparation was already spent between the answer and the send.

`quotes.firmRequest({ features, side, market, xmrNetwork, chainNow })` selects the one signed window for that market,
side and Monero network and places `readyBy` and `t1` inside it on the chain's clock. `firmRelay` uses the same
selection; two windows for one market on different networks are refused unless `xmrNetwork` names the one to use.

## Amounts, fees and reserves

`feeWeiFor` takes an amount in wei and a rate in basis points. It rounds `amount × feeBps / 10000` down to whole wei.

The money arithmetic is exported from `@ninsei-labs/sdk/evm`: `feeWeiFor` and `principalForTotal` for a buy,
`salePayoutBeforeClaim` for the guaranteed minimum (null when the tip was left out or unreadable) and the seller-sent
figure, and `salePayoutAfterClaim` for the amount actually paid (judged by the contract's `msg.sender`, not `tx.from`).
For a direct claim the caller may pass
the transaction's `{ to, from }` and the `escrow`: `from` is used only when `to` is that escrow, while a claim routed
through another contract stays unknown. A fee rate is a whole number from 0 to
200; a missing, empty, fractional or out-of-range rate is refused rather than read as zero, while an explicit `0` is
valid. `fundingGasReserveWei` is the Max reserve: `GAS_CREATE_ORDER_AND_FUND × maxFeePerGas` (the deposit's
wallet-sized transaction is covered up to a 1,200,000 gas ceiling); `orderGasReserveWei` remains the mark/refund
reserve. Balance answers are accepted only as an ETH JSON-RPC quantity or one 32-byte ABI
word; anything else is `null` (unknown) and never zero. The sale's `monero:` URI amount comes from `formatXmr` in
`@ninsei-labs/sdk/core`, not a second formatter.
