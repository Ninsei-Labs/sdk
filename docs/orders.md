# Read an order and verify delivery

## Order reads: one block, terms, lookup and funding

`order.read(escrow, deps)` asks four questions at one block tag: `status()`, the ready mark and both deadlines.
It returns the decoded values plus `{ number, hash, timestamp }` from that same tag. A block reader that answers
another height, or a missing one, is `bad-input`; the result never mixes a latest value with a newer block header.

`order.history` reads terms and settlement events from logs in one address-filtered request. Supply `escrows` with a
`fromBlock`, or a recovery key and let `findSwaps` name them first; an explicit list without a range is refused. Terms come from `OrderTerms`, so `amount`, `feeBps`, `fee`,
`feeRecipient` and `claimTip` are present; state comes from `HalfRevealed`, `Ready` and `Declined`. Removed logs are
dropped. The result carries a `checkpoint` of `{ number, hash }`; pass the previous result's `escrows` as
`previous` to resume, and the read merges the events above the checkpoint. It resumes only when that block still has
the same hash; otherwise it drops `previous`, replays from `fromBlock` and says `replayed: true`.

`order.lookup(escrow, request)` starts from the escrow address, returns its creation block and hash, and joins the
terms. `found: false` means the creation event was not in the requested range, not that the escrow is unknown.

`order.funding({ escrow, validUntil, finality })` returns `pending`, `landed` or `expired`. An address with code and a
funded status is `landed`; an address with no code is `pending` until the signed `validUntil` and `expired` from it.
The contract answer and the block timestamp are read at the same finality tag. With `network`, the default is the
SDK's own table for that network (Arbitrum: `safe`); a caller can name `latest`, `safe` or `finalized` explicitly.
A depth network without a named finality is refused: its tags are formal and calling one final would overstate it.

See [order recovery](recovery.md) for the search start and fallback heights.

## Delivery receipts

`@ninsei-labs/sdk/order` exports a versioned EIP-712 receipt for an XMR delivery. The taker signs it with the
order key or a scoped `session` subkey; the node stores it and owns the nonce and idempotency. The SDK keeps no
receipt table and does not decide when a receipt is required.

The message binds `chainId`, `factory`, `escrow`, `orderId`, the Monero `txid`, `amountAtomic`, `blockHeight` and
`nonce` in that order. The domain is `NinseiDeliveryReceipt` version `1`; the factory is its `verifyingContract`.
The amount is decimal text at the boundary and is encoded as an integer; a JS number is refused. A change to a
field, the domain or the order of the fields is a new receipt version.

`deliveryReceiptTypedData(facts)` builds the typed data, `deliveryReceiptDigest` returns the digest and
`verifyDeliveryReceipt` recovers the signer. Pass `expected` with the facts the caller wants bound: a changed field
is refused by name. Pass `orderKey` or `sessionKey` to name the accepted key; a session binding is checked against
the receipt's chain, factory and escrow. Without either key the result still names the signer, and the caller
decides whether that signer is acceptable.

The verifier's refusals are `delivery-receipt-bad`, `delivery-receipt-field-mismatch`,
`delivery-receipt-bad-signature`, `delivery-receipt-signer-mismatch` and `delivery-receipt-session-binding`; they
are also part of the package's `ErrorCode` vocabulary and `ERROR_META`.
