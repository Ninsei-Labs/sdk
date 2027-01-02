# Find and identify orders

## Where to start the search

The recovery search start is one rule for every client. `recoverySearchStart` returns the shared 360,000-block day
grid line below a key made at `madeBlock`, never below the factory deployment. `recoveryStartBlock` applies the whole
rule: that day line when the node's head has reached it, otherwise the block at the key's UTC month start less one
day (`startAt` and the caller's `blockAt`), otherwise the deployment. `findSwaps` accepts `madeBlock`, `startAt`,
`head` and `blockAt`, so the RPC sees the same range every client would use. `findSwaps` also accepts `madeBlock`
alone for the common day-grid case.

## Found orders and the paying token

`findSwaps` returns the orders whose commitment came from the recovery key. An order is found from the public `salt`
in its own `OrderCreated`: the binding is `ninsei-taker-v2|<chain>|<factory>|taker|<salt>`, so the same words on
another device or at another factory produce a different half and no number is reserved. The result says
`derivation: "salt-v2"` and has no index. There is no index range scan and no `max-index` result: every order in the logs is
read once, and an unreadable log request is a refusal, not a partial answer. `madeBlock` moves the shared
`recoverySearchStart` line, not a per-key range.

A key match is not automatically an identified order. Results carry `saltMatches`, `identified` and
`identifiedReason`: two escrows under one factory, locker and salt are `ambiguous-salt`, and a single match is
identified only when the factory's namespaced `escrowBySaltFor(locker, salt)` returns that escrow through the
optional `evmCall` seam; older factories fall back to `escrowBySalt(salt)`. The seam is asked about every distinct
factory, locker and salt in the log answer, not only the matched ones, so the request list does not name the order
the key found. A sale's
payment address is shown only after the maker's DLEQ proof verifies; `sweep.fromOrder` still returns the joint
address and action material for an identified key-only sale, so its taker can claim and withdraw, but
`paymentAddress` is null. The proof is never in `OrderCreated`; `startSell` still refuses a directly supplied sale
offer without it.

- `amount` — the escrow's **native** amount in wei;
- `settlementToken: "native"` — what the escrow receives;
- `xmrAmount` — the XMR side, read from the clone's condition word 18 when an `evmCode` reader is passed;
- `payToken: null` and `payTokenReason: "not-on-chain"` — the asset the person actually paid before the DEX leg.

The reason is structural, not an omission. `OrderCreated` and the clone carry no token field, and the current escrow is
native-only. A user may have paid USDC, USDT or DAI, but that happened in the DEX leg and lives in the quote/order
record, not in the settlement contract. Inventing a token from the pair or the UI would be a claim the chain cannot
support.

When a token is needed, the order can be joined with an off-chain quote record by the caller. A future ERC-20 escrow
would have to put the token into the signed quote and the clone (and therefore a new order format and factory); only
then can `findSwaps` return it from the chain and set `payTokenReason` to something other than `not-on-chain`.

## Event filters and request limits

`readEscrowEventsByTopic` reads the same three settlement events (`HalfRevealed`, `Ready` and `Declined`) without
an address filter: the caller receives every event in the block range and filters by `escrow`. This is the
privacy-preserving path for a recovery page, because the RPC does not learn which escrows belong to the visitor.
`readEscrowEvents` keeps only the escrows named in its request, and both readers drop logs marked `removed`.

The transport is separate from the decoder. `createSettlementLogReader({ rpcs, fetchImpl?, timeoutMs?, maxWindow?, minWindow?, concurrency?, retries?, maxRequests?, pause? })`
returns the `evmLogs` seam: it chooses the span from the filter shape (10 million blocks for one address and one
topic, 100 thousand for one address and two topics or several addresses, 30 thousand without an address), asks
spans in parallel, and learns a smaller span when a provider refuses one (the limit may be named in the error message
or in `error.data`). It tries the caller's RPCs in order,
splits a refused numeric range, and for a single block that every RPC refuses it reads `eth_getBlockReceipts` by
block number only and applies the address and topic filters locally. A busy answer is retried. A tag range cannot
be subdivided, so a refusal there is the named unknown. If the evidence cannot be completed the reader throws
`recovery-failed` with `stage: "logs"` and the provider answers in `params.providers`; an incomplete read is
unknown, never an empty list. `onSpan(fromBlock, toBlock)` reports every completed span for a progress bar. The
caller owns the RPC list, so the SDK does not bake in public endpoints or a browser CORS policy.

## Recovery salt and key scope

`swaps.start` takes the client-owned `recoverySalt` when the signed quote already carries that salt; it must equal
`order.salt`. `newRecoverySalt()` draws a fresh 32-byte value, and `takerHalvesV2()` derives the halves without
touching the index allocator.

`recoverySubkey({ mnemonic, purpose, chainId, factory, order, role })` derives the other keys from the same root.
`purpose` is one of `order`, `session` or `authorization`; `order` is the public escrow/order address. Every key is
bound to purpose, chain, factory, order and role, so the same words and scope reproduce the same key while any
change of scope changes it. The returned `key` is secret: keep it in client memory or a local store, never in a
URL, referrer, log or request body. A shareable order link carries the public `order` only, never a derived key or
the recovery words.

## Monero start height

The found order also carries the Monero start height and the reason it is absent. `no-block-time`,
`monero-nodes-unreachable` and `monero-network-mismatch` are different answers: a missing settlement timestamp is not
a dead node, and a node on another network is not an absent reader. A page that starts swaps without the SDK's start
path must use the order's own public salt; there is no number to reserve or check.

A failed settlement block-time read keeps the matched order: `findSwaps` returns `blockTime: null` with
`startHeightReason: "block-time-read"` instead of throwing away every row.

Pass `evmBlockTimes` to read the timestamps for every distinct matched block in one request. It receives the block
numbers in first-seen order and returns a map; a `null` or missing entry is `no-block-time`, while an `Error` entry
is `block-time-read`. When the batch seam is supplied it is the only timestamp reader: `evmBlockTime` is not called,
even after a failed batch. Without the seam, the older `evmBlockTime` path stays in use.

## Revealed halves and recovery files

A revealed half published as `h + n` (the alias the escrow accepts) is reduced modulo the secp256k1 order before the
sweep key check, so it rebuilds the same key and remains withdrawable.

`recovery.open` accepts the file as text or `{ contents }`: the envelope is parsed at the boundary, so a valid file
opens and a non-JSON one fails with its own `parse` stage.

The per-swap recovery file start path is gone: a start requires the one recovery key, shown and confirmed before
funding, and a file that could not name the escrow is no longer produced.

See [recovery worker checks](recovery-worker.md) and [withdrawals](withdrawals.md).
