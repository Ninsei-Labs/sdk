# Check and withdraw XMR

## Restore progress

`sweep.restore` accepts `onProgress({ from, to, at, ratio })`: `from` is the scan height, `to` the node's top, `at`
the height reached and `ratio` the share done. Progress below `from`, such as the library's block-hash list, leaves
`at` at `from` and `ratio` at zero. It is called at the start, when the whole percent moves and once at the top. The
callback is presentation only: a throwing listener does not change the balances, `scanComplete` or
`scanIncompleteReason`, and a caller that omits it gets the same restore result.

## Networks and scan windows

The wallet adapter accepts the standard Monero network names (`mainnet`, `stagenet`, `testnet`, `fakechain`) and
still checks the address shape, so a mainnet withdrawal is not refused because the demo registry lists only
stagenet. The withdrawal window retries a `429`, a timeout or a `5xx` before it gives up. If the window still cannot be read,
`restoreWallet` falls back to the full scan and reports `window.fallback: true` with `fallbackWhy: "window-read"` and
the node's status; a withdrawal is not refused because the node was busy. In a full scan, when the wallet cannot reach
the node's height, the result says `scanComplete: false` with `scanIncompleteReason: "sync-failed"`,
`"rescan-failed"`, `"behind-node"`, `"no-heights"` or `"spent-status-unavailable"`; a zero balance in that state is not
an empty wallet. A window uses its bounded scope instead: a valid trusted-node answer makes it complete even after a
later block, while an unreadable answer stays `spent-status-unavailable`.

A window spent check counts status `2` as spent in the pool. A short, long or non-integer `spent_status` list is not a
spent count: `spent` is null and `scanComplete` is false with `scanIncompleteReason: "spent-status-unavailable"`.
A window with a valid trusted-node answer is complete even when the wallet's height is below the node's: a block that
landed after the sync does not unscan the lock's blocks. Without that valid answer the window stays incomplete.

## Signing and verified inputs

`sweep.sign` refuses with `sweep-scan-incomplete` unless `sweep.restore` first completed a full scan on that same
wallet adapter; a behind-node, failed rescan or missing spent status is not a zero balance. A public node that refuses
the optional `rescanSpent` pass no longer fails the restore: the full scan is kept and the result names
`spent-status-unavailable`. A sweep that needs more than one transaction is refused with `sweep-split`; it is never
split silently. Both `sweep.sign` and `swaps.start` check the destination with `checkAddress`, so a bad checksum or an
address for another Monero network is refused before a wallet or a funding send.

`sweep.sign` also requires the verified unspent `keyImages` (strings or records from `sweep.keyImages`). It reads the
signed transaction's inputs from the wallet library and refuses `sweep-inputs-changed` unless that set is exactly the
verified one; an opaque signed transaction that cannot expose its inputs is `sweep-inputs-unknown`. `sweep.relay`
requires a fresh `keyImages` list and checks it again before sending; a changed set leaves the session open and sends
nothing. `sweep.run` passes the same list it used for signing, so a fresh post-sign read is a `sign` → `relay` pair.

## Fees

`moneroFeeEstimate` reports the daemon's per-byte `fee`/`fees` and its `quantization_mask`; `feeForBytes` multiplies
the price by the transaction size (1024 bytes at 20000/byte is 20,480,000).

A split sweep reports the sum of every signed transaction's fee, not only the first; one unreadable fee makes the
total unknown.

## Relay and reconciliation

`sweep.relay` returns `outcome: "sent"` with the transaction ids. If the wallet throws or returns no transaction id,
the answer is `sweep-relay-unknown`: the session token, the signed set and any known txids stay in the open session.
The same token never relays that set again. Check the chain before signing a new withdrawal.

`sweep.reconcile` is the later answer when the token is gone and only the signed bytes remain. It asks the chosen
trusted node two direct questions, with no block walk: `/get_transactions` for the signed hash and
`/is_key_image_spent` for its verified inputs. `present` means the hash is in a block or in the pool; `inputs-spent`
means the hash is absent but an input moved; `unknown` means the node could not answer completely and the bytes stay;
only `absent` with `resend: true` permits the same bytes, with the same hash, to be sent once. A partial, malformed
or substituted answer is `unknown`, never an absence. A present hash is answered without sending the key images.
On the absent branch those inputs go to that node; key images are linkable, so the node must be one the caller trusts.
