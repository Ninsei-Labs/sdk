# Integration contract

This guide is for a host application that embeds `@ninsei-labs/sdk`. It describes the seams the host must provide,
the order in which the SDK uses them, and the failure semantics the host must preserve. The declarations in
`index.d.ts` remain the source of truth for exact types; this document explains how to use them safely.

## 1. What the SDK owns

The SDK owns the swap state machine, quote checks, DLEQ and recovery derivation, calldata construction, the
sender/chain guards and the recovery file. The host owns screens, layouts, copy, the wallet UI and the decision to
show a confirmation.

The host must not recompute halves, proofs, order terms, EIP-712 payloads or calldata. Use the SDK methods and pass
their results through unchanged.

## 2. Install and construct one client

```js
import { createNinsei } from "@ninsei-labs/sdk";

const sdk = createNinsei({
  settlement: { chain: "arbitrum-sepolia" },
  xmrNetwork: "stagenet",
  mode: "live",
});
```

One client owns one storage adapter and one wallet session. Two clients with different storage adapters are
isolated; do not reuse a storage adapter between tenants.

A local anvil deployment is passed by the caller: `settlement: { chain: "local-anvil", escrow: { address, cashier,
implementationCodeHash } }`. It is refused for a public network. The `testnet` and `fakechain` node maps are empty
until the caller names nodes through `nodes` or `addNodes`.

## 3. Required seams

| Seam | Required for | Contract |
| --- | --- | --- |
| `storage` | Persisting swaps and the recovery key | `get` / `set` / `remove`, all synchronous. The core store is synchronous; a promise-returning adapter is not supported. A failed read/write is `storage-unavailable`, never an empty state. |
| wallet adapter | Any action that signs or reads the wallet | `vm`, `connect`, `disconnect`, `address`, `chainId`, `subscribe`, `driver`, plus `send` / `receipt` for actions. `evmWallet(provider)` is the EVM implementation. |
| `evmCall` | Quote policy, order slots, contract state | `({ to, data, block? }) => Promise<hex>`. If absent, action guards read through the wallet adapter's `driver()` provider. When `block` is given, answer at that exact height (a hex height or a tag), not at `latest`. |
| `evmCode` | Factory/implementation code checks | `(address: string) => Promise<hex>`; without it the code-hash policy cannot be applied. |
| `evmBlock` | Quote tip, order reads and block-time checks | `(tag?: string | number) => Promise<{ number, hash, timestamp, baseFeePerGas?, baseFeeWei?, priorityFeePerGas?, maxPriorityFeePerGas?, gasPrice?, ... }>`; a tag or a concrete height (hex or number) is accepted, and the answer must name that block's height, hash and timestamp. The priority fee may be explicit or derived from `gasPrice - baseFee`; an unread block is a named refusal, not zero. |
| `evmLogs` | Decline and order event reads | `({ address, topics, fromBlock, toBlock }) => Promise<logs>`. |
| `fetch` | HTTP and Monero-node probes | `fetch`-compatible function. The client uses it as the default transport for relay quotes/claims, Monero height probes and witness checks; a per-call `fetchImpl` wins for relay quote/claim and `fetch` wins for arrival/witness checks. |
| `createRecord` | A host-owned swap record | Optional capability. The default record builder is part of the SDK. |

Arrival and witness requests also accept a per-call `fetch`; it wins over the instance `fetch` and `fetchImpl`.

`driver()` on an EVM wallet must return the same EIP-1193 provider that signs. The SDK uses it for action reads and
for the latest block; a different provider would let the guard read a different chain than the wallet signs on.

## 4. Buy flow

The host normally follows this sequence:

1. Build the offer or choose the provider.
2. Call `quotes.firmRelay` for the flow; there is no direct quote route in the SDK. Use `quotes.firmRequest` with the signed `features`, side, market, Monero network and chain time to place `readyBy`/`t1` inside the maker's window before building the order.
3. Show the signed terms and the recovery key to the person.
4. Call `swaps.start` with the quote, the wallet and the confirmation that the recovery key is saved. A relay answer
   carries `startRequest` with the quote, order, orderQuote, counterparty, recovery salt and predicted escrow; add
   your wallet, `receiveTo` and height and pass it through.
5. Watch the Monero arrival with `swaps.watch`.
6. Mark ready only after the arrival is confirmed; claiming and refunding are separate actions.

A buy quote must keep `LOCK_START_MARGIN_SEC` (30 s) plus `START_PREP_SEC` (15 s) of life after the relay answer has
been verified. If less is left, `quotes.firmRelay` refuses with `quote-too-short` before the host shows a confirmation.
The answer also carries `remainingSec` and `confirmBySec`, so the host can show the time left and disable its confirm
button at the deadline. A sell quote is checked only against its own expiry: the node has already funded the escrow
and the client opens no wallet. The lock step then checks only the 30 s margin, because the preparation was already
spent between the answer and the send.

The SDK refuses to lock funds until the host confirms that the recovery key is saved. Do not reorder these steps in
the UI: the recovery file is the only way to recover the XMR if the tab is lost.

For the bid side, the relay path returns the signed quote and the maker view half; pass the verified answer to
`swaps.startSell`, which records the one-time address and the escrow. The bid proof binds the exact `xmrAmount`
the seller entered (`ninsei-order-v4`); the ETH amount is the seller's floor and the signed quote may be above it,
never below. Do not build the order context or the encryption envelope in the host, and do not pass a bid answer to
`swaps.start` (it refuses a sell).

## 4a. DEX provider identity

The asynchronous DEX providers bind their answers to the order that was signed.

- **UniswapX** builds only the reactor pinned for the chain in `UNISWAPX_NETWORKS`. A caller-supplied `reactor`
  that differs from that pin is refused with `uniswapx-bad-order` and `field: "reactor"`; there is no unsafe
  override path. A new reactor needs a versioned network entry, not a per-call address.
- **UniswapX status** accepts only the exact `orderHash` that was requested. A non-empty answer for another order
  and an ambiguous list are `uniswapx-bad-response`, never a fallback to the first returned order.
- **Uniswap Relay** accepts only the reactor's own `Relay` event: the log address must match the reactor and
  `removed` must not be true. A foreign address, a removed log, or a log without an address is
  `uniswap-relay-bad-response`, never `filled`.


## 5. Sell flow

`swaps.startSell` records the one-time address, the escrow, our half, the expectations and the relay origin that
answered the quote. It sends no transaction. The same offer retried returns the same record with `resumed: true`; a
changed commitment or relay origin is refused rather than silently resumed. The old scalar `claimSender` is
retired: `startSell` accepts `claimSenders` (or the relay-published `claimSender` as a one-element list), and
`claimViaRelay` accepts a list or uses the stored list. The claim result names the sender that landed it as
`provider`.

There are two claim paths, and the host picks by what the seller holds:

- `swaps.sellClaim({ id }, wallet)` - the own-wallet path. The claimer signs the claim, so the wallet must hold
  enough native coin for gas. This path is unchanged, and `actions.claim` still refuses a sender that is not the
  claimer.
- `swaps.claimViaRelay({ id, claimSenders })` - the no-wallet path. The seller has XMR and no ETH; the escrow pays
  the signed `claimTip` to the sender, so the relay that answered the quote submits the half. In the live model the
  relay's own sender is the only entry; the SDK still walks a longer list one entry at a time if a caller provides
  one. No wallet is created or used and the client signs no chain transaction.

The SDK tries one sender at a time for a 15-30 s slot. A refusal moves on at once; an accepted txid or
`claim-unknown` is followed by reading the escrow until it says `claimed` or the slot ends. The deal's maker and
its quote-key owner are refused before the half leaves the client. Before every sender the SDK reads the escrow's
`ready` mark, `readyBy` and `t1`; without the mark before `readyBy`, at or after `t1`, or inside the 120 s settlement
margin (plus a slot and time for the seller's own claim) it returns `state: "claim-window"` with a named reason and
posts nothing. The window and `secondsLeft` use the chain's block timestamp, not the device clock; without a
readable chain clock the result is `claim-window` / `unreadable` and no half leaves the client. An escrow read that
fails before any send is also `claim-window` / `unreadable`; if an earlier attempt may already have sent the half,
it is `claim-unknown` with `why: "escrow-unread"`, never `claim-yourself`. When the relay has already answered and
the following escrow read fails, the result is `state: "claim-unknown"` with `relayAnswer` and `escrowError` - it
is returned, not thrown, so the answer is not lost. A relay answer such as `claim-not-ready`
or `claim-window-closed` stops the list instead of passing the half to the next sender. When the list is exhausted
the result is `state: "claim-yourself"` with `t1` and `secondsLeft`; `sellClaim` remains the fallback. A refunded escrow
is `state: "claim-window"` with `reason: "escrow-refunded"`, not a request to claim; recovery is the next step. It
does not take a relay from the caller after the quote: an optional `relayUrl` may repeat the stored origin, and any
other origin is refused with `bad-input`. The half is never logged or written by this path.

`claimAttempts` is a diagnostic journal, not a list of senders to skip. A later call starts with the first sender
again. The latest attempt is waited out for its slot and then retried, whatever its outcome; a `refused` or
`unconfirmed` entry is retried after that slot, not before it. A temporary refusal, a process restart or a closed tab therefore does
not permanently remove the seller's only no-wallet path.

The journal is append-only and the SDK does not prune it; a record can grow with every retry. It is diagnostic,
not a spendable state. A host may trim older entries, but it must keep the latest `sending` or `unknown` entry
because that slot is waited out before the sender is tried again.

The sell record also keeps the node's signed `readyWindow`. `sellWatch`, the late-arrival boundary and
`refundIfXmrMissing` use its `readyMinSeconds`/`readyMaxSeconds`; a record without the window is refused with
`bad-input` and `field: "readyWindow"` instead of falling back to the retired local constants.

The public `readyLateSec(readyWindow)` returns the same lead the send gate uses: for a `2400..3000` window it is
`1800` seconds, and the sale's send step starts refusing with `deadline-too-close` at `readyBy - readyLateSec`.
`startSell` returns that signed window, and `swaps.get` keeps it on the record, so a caller can show the send-by
time before and after a reload without keeping its own lead.

## 6. Claim, refund and ready

`actions.markReady`, `actions.claim` and `actions.refund` require the order expectations. They read the escrow slots
before signing and then pass the expected sender to the wallet adapter. The adapter reads `eth_accounts` and
`eth_chainId` again immediately before `eth_sendTransaction`; a changed account or chain is a refusal and the
transaction is not sent.

Before any of those calls signs, it asks `actionDecision` with the same escrow cut, arrival verdict and clocks. A
`markReady` without an arrival is refused as unknown; an early `refund` outside the decision's warning window is
`too-early`; `refundIfXmrMissing` returns `escrow-unknown` and signs nothing when it has no order-read cut. The pure
rule, not a private margin in the action, owns those answers.

The signing paths name their refusal in `params.step` and `params.why`:

| Step | `why` | Meaning |
| --- | --- | --- |
| `refund` | `too-early` | The early refund is not open yet, or its 180 s margin has closed; a late refund opens only at `t1`. |
| `refund` | `ready-marked` | The maker marked the order ready, so the early refund is gone and the claim window owns it. |
| `refund` | `confirmations` | The payment was seen but is still confirming; a refund would cut a swap that is going fine. |
| `claim` | `not-ready` | Before `readyBy` an unmarked sale has no claim. |
| `claim` | `window-closed` | The claim's 60 s margin or `t1` has closed. |
| `claim` | `arrival-unknown`, `confirmations`, `claim-not-proven` | The unmarked claim lacks the exact completed proof. |
| `mark-ready` | `arrival-unread` | No arrival, an unfinished read or a confirming payment: never a ready mark. |
| `mark-ready` | `arrival-short`, `arrival-locked` | The arrival is known and is not a full payment. |
| `mark-ready` | `already-ready`, `ready-window-closed` | The mark is already set, or its 60 s margin before `readyBy` has passed. |
| `mark-ready` | `late-refund` | The order reached the late-refund boundary; no ready mark is left to sign. |

A stale escrow is `escrow-stale` on every step; a closed or unfunded order keeps `closed`/`not-funded`, and a clock
that cannot be read is `clock-unreadable`.

A claim reveals the claimer's half. `actions.claim` and `swaps.sellClaim` send a claim only from the claimer's own
wallet. A seller with no wallet uses `swaps.claimViaRelay`; it returns `claimed` only when the escrow itself reads
claimed, refuses a foreign relay origin and reports an exhausted sender list as `claim-yourself` with the time left
before `t1`.

## 7. Recovery

The recovery key is one BIP39 key, saved once. The v2 binding includes the chain, factory, role and public order
salt, so a different factory produces a different half. The host must never log, send or persist the mnemonic in
analytics, crash reports or a backend.

`recovery.open` parses the file with a passphrase. `recovery.restoreHeight` reports the height and where it came
from; a missing height is a named state, not zero. The host may use the public log search from the recovery
subpath, but only public order data leaves the client. `recoverySearchStart` is the shared day-grid line for a
key made at `madeBlock`; pass the same block to `findSwaps` so every client starts from the same range. When the node
is behind that line, or the key has no creation block, `recoveryStartBlock` falls back to the block at the UTC month
start less one day, then to the deployment; pass `startAt`, `head` and `blockAt` to `findSwaps` for the same rule.

`order.history` returns each escrow's `OrderTerms` and settlement state from one address-filtered log request. An
explicit `escrows` list needs `fromBlock`; a key search derives the shared start. The result carries a
`{ number, hash }` checkpoint. Pass the previous `escrows` as `previous` to merge above it; resume only when that block
still has the same hash, otherwise the read drops `previous`, replays from `fromBlock` and reports `replayed: true`. `order.lookup` starts from an escrow address and returns its
creation block and terms. `order.read` answers at one block; `order.funding` answers `pending`, `landed` or
`expired` at a named finality.

## 7a. The arrival shadow

Production arrival still uses `swaps.verifyArrival`: first operator walks from the order's start height, and every
witness is asked for the located block so the observations can be compared. When no block holds a matching transfer
but a node's pool does, the verdict is `state: "pool"` with the txid, amount, `confirmations: 0` and `height: null`.
It is information for the screen, not an arrival: `seen` stays false and the two-operator/confirmation rules do not
change. Recovery uses `swaps.verifyRecovery`, which has no quoted amount: it returns every transfer from the order's
start height with its verified outputs, confirmations, unlock state and agreeing operators. Short, overpaid and
split payments are data there, not refusals. Pass `toHeight` (the first block past the order's `t1`) to stop a
closed window at that block; without it the read goes to the head. A checkpoint carries the window end and the
key-image set, so changing either replays from the start. The primary read asks its trusted node for the spent
status of the key images; a witness never receives them. The answer carries `receivedAtomic`, `spentAtomic`,
`unspentAtomic` and `withdrawalState` (`empty`, `pending`, `unspent`, `partly-withdrawn`, `withdrawn`, `unknown`). A spend's
`txid`, `height` and `blockHash` are present only when the spend was found in a block body; a spend supplied by the
trusted spent-status answer, including a resumed spend pass, has them `null`, so a caller must not rely on that
provenance after a resume. The totals
cover the transfers the read returned, including a pool transfer; `availableAtomic` still counts only confirmed,
unspent outputs. An unverified amount, or an output with no entry in the supplied key-image set, makes every total
unknown. `verifyArrival` now uses the one read with the exact rule; the old exact walk remains available as `verifyArrivalLegacy` only for regression checks. The one-read arrival path requires `fromHeight` (`0` is an explicit genesis start) and accepts the same
checkpoint, progress and cancellation signal as `readRecovery`; the checkpoint belongs to the primary read, and
witnesses are read again from their grid windows. `verifyRecovery` names the network and the operator
quorum; `at-least` may settle on that quorum when another node failed, while `exact` still needs the whole read and a
one-node match is `unknown`. `recoveryEndHeight` turns the order's `t1` into the first block past it, for `toHeight`;
an open window returns `toHeight: null` with `beyondTip: true`, so the caller reads to the head instead of treating the
next block as the window's end.

In a browser, `swaps.readRecovery` runs its block walk in a worker when the request is data-only: the worker
covers the node requests and JSON parsing, while progress and checkpoint callbacks stay on the page. Without a
caller-supplied `fetch` the worker uses its own native fetch; with one, the page forwards the response body as a
stream, so `timeoutMs` is the same idle bound on both paths and a slow but moving download is not a timeout. The
callbacks are awaited on both paths: a thrown or rejected `onProgress`/`checkpoint.save` fails the read with
`bad-input`.
The built bundle carries the sibling `sdk-recovery-worker.js`; a strict CSP needs `worker-src 'self'`. Vite and Astro
bundle the inline `new Worker(new URL("./sdk-recovery-worker.js", import.meta.url))` shape; keep that literal, because
hoisting the URL into a variable makes them copy the unbundled source as an asset. The worker source check enforces the
shape. A Vite build of the packed source emits the self-contained worker (`sdk-recovery-worker-*.js`, 83.48 kB in the
checked build). esbuild, Bun, webpack and Rollup do not copy `new URL` assets: serve
`@ninsei-labs/sdk/sdk-recovery-worker.js` from your own asset directory and pass its URL as `workerUrl`. Give that URL a
content hash (or another value that changes with the file); do not use a fixed cache query. A caller-supplied `fetch`
runs on the page and the worker asks for its responses over the bridge; a caller's abort signal is forwarded to the
worker, so the page transport and its cancellation still apply.
A recovery screen can pay the worker's start cost while it is idle:
`await swaps.prepareRecoveryWorker({ workerUrl })`. It resolves `true` when a worker is ready and `false` when the
platform has none; the next `readRecovery` consumes the prepared worker and a failed preparation changes nothing.
Before slice-only verification is enabled, `swaps.verifyArrivalShadow` runs that exact check and a
`witness-v1` slice check side by side:

```js
const shadow = await sdk.swaps.verifyArrivalShadow({
  ...arrivalRequest,
  witnessNodes: [{ url: "https://witness.example", operator: "partner", protocol: "witness-v1",
    operatorKey: "<64 hex Ed25519 public key>" }],
});
```

`operatorKey` is the pin. When it is present, every slice must carry a version-2 checkpoint signed by exactly that key;
the SDK recomputes the Merkle root of `(height, block hash, num_txes, txids)`, checks the signed network, slice,
range, completion and tip, and refuses an unsigned slice, a version-1 checkpoint, a different key, a changed root
or a forged signature by name. Two pinned operators must also agree on the root of a shared fixed slice before
`shadow.witness.quorum.ok` is true. The key is published in `/info`; do not trust the key carried in the answer as a
substitute for the pin.

A mixed pair (one pinned operator and one unpinned operator) is **not** a signed quorum, even when their observations
agree: the unpinned slice has no verified root and cannot supply the second root opinion. Pin both operators before
expecting the signed quorum to be `ok`. With no pins at all the legacy observation quorum is unchanged.

`verifyRecovery` applies the same rule in the production path: when any witness carries an `operatorKey`, two distinct
pinned operators must agree on the root of a shared fixed slice before `state` is `ready`, absence is returned, or the
window totals and balance become known. One pinned operator, a mixed pair, a duplicate operator or different roots is
`one-node`; the checkpoint evidence is reported as `recovery.checkpoints`.

The slice request is `{ version: 1, network, grid: 20, slice }`. It contains no start height, payout block, txid or
order id; a URL without `protocol: "witness-v1"` is refused rather than guessed. A slice below the tip has 20 blocks;
the slice that contains the tip ends at the top and sets `complete: false` with `tip: {height, hash}`. A tip above the
top the client read is accepted because a block can arrive during the walk; a tip below it is refused. Every walk
reports the highest block it actually served, and the common target is the highest of the exact tops, the witness
tops and those served tips. A walk counts as complete only when it reached that target: a witness that stopped at 115
cannot complete against a 116 tip served by another witness. Only synchronized exact nodes raise the target; a stale
or down node's height is ignored. The same witness must answer `get_info` and the slice's `get_transactions` reads;
the node-side contract describes those routes.
`shadow.exact` still decides; `shadow.agrees` and `shadow.problems` exist for staging and logs. A shadow mismatch must
never be turned into a refund or a ready mark. `shadow.witness.observations` carries one opinion per operator and
`shadow.witness.disagreements` names same-operator and cross-operator contradictions. `shadow.witness.quorum` names
the required two distinct operators, the completed ones, the independent ones and whether the quorum is met; two
instances of one operator count once. On mainnet the Ninsei walker is not one of the two votes, so only `independent`
counts. On absence, `agrees` requires the full slice walk and the same quorum: one completed witness is
`witness:no-quorum`, not agreement. A transaction seen by the exact path also requires every witness record to be
complete; a partial witness makes `agrees` false with `witness:not-completed`. The shadow still changes no swap state.

`swaps.readRecoveryWitness` accepts the same `protocol: "witness-v1"` marker. It reads one fixed 20-block slice per
window and fetches the whole slice's transactions in one batch; a slice block must carry `prev_hash` and `num_txes`, or
the slice recovery path refuses it. The witness still never receives a key image or an exact start height. A public
witness that does not expose the recovery compatibility pool route is only usable for a closed window; a private
witness can enable `RFQ_WITNESS_ALLOW_GET_BLOCK` for the pool read. A URL without the protocol marker keeps using the
plain-daemon `get_block` path.

## 8. Retry and idempotency

| Operation | Retry rule |
| --- | --- |
| Quote | A transient timeout, transport failure or relay 502/503/504 without a named refusal is retried once after a short pause with the same bytes (same salt, proof, envelope and order), so the node returns the quote already issued for that order context. The retry counts against the relay's ordinary limits; a persistent `no_quote` still ends the call. A signed refusal is not retried. A relay rate limit (`HTTP 429`, `code: "rate_limited"`) is a named `quote-refused` with `params.step === "relay"`, `params.code === "rate_limited"` and `params.status === 429`; it is not retried. Do not treat a timeout as a successful quote. |
| `swaps.start` | Reuse the same quote and recovery salt. The SDK resumes an existing record when the terms match; a changed offer is refused. |
| `swaps.startSell` | The same offer resumes the same record; a changed commitment is `quote-refused`. |
| `swaps.claimViaRelay` | A `claim-unknown` answer means the claim MAY have been sent. The SDK reads the escrow for the rest of that sender's slot and then moves to the next sender; do not resend the half on a guess. |
| `actions.markReady` / `claim` / `refund` | Do not send a second transaction while the first outcome is unknown. Keep the transaction hash and re-read the receipt; a repeated call is not a substitute for an unknown receipt. |
| `sweep.relay` | `sweep-relay-unknown` means the signed set MAY have left. The session token and signed set stay open; do not relay it again. Check the txids or the chain before signing a new withdrawal. |
| `sweep.reconcile` | The token is gone and the signed bytes remain. Ask the selected trusted node for the signed hash (`/get_transactions`) and the spent status of the verified inputs (`/is_key_image_spent`); no block range is read. The absent branch sends the linkable key images, so the node must be one the caller trusts. `present` or `inputs-spent` never resend; `unknown` keeps the bytes and signs nothing; only `absent` with `resend: true` permits the same bytes, with the same hash, to be sent once. |
| `sweep.sign` | Requires a completed `sweep.restore` on the same wallet adapter and the verified unspent `keyImages`; `sweep.relay` requires a fresh list. `sweep-scan-incomplete`, `sweep-split`, `sweep-inputs-changed` and `sweep-inputs-unknown` refuse before relay; retry only after a complete scan or a matching input set. |
| `swaps.watch` | The wait may be repeated; it reads the same Monero address and does not create an order. |
| `recovery.open` | Pure local parsing; safe to repeat. |

An HTTP timeout means the request outcome is unknown. It does not mean the service did nothing. Preserve the same
bytes on an idempotent retry where the SDK provides one, and never turn a timeout into an empty success.

`sweep.restore` accepts `onProgress({ from, to, at, ratio })`: `from` is the scan height, `to` the node's top, `at`
the height reached and `ratio` the share done. It is called at the start, when the whole percent moves and once at the
top. The callback is presentation only: a throwing listener does not change the balances, `scanComplete` or
`scanIncompleteReason`, and a caller that omits it gets the same restore result.

## 9. Timeouts, cancellation and unknown outcomes

- A local timeout or `AbortSignal` stops waiting; it does not cancel an on-chain transaction that was already sent. The
  timeout is idle-byte based: a response body that keeps streaming is not cut by a total request clock.
- A caller cancel is reported as `cancelled`; a stream that stops for the idle window is `timeout`.
- A missing receipt is `not yet`, not `failed`. Keep the hash and ask again later.
- A revert is a terminal refusal for that transaction; it does not prove that no earlier transaction was mined.
- On restart, reconstruct state from the SDK records and the chain, not from a screen-local variable.

## 10. Errors and codes

Every refusal carries a stable code and parameters; the host maps codes to its own copy. Never display a raw
exception or a code as a user-facing sentence. Important groups include quote refusals, `wrong-chain`,
`wrong-account`, `storage-unavailable`, `claim-unknown`, `xmr-timeout`, `xmr-locked`, `xmr-address-mismatch`,
`quote-too-short`, `quote-recipient-unreceivable`, `contract-reverted`, `wallet-rejected` and `not-implemented`.

See `src/codes.mjs` and `index.d.ts` for the current unions. Code values are part of the integration contract; a
new code is a compatibility event and should be called out in the release notes.

For `uniswap-relay-bad-response` with `where: "logs"`, `detail` is diagnostic and may name only one of several
failed checks. In a batch that contains both a removed log and a foreign-address log, `detail` can be `removed`
even though another log also failed the address check. Branch on `code` and `where`; do not use `detail` as the
sole reason for a user-facing message or a retry decision.

## 11. Support matrix

- ESM only.
- Node.js 24.24.0 or newer for the package build and Node consumers.
- Browser use requires a bundler that understands the package `exports` map and the `assetsBase` path.
- EVM wallets must expose EIP-1193 `request`, `eth_accounts`, `eth_chainId`, `eth_sendTransaction` and
  `eth_getTransactionReceipt`. WalletConnect is supported through the same adapter shape.
- Monero signing is supplied by the host's monero-ts wallet factory; the SDK does not bundle WASM in the core.

## 12. Security rules for integrators

- Do not log mnemonics, private keys, recovery-file plaintext or raw signing payloads.
- Do not send recovery words to a service, analytics provider or error tracker.
- Do not substitute the wallet provider between the guard and the send; the adapter's boundary checks are there
  for a reason.
- Do not retry a claim or refund after an unknown outcome with a new transaction without first checking the
  existing hash and state.
- Use a local chain or testnet for integration tests; never test against other people's funds.
- Report vulnerabilities through the private process in `SECURITY.md`.

## 13. Migration notes

The public surface is pre-1.0 and may still change, but changes to recovery derivation, quote policy, error codes
and action semantics are compatibility events. Read the release notes for the affected version and update the host
before moving a live deployment. In particular, do not assume that a v1 recovery file and a v2 salt binding are
interchangeable.
