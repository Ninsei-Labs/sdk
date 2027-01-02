# Resume an interrupted deposit

## Storage and receipts

Storage is a refusal, not a silent empty state: a failed read, corrupt JSON, a failed write or remove is
`storage-unavailable` with a step. Every SDK instance gets its own store over the adapter it was given, so two
clients with different adapters keep separate records and neither takes over the other's.

Funding is reported from the receipt, not from the send, but the transaction hash is a record fact as soon as the
wallet returns it. A missing receipt, a receipt without `OrderCreated`, or an event from another factory is
`funding-pending` with the transaction hash, and `swaps.start` does not save an escrow or retire a recovery number
in that state. A status-0 receipt is `contract-reverted` only while the escrow is not funded; if the escrow reads
funded, that stronger fact wins and the row stays locked with its hash.

## Before and after the wallet request

The predicted escrow and its salt are written to the pending record before the funding transaction is sent; the
hash is written immediately after the send, before the receipt wait. The pre-send record also carries
`sendAttempted: true`: if a reload finds no hash, the SDK reads the predicted escrow and never sends a second
deposit automatically. A funded escrow recovers the row and reports it locked; an empty or unreadable escrow stays
`funding-pending` with `reason: "hash-unrecorded"` until the wallet or chain can be checked. An ambiguous
`wallet.send` error after the request may have reached the provider is kept as `send-unknown`, not mistaken for a
refusal. A retry after a late receipt or a process restart finds that record by the salt, the chain, the factory and
the predicted escrow, and reads the same transaction; it does not build a second side or send a second deposit.
`not-sent` is used only while no hash is known and no send was attempted. Once the wallet was asked to send, only a
provable pre-send refusal clears the pending mark: code 4001 or WalletConnect 5000, a gas-sizing refusal, a wrong
chain, insufficient funds, a wallet not connected or already handling the request, a caller refusal, or bad input
rejected before signing. Any other error, with or without a code, including an expired wallet request or
`ERR_BAD_RESPONSE`/`ERR_NETWORK`, keeps `send-unknown` until `reconcileFunding` reads the chain. A transaction that was
already mined is stopped by the escrow state guard; one still in the mempool can make the resend revert and cost gas,
but cannot create a second deposit.

## Reconcile a send

`swaps.reconcileFunding({ id, wallet?, evmLogs? })` is the read-only recovery answer after an ambiguous send. It
reads a known receipt, the predicted escrow, `OrderCreated` from the expected factory and, when the adapter supplies
`wallet.nonce(block)`, the pending nonce before and after the attempt. It never signs or sends. A funded escrow is
saved as locked; an empty or unreadable one stays `unknown`. `nonceMoved` is evidence, not proof. Only the caller may
pass `retryUnknownSend: true` to `start` after its own decision; without it a `sendAttempted` row remains blocked.
