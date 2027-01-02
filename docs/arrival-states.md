# Arrival states

`verifyArrival` is the one read behind `swaps.watch`, `sellWatch`, `refundIfXmrMissing` and the action decision. A
consumer that maps a verdict must not infer an action from its name alone: `actionDecision` owns that mapping.

The default rule is `exact` for a sale. A caller that needs the old `at-least` rule passes `amountRule: "at-least"`. The buy `swaps.watch` applies `at-least` when the caller names no rule, so an overpayment is an arrival; an explicit `exact` or `sale-105` is kept.
A sale signed under the node's 105% acceptance rule passes `amountRule: "sale-105"`: the signed amount through
`floor(signed * 105 / 100)`, inclusive, is `arrived` with the actual excess in `overageAtomic`; one piconero above it
is `over` and opens no unmarked claim. Sales signed under the old exact rule keep `amountRule: "exact"`.
`verifyArrivalLegacy` keeps the previous walk for regression checks only.

| Verdict                                                    | What it means                                                                                                                                                                                                                                                                     | Old shape it replaces                                                                                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `state: "arrived"`, `seen: true`                           | The required operators read the amount in a block with the needed confirmations. `amountRule` says whether it was exact, at least, or the sale's 105% band; `overageAtomic` names the accepted excess.                                                                            | The old `arrived` result; callers that used the old walk must now pass `amountRule: "at-least"` when an overpayment is acceptable. |
| `state: "pending"`, `absent: true`, at least two operators | The completed walk found nothing at the address and in the pool. This is the only absence that may authorize an early refund, and only with the escrow decision.                                                                                                                  | The old `pending` with `absent: true`; a client that treated every `pending` as absent must use this flag.                         |
| `state: "pending"`, `absent: false`                        | The read is unfinished, still confirming, or one operator is missing. It is unknown for the action: no claim and no automatic wallet call. `poolIncomplete: "budget"` names a pool read that stopped at the shared byte limit; it is not a failed read and never permits absence. | The old `pending`; it was never a complete absence.                                                                                |
| `state: "pool"`                                            | A transaction is in the pool. Its txid and amount are information, not an arrival; `seen` stays false.                                                                                                                                                                            | The old `pool` result, still never a claim proof and never a reason to send XMR again.                                             |
| `state: "one-node"`                                        | One node saw a matching transfer, but the required operator quorum did not. It is unknown, not short and not arrived.                                                                                                                                                             | The old `one-node` result; a client that counted it as payment must stop doing so.                                                 |
| `state: "short"`                                           | A complete, agreed read totals less than the signed amount. `shortfallAtomic` is the difference; there is no arrival to mark or claim, and a sale may send only inside its own send window.                                                                                       | The old `xmr-underpaid` error; the figures now stay on the verdict.                                                                |
| `state: "locked"`                                          | A matching, agreed transfer exists, but its outputs' `unlock_time` has not passed. It is not an arrival; read again after the lock matures.                                                                                                                                       | The old `xmr-locked` error; a locked payment is never a ready mark.                                                                |
| `state: "confirming"`                                      | A matching, agreed transfer is in a block but has fewer than the read's required confirmations. The decision waits (`later`) instead of asking for another transfer.                                                                                                              | The old pending/confirming answer; a split whose `seenAtomic` reaches the signed amount also waits here.                           |
| `state: "over"`                                            | An `exact` sale was paid above the signed amount. It is not an exact arrival, so an unmarked claim and a ready mark stay closed.                                                                                                                                                  | The old `over` answer; a sale must use its signed amount rule before it claims.                                                    |
| `xmr-underpaid` error                                      | A matching transfer exists and its sum is below the signed amount. The action decision names it `short`.                                                                                                                                                                          | The old short payment refusal; the error keeps the figures, but the action comes from the decision.                                |
| `xmr-locked` error                                         | A matching transfer exists but `unlock_time` bars its outputs. The action decision names it `locked`.                                                                                                                                                                             | The old locked refusal; it is not an arrival and never a ready mark.                                                               |
| `state: "unknown"`                                         | The read cannot answer. It is unread, even when `absent: true` is also present; the person may be offered a refund but no wallet is called.                                                                                                                                       | The old `unknown`; the old code could label an unknown-plus-absent answer complete, which it no longer does.                       |
| `amountAtomic: "0"` on a read that saw nothing             | Zero is the sum of no verified outputs, not evidence that a payment was absent. Read `absent` and `read` before using the number.                                                                                                                                                 | The old zero figure had no absence marker of its own; consumers must branch on the verdict, not on the amount.                     |

## Scan completeness and heights

A range scan says whether it was complete: `scanRange` returns `complete: false`, `missingHeights` and
`incompleteReason: "blocks-unreadable"` when a block, a BUSY transaction answer or a missing transaction hash leaves
the range partial.

A height lock is judged at the witnessing node's tip, not at the block that mined the transfer; confirmations still
use the inclusion height.

A watch row may observe money, but it cannot declare readiness or a decline. The client's two-node check
establishes arrival. The escrow's own [`Declined` event](api.md#code-tables) distinguishes a decline from a refund.

## One row per operator

A busy Monero node (`busy` or `busy_syncing` in any `get_info` answer) is a limited observer, not a failure.
A payment it shows still counts with its own confirmations, and the arrival `checked` row and verdict carry `busy`.
The read can still be complete; busy says an empty or partial answer must not be used as proof. A busy answer never
proves absence and never turns a shown partial amount into `short` or `arrival-short`. When spending is checked,
`verifyRecovery` keeps the spent window unknown (`availableAtomic`, `availableSource`, `receivedAtomic`,
`spentAtomic`, `unspentAtomic` and `withdrawalState`) while `transfers` still carries the shown payment. The public
`readRecovery` read keeps its existing busy refusal.

`verifyArrival` also returns `operatorAnswers`, one row for every operator the read asked, with the URL and operator id.
The `outcome` is that operator's own answer: `saw` (a transfer the verdict counts), `saw-differently` (a transfer or
amount it does not count), `saw-nothing` (the read completed, decoded every transaction and found nothing), `failed`
(with `code` and the `namedTxid` it gave before failing, including a derivation refusal that leaves the range
unresolved), or `unknown` when its answer cannot be established. A saw row carries that
operator's own `txid`, `amountAtomic`, `confirmations`, `pool` and `locked`; a website must not infer `saw-nothing`
from the combined `checked` list.

## A sale paid in parts

For an exact sale, `transfers` lists every transfer the read found from the start height: confirmed, confirming, in the
pool, locked, agreed, or seen by one operator only. Each transfer keeps its verified amount, confirmations and flags.

`countedAtomic` is the confirmed, unlocked, agreed part used by the exact rule. `seenAtomic` is every transfer the read
found, whatever its state. Both are atomic decimal strings, or null when the read is not complete or an amount is not
verified. A payment whose `seenAtomic` reaches the signed amount while part is still confirming is waiting for
confirmations, not short; outside the warning window, and in the last 180 s, `actionDecision` reports
`later / confirmations`. In the last 13 minutes before `readyBy` while the early refund is still open, it offers
`refund` with `reason: "arrival-confirming"` and names the payment (`payment`, `confirmations`, `needConfirmations` and
each waiting transfer in `waiting`).

A point refusal keeps `code: "xmr-point-invalid"` in `pointRefusals`. A refused output key cannot match our prime-order
key and does not block a complete range. A refused derivation input (`txPublicKey` or `additionalPublicKey`) can hide
our output; it leaves the range unknown unless another operator covers the payment, and that operator's row is `failed`
with the refusal's code rather than `saw-nothing`. A witness one or two blocks above or below the primary is read to
the lower top and counts toward a payment; three or more blocks away is `witness-ahead` or `witness-behind`. Each
operator's row reports the confirmations its own top supports, and the combined count remains the lowest of the rows.
A top that moves within that tolerance during the read keeps a covered payment arrived at the later count; an empty
read with a moved top stays unknown, never absent.

## Request privacy

Every configured node receives the same request shape whether or not the watched address has a payment: the same
methods, the same number of requests and the same number of transactions asked for. The primary anchors a moving
chain at its last read block instead of re-reading a payment block by height, and every witness reads its tip again
after the pool whether or not it found a transfer. Arrival reads at a claim and at a refund use this same read; the
pre-withdrawal check's block-walk fallback is the same address read. The kept-arrival branch of
`readWithdrawalCheck` and `readWithdrawalState` name the kept transaction id to the selected trusted node by design;
the uniform-shape rule covers the address scans and fallback above. The deterministic guard is
`tools/check-arrival-uniform-reads.mjs`; the live public-node check runs in the Public nodes workflow.

## Check before a withdrawal

`swaps.readWithdrawalCheck` answers the pre-withdrawal question from the kept arrival verdict instead of walking the
Monero window again. The caller passes the latest arrival verdict marked `keep: true` (or the first arrived verdict
without that marker) and the key images derived from its verified outputs. `keep` is true only when the operators agree
on every transfer, every output amount is verified, no output is locked, and the agreed sum meets the amount rule; the
confirmation count is deliberately not required. The answer carries every output of the payment, including pool and
confirming transfers, so a client closed before the tenth confirmation keeps the whole sighting. A checkpoint, a partial
read, a one-node verdict, a short sighting or an unrelated read is not that answer and is treated as nothing kept.
The check counts every agreed output that answer accepted, including an output after the one that reached the signed
amount, so a split payment is not understated. A later `over` answer is cut at the signed amount, so a payment mined
after the arrival answer is not counted. A later `arrived` answer is outside this check; the caller replaces its record
with each later `keep: true` answer until the first `arrived` answer. The check asks the selected trusted node for the
exact arrival transactions and the live `is_key_image_spent` status; it sends no block or block-range request. A node
that names a kept transaction as missing (`missed_tx`) is not `unknown`: the check reads the blocks again from the
request range, exactly as it would with nothing kept. A node that does not answer stays unknown. It reports the same
`transfers`, totals and `withdrawalState` fields as the recovery read, and `through: null` because no block range was
read. An unusable verdict falls back to the full recovery read when `fromHeight` and the address are supplied.

The live spent answer is authoritative: status 1 is a confirmed spend, status 2 is pending, and status 0 beside a
block-derived spend makes the withdrawal unknown rather than unspent. A trusted spend kept from an earlier
spent-status answer is dropped when the live answer says 0, so a resumed read matches a read with nothing kept.
