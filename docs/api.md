# Public API and result codes

## The contract

[`index.d.ts`](../index.d.ts) is the single source of truth about the API shape. `tools/check.mjs --only=surface` compares the
runtime exports and interface members with the declarations in both directions.

EVERY PUBLISHED MODULE SUBPATH CARRIES ITS OWN DECLARATIONS: `.` (`index.d.ts`), `./xmr`, `./order`, `./evm`,
`./cow`, `./core`, `./networks`, `./recovery`, `./provider`, `./relay` (`src/public/<entry>.d.ts`) and `./adapters`
(`src/adapters/index.d.ts`). Each of them declares exactly the symbols its barrel re-exports, so a typed consumer
sees the same surface the runtime has, and nothing else. `./sdk-recovery-worker.js` is a worker asset with no
module surface.
`tools/check.mjs --only=types` keeps the two sides equal (a subpath without a `types` target, a declarations
file that does not read as declarations, or a symbol declared on one side only is red), and
`tools/check-types-mutations.mjs` is its breaking run.

## Code tables

It is the interface that must show the person anything based on these codes: the SDK has not a single
user-facing string.

See the [code definitions](../src/codes.mjs) for the current lists and `ERROR_META` for the retry and side fields.

### Steps (`state.step`)

| Code | What it means |
|---|---|
| `awaiting_funding` | the funding step has not completed |
| `funded` | ETH is in escrow, waiting for XMR |
| `maker_locking` | the maker is depositing XMR |
| `xmr_locked` | XMR is at the address, confirmations are coming in |
| `ready` | the "checked by you" mark has been placed |
| `claimed` | the maker took the ETH |
| `swept` | the XMR has been sent to the recipient's address |

### Phases and terminal states

Terminal states (`state.terminal`): `success`, `refunded_eth`, `closed`, `declined`.

When the depositor does not place the ready mark in time, the maker takes the XMR back. The swap does not end
there: the depositor's ETH remains in escrow, so `state.phase` becomes `xmr_reclaimed` while `state.terminal` stays
`null`. The swap ends later as `refunded_eth` when the ETH returns. This phase is distinct from `refund_available`,
which also covers the case where the maker never locked the XMR.

`declined` — THE MAKER REFUSED A FUNDED ORDER. The escrow sets `refunded` and emits
`Declined(claimer)`, so `status()` alone reads it exactly like any other refund. The watch tells the two apart by
that EVENT (the chain, read through `evmLogs`) and reports the code `compliance`. `order.decline` also accepts the
node's status body as `status`; when the escrow has no `Declined` event its code (`compliance`, `no_liquidity` or
`no_gas`) travels unchanged, and the chain answer still wins when both are present. A decline stops the wait for XMR
at once and ends the swap as `declined` with EVERY action off: the
whole balance, the fee included, is already back in the wallet and no half was revealed, so there is nothing to
recover — no recovery file is needed and no manual refund is offered. NO reason, category or provider travels
with it (the node returns only its decline code, on purpose), and the neutral sentence a person reads is the
interface's: this package holds no user-facing string.

### Checks (`preflight().checks[].code`)

| Code | What is checked | From which guard kinds |
|---|---|---|
| `balance` | is there enough to pay | `balance-enough`, `balance-short`, `balance-unchecked` |
| `gas` | is anything left for gas | `gas-enough`, `gas-short`, `reserve-unstated`, `native-unchecked` |
| `allowance` | the token allowance | `allowed`, `not-needed`, `allowance-short`, `allowance-unchecked` |
| `consent` | the person's consent to the allowance | `consent-missing` |
| `network` | the wallet's network against the settlement network | `network-match`, `wallet-network`, `wallet-unknown`, `network-unknown` |
| `settlement-network` | on which settlement network the swap is counted | `settlement-network` |
| `stale` | is the quote's deadline alive | `fresh`, `stale`, `no-ttl`, `untimed`, `expired` |
| `deadline` | the mark and claim windows from the chain | `deadlines-ok`, `deadlines-unstated`, `ready-by-in-past`, `t1-not-after-ready-by`, `ready-window-too-short`, `claim-window-too-short`, `deadline-too-far` |
| `range` | the size within the node's range | `in-range`, `above-max`, `below-min`, `range-unstated`, `unit-mismatch` |
| `size` | is the size named at all | `size-unstated`, `amount-unstated` |
| `escrow-state` | the escrow state on the chain | `new`, `already-funded`, `already-claimed`, `already-refunded`, `state-unchecked`, `off-step` |
| `escrow-points` | points and halves against the chain | `points-match`, `point-mismatch`, `commit-mismatch`, `points-unchecked` |
| `counterparty` | the counterparty is real, not a stand-in | `real-provider`, `stand-in-provider`, `standin-on-production` |
| `slots` | slots in the order book | `slots-match`, `slots-unchecked` |
| `unchecked` | could not be computed | `unchecked` |
| `unknown` | a kind not in the table | — |

`checked: false` means "not measured", not "good": the interface must show this separately from green.
`params` carries the numbers the verdict was taken from (`need`, `have`, `symbol`, `min`, `max`, `expiresAt`, ...).

### Errors (`error.code`, `SdkError.code`)

`not-implemented`, `bad-input`, `wallet-not-connected`, `wallet-rejected`, `caller-refused`, `wrong-chain`,
`wrong-account`, `quote-unavailable`, `quote-refused`, `address-denied`, `quote-stale`, `quote-signature-invalid`,
`quote-key-mismatch`, `quote-field-unbound`, `quote-expired`, `quote-too-short`, `quote-recipient-unreceivable`,
`quote-registry-unchecked`, `quote-key-unknown`, `quote-provider-mismatch`, `quote-provider-not-allowed`,
`quote-factory-unchecked`, `quote-factory-unknown`, `quote-factory-mismatch`, `quote-factory-code-unknown`,
`quote-cashier-mismatch`, `recovery-declined`, `recovery-failed`, `storage-unavailable`, `server-unavailable`,
`server-refused`, `claim-unknown`, `funding-pending`, `xmr-timeout`, `xmr-locked`, `xmr-nodes-disagree`,
`xmr-no-nodes`, `xmr-underpaid`, `xmr-too-late`, `xmr-address-mismatch`, `contract-reverted`, `insufficient-funds`,
`sweep-fee-too-high`, `sweep-fee-unknown`, `sweep-scan-incomplete`, `sweep-split`, `sweep-inputs-changed`,
`sweep-inputs-unknown`, `sweep-relay-unknown`, `gas-refused-by-maker`, `gas-not-arrived`, `gas-too-little`,
`delivery-receipt-bad`, `delivery-receipt-field-mismatch`, `delivery-receipt-bad-signature`,
`delivery-receipt-signer-mismatch`, `delivery-receipt-session-binding`, `unknown`.

Several refusals that are easy to merge into one are named DIFFERENTLY, because the advice differs:
`server-unavailable` — the service did not answer (retry); `server-refused` — it answered and did not accept (its
reason and status are in `params`; investigate); `xmr-timeout` — the wait for the XMR to arrive expired (this is a
state of the money, not a breakdown); `xmr-locked` — XMR is on the address but the transaction's `unlock_time`
barred it until a height or a date (`params.until`), so the funds are not an arrival and the ready mark is not
signed. `caller-refused` — the caller's own `wallet.send` threw a string code the SDK does not own; the
original is in `params.callerCode`, and the person is not told to reconnect.
`address-denied` - the address is on the interface's `denylist` (refused before any
request) or the node's own `denied-address` refusal, WITHOUT the node's `why` text and WITHOUT the address: the
interface shows its own neutral message.
