## 0.70.0 — 2026-12-31

- Deployment manifests are accepted only with a detached OpenPGP signature by the pinned Ninsei Labs release signing subkey. The generator and checks verify the public key fingerprints and the signed manifest bytes.
- Deployment pins for Arbitrum Sepolia move to `contracts-testnet-2026.12.31`. The registry is unchanged; the factory, cashier and implementation are the new deployment.

## 0.69.4 — 2026-12-29

- pnpm moves to 12.31.0 through `packageManager`; every CI workflow reads that field, so all jobs use the same version.
- An EVM wallet send now names `maxFeePerGas = 2 x base fee + tip` and `maxPriorityFeePerGas = tip` from a bounded fee read shared by the wallet adapter and the session send path. A small base-fee rise no longer rejects the transaction, a missing tip is sent explicitly as 0, and a failed or hanging base read leaves both fee fields out without holding the request up.
- A busy Monero node no longer hides a payment it shows from the arrival check. The arrival verdict and each checked row carry `busy`; a busy answer never proves absence or a short payment, while the public recovery and spent checks keep their existing unknown answers.
- A browser recovery read shares the page's verified blocks, remembered scans and over-budget pool memory with its worker, then merges the updated memory back on result or error. Repeated worker reads, page/worker reads in either order, and the over-budget pool minute reuse memory; a timed-out or aborted read leaves the next same-node answer equal to a fresh page. Overlapping reads on one node take turns, and identical concurrent requests share one worker.

## 0.69.3 — 2026-12-27

- A repeated arrival check computes only what is new. A verified block keeps its decoded search result for each watched address on the page, and a waiting pool transaction keeps its result per body. Fresh, cached and resumed answers stay equal; reorgs, eviction and replacements drop the cached search results with the raw blobs. Cached and failed reads refresh confirmations and time locks at the current tip, and scan records count in the cache byte limits.

## 0.69.2 — 2026-12-26

- `sweep.restore` progress no longer counts the library's block-hash list or pool reads as swap progress. Heights below the scan range keep `at` at the scan start and `ratio` at zero; heights inside the range follow the scanned blocks up to the top. The final result and balances are unchanged.

## 0.69.1 — 2026-12-26

- An arrival read that sees the chain move between two block batches drops the node's page cache before its replay. The replay then starts from the new branch, and later checks on that page reuse only the new branch.
- A checkpointed witness read no longer reuses page blocks from an earlier read. Its request sequence matches a cold read, and the resumed window is read from the node; checks without a checkpoint keep the page block cache.
- The settlement log reader counts every `eth_getLogs` HTTP request, including busy retries, against the default request budget and widens that budget when it adopts a smaller provider limit. A range limit named in a provider's error message or `error.data` (PublicNode `exceed maximum block range: N`, Tenderly `maximum N blocks`) is obeyed from the next span on, so a long read completes with the default options while one configured node answers.

## 0.69.0 — 2026-12-26

- An arrival check keeps the pool advisory: the pool read shares one 8 MiB budget across all operators, including the pool hash lists and transaction bodies. A pool that does not fit is named `poolIncomplete: "budget"` in the answer, separate from a failed pool read, and never gives `absent: true`; the page remembers the over-budget result for a minute so a repeat check spends no pool budget. Verified blocks stay in page memory as raw blobs per operator: a header request proves the cached prefix after a reorganisation of any depth, and a check with 170 blocks of 52 transactions downloads only new blocks on the next pass. Scan loops yield in the browser so the page keeps answering during a check.
- Monero reads refuse an untrusted node answer and an answer without status OK, and name the node. Block and header answers must match the requested height and must not be orphaned. A transaction body must match the requested hash, carry at least one output and carry one RingCT `outPk` per output. A hash named in `missed_tx` while its body returns is refused. The rules cover arrival, recovery, range scans and withdrawal reads.
- The binary block parser treats the response byte cap and the total extra budget as batch limits. The SDK retries those heights in smaller contiguous parts. A malformed block is still refused.
- The chunked maker proof check keeps the page responsive during a sale and a withdrawal. `createNinsei` accepts `chunkOptions` and forwards it to `quotes`, `swaps` and `sweep`.
- A purchase whose refund address rejects ETH is refused before the firm request with `quote-recipient-unreceivable`.
- `order.decline` accepts the node status codes `compliance`, `no_liquidity` and `no_gas` and returns the code unchanged when no `Declined` event exists.
- The public-node live check now fails when a default node cannot serve the SDK. It accepts a pool answer without `tx_hashes` as empty and treats untrusted answers as incompatible.
- Direct dependencies move `@noble/curves` to 2.5.2 and the pnpm lock refreshes in-range transitive packages. The test toolchains move to Rust 1.101.0; Go modules and the CI action pins are current, and the browser bundle and third-party notices are rebuilt.
- Near `readyBy` a purchase whose XMR payment is still confirming or in the pool leaves the early refund open in the last 13 minutes before its 180 s margin. `actionDecision` names the payment, its confirmations and every transfer still waiting; a transfer agreed by one operator does not enter the payment summary. Outside those minutes, and in the last 180 s, it waits for confirmations as before, and `refundIfXmrMissing` still refunds only when no payment is visible.
- `swaps.get` and `swaps.list` show a sale with its own two amounts in whole coins: `pay` is the XMR the seller sends (`pay.amount` and exact `pay.atoms`), and `get` is the ETH the seller receives after the fee and the claim tip (`get.eth` and exact `get.atoms`); for a purchase they keep the existing values and gain exact `atoms` text. Old sale records with the signed quote show the corrected figures, and records without enough data show none instead of the old wei value.
- The default mainnet Monero nodes are Cake Wallet, cryptostorm and Triplebit, all named operators. A later change adds an operator only when it identifies itself and its node passes `check:public-nodes --live`; the default stagenet list is unchanged.
- A funding send whose wallet answer is lost or fails without a code, including an expired WalletConnect request or `ERR_NETWORK`/`ERR_BAD_RESPONSE`, keeps the pending deposit for `reconcileFunding` instead of clearing it; code 4001 and WalletConnect 5000 remain the person's refusal.
- The unused `engine/sdk/bridge.js` page shim is removed. Hosts own the cache-busting URL or headers for the committed `assets/vendors/sdk/sdk-browser.js` bundle; no exported package entry changes.

## 0.68.1 — 2026-12-21

- The binary block parser refuses FCMP++ and Carrot transaction variants at the batch boundary (`bad-rct-type` / `bad-output-type`) instead of reading them as legacy outputs; a batch containing them stays an incomplete read.
- Funding receipts now wait for a confirmed receipt and ignore `OrderCreated` logs removed by a reorganization; a receipt read is pinned to the current block, and resume/reconcile paths re-read it after reorgs.
- A reverted funding deposit is named `out-of-gas` only when its gas numbers show it; a contract refusal keeps its name, and a failed estimate with a revert reason is a contract refusal while an undecidable answer names neither.
- A purchase whose escrow already holds the deposit resumes as `xmr-incoming` even after a later retry was refused or reverted and cleared the pending mark; an unreadable escrow keeps `start` pending and `reconcileFunding` unknown instead of reporting `not-funded` or asking the wallet for another deposit.
- Direct dependencies are exact pins updated to `@noble/curves` 2.5.1, `@noble/hashes` 2.5.1 and TypeScript 7.1.2, with a targeted pnpm override for `@scure/bip39@2.5.0` to use `@noble/hashes` 2.5.1; pnpm moves to 12.30.1. Test Rust crates are pinned to exact versions with the lock refreshed, Go modules are current, GitHub Actions and toolchain pins are current, and the browser bundle and third-party notices are rebuilt.
- README, integration, parser, worker, coverage and oracle documentation and the source comments now describe the current implementation; historical comments were shortened or rewritten without changing behavior.

## 0.68.0 — 2026-12-20

- **Breaking:** the witness-v1 slice client is removed. `swaps.verifyArrivalShadow`, the node `protocol` and `operatorKey` fields, the shadow types, the signed checkpoint parser and the slice recovery path are gone; a node entry carrying `protocol` or `operatorKey` is refused as `bad-input`. Arrival and recovery continue over ordinary Monero nodes read in whole 20-block grid windows.
- Buyer deposits are now sized by the signing wallet at each request instead of a fixed 700,000 gas limit, so the allowance covers execution and the variable Arbitrum L1 posting cost. A wallet gas refusal clears the pending purchase for a retry, a mined reverted deposit reports the gas reason and can be retried, and the buyer's Max reserve now covers a 1,200,000-gas deposit (`GAS_CREATE_ORDER_AND_FUND`).
- The binary `/get_blocks_by_height.bin` batch request now sends `Content-Type: text/plain`, so a browser does not need a CORS preflight; daemons parse the body by route.
- The recovery key file header now names the main site, `https://ninsei.finance`, as the restore address.
- The default mainnet and stagenet Monero nodes were re-verified and refreshed. Browser nodes must answer `get_info`, `/get_blocks_by_height.bin`, `/get_transactions`, `/get_transaction_pool_hashes` and CORS; `pnpm run check:public-nodes -- --live` checks the defaults.

## 0.67.2 — 2026-12-16

- A firm quote refused by the relay with HTTP 429 `code: "rate_limited"` is now `quote-refused` with `{step:"relay", code:"rate_limited", status:429}` instead of a generic `server-unavailable`; the relay-level refusal keeps its name for callers and is not retried. The 503 `no_quote` retry behaviour is unchanged.

## 0.67.1 — 2026-12-15

- A transient timeout, transport failure or relay HTTP 502/503/504 without a named refusal is retried once after a short pause (skipped when less than a second is left before `readyBy`) with the exact same firm request bytes (same salt, proof, view envelope and payload), so a node that already signed or funded the order returns the quote issued for that order context instead of leaving the escrow unreachable until its refund window. Named refusals are not retried, and the retry counts against the relay's ordinary limits.

## 0.67.0 — 2026-12-14

- Monero recovery and arrival reads now use the binary 20-block batch endpoint `/get_blocks_by_height.bin` by default, with a pure-JavaScript parser and an explicit `blockRead: "single"` legacy option. Partial, malformed or parent-link-broken batches stay incomplete reads with no legacy fallback; witness reads request whole grid windows; the miner transaction is checked and scanned with every decoded block bound to the block hash and to its requested height (the miner transaction's genesis height must match, so a linked range shifted to another height is a failed read).

- A caller-supplied `fetch` for arrival or recovery reads must return the raw body as bytes through `arrayBuffer()` or a readable `body` stream: the default block read requests binary blocks. `FetchLike`/`HttpResponse` and the parser documentation state this; a JSON/text-only transport fails with `bad-answer` unless the caller explicitly keeps `blockRead: "single"`.

- The recovery worker's caller-supplied fetch bridge now forwards binary request bodies (`ArrayBuffer` and typed arrays), so batch reads through a page transport keep their bytes.

- A deterministic browser acceptance suite runs on every PR in desktop and phone profiles over Chrome CDP with recorded fixtures. It covers bundle exports and worker readiness, size budgets, no `monero-ts` or WASM resources, batch/single parity, witness windows, two-operator recovery, withdrawal fallback, worker progress/checkpoint callbacks and partial-batch failure; both browser and batch guards have breaking-run proofs.

- A browser recovery read can run its block walk in a module worker. The worker owns the node requests and the transaction scan while progress and checkpoint callbacks stay on the page; a request with a caller-supplied fetch runs in the worker through the page-fetch bridge, and the caller's abort signal is forwarded to the worker. The browser bundle and the sibling worker artifact are shipped with manifest hashes; the recorded 151-block browser run keeps no page task over 200 ms.

- A worker read with a caller-supplied fetch now ends on its idle timeout or the caller's abort even after the response headers arrived: cancelling the body reader closes the pending stream read, and the page keeps the request controller until the read finishes. The browser suite covers a stalled body, an abort after the first chunk and a slow body that keeps completing.

- A decoded `OrderCreated` log is bound to the factory address that emitted it: an answer from another factory is refused, and `factoryEscrow` validates the factory, salt and reader and names unreadable and malformed answers. `findSwaps` uses that reader for every distinct factory and salt.

- The arrival answer now marks `keep: true` on an early pool or confirming sighting whose agreed payment is verified and unlocked; `outputs` carries the whole payment across pool and chain, and `swaps.readWithdrawalCheck` accepts that kept sighting without a block walk. A node that names a kept transaction in `missed_tx` falls back to the block read instead of `unknown`; arrived and over answers keep their existing path.

- `sweep.restore` accepts `onProgress` and reports the scan start, the node top, the height reached and the share done at the start, on each whole percent and once at the top. The callback is presentation only: a throwing listener does not change the balances, `scanComplete` or `scanIncompleteReason`; a restore without it uses the existing rescan path.

## 0.66.1 — 2026-12-11

- The arrival node list canonicalises each endpoint before the two-operator quorum: a host in another case and an explicit default port are one operator, never two.
- A bid relay answer checks the envelope's locker view point against the signed quote before the escrow or joint address is predicted; a mismatch is refused as `quote-refused/view-points`.
- `order.verifyCounterparty` exposes the explicit `contextOptions` (`side`, `xmrAmount`) in `index.d.ts`, so a firm bid without a chain role can select the v4 context before verification.
- An open-window recovery read on a node whose chain only grew continues through the blocks mined during the read and completes at the later tip; a replaced block or an unreadable new block leaves it incomplete. A tip that moves during the spent-status answer is followed through at most two status-read retries; a continuously moving tip remains unknown. `verifyArrival` keeps its stricter no-arrived rule for a moving primary.
- Recovery reads now always carry `confirmed`, `agreed`, `operators`, `agreedBy` and `disagreements`; `confirmed` follows the requested target, and a failed read keeps `availableAtomic: null`.
- The witness checkpoint is now version 2. Its Merkle leaf covers `(height, block hash, num_txes, txids)`, so a signed slice binds the transaction list that carries the arrival/absence verdict. A version-1 checkpoint is refused; the witness must serve v2 when an operator key is pinned.
- A fully paid buy whose transfer is still confirming is read before the confirmation-deadline refusal; an unpaid address keeps `xmr-too-late`.
- `swaps.readWithdrawalCheck` treats an unsynchronized selected node as unknown and sends no key images when `spentStatus: false`; without the live status the check stays unknown, including its block fallback. An arrival verdict is bound by its address, network and closed range, and a differing record is not used.
- The pre-withdrawal check keeps every agreed output of the arrival answer that found XMR arrived, including an output accepted after the one that reached the signed amount; a later `over` answer is still cut at the signed amount. The caller keeps the first arrived answer; a later `arrived` answer is outside this check.

## 0.66.0 — 2026-12-10

- The instance `evmCall` option now documents its `block` argument, and `evmBlock` documents that it accepts a tag or a concrete height and returns the block's number, hash and timestamp. The order and action reads pin a height so their fields belong to one chain cut.
- The SDK has a static ESLint gate (`check:lint`) for `src` and `tools`; the library refuses console output, and the findings in the existing code and checks were fixed.
- The recovery log reader chooses its span from the provider limit for the filter shape, asks spans in parallel, retries a busy answer, reports every completed span, and returns the provider failures instead of a silent empty read; the order search and the event read stay within the request budgets in the issue.
- A bid relay answer checks `nodeHalf` against the signed locker half before the predicted escrow or joint address is built; a mismatch is refused as `quote-refused/node-half`.
- A chain order with `side: "claimer"` selects the v4 bid context even when the caller omits an explicit side; the regression pins that implicit path.
- A lagging tip no longer hides an earlier block at or after the target in the same header range; the range returns that closed end instead of `beyondTip`.
- `swaps.verifyArrivalFromRead` applies the configured `xmrConfirmations` default when the request omits a target; an explicit `minConfirmations` still wins.
- A duplicate node URL in the arrival node list is refused instead of being counted as two operators, so one endpoint cannot satisfy the two-operator absence quorum and open a refund.
- A closed-window recovery read re-reads the spent status at the later tip instead of returning `unknown`, because the new block can contain a spend; a tip that keeps moving remains unknown.
- A stored arrival record counts a reused output key once, and a pool arrival is `pending`, not `unspent`.
- The recent Monero height search uses the header range even when a recorded timestamp goes backwards; a start stays at or below and an end at or above the old search, within five round trips.
- The toolchain is now Node.js 24.24.0 and pnpm 12.28.0; `engines`, CI, the Docker build and the support docs name the same Node line. Direct npm dependencies are exact pins: `@noble/curves` and `@noble/hashes` 2.5.0, `@scure/bip39` 2.5.0 and `keccak256` 1.0.6; the only release-age exception is `@scure/bip39@2.5.0`.
- The test toolchains move to Go 1.27.5, Rust 1.100.1 and Foundry 1.10.1; the Monero nightly uses v0.18.5.5.
- A one-time key reused in two transactions is excluded from the arrival, so the scanner cannot report the same output twice; `scanRange` names the reused key in `duplicateOutputKeys`.
- The Monero scanner refuses a transaction extra that the wallet cannot parse: padding before another field, a nonce longer than 255 bytes, or an unknown tag leaves no partial key list.
- An arrival output whose `view_tag` does not match its derivation is excluded, so the SDK does not count XMR the withdrawal wallet cannot see.
- The pre-withdrawal check counts only the agreed outputs of the arrival verdict that found XMR arrived and stops at the signed amount; a checkpoint, a partial read or a one-node verdict falls back to the full read.
- The recent height search asks for a header range with a span of at most 1,000 blocks, because a restricted node refuses a wider request and the old per-header walk took over.
- `scanRange` reads the block's miner transaction as well as `tx_hashes`, and reports duplicate hashes, a transaction under another block, or a miner transaction repeated in `tx_hashes` as `ambiguousHeights` with `incompleteReason: "blocks-ambiguous"`.
- The pre-withdrawal check reads the tip before and after the spent-status call; a moving tip is `unknown`, never `unspent`. `reconcileFunding` refuses to write over a Forget made in another tab.
- `swaps.claimViaRelay` keeps the relay's txid and the failed escrow read in one `claim-unknown` result, and stores the reply as an unknown attempt, so a later read can reconcile the claim instead of sending the half again.
- `swaps.list` and `swaps.get` name the state source: a live record is `source: "record"` and `stale: true`; a simulator record is `source: "simulator"`, so stored progress is not presented as a fresh chain fact.
- `quotes.firmRelay` checks the provider allow-list before the relay request and refuses a Monero network outside the configured list, so a disallowed provider receives no sealed view material.
- The SDK HTTP transport (relay, CoW and Kyber) refuses redirects (`redirect: "error"`), so a substituted endpoint cannot forward a signed claim or quote to another origin.
- `firmRelay` refuses a bid quote whose claimer commitment or ed25519 point is not the half the caller's recovery key produces, so a seller cannot carry an unusable offer into `startSell`.
- A firm answer carries the node signature under both `signature` and `quoteSignature`; `startSell` accepts either and still refuses a changed signature.
- A witness whose pool answer is followed by a new block no longer lets `verifyArrival` report absence; the read is `unknown`, `topMoved` is set, and the refund helper receives no absence. The absence check also pins the mainnet operator quorum: two empty operators still cannot answer absence.
- A further sale payment mined after the primary's old top is read and returned as an unagreed transfer, so the sale stays `unknown` and opens no unmarked claim. An empty new block leaves the sale's claim unchanged.
- `swaps.watch` reads the arrival before refusing a buy for too little time. A paid buy near `readyBy` returns `arrived`; an unpaid address keeps `xmr-too-late`.
- A buy paid in parts waits while a visible part is confirming or in the pool, instead of offering an early refund for the counted part.
- The watch decline check pins a later `Declined` answer after an empty first answer and treats a failed escrow read as no decline.
- A closed recovery window drops a transfer or spend mined after `toHeight` even when a witness sees it. The witness still reads every block of its grid window, so the request shape does not reveal the exact window end.
- `swaps.verifyRecovery`, `swaps.readRecovery` and `swaps.readWithdrawalCheck` apply the configured `xmrConfirmations` when the request omits a target; an explicit `minConfirmations` still wins, so a page cannot offer XMR that the wallet cannot spend yet.
- `recoveryEndHeight` returns `toHeight: null` with `beyondTip: true` while the swap window is open, so a client reads to the head instead of treating the next block as a closed end. A tip whose timestamp lags the target no longer hides the closed end below it.
- `scanRange` splits a block's `/get_transactions` read into batches of at most 100 hashes, so a restricted public node can finish a block of any size; a refused batch still leaves that block in `missingHeights`.
- The pre-withdrawal check acceptance covers each operator's own confirmation rows, no block walk at open and closed windows, two- and three-transaction arrivals, live spent status, every missing-answer shape, key-image scoping and the full-read fallback.
- The arrival check pins each operator's own confirmations for one-block top differences, for both amount rules and both configured orders.
- The reconcile check replays raw answers recorded from real monerod nodes for the present, unknown, spent and pool cases; the fixture README names each node, request and date.
- A resumed escrow history replays the caller range, so a log answer that lagged the saved checkpoint by any distance cannot lose a claim or refund.
- The exported `moneroWallet` reuses the library wallet opened before `sweep.restore`; `sweep.sign` refuses with `sweep-scan-incomplete` / `wallet-reopened` when an adapter replaces the scanned wallet. A factory that returns a new wallet on every call no longer hides an unscanned signer.
- The pre-withdrawal check treats an untrusted spent-status answer as `unknown`, never `withdrawn`, and every failure branch keeps the declared verdict shape (`availableAtomic: null`, an empty `spends` array).
- A pre-withdrawal check (`swaps.readWithdrawalCheck`) answers from the arrival record's exact outputs and the selected node's live transaction and key-image answers, without a block walk. An unusable record falls back to the full recovery read when the caller supplies its range.
- A live spent-status answer wins over a block or a kept record: status 0 beside a block-derived spend makes the withdrawal unknown, status 2 is pending, and a kept trusted spend is dropped when the live answer says unspent.
- A sale payment that both operators cover stays `arrived` when a top moves one or two blocks during the read; the confirmation count is refreshed at the later top. Each operator's row keeps its own confirmation count, and an empty read whose top moved stays `unknown`, never `absent`.
- A plain witness is read over whole grid windows, so three ends inside one window produce the same requests; `findSwaps` keeps its header search on the first named node and does not move it to a third party when that node is down.
- An unmarked sale claim now refuses when `seenAtomic` shows a further visible transfer that would take an exact payment over its signed amount or a `sale-105` payment over its acceptance band.
- A buy `swaps.watch` without an amount rule uses `at-least`, so an overpayment is not a timeout; `swaps.verifyArrival` without an explicit target uses the configured confirmation count instead of one.
- A recovery read treats a `BUSY`, `PAYMENT REQUIRED` or untrusted pool answer as incomplete, and reads the height again after the pool. A block mined while the pool is read makes the answer unknown, never absent.
- A recovery read with key images and the trusted spent status can resume from the view-only checkpoint, so the spend pass does not walk the same window again; a read that derives spends from blocks still replays.
- A recovery read that ends on a reorganisation now returns `why: "reorg"` from `readRecovery` and `readRecoveryWitness`, so a client can tell a moving chain from an unanswered node.
- `verifyArrival` and `verifyRecovery` accept a witness whose top is at most two blocks above or below the primary's. A witness within that distance is read to the lower top, reports its own confirmation count, and counts toward the payment operators; a node three or more blocks away is still `witness-ahead`/`witness-behind`. An empty answer with unequal tops stays unknown, never absent.
- A sale now signs the bid-only `ninsei-order-v4` context: the exact `xmrAmount` the seller entered replaces the ETH `amount` in the proof. The ETH amount remains the seller's floor, a signed quote must name the exact XMR and an ETH amount at or above that floor, and its fee is calculated from the actual ETH. Ask and buy remain on `ninsei-order-v3`; a v3 bid proof is refused.
- **Release note:** a sale funded under the v3 bid context cannot be verified by this SDK after the cutover. The SDK, node and relay must ship the v4 context together, and in-flight v3 sales stay with the older SDK until settled.
- A recovery scan compares each derived output key with the output text first and strict-decodes only an output that pays the watched address; the public spend key is decoded once per watched address, the watched address is bound once per walk, and the fallback derivation is not recomputed. A malformed output key on an unrelated output is therefore ignored rather than reported as a point refusal.
- `tools/bench-recovery-scan.mjs` replays 151 recorded mainnet blocks through `readRecovery` with a fake daemon and reports CPU and wall time; the `recovery-scan` CI job keeps the measurement reproducible.
- `findSwaps` finds the Monero start height with one bounded header range instead of a binary search over the whole chain, and `recoveryEndHeight` does the same for the window's end. A range answer is used when it covers the target; a timestamp inversion is handled conservatively, and the exact single-header search remains the fallback when the window has no usable crossing. A start stays at or below the old answer and an end at or above it.
- A found order's start height and block hash can be kept in the caller's `storage`; a later search reuses them after one header read, while a missing record, another network, a changed hash or a later block time falls back to the search.
- `findSwaps` reads the salt owner for every distinct `(factory, salt)` in the event answer before matching, instead of only for orders that already matched the key. A key with one match and a key with none now send the same `escrowBySalt` request list; matching still decides which orders are returned, and an ambiguous salt stays ambiguous.
- The secret scan runs in the preflight, before the long registry, and the salt-owner test uses a generated key with no matches instead of a hardcoded mnemonic.

## 0.65.1 — 2026-12-05

- The supported version line is `0.65.x`; `package.json` and the baked-in `SDK_VERSION` move to `0.65.1`.
- `readyLateSec` is exported from the public entry point: a client gets the node-signed send lead, and therefore the `deadline-too-close` second, without keeping its own lead constant. The signed `readyWindow` is already returned by `startSell` and stored on the sale record.
- `verifyArrival`'s per-operator `operatorAnswers` reports a derivation refusal as `failed` with its code and named transaction, instead of claiming `saw-nothing` for an operator that could not rule out a payment.

## 0.65.0 — 2026-12-04

- A witness slice served without a verified signed root now keeps the signed quorum closed: the read records the missing slice in `checkpoints.missingSlices` and the other windows alone cannot open `ready`, a known balance or an arrival.
- The supported Node.js floor is now `24.23.0`; `engines`, CI, the Docker build and the support docs name the same line.
- A malformed transaction key in an unrelated transaction no longer erases a complete payment: the read keeps the agreed transfer and its quorum, while the same derivation refusal still leaves a no-payment or absence answer unknown. An unknown read now needs a verified amount comparison before it can be `seen`; a dust transfer there keeps the buyer's refund available.
- The caller's `evmBlock` is now the action block seam too; an action cut requires its `hash` and refuses an incomplete block instead of reading one provider at another provider's height. When only `evmCall` is supplied, action reads stay at `latest` through that reader and never borrow the wallet provider's block.
- **BREAKING:** every relay-domain digest now uses revision 77 of the relay domain: the selected relay's published `relayKey` is the EIP-712 `verifyingContract`. The public-features digest, the forwarded `quote_request`, the maker's `quote` and the firm-terms digest all take that key; a call without one fails instead of falling back to the former two-field domain. `requestFirmQuote` reads `GET /v1/relay` before it checks features or builds the request, so a feature set or quote signed for another relay key is refused before any firm request is sent.
- `verifyArrival` returns `operatorAnswers`: one row per configured operator with `outcome` (`saw`, `saw-differently`, `saw-nothing`, `failed` or `unknown`), that operator's own txid, amount, confirmations, pool and locked state, and a failed operator's code and the txid it named before it stopped answering. The combined verdict and every existing field are unchanged.
- A sale signed under the node's 105% acceptance rule can pass `amountRule: "sale-105"`. The signed amount through `floor(signed * 105 / 100)`, inclusive, is `arrived` with the actual excess in `overageAtomic`; one piconero above the band is `over` and opens no unmarked claim. `actionDecision` accepts an exact or in-band overpayment for that rule, while a sale signed under the old exact rule still refuses any excess. Buys keep the `at-least` rule.
- A recovery search now marks the factory-and-salt group before offering action material: two escrows under one salt are `identified: false` with `identifiedReason: "ambiguous-salt"`, and a single match is identified only when the factory answers `escrowBySalt(salt)` with that escrow. `sweep.fromOrder` keeps an identified sale's claim and withdrawal material when the maker DLEQ proof is absent, but returns `paymentAddress: null`; an invalid proof is `recovery-failed { step: "order-proof" }`, an unidentified unproved sale is `order-identified`, and `startSell` still refuses a directly supplied sale offer without the proof (`quote-refused { why: "maker-proof" }`).
- New public-network buys and sales may name only the factory in the bundled manifest. A quote, a buy start or a sale record for another factory is refused by name (`quote-factory-mismatch`, or `quote-factory-unknown` when the manifest has no current factory) before the relay request, the deposit or the XMR instruction. Records already created at an older factory still resume and settle.
- Direct `claim`, `refund` and `markReady` now let the signing wallet size each transaction at its own request, including Arbitrum's L1 posting cost, instead of sending the fixed 200,000/250,000/120,000 limits. The buyer's mark/refund reserve is 125,000 + 255,000 gas, and an out-of-gas wallet error keeps `why: "out-of-gas"`.
- `startSell` now uses only the node's signed sale lead: a missing window is `sale-lead-unknown` before any `send-xmr`, and an arrival or ready mark does not ask for a second transfer. `claimViaRelay` and `sellWatch` apply the same closing margins and clocks.
- A sale paid in parts now reports every transfer it found, with `countedAtomic` (confirmed, unlocked, agreed) and `seenAtomic` (every transfer, including confirming, pool and one-operator parts). A split payment whose seen amount reaches the signed amount waits for confirmations instead of being refused as short. An output-key point refusal no longer makes a complete range unknown; a derivation-input refusal does unless a second operator covers the payment.

## 0.64.0 — 2026-12-02

- **BREAKING:** the action decision is now the signing rule on every path: `actions.markReady` needs an arrival, an early `actions.refund` needs the decision's window, and `refundIfXmrMissing` signs nothing without an escrow cut. A sale without its node lead is `unknown` rather than a request to send, and the same decision closes a stale block, an exact unmarked claim and the sale's send window. The arrival states and what a client of the old walk must replace are in `docs/arrival-states.md`.
- `actions.refund` and `refundIfXmrMissing` accept `refundLeadSec` and `requiredOperators`: the first moves the early refund window (default 780 s), the second sets the operator quorum the decision uses (default 2, or 3 on mainnet). The caller-visible `contract-reverted.params.why` names changed with the decision: an early refund after the maker's mark is `ready-marked` instead of `too-early`; a ready mark without a complete arrival is `arrival-unread` instead of `refund-window` or `confirmations`; a refund whose read block is at or after `t1` is `late-refund`; and a claim outside its margin is `window-closed` instead of `claim-margin`.
- `createHalves()` exposes `subkeyFromSeed`; it derives a 32-byte key from the seed and a public scope binding, not a curve half.
- A versioned `DeliveryReceipt` EIP-712 schema is exported from `./order`: it binds the network, factory, escrow, order id, Monero txid, atomic amount, block height and caller nonce; the verifier accepts the order key or a scoped session subkey, refuses a changed field, another signer, a malformed or high-s signature, and returns the binding it checked. The SDK keeps no nonce table; the node stores the receipt and owns replay prevention.
- `readRecovery`, `readRecoveryWitness` and the shadow read derive the public spend key from the address when it is omitted; a supplied key is still checked. The arrival path needs only the view key.
- The Monero scan path decodes transaction keys and RingCT commitments through one strict ed25519 rule: a non-canonical y, negative zero, the identity and points outside the prime-order subgroup are named refusals, never money. The DLEQ verifier shares the subgroup check.
- The one recovery root can derive purpose-separated subkeys for order, session and authorization use, each bound to chain, factory, order and role; the derived key stays local and a shareable order link carries only the public order identifier.
- A witness slice is accepted only after its Ed25519 checkpoint verifies against the pinned operator key. The SDK recomputes the Merkle root of `(height, block hash)`, binds network, slice, range, completion and tip in the signed bytes, and refuses an unsigned or key-mismatched slice by name. Two signed operators must also agree on the root of a shared fixed slice before the witness quorum is `ok`.
- The signed root quorum is now part of the production `verifyRecovery`/`verifyArrival` path, not only the shadow: two distinct pinned operators must sign the same root of a shared fixed slice before `state` can be `ready`, absence can be returned, or the window totals and balance become known. One pinned operator, a mixed pinned/unpinned pair, a duplicate operator or different roots is `one-node` and leaves the figures unknown; with no pins the legacy observation quorum is unchanged.

## 0.63.0 — 2026-11-29

- **BREAKING:** an unmarked sale claim after `readyBy` now needs the exact arrival proof on every path: `actions.claim` (and therefore `sellClaim`) asks `actionDecision` before signing, and `claimViaRelay` refuses to post the half without the same verdict. The `arrival` field is accepted by both calls; a marked order and a claim inside the mark window keep working without it.
- `createActions` accepts a `deviceTime` seam, so the same clock is used by the action's `actionDecision` checks and a caller can pin it in tests.
- Mainnet `ready` now needs all three required operators, not any two: a transfer is `agreed` only when the network's operator count saw the same observation, and a failed extra node still does not undo their agreement.
- An unknown recovery read keeps `amountAtomic`, `shortfallAtomic`, `overageAtomic` and `confirmations` null instead of reporting zero or a shortfall from a read that did not finish.
- Cancelling a read ends it as `cancelled`; a caller's progress/checkpoint callback error is rethrown as `bad-input`, not turned into a failed node.
- A `network` claim that disagrees with the address is a named `bad-input` refusal before any node is read.
- Recovery keeps distinct settlement events and found orders when a log answer omits `transactionHash`/`logIndex`: the escrow is the order identity and the event's own fields are the fallback, so a replay still deduplicates.
- A CoW permit or order signed with a high-s signature is refused before recovery; the settlement would reject it even though `ecrecover` accepts its twin.
- A settlement event in a block whose header timestamp is `0` keeps `0` as its time; a zero is a read header, not a missing one.
- The event-time acceptance now covers a refunded buy and a declined sale, and two events in one unreadable block: both keep `null` with `block-time-read`, while a third event in a readable block keeps its exact timestamp.
- `startSell` revalidates the offer at the record boundary: the joint address must be the one assembled from the verified halves and node points, the order terms and salt must match the signed quote, and the quote signature is recovered against `quoteKey`. A mutated or unsigned offer is refused before a record is written.
- CoW orders can carry an EIP-2612 permit pre-hook: `cowProvider.permit` builds the token-domain typed data, signs it through the wallet, turns it into the app-data hook, checks the spender/value/deadline/nonce/domain before signing, and registers the full app data before the order is posted.
- `findSwaps` now asks its batch block-time reader for every `OrderCreated` in the answer, not only the orders a key matched, and `order.history` forwards that reader so found orders carry their block time.
- Settlement events now carry the time of their own block (`blockTime`, or null with `blockTimeReason`); the batch reader receives every block in the log answer, and `order.history` forwards it.
- `swaps.watch` passes its verified verdict into `actions.markReady`, so the ready mark goes through `actionDecision`; the device clock can close the mark window, and a direct `actions.markReady` caller can pass `arrival` to refuse a short verdict.
- `startSell` now asks `actionDecision` for the send window: a marked order returns the claim step, the window closes by the later of the chain and device clocks, and a stale escrow is named instead of passing.
- `actions.refund` now simulates `refund(0)` through the same reader before the wallet: only the contract's `BadHalf` answer passes, and the real half never goes into the `eth_call`.
- `sellWatch` no longer opens an unmarked claim on the clock alone: after `readyBy` it needs an exact arrival proof, otherwise it reports `claim-not-proven` with no claim.
- `refundIfXmrMissing` now asks `actionDecision` when the escrow cut is available: an absent read is refunded only inside the decision window, and an `unknown`+`absent` answer, a stale cut or the 180 s margin never calls the wallet.
- **BREAKING:** `actionDecision` no longer asks for XMR again when a node read already shows a payment, including an unverified amount or an underpaid/locked refusal, requires the exact rule and comparison for an unmarked sale claim, treats `unknown` plus `absent` as unread, keeps a two-operator confirming payment out of the refund offer, uses the caller's `requiredOperators`, refuses closing windows on an escrow older than `maxBlockAgeSec` (600 s by default), and asks for `saleLeadSec` only when XMR may still be sent. An early refund now names the second it closes.
- `recoveryEndHeight` treats `get_info.height` as the block count and reads the reachable tip one block below it, so a real monerod no longer refuses the first header request.
- A pool spend reports `pending`, an unverified output leaves `availableAtomic` unknown instead of being counted as zero, and an `arrived` exact answer reports the amount, txid and confirmations of the transfers it used, never `over`.
- `verifyArrival` with `at-least` settles on the required witnesses when the primary is down; the primary is not promoted and `ready` stays false. With `exact`, any transfer that only one operator sees keeps the answer `unknown`, even when the agreed transfers are exactly the signed amount.
- A resumed read recomputes both `locked` and the nested `unlock` (`locked` and `code`) at the new tip, so a lock that matures between two saved reads is not carried over.
- `verifyRecovery` and `verifyArrival` keep the caller's `spentStatus`: `false` sends no key images, `true` asks only the trusted primary, and a witness never receives them.
- `verifyArrival` marks `absent` only when every configured operator completed the range and the pool, and enough operators form the quorum. A failing third operator or a witness ahead of the primary leaves the answer `unknown`; `refundIfXmrMissing` therefore signs nothing on those reads.
- `order.read` fixes the block height before it asks the escrow, then reads `status`, `ready`, `readyBy` and `t1` at that same height; if a reorg replaces the block, it reads the fields again at the same height, and a block that does not settle is a named `unstable` refusal. A block that answers another height is a named refusal. The deposit's `Ready(address(0))` marker no longer makes `order.history` or `order.lookup` report the locker's ready mark, and a lookup fixes one end height for both its creation and terms reads.
- `order.history` for a key reads terms and settlement events by topic and filters locally, so the request does not name the key's escrows; the same log and block request shape is used for none, one or two orders, and per-order code/block readers are not used. A resume replays a short window below its checkpoint to recover an event that the first answer's logs lagged, and a row whose terms were not read is a named refusal instead of an unfunded order.
- `order.funding` resolves its finality to one block, reads the escrow status and the block timestamp at that height, and re-reads the height if a reorg replaced it. `expired` starts only after `validUntil`; the exact second is still pending. A null, undefined or empty status answer is a named refusal, not an expiry.
- `sweep.reconcile` accepts the answer a real restricted monerod gives for a saved hash it does not know: `missed_tx` naming that hash, with `txs` and `txs_as_json` omitted. A missing or foreign `missed_tx`, an answer naming both a found and a missed hash, an untrusted answer and a partial key-image answer stay `unknown`. The hash is asked again after the spent status, so a transaction that lands between the two answers is `present`, not `inputs-spent`.
- `sweep.restore` removes the spent part of a bounded window from the balances: a spent output is not spendable, a pool spend is pending, and an untrusted, short or incomplete spent answer leaves the scan incomplete instead of reporting a complete balance. When the wallet exposes `rescanSpent`, the same pass tells it about the spends so `sweep.sign` sees the lower remainder; `exportKeyImages(true)` is the set the trusted answer must cover.
- The exported `moneroWallet` withdrawal adapter exposes `driver()`, so the advertised wallet can pass the documented `sweep.restore` before `sweep.sign`.
- A buy records the funding hash as soon as the wallet returns it, before the receipt wait; a confirmed deposit keeps it and clears the pending `not-sent` mark. The pre-send record marks `sendAttempted`; if a reload finds no hash, the SDK reads the predicted escrow and never sends a second deposit automatically. A funded escrow recovers the row and locks it; an empty or unreadable one stays `funding-pending` with `reason: "hash-unrecorded"`. An ambiguous wallet send error is kept as `send-unknown`, not treated as a refusal. `swaps.reconcileFunding` reports the receipt, `OrderCreated`, escrow status and optional `wallet.nonce` evidence without signing; `start({ retryUnknownSend: true })` is the caller's explicit release. A reverted receipt does not unlock an escrow that reads funded, and `not-sent` is used only while no hash is known and no send was attempted.
- **BREAKING:** `claimViaRelay` reports `tipWei` as the tip the chain actually paid, not the signed tip. The escrow status alone and a relay answer are not proof of the claimer, so the method returns `tipWei: null`; the signed value is named separately as `promisedTipWei`.
- **BREAKING:** `salePayoutBeforeClaim` and `salePayoutAfterClaim` treat a claim tip that is left out, null or unreadable as unknown, never zero: the guaranteed minimum and a third party's receipt are null, while the seller's own figure remains `amount - fee`. An explicit `0` still means no tip, and the seller's own receipt is known in every tip case.
- `wallet.balances` is one snapshot: every row comes from the account and chain captured before the native and token reads, and a change during either read is a named `wrong-account` or `wrong-chain` refusal instead of a mixed figure. A provider already on another network refuses before the driver is called; a stable read returns its exact balances, a measured zero included.
- `sweep.fromOrder` returns `viewSecret`, the joint private view key of the address it just built, from the same two view halves and in Monero byte order. It exists while the swap is open, matches `sweep.keys().privateViewKey` after a reveal, and is never sent to a service.
- `actionDecision` is the one pure rule for refund, claim, ready mark and the sale's send window. It takes the escrow read at one block, the arrival verdict and both clocks as data, never calls `Date.now()`, and returns the allowed action, its deadline and a stable reason. The early refund closes by the later of the block and device times; a late refund opens only on a block at or after `t1`; an unfinished read never allows a ready mark. The defaults and the exported `ACTION_DECISION_DEFAULTS` keep the 180 s refund margin, the 60 s claim and mark margins in one place; a sale must pass the node's own send lead.
- `readRecoveryWitness` accepts a `witness-v1` node: it reads fixed 20-block slices instead of asking for exact heights. Slice blocks carry `prev_hash` and `num_txes`; the reader verifies the chain, the transaction count and the whole slice before it uses the transactions. A witness that omits those fields is refused by the slice path, while the older arrival shadow still accepts the older slice shape.
- An HTTP call is bounded by body bytes: the idle timer resets on every streamed chunk, so a long block or transaction batch may run as long as it keeps arriving. A stream that stops is `timeout`; a caller cancel is `cancelled`.
- A configured node that fails `get_info` makes the recovery read incomplete; `exact` cannot settle on a quorum, while `at-least` still can. A one-node match is `unknown` for `exact` and `one-node` for `at-least`.
- `verifyArrivalFromRead` deduplicates an output by its key and amount, so two node answers that name the same output do not inflate an exact sale; distinct split outputs still add up. An empty read is `absent` when the required operator quorum completed, even if another configured node is stale or down.
- `verifyArrival` now uses the one read with the exact rule; `verifyArrivalLegacy` keeps the old exact walk for the regression checks that pin its historical answers.
- The one-read arrival path requires `fromHeight`; an explicit `0` is still the genesis start. It accepts the same `checkpoint`, `onProgress` and `signal` as `readRecovery`. `verifyRecovery` reports `network` and `requiredOperators` (2 on testnet/stagenet, 3 on mainnet); `at-least` may settle with the required complete operators even when another node failed, while `exact` keeps the whole read and a one-node match is `unknown`.
- `verifyArrivalFromRead` names `confirming`, `locked`, `short`, `over`, `one-node` and `unknown`, keeps the txid, height, amount and confirmations on a payment that is not settled yet, and marks `absent` when the required operator quorum completed and found no transfer.
- `recoveryEndHeight` turns an order's `t1` (Unix seconds, not milliseconds) into the first block past it from the trusted primary node; the client passes that height as `toHeight`.
- `verifyRecovery` keeps the first configured node as the primary: a witness is never promoted, never receives the exact-start walk, and every witness is read to the primary's verified top.
- `readRecovery` asks the selected primary node for the spent status of the supplied key images; a witness never receives them. The read reports `receivedAtomic`, `spentAtomic`, `unspentAtomic` and `withdrawalState` (`empty`, `unspent`, `partly-withdrawn`, `withdrawn`, `unknown`). A short or malformed spent answer is `unknown`, never unspent, and an unverified output makes the totals unknown.
- `order.read` returns the escrow state, the ready mark and both deadlines with the number, hash and timestamp of the block they were read at; a block at another height is refused. `order.history` reads terms and settlement events from one address-filtered log request, drops removed logs and returns a resumable `{ number, hash }` checkpoint. `order.lookup` starts from an escrow address and returns its creation block and terms. `order.funding` answers `pending`, `landed` or `expired` at a named finality. `recoverySearchStart` is the shared 360,000-block day-grid line below a key's creation block, used by `findSwaps` through `madeBlock`; removed creation logs no longer come back as orders, and the signed quote expiry is saved on the pending and funded escrow records.
- `readRecovery`, `readRecoveryWitness` and `verifyRecovery` accept `toHeight`, the first block past the order's `t1`. A closed window stops at that block instead of walking to the head, and the primary read does not ask the pool after it; confirmations and lock state are still measured from the chain tip. The checkpoint carries `toHeight` and the key-image set, so a resume with another window or another set replays from `fromHeight`.
- `sweep.restore` treats a withdrawal window with a valid trusted-node spent answer as complete even when a block landed after the wallet's sync; the same window with an unreadable answer stays incomplete with `spent-status-unavailable`.
- `sweep.reconcile` asks the selected trusted node for the signed hash and the spent status of the verified inputs instead of walking blocks to the head. The outcomes and the resend rule are unchanged: only `absent` with every input unspent, from a complete answer, permits the same bytes again. A partial, malformed or substituted answer is `unknown`, and so is an answer whose `status` is not `OK`. A start height is no longer required. `present` keeps the block hash when the trusted node can serve the header.
- `feeWeiFor` and `principalForTotal` require a non-negative whole amount: a missing, empty, fractional or negative amount is refused instead of being read as zero. The same strict rule already applied to the fee rate.
- Quote and relay signature recovery rejects a high-s signature before ecrecover; the router rejects it too, so a signature the contract would refuse cannot pass the SDK check first.
- A sale record is selected by chain and escrow, not by a maker-chosen quote id or nonce. The id is still stored for diagnostics, but it no longer decides which record is resumed.
- Node/undici socket codes (`ECONNRESET`, `ETIMEDOUT`, `UND_ERR_SOCKET`, ...) are transport failures (`wallet-not-connected`), not `caller-refused`.
- `keccak256` is a development dependency: only test tools import it; the package runtime uses `@noble/hashes`.
- The pending funding status split has a mutation check: the `empty answer status` matcher is load-bearing, and a nonempty wrong-length answer is not treated as an empty escrow.
- CI pins Foundry `v1.10.0` by release asset id and SHA-256.
- The package manager moves to pnpm `12.22.0`.
- `quotes.firmRelay` checks a sale recipient before the firm request with a named, value-only `evmCall` (`data: "0x"`, one wei, `from` the maker). A recipient whose receive/fallback refuses the transfer is `quote-recipient-unreceivable`; no half is built and no relay request is sent.
- A nonempty `status()` answer of the wrong length is no longer read as an empty escrow. Empty is `empty answer status()` and means no contract; a malformed nonempty answer is `invalid answer status()` and blocks the signature or leaves a pending funding record pending.
- `salePayoutAfterClaim` accepts a direct claim's transaction `{ to, from }` plus `escrow`; `from` is the actual `msg.sender` only when `to` is the escrow, while a claim routed through another contract stays unknown. An explicit `sender` still wins.
- `sweep.plan` and `sweep.keys` accept a `revealedHalf` already read from `HalfRevealed`; when supplied, the SDK makes no escrow call, and `keys` still verifies `(s_a + s_b)·G` against the order's spend point.
- A relay-level claim answer keeps the relay's own code in `tried[].params.code` and in the durable `claimAttempts` entry; `code` remains `claim-unknown`, so a caller can distinguish `rate_limited` from `no_quote`.
- `feeWeiFor` and `principalForTotal` accept a fee rate only as a whole number from 0 to 200: a missing, empty, fractional or out-of-range rate is refused instead of being read as zero. `firmWindowFor` is exported from the package entry for a price listing that runs before a client or wallet exists.
- A string code thrown by the caller's own `wallet.send` is no longer reported as a transport failure: `actions.claim`, `actions.markReady`, `actions.refund` and `swaps.start` return `caller-refused` with the original code in `params.callerCode`. A numeric `4001` at the funding send is still `wallet-rejected`, not `bad-input`.
- The supported version line is `0.63.x`; `package.json` and the baked-in `SDK_VERSION` move to `0.63.0`.

## 0.62.0 — 2026-11-21

- **BREAKING:** `quotes.firmRequest` places `readyBy` and `t1` inside the signed window for one market, side and Monero network on the chain's clock; `firmRelay` now selects that window by the Monero network too. `@ninsei-labs/sdk/evm` exports `feeWeiFor`, `principalForTotal`, `salePayoutBeforeClaim` (guaranteed minimum and seller-sent figure), `salePayoutAfterClaim` (actual payout judged by `msg.sender`), `GAS_CREATE_ORDER_AND_FUND` and `fundingGasReserveWei` for the Max reserve. Balance reads accept only an ETH JSON-RPC quantity or one 32-byte ABI word; an empty, malformed or boolean answer is `null`, never zero.
- `sweep.reconcile` handles a saved signed withdrawal after the session token is gone. It uses one `readRecovery` walk with the signed hash and verified `keyImages` and returns `present` (hash in a block or pool), `inputs-spent` (hash absent, an input moved), `unknown` (incomplete read) or `absent` with `resend: true` (hash absent, every input unspent). It never signs or relays; only the `absent` answer permits the same bytes, with the same hash, to be sent once. `readRecovery` now reports the requested `txid` as `target` when its walk meets it.
- **BREAKING:** `sweep.sign` requires a completed `sweep.restore` on the same wallet adapter. A behind-node or failed scan is `sweep-scan-incomplete`; a sweep that needs more than one transaction is `sweep-split`. Both `sweep.sign` and `swaps.start` validate the destination with `checkAddress`, refusing a bad checksum or another Monero network before a wallet or a funding send.
- **BREAKING:** `sweep.sign` requires the verified unspent `keyImages` and refuses `sweep-inputs-changed` unless the signed transaction's inputs are exactly that set; an opaque signed transaction is `sweep-inputs-unknown`. `sweep.relay` requires a fresh `keyImages` list and checks it again before sending.
- A public node refusing the optional `rescanSpent` pass no longer fails the full restore: the balances are kept and the result names `spent-status-unavailable`.
- `sweep.keyImages` derives the key images of an arrival's verified funding outputs without a monero-ts wallet. It uses Monero's `ge_fromfe_frombytes_vartime` map and the per-output derivation, refuses an unverified or malformed output as a whole, and returns the same order as the verified outputs. Monero's own `hash_to_point`, `biased_hash_to_ec` and `generate_key_image` vectors are pinned; a local monerod stand compares the buy, refunded-sale and additional-key outputs across monero-ts, the SDK and a separate Rust `monero-ed25519` oracle.
- `verifyArrival` and `verifyRecovery` expose each verified output's `derivation`; `XmrArrivalVerdict` carries the agreed `outputs` so a caller can derive key images from the same evidence.
- `swaps.readRecovery` reads one chosen node from the order's start height to its head with a caller-owned checkpoint, progress events, resume and an idle stall bound. A moved anchor, a bad digest, a short block or a broken parent link is `complete: false`, never an empty range; a missing confirmation count is derived from the block, not read as zero. A throwing progress or checkpoint callback rejects the read as a caller error (`bad-input`) instead of appearing as a node failure. The independent two-operator decision remains separate.
- `swaps.readRecovery` and `readRecoveryWitness` accept `keyImages` from `sweep.keyImages`: inputs are matched locally, a spend is carried in the checkpoint and the available remainder excludes it. A fresh pool read runs on every synced primary, including a pool withdrawal, and a failed pool read is incomplete. The available remainder counts only confirmed, unlocked, verified outputs; it is a primary-sourced figure and is null when a key image has no output key. `verifyRecovery` is now the agreement layer over a primary read plus plain-daemon witness reads: transfers keep the two-operator rule, while available is a primary-sourced figure over confirmed, unlocked outputs and is withheld when a witness sees a spend the primary did not.
- `tools/check-recovery-acceptance.mjs` records the live primary/witness request sequence against a plain monerod: the exact primary start, the witness grid boundary, every height, no slice route, no exact-start parameter and identical cold/resume requests. The recorded browser exchange with a third-party operator remains the manual acceptance step.
- `swaps.verifyArrivalFromRead` applies the owner's amount rule over the one recovery read: `at-least` sums distinct verified outputs across confirmed, unlocked transfers (buy), `exact` sums confirmed, unlocked transfers (sale). Arrival no longer needs the private spend key: the public spend key is taken from the address and a supplied one is checked. Incomplete reads and one-node observations do not arrive; an empty range from two completed operators is `absent: true`, which keeps the refund path open.
- `swaps.readRecoveryWitness` reads a plain monerod by whole zero-aligned grid windows: every height and every transaction hash of a window, no exact start or payout txid, and no early stop at a match. A witness behind the primary top is incomplete; a resumed read re-reads the whole window that contains its checkpoint. The residual leak is the grid bucket containing the start.

## Unreleased — 2026-11-19

- `createNinsei` accepts the deployment a local anvil just created (`settlement.escrow`), and the `testnet` and `fakechain` node maps are present but empty until the caller names nodes.
- `swaps.verifyRecovery` reads every transfer to the order address without a quoted amount, including short, overpaid, split and still-pool payments. `verifyArrival` keeps its amount rule.
- A previous claim attempt owns its sender slot even after a refusal: a later call waits out the remaining slot and starts the sender list from the beginning, so a temporary refusal or restart never removes the seller's no-wallet path.
- `verifyArrival` reports `state: "pool"` with the matching txid while the transfer is still in a node's mempool; it never counts as seen or arrived.
- The funding send uses the same wallet-error classifier as `markReady`, `claim` and `refund`, so a numeric provider refusal is no longer reported as `server-unavailable`.
- The Node.js floor is `24.22.3` across `engines`, CI, the Docker build and the support docs.

## Unreleased — 2026-11-18

- The security inventory covers lock/funding, sweep/recovery, DEX legs and amount/fee modules; the map labels itself as inventory lint and no longer claims executable evidence.
- `quotes.firmRelay`, `swaps.start` and the atomic flow are driven with an injected chunk clock, and a ready record is proven to reuse the known halves without a second proof.
- The deployment-pins check ignores CRLF-only differences, so a Windows checkout is current; a real content change still fails.
- Relay quote verification uses the caller's clock seam instead of `Date.now()`, so an injected clock controls the expiry check.
- `order.escrowNativeWei` accepts only a canonical decimal string, or a safe number. It refuses a significant digit beyond `nativeDecimals`, exponent form, and a number above `Number.MAX_SAFE_INTEGER`; it never truncates the signed amount. The guard is in the full battery and has a breaking-run suite.
- `sweep.relay` keeps the signed set and session token when the wallet throws or returns no transaction id. The answer is `sweep-relay-unknown`; the same token never relays that set twice.
- `readEscrowEvents` keeps only the requested escrows, and both recovery event readers drop `removed` logs.
- A window spent check counts pool status `2` as spent. A short, long or non-integer `spent_status` list is unknown: `spent` is null and the scan is incomplete.

## 0.61.0 — 2026-11-14

- **BREAKING:** the scalar `claimSender` is retired from `SellStartRequest`, `RelayClaimRequest` and `RelayClaimed`. `claimSenders` is the only sender source; an explicit list replaces the relay-published sender and is never prepended. Pre-list records are migrated on their first claim.
- A claim window is read from the escrow one last time before it is reported closed: a claim, refund or defund that landed after the last sender slot wins over the closing state. An unreadable final read still returns the named window state.
- `swaps.watch` refuses `request.escrow` and `verify.address` that redirect the stored record (`bad-input` / `record-mismatch`) before any chain read.
- A first unread escrow is `claim-window` / `unreadable` when nothing has been sent; after an earlier attempt it remains `claim-unknown` with `escrow-unread`.
- Relay-level answers `rate_limited`, `bad_request`, `unsupported_version` and `no_quote` are `claim-unknown` (`relay-<code>`), not a sender refusal; the sender keeps its slot.
- Funding compares `commitHalfLocker`, `edPointLocker` and `edViewPointLocker` with the signed quote before sending, so a locker-half mismatch is refused before the factory.
- `engine/**` is now the SDK's own source; the generated-mirror headers and the `www/js` source-of-truth comments are gone.
- The claim guards have a mutation suite in `tools/check-claim-mutations.mjs`, run in CI after `check:guard-mutations`.
- CI uses Rust 1.100.0 and pnpm 12.21.0; Cargo resolves registry dependencies with a three-day cooldown.
- The supported version line is `0.61.x`; `package.json` and the baked-in `SDK_VERSION` move to 0.61.0.

## 0.60.1 — 2026-11-13

- `claimViaRelay` treats `claimAttempts` as a diagnostic journal, not as a list of senders to skip. A repeated call starts from the first sender again; a previous `sending` or `unknown` entry is waited out for its slot and retried. A legacy future timestamp is capped at one slot, so an old device clock cannot stall recovery. A temporary relay refusal, a process restart or a closed tab no longer removes the seller's no-wallet path.
- The claim window and `secondsLeft` use the escrow chain's block timestamp (`evmBlock` or the wallet's block provider). A device clock skew can no longer post the half after `t1`, and a missing chain clock returns `claim-window` / `unreadable` instead of falling back to `Date.now()`.
- `sellWatch` does not report `ready` after `t1`; a ready mark that arrives too late is named as `claim-window-closed`.
- The witness shadow walks every fixed slice to the common target even after finding a perfect candidate, and `witnessQuorum.ok` requires completed operators with no witness-to-witness disagreement.
- `sweep.restore` keeps the facade's fetch transport through `createNinsei({ fetch })`, while a per-call `fetchImpl` still wins.
- The supported version line remains `0.60.x`; `package.json` and the baked-in `SDK_VERSION` move to `0.60.1`.

## 0.60.0 — 2026-11-13

- `swaps.watch` keeps the joint Monero address apart from the EVM escrow: the result carries the address the client checked, and the automatic ready mark always signs against the escrow. A typed watch no longer returns the escrow as its `address`; the legacy untyped `request.address` is not read. `verify` remains mandatory, so a watch without the client's own check is refused by name instead of falling back to a retired service answer.
- The claim window is read from the escrow before a sender is tried: a funded escrow that is already refunded reports `state: "claim-window"` with `reason: "escrow-refunded"`, not `claim-yourself`.
- `claimViaRelay` writes each sender to the record before its POST. A reload skips a refused or unconfirmed sender, while a `sending` or `unknown` attempt stops with `claim-unknown` and `why: "previous-sender-unknown"` so the half is not sent twice. `timeoutMs` is capped at 120 s, `slotMs` is clamped to 15-30 s, and `pollMs` is at least 250 ms and no longer than the slot.
- `startSell` stores the client's ordered `claimSenders` once, including the relay-published `claimSender` when present; a later `claimViaRelay({ id })` uses the stored list without repeating it.
- `sweep.restore` inherits the instance `fetch` transport, and a per-call `fetchImpl` still wins. A retry whose factory prediction cannot be read is `quote-factory-unchecked` with `why: "predict-failed"`, not a missing escrow.
- The recovery salt is canonicalised before the pending lookup, the arrival shadow raises its target to a witness tip served during the walk, and a failed witness walk is `witness:not-completed` rather than agreement.
- The supported version line is `0.60.x`; the package version and the baked-in `SDK_VERSION` move together.

## 0.59.0 — 2026-11-11

- `FACTORY_HISTORY` is generated from the reviewed deployment manifests and `deployments/history/<vm>/<network>.json`. It lists the current factory as `live` and older factories as `retired`, each with its deployment block and release tag, so a recovery page can find old orders without a second hand-written address table.
- The deployment pin check is part of the full `pnpm run check` battery; it verifies the generated pins, the current `CHAINS`/`KNOWN_FACTORY_CODES` values, and the order and uniqueness of the factory history.
- The EVM deployment history for `arbitrum-sepolia` carries the two factories before `contracts-testnet-2026.11.04`; the current factory comes from the reviewed manifest.

## 0.58.0 — 2026-11-10

- `swaps.verifyArrivalShadow` runs the exact arrival walk and the fixed-slice witness-v1 walk side by side. The witness request carries only `{version, network, grid, slice}` (20 blocks aligned to multiples of 20), never the start height, payout block, txid or order id; a node without `protocol: "witness-v1"` is refused rather than guessed. The exact verdict still decides, so this is the staging path before an independent operator serves the protocol.
- A quote is refused as `quote-too-short` when it arrives with less than the start margin left, instead of showing a confirmation that the lock would reject seconds later.
- Arrival refuses a view key or spend key that does not belong to the watched address, refuses a subaddress by name, skips a malformed transaction extra key instead of losing the whole walk, and treats an unsynchronized witness as unknown, not as absence.
- A pending funding is resumed only for the same quote nonce and salt; a reused nonce with different terms is a new order, and an id-only retry is refused instead of funding a second escrow.
- The release publish job receives the npm dist-tag as an environment value and validates it, so the build output cannot become shell code in the OIDC job.
- The quote defaults are public: `DEFAULT_ORDER_QUOTE_TTL_SEC` (60 s) is the firm quote lifetime a node signs when it has no override, and `LOCK_START_MARGIN_SEC` (30 s) is the margin `swaps.start` requires before opening a wallet. A node imports the lifetime instead of keeping its own copy.
- The node's signed ready window now drives a sale: `quotes.firmRelay` returns `readyWindow`, `startSell` stores it, and `sellWatch`, the late-arrival boundary and `refundIfXmrMissing` use `readyMinSeconds`/`readyMaxSeconds` instead of the retired local 1200 s and 20-minute constants. A record without the window is refused by name.
- `swaps.claimViaRelay` claims a sell through the relay that answered the quote without creating or using a wallet: the signed `claimTip` pays the sender, and the sender is a listed maker OTHER than the deal's maker, chosen by the client and stored by `startSell` (a request may supply it for an older record). A request or record naming the deal's maker is refused before the half leaves the client. Only a validated txid is a success; a lost answer is `claim-unknown`; `sellClaim` remains the own-wallet path.
- The retired direct-node paths are gone: `quotes.watch`, `quotes.snapshot`, `quotes.firm`, `quotes.sale`, `swaps.sync`, `DEFAULT_ROUTES`, `config.route`/`routes`, `apiBase` and `serverAuth`. `quotes.firmRelay` is the only quote path; `swaps.start` ends at the joint address, and `swaps.watch` requires the client-side `verify` inputs. The page bridge lost the matching quote-book, direct-quote and server-sync helpers.
- The engine's `rfqSource` mirror keeps only the executor's order quote and its shape check; the indicative quote book and its `sdkBook`/`sdkBookSnapshot` calls are gone.
- The SDK no longer ships or loads a WalletConnect browser bundle. `evmWallet(provider)` remains the only wallet seam, so a host page can keep using injected wallets or load `@walletconnect/ethereum-provider` itself and pass the resulting EIP-1193 provider. The SDK's browser engine now offers only the injected connector; the WalletConnect build package, manifest entry, CI workflow and checks are gone.
- `recovery.readEscrowEventsByTopic` reads `HalfRevealed`, `Ready` and `Declined` without an address filter, so a recovery page can scan by topic and filter by `escrow` locally. The existing `readEscrowEvents({ escrows, ... })` is unchanged.

## 0.57.2 — 2026-11-06

- Monero mnemonic, key and subaddress derivation now comes from the package's own `engine/monero/mnemonic.js` and `engine/monero/keys.js` over `@noble/curves`; the vendored `monero-js` browser bundle and its licence copy are gone. Address building and checksum checks no longer load a vendor at runtime. The pinned mnemonic, spend/view key, subaddress and address vectors are unchanged.
- Re-release of 0.57.0 after the publish job rejected the local tarball path. `0.57.1` was tagged but not published; there are no API changes from 0.57.0, and the package content and generated deployment pins are unchanged.

## 0.57.0 — 2026-11-06

- Deployment pins are generated from `deployments/<vm>/<network>.json` into `engine/core/deployments.generated.js`; `CHAINS` and `KNOWN_FACTORY_CODES` read them. The SDK exports `DEPLOYMENTS`, `DEPLOYMENT_CHAINS`, `DEPLOYMENT_VMS` and `deploymentFor` (network id, CAIP-2 or EVM chain id, with no fallback to another network).
- The Monero scanner reads tagged `tx_extra` (`0x01`–`0x04`) and per-output additional public keys (`0x04`), so a payment to a subaddress is not missed. DLEQ refuses an identity Edwards subject point and verification runs in yielding chunks.
- `swaps.start` / `startSell` reuse the already-verified side instead of proving it a second time. Sweep sends key images only when the caller explicitly marks the node trusted (`window.trustedNode`), because key images are linkable.
- Relay fixtures carry real DLEQ knowledge proofs, including a broken `pokB` refusal; the fixture generator is committed and byte-checked. Unknown swap amounts are `null`, not zero.
- Accumulated quote, swap, refund, relay, factory and input-boundary fixes from the 0.56.1 line are included.
- **License:** the package is now `(MIT AND LGPL-3.0-only)` because of the go-dleq port; the browser bundle carries the attribution.

## 0.56.1 — 2026-11-03

- The provider settings search now includes the documented `rfq/` layout and has no duplicate candidates; the local file still outranks the production one.

- Every mutations script now runs against a throwaway copy of the tree, so a hard interruption cannot leave a mutated source file in the checkout. The coverage command enforces committed floors for the critical money-path modules and refuses a new never-loaded critical file.

- `arbitrum-sepolia` moves to the `contracts-testnet-2026.11.03-fix` deployment: factory
  `0x6ab0ef3aa67b022d4007550e7556108537debb55` (block `325677796`), cashier
  `0x6c6c6da6392a92b8b9c69b3ec234d524cdcfcb57`, registry
  `0xf06ec2b1de69ff5b528ed917edffbee7be6dccc9` and implementation code hash
  `0x334d6802099fccaef87b9569618ab3c46f6a2f075c2934c0cdbc8d4e4042944b`. The factory code pin moves to
  `0x9246f3b981311c4ed988d77bb2177ef45d78182e47d77a2077d0afe3f3377cb8`.

## 0.56.0 — 2026-11-02

- Hardened test evidence: the V8 coverage merger now combines equal ranges across processes instead of keeping the first zero count, lists never-loaded source files, and has a regression check for both behaviours; the DLEQ oracle can require Rust in CI; the quote-TTL check drives direct and sale with the same edge table and a named post-expiry sentinel; the packed consumer compiles the TypeScript declarations from the installed tarball; and the claim sender seam is exercised end to end.
- Added local SDK lifecycle scenarios for a sell record: a restarted facade resumes the same record, a changed offer is refused, an unreadable store is a named refusal before a record is reported, and a failed escrow gate removes the premature record. The check also records the read trace of a sell start. These are fast in-process checks; the scheduled end-to-end contour runs separately.
- Added a machine-checked security-invariant map and a baseline V8 line-coverage command. The map ties sender/chain binding, quote policy and TTL, DLEQ knowledge proofs, recovery, storage, relay, terminal state, arrival and the adapter surface to executable checks; the coverage command runs the normal battery with `NODE_V8_COVERAGE` and writes `coverage/coverage-summary.json`.
- Rebuilt the committed browser bundle after the adapter and instance-scope changes, and pinned its new SHA-256 in `assets/vendors/MANIFEST.json`. CI now reports a stale bundle with a stat line instead of dumping the minified diff to the job log.
- Every `createNinsei` instance now owns its storage store; the engine's swap-record helpers accept that store, so two clients with different adapters list, read and forget separate records. Action guards read the chain and the latest block through the provider of the wallet adapter they were given, not through the process-wide engine provider. The legacy `bindStorage` remains only for the demo/test setup.
- `./adapters` now carries TypeScript declarations for the five production adapters; the TypeScript consumer imports `evmWallet`, the storage adapters and both Monero wallet roles from the packed subpath. The test-only Node EVM wallet moved to `tools/` and is no longer exported from the production adapter barrel.
- Recovery and CI comments now describe the v2 binding (the factory is part of it) and the current TypeScript consumer; the [export inventory](https://github.com/Ninsei-Labs/sdk/blob/main/docs/api.md#the-contract) lists every published subpath.
- Added a test-only DLEQ oracle pair under `test/dleq-oracle`: a Go fork that generates `ninsei-dleq-vector/2` proofs in SDK mode (right-aligned secp256k1 reduction, 253 bits, `pokA`/`pokB`) and an independently written Rust verifier. CI builds both and cross-checks Go → SDK/Rust, SDK → Go/Rust and the committed JS fixtures; a wrong context, point, low-order point or witness and a corrupted knowledge proof are refused by every verifier. The reference R-REF-1 reduction is not used by the SDK oracle.
- Direct and sale quotes require `validUntil` to be a safe integer strictly after the quote's clock. A zero, fractional, non-numeric or unsafe expiry is refused as `quote-expired`; a direct quote can no longer behave as a non-expiring quote while the relay path requires a future integer.
- **Security:** the EVM wallet adapter re-reads `eth_accounts` at the `send` boundary and refuses an account other than the one captured by the action (`wrong-account`). Funding passes the order's locker; mark-ready, claim and refund pass the wallet account read at the start of the action. A wallet switch between the guard and the transaction can no longer publish a claim half from a foreign account.
- The swap record takes its Monero network from the SDK instance's `xmrNetwork` (or an explicit `moneroNetwork` on the request), not from the demo's stagenet constant. The recovery file copies that value, so a testnet instance no longer asks its nodes for stagenet.
- `openRecoveryKeyFile` returns the file's creation date: the plain file's header day at 00:00 UTC, and the password file's sealed full time. Opening a key no longer replaces its date with the time of opening.
- `runAtomicOrder` accepts an explicit `xmrNetwork`; without one it keeps the chain's Monero profile and then the demo fallback.
- The EVM wallet adapter reads `eth_chainId` again at the `send` boundary, refuses a mismatch with `wrong-chain`, and puts `chainId` into the transaction. Funding and the three order actions pass the expected chain, so a wallet that switches networks after the action guard cannot sign on the wrong chain.
- The release publish job runs in the `npm-publish` environment, so protection rules and required reviewers attach to the job that can publish; the trusted publisher must name the same environment.
- **Breaking:** the v1 index recovery derivation is gone. `findSwaps` no longer accepts `fromIndex`, `maxIndex`, `signal` or `onProgress`, and its result is `{ swaps, complete }`. `swaps.start` no longer accepts `recoveryIndex`; new swaps always use the order's public salt. A search no longer scans a number range and can no longer become `max-index` incomplete when another person's order shares the factory.
- Removed the public `takerHalves`, `reserveRecoveryIndex`, `releaseRecoveryIndex`, `commitRecoveryIndex`, `recoveryIndexTaken`, `recoveryBinding`, `RECOVERY_INDEX_MAX`, `RECOVERY_SCAN_DEFAULT` and `RECOVERY_KEY_DOMAIN` exports. The salt-based `takerHalvesV2`, `recoveryBindingV2` and `newRecoverySalt` remain.
- The scan start height is the OLDEST height among the good Monero witnesses, not the first answer; witnesses more than 100 blocks apart are refused as a disagreement.
- A withdrawal window whose spent status could not be read no longer reports a complete scan; it names `spent-status-unavailable`.
- The live refund state follows the escrow: between `readyBy` and `t1` without the mark it stays closed, and at `t1` it opens to anyone holding the depositor's half.
- Claim, refund and mark-ready read the order before signing: a closed or unfunded order is refused and a second mark is refused; the claim's ready/time rule stays with the contract.
- A start whose receipt is gone reads the predicted escrow's `status()` before it stays `funding-pending`; a funded escrow is resumed as `xmr-incoming`.
- Claim, refund and mark-ready read the latest block timestamp and the escrow deadlines; a claim before `readyBy` without the mark, a refund between `readyBy` and `t1`, and a mark after `readyBy` are refused before signing.
- `firmRelay` compares the signed fee recipient and, without a partner key, the fee rate with `GET /v1/relay`; a mismatch is refused. A timed-out quote request is retried once with the same bytes.
- `pnpm run build:sdk` rebuilds `assets/vendors/sdk/sdk-browser.js` with esbuild from `tools/sdk-browser-entry.mjs`; CI rebuilds it and refuses a diff, so the committed bundle cannot drift from `src/`.
- Browser vendor bundles are pinned by SHA-256 in `assets/vendors/MANIFEST.json`; the `vendor-bundles` check reddens when a file changes without a manifest update.
- `package.json` records `allowScripts` for `esbuild` and `keccak`; a clean npm install no longer warns about unreviewed install scripts.
- **Breaking:** the DLEQ proof carries `pokA` and `pokB`: a Schnorr proof of knowledge per curve. It proves the claimed point is a pure multiple of the generator, so an `X = x*G + rho*H` quote is refused instead of passing the bit proof and locking the order. `verify` requires both fields; `requireKnowledge: false` exists only for historical vectors.
- The firm request carries `pokA` and `pokB` through its proof normalisation. Point prefixes accept `0X` and `0x`, and unknown fields inside `sig` are ignored instead of being parsed as scalars.
- `tools/check-dleq-vectors.mjs` pins four positive vectors and one pure-multiple vector. The pure-multiple proof passes the old statement and is refused by the knowledge proofs; the check mutates a copy to prove that guard reddens.
- Release workflow: the checkout, setup-node and pnpm actions are pinned by commit, and npm is installed at an exact version.

## 0.55.4 — 2026-11-01

- `createNinsei` now defaults the factory and escrow-implementation pins from the settlement network; a caller's
  explicit list still wins. A browser caller with default options no longer funds whatever factory the maker's
  registry names. An unknown network keeps no implementation policy instead of inheriting the default chain's pin.
- `verifyArrival` classifies a browser `TimeoutError` as `timeout` (not `network`) and a body cut by the same
  timeout as `timeout` (not `bad-answer`); every answered witness carries its height, and `xmr-locked`,
  `xmr-underpaid` and the observation disagreement carry the failed nodes.

## 0.55.3 — 2026-10-31

- Relay ask carries both view scalars: 64 bytes of plaintext and an 80-byte ciphertext, the same shape as bid.
  A maker can rebuild the joint view key after a taker refunds an ask.
- The default `arbitrum-sepolia` factory is pinned by code hash (`0x4d51…615c`), measured from the deployed
  `contracts-testnet-2026.10.26` build. A quote through an unknown factory is refused before signing.
- `verifyArrival` reports why each Monero node failed (`timeout`, `network`, `http` with status, `bad-answer`)
  and keeps a completed walk pending when another node was unreachable.
- `swaps.startSell` reads the funded escrow before it returns `send-xmr`: code at the predicted address, an open
  `funded` status, the slots matching the verified halves, and the deadlines by chain time. A missing or late
  escrow is refused instead of handing out the XMR address.
- The registry read happens before view material is sealed to the features' HPKE key, and the quote's factory is
  checked against the network's pinned build. A relay cannot substitute its own keys or factory.
- `order.fund` builds the commitment from the verified proof, not from a counterparty-provided `half` field.
- The wallet's chain is read before funding, claim and refund. **Breaking:** `actions.refund` now requires
  `expect.chainId` and refuses with `bad-input {field: "chainId"}` without it.

## 0.55.2 — 2026-10-30

- `quotes.firmRelay` now carries the signed `orderQuote.xmrAmount` on the order terms it returns, and
  `swaps.start` refuses a start without that exact integer (`expectedAtomic: signed-amount-missing`).
  A relay buy no longer records a swap with no arrival amount or falls back to a rounded display size.

## 0.55.1 — 2026-10-30

- Restore the relay wire revision 13 public features type: it has no `capabilities` field. 0.55.0 added the
  old revision 12 list back, so `verifyNodeFeatures` refused every features string the deployed relay serves.
  The fixture is the relay's own revision 13 vector.
- `@ninsei-labs/sdk/relay` keeps the digests, the verifier, the firm terms digest and the HPKE envelope.

## 0.55.0 — 2026-10-30

- `order.escrowNativeWei` reads the quote's own native amount (`payNative`) for a token-funded order and returns
  its wei value. A quote without that figure is refused by name (`native-amount-unread`) instead of rescaling the
  payment-token amount.
- Relay public features now carry the `capabilities` list from relay wire revision 13, so a maker's signed
  `node_features` has the type the relay verifies. A node without `firm/1` carries no HPKE key and no windows.
- `@ninsei-labs/sdk/relay` exposes the relay digests, the node features verifier, the firm terms digest and the
  HPKE view envelope for a node that embeds the SDK.
- `swaps.start` keeps the exact atomic XMR amount from the signed order in the record's `escrow.expectedAtomic`.
  The arrival check and a recovery file rebuilt from the chain compare that integer instead of the rounded
  display number. A malformed or non-positive value is refused before the record is saved.

## 0.54.0 — 2026-10-29

- `findSwaps` no longer walks the allocator's 100,000 v1 indices in one synchronous call. One call scans at most
  `RECOVERY_SCAN_DEFAULT` (1000) indices, yields to the event loop between chunks, and returns `nextIndex` with
  `complete: false` and `incompleteReason: "max-index"` when it stopped. A caller continues from `nextIndex`; a search
  that matched every order in the logs is complete without scanning the rest. `maxIndex` is the number of indices for
  this call.
- `findSwaps` accepts an AbortSignal-like `signal` and an `onProgress` callback. An aborted scan returns
  `incompleteReason: "aborted"` with the same `nextIndex`; progress is reported after every chunk and after the final
  index. The SDK creates no worker: a caller can run the same call in one.
- The relay firm client has its signed-features check and request builder: a `NodeFeatures` digest with the
  `FirmWindow` array, signature recovery, request binding, a normalised client half, and one HPKE envelope per
  request. Ask carries one view scalar; bid carries two. Wire revision 13 removed the `capabilities` array: the
  features now always carry a nonzero HPKE key and at least one firm window.
- The relay firm client's HTTP hop is `requestFirmQuote`: it posts the exact payload once, keeps a relay refusal
  code (`compliance`, `no_liquidity`, `size`, `paused`, `unavailable`, `bad_request`, `price_changed`), maps a
  transport failure to `server-unavailable`, and verifies the outer frame and the inner `OrderQuote` before
  returning. It also checks the relay/forwarded/answer relay-id equality.
- `quotes.firmRelay` is the recovery-key adapter: it derives the client half and both view points from one
  key, fills the provider's role for ask or bid, verifies the node half's DLEQ proof and commitment, sends one
  relay request, and checks the registry provider and factory against the answer before returning the signed
  `orderQuote`, the one-time joint XMR address, a `counterparty` object ready for `swaps.start`, and the maker
  view half. `FirmOffer` now matches the direct `firm` call (`providerId`, `order`, optional `viewHalfClaimer`).
- `swaps.sellWatch` is the client-side sell wait: it reads the escrow itself and returns `ready`,
  `claimed` or `refunded` (or `sell-timeout`), with no backend watcher and no signature.
- `swaps.startSell` records a sell from a verified relay offer: the one-time address, escrow, our half and the
  order expectations survive a reload; the same offer resumes the same record. `swaps.sellClaim` claims from
  that record, from the claimer's own wallet.

## 0.53.0 — 2026-10-28

- A failed `rescanBlockchain` is no longer discarded: `sweep.restore` reports `scanComplete: false` with
  `scanIncompleteReason: "rescan-failed"`, even when the wallet and node heights are equal. A wallet already at the
  tip cannot turn a failed rescan into a successful no-op sync.
- A `funding-pending` start keeps the sent transaction hash and the predicted escrow on the swap record. A retry of
  the same quote reads that receipt and continues to `xmr-incoming` when it is funded, or returns
  `funding-pending` again; it never builds a second side or sends a second deposit.
- `scanRange` treats a block without its decoded `json`, a BUSY block, a transaction body count below the wrapper
  count and an extra transaction as unreadable: the block is named in `missingHeights`, not counted as empty or as
  money. Transaction results are mapped back by requested hash, so a partial answer cannot pass as complete.
- The recovery-key store distinguishes "nothing stored" from "could not read": a throwing read is
  `storage-unavailable { step: "read" }`, corrupt or unknown JSON is `storage-unavailable { step: "parse" }`, and a
  failed write is `storage-unavailable { step: "write" }`. A corrupt record is no longer silently replaced by the
  next start.
- A new `swaps.start` uses a per-order salt by default: the order's own salt is the v2 recovery salt, and a missing
  salt is drawn before the order context is built. A v1 recovery index is used only when the caller names one
  explicitly, for restoring an old order.
- The counterparty's view material is normalised once for the guard and the builder: conflicting `viewHalf` /
  `viewHalfClaimer` or `viewPoint` / `viewPub` aliases are refused, the point is derived from the half when only the
  half is present, and a half whose derived point differs from the declared point is refused before funding.
- `quotes.sale` reads the `{ request: {...} }` envelope as the request, so a claimer named inside it is bound to the
  signed quote. The requested XMR is compared with the signed `xmrAmount`, and a returned order is compared field by
  field with the signed terms instead of only with the derived `context`.
- The order worker now compares the proven secp256k1 point with the quote's `commitHalfClaimer`, not only the DLEQ
  equation and the ed25519 point. `fundOrder` also refuses a signed quote whose `commitHalfClaimer` or
  `edPointClaimer` differs from the verified order terms, and `swaps.start` checks the same pair before the lock.
  A proof for one half can no longer be funded beside a quote that commits to another.
- The default stagenet node is `https://xmr-stagenet.ninsei.finance`, operated by Ninsei. The old
  `xmr.arrakisswap.trade` address is retired.
- `sweep.fromOrder` keeps the order's XMR amount in the recovery file. A found order carries the amount the
  provider signed in atomic units; the file now records it in whole XMR, so a withdrawal restored from that file
  checks the arrival against the signed figure instead of a missing or shown amount.
- `check:monero-live` starts against a real `monerod` in regtest: it refuses a non-regtest nettype, generates a
  block range to an SDK-built address, runs `scanRange` over the range, and checks the daemon's `get_fee_estimate`
  shape. It runs in the nightly workflow, not on every PR.
- `check:types-consumer` compiles a minimal TypeScript consumer with `tsc --noEmit` against the package's own
  exports map. It imports the root, `./xmr` and `./recovery`, assigns the public interfaces and calls the declared
  entry points; a declaration that parses but cannot be consumed reddens here.
- `check-packed-consumer` packs the package, installs that tarball into an empty project and imports every public
  subpath, then checks the engine's relative assets. It catches a package that reads as complete but fails at the
  consumer's first import.
- `check-quote-binding` mutates every signed quote field one at a time: each must change the EIP-712 digest, each
  must be named when absent, and the signature bytes must stay outside the digest.
- `check-anvil-fork` now covers the refund and decline paths, a claim by a relayer with a non-zero `claimTip`, a
  wrong half, `markReady` from a non-locker and a reused salt. The refund must publish the locker half; the decline
  must publish none.
- `check-atomic-flow` calls `runAtomicOrder` itself with stand-in worker and funding seams: it proves the sequence
  reaches funding once, carries the salt, both commitments and the view point, returns the stand-in half and joint
  address, and refuses a rejected counterparty before funding.
- Pull-request CI now runs the complete registered check battery, not only the individually named steps. Storage,
  scan-range, funding receipt, sweep window/order/adapter, claim-tip, claim-sender, quote-rank, provider, compose,
  entries, version and settlement-profiles were registered in `check.mjs` but ran only in the release workflow.
- `check-live-contract` asks the configured RPC for the chain id, the factory and cashier code, and the
  implementation code hash. It is the cheapest check against the deployed contract.
- `check-anvil-fork` forks Arbitrum Sepolia, registers a provider in the deployed registry, signs a quote locally,
  runs `createOrderAndFund`, `markReady` and `claim`, and checks the event, escrow roles, revealed half and
  dump/rewind repeat. Both checks run in the regular CI; Anvil is pinned to the same Foundry version as the
  contract repository.
- `check:dex` runs the CoW, Kyber, UniswapX and Uniswap Relay agreement vectors (real order signatures, EIP-712
  digests, calldata and refusal tables) on every pull request; they used to run only in the release workflow.
- `check-anvil-uniswap` forks Ethereum mainnet and executes the SDK's UniversalRouter calldata against the real
  USDC/WETH pool, asserting native ETH reaches the recipient. It caught that Anvil's default account 2 has an
  EIP-7702 delegation, so the check uses a plain EOA as the recipient.
- `check-contract-vectors` pins three half commitments, the `OrderCreated` topic and both factory selectors against
  values produced by Foundry `cast`, not by the SDK's own curve and hash code. A copy that hashes the half number
  instead of its secp256k1 point reddens the check.
- `check-order-proof` also exercises `orderStep`: a foreign commitment, a foreign point and a missing commitment are
  refused before funding, not only by the builder in isolation.
- Pull-request CI now runs the guards that were previously release-only: sale authentication, backup confirmation,
  the one-key view half, arrival consensus, the recorded arrival fixture, order proof binding, both recovery-key
  paths and recovery file opening. `check-ci-scripts` also refuses a `check:*` script that no workflow names, with a
  breaking run; a guard that no pull request executes no longer counts as coverage.
- `recovery.open` parses the envelope before handing it to `restoreFromFile`, which takes the object. Every valid
  file used to fail as `recovery-failed { stage: "restore" }`; a non-JSON file now fails at its own `parse` stage,
  and a valid file opens from both text and `{ contents }`.
- The `types` group parses each declaration file with Node's TypeScript parser, not only its text. A missing comment
  opener in `index.d.ts` is now a named syntax failure; that opener is restored.
- `spendKeysFromRevealedHalf` reduces the revealed word modulo the secp256k1 order before adding it to our half. The
  escrow accepts `h + n` in `claim`/`refund`; that alias is the same key on secp256k1 but not on edwards25519, so
  reducing it makes such a swap withdrawable instead of refused as `revealedHalf`.
- The per-swap recovery file start path is gone. It was assembled before funding and could not carry the escrow
  address, so `sweep.plan` on that file reported `revealed-half` missing. Every start now requires the one recovery
  key; the key is shown and confirmed before the lock. `StartRequest.onRecoveryFile` is removed.
- `moneroFeeEstimate` reads the daemon's real units: `fee` and `fees` are atomic units per byte, and
  `quantization_mask` is kept as `quantizationMask`. `feeForBytes` multiplies by the size instead of dividing by
  1024, so a 1024-byte transaction at 20000/byte is 20,480,000, not 20,000. The old `feePerKB`/`medianFeePerKB`
  fields were never sent by a daemon and are gone.
- `scanRange` no longer reports a partial range as complete. A block that failed, a BUSY transaction answer, and a
  response missing a requested transaction hash now appear in `missingHeights` with `complete: false` and
  `incompleteReason: "blocks-unreadable"`; the per-address sums are still returned.
- A height lock is judged at the witnessing node's tip, not at the block that mined the transfer. A transfer mined at
  100 with `unlock_time` 101 is no longer `xmr-locked` at tip 120; confirmations still use the inclusion height.
  `matchTransaction` takes `tipHeight` (and `scanRange` passes its top); the duplicate unlock rule in
  `engine/monero/arrivalRead.js` now re-exports `engine/monero/unlock.js`.
- A split sweep reports the SUM of every signed transaction's fee, not the first one. Both wallet adapters use one
  helper; `sweep.sign` subtracts the total from the remainder, and `sweep.relay` already returns every txid. One
  unreadable fee makes the total unknown (`null`), never a partial figure.
- A failed settlement block-time read no longer drops every order already matched by `findSwaps`. The order is kept
  with `blockTime: null` and `startHeightReason: "block-time-read"`; the other orders keep their heights.
- The retired backend no longer decides a swap. A service watch row is an observation only: `receivedXmr > 0` is
  returned as `seen: false` with `next: "verify"` and never signs `markReady`, and a service `declined` status is
  no longer written into the record as a settlement. The escrow's `Declined` event remains the decline source.
- Storage failures are named, not silent. A failed read, corrupt JSON, a failed write and a failed remove raise
  `storage-unavailable` with `step` (`read`, `parse`, `write`, `serialize`, `remove`); only a missing value returns
  the empty state. A second client with a different adapter is refused with `step: "conflict"` instead of taking
  over the first client's records.
- The SDK names its own line on every body route it sends to a node: `quotes.firm`, `quotes.sale` and the funding
  mark carry `sdkVersion` from the package (`src/version.mjs`). A default node no longer refuses a current SDK with
  `422 sdk-version-absent`; the caller cannot claim a different line.
- Funding is no longer reported as complete from a sent transaction. `fundOrder` accepts only a status-1 receipt
  with an `OrderCreated` from the factory that was called, for the predicted escrow; a reverted receipt is
  `contract-reverted`, and a missing receipt, a missing event or a foreign event returns `pending` with a reason.
  `swaps.start` refuses with `funding-pending` and does not save an escrow or retire a recovery number.
- The Monero wallet adapter accepts the standard networks `mainnet`, `stagenet`, `testnet` and `fakechain`, not only
  the names the demo's engine registry declares. A mainnet withdrawal is no longer refused as `bad-input` before the
  library is called; the address-shape check still rejects an address from another network.
- The recovery key has a salt-based v2 derivation: `ninsei-taker-v2|<chain>|<factory>|taker|<salt>`. The client draws
  a fresh public salt per order; the salt is already in `OrderCreated`, so recovery costs one derivation per order
  instead of an index scan. No index is reserved, and the same words on a second device or at another factory do not
  repeat a half. Existing v1 orders still recover through `ninsei-taker-v1|<chain>|<index>`.
- `swaps.start` accepts the client-owned `recoverySalt` and requires it to equal `order.salt`; without it the v1 index
  path is unchanged. `newRecoverySalt` and `recoverySaltOf` are exported for the quote client.
- `sweep.restore` reports `scanComplete: false` with `scanIncompleteReason: "sync-failed"`, `"behind-node"` or
  `"no-heights"` when the wallet did not reach the node's height. A zero balance after a failed sync is no longer
  reported as an empty wallet.
- `findSwaps` no longer stops after five empty numbers. It searches the whole allocator range by default and
  returns `complete: false` with `searchedUpTo` when a caller supplies a smaller `maxIndex`; `gap` is retained
  but ignored.
- `quotes.sale` authenticates the ticket instead of trusting its `signed` flag: the EIP-712 signature, expiry,
  registry provider, interface allow-list, factory policy and the sale claimer's denylist are checked before the
  ticket is returned.
- On the key path, `start` requires the counterparty's view half to be the one derived from the words, chain
  and index. A foreign or missing half is refused before funding, so the funded address can always be rebuilt.
- A recovery key in storage is no longer treated as backed up. `backupConfirmed` is recorded only after
  `onRecoveryKey` returns true; a declined or failed confirmation leaves the key unconfirmed, so the next start
  asks again and cannot fund the escrow.
- The XMR arrival check requires witnesses to agree on the whole observation, not only on a block hash, and
  verifies every decoded amount against its Pedersen commitment (`mask*G + amount*H == outPk`). One altered node
  can no longer turn a short payment into `arrived`; an unbacked amount is `xmr-nodes-disagree`. The compact
  RingCT encoding (types 4-6) derives the mask, and a recorded stagenet type-6 transfer is pinned as a fixture.
- The counterparty DLEQ proof is bound to the signed `commitHalfClaimer`: the proven secp256k1 point must match the
  commitment the contract compares, and a side without a commitment is refused as input.

## 0.52.0 — 2026-10-26

THE NEXT CONTRACT VERSION IS WIRED IN.

- `arbitrum-sepolia` moves to factory `0x69b5a6878b542960af4d239ecc60ad1c9e3e6932`, cashier
  `0x05b7433f66f2b75cc7ece9ec00af0fb810f9c9e0`, registry
  `0x4707a6684b654fbd74372ec624efc0f825af0537` and implementation code hash
  `0xc6cde36301b6551a6ca8bd2c47fbd5ffd01ffcdf22d2f6909be2b3b2dcf360b4`
  (deployment block `323014007`).
- `OrderCreated` now carries `xmrAmount`. `findSwaps` reads it from the current event and reports
  `xmrAmountReason: "event"`; orders from the previous event keep the clone word-18 fallback.
- The previous event topic is still accepted, so an old factory remains searchable.

## 0.51.2 — 2026-10-22

- The withdrawal window falls back to the full scan when `scanTxs` or the balance read fails, and reports
  `window.fallbackWhy: "window-scan"`.
- The SDK does not call a backend by default: the `/api/swaps` lookups, the `swept` report, the session calls and the
  relative `apiBase` default are gone. A caller that needs a backend passes its base explicitly; a watch without
  `verify` data is a named `no-backend` refusal.

## 0.51.1 — 2026-10-22

A BUSY NODE NO LONGER ENDS A WITHDRAWAL, AND MISSING HEIGHT DATA HAS A NAME.

- `windowTxHashes` retries a `429`, a timeout and a `5xx` with `Retry-After` or exponential backoff; only a read that
  still fails reaches the fallback.
- `restoreWallet` runs the full scan when the window cannot be read and reports `window.fallback: true`,
  `fallbackWhy: "window-read"` and the node's status. A malformed window is still a caller error, not a fallback.
- A null settlement block time is `no-block-time`, not timestamp 0. An unreachable Monero node
  (`monero-nodes-unreachable`) and a reachable node on another network (`monero-network-mismatch`) no longer share
  `no-height-readers`.
- `recoveryIndexTaken` is exported from `@ninsei-labs/sdk/recovery`.
- The on-chain recovery-number check starts at the registry's escrow deployment block, not block 0; an explicit
  `fromBlock` still wins.

## 0.51.0 — 2026-10-22

THE WITHDRAWAL AND THE ON-CHAIN SEARCH NOW CARRY EVERYTHING THE KEY CAN KNOW.

- `sweep` keeps all 32 bytes of the revealed half; the old slice to 20 bytes made every real withdrawal fail.
- The Monero node readers return the top block (`height - 1`) and accept the genesis timestamp, so `findSwaps` can
  derive a start height instead of asking for a block that does not exist.
- `quotes.firm` sends the taker's maker view half and requires the quote to echo it; without it a buy from the one
  key could not be restored from the twelve words.
- `quotes.sale` checks the signed claim tip with base plus priority fee, and `rankOffers` ranks a sale by
  `amount × rate − claimTip`.
- `sweep.restore` reports `window.fallback`; `findSwaps` returns `blockTime`, reads `xmrAmount` from the clone with
  an `evmCode` reader, uses the factory's `deploymentBlock`, and names the native settlement while leaving the
  paying token off-chain (`payToken: null`, `payTokenReason: "not-on-chain"`).
- `sweep.fromOrder({ mnemonic, order })` builds the payload without a recovery file, and one wallet adapter now
  serves both `sweep.restore` and `sweep.sign`.
- The npm package ships the assets and `order-worker.js` its own code imports; Node floor is `>=24.22.1`.

## 0.50.0 — 2026-10-21

A CLAIM IS SENT BY ITS CLAIMER, AND A SALE IS RANKED AFTER THE TIP.

- `actions.claim` compares the wallet's address with `request.claimer` or `expect.claimer` before it signs. A
  third-party wallet, a missing claimer or a wallet without an address is a named `bad-input`; `claimSenderVerdict`
  exposes the same rule. This is a deliberate tightening: a claim reveals the half to its sender.
- `readQuote` keeps the signed `claimTip`, and `rankOffers` selects a sale by `amount × rate − claimTip`, not by
  the headline rate. A buy, or a request without an amount, still ranks by rate.
- `quotes.watch` uses that ranking for the chosen offer, so moving margin from the price into the tip no longer
  wins a sale.

## 0.49.0 — 2026-10-21

A ONE-KEY RECOVERY CAN WITHDRAW WITHOUT A FULL SCAN, AND A CLAIM TIP IS CHECKED.

- `findSwaps` accepts `xmrNodes` and `moneroNetwork`: it asks the node for `get_info` and
  `get_block_header_by_height` itself, so a page needs only `evmBlockTime`; the `startHeight` rule stays in the SDK.
- `sweep.restore({ window })` sets the wallet at the node tip, scans only the blocks from the swap's start to
  `t1 + 10` through `scanTxs` (batches of 100), checks the wallet's key images at `/is_key_image_spent`, and does
  not run `rescanBlockchain` after `scanTxs`. An empty window falls back to the full scan; `windowTxHashes` collects
  the hashes from a node.
- `quotes.firm` refuses a `claimTip` above twice the SDK's own `claimGasGiftWei` estimate, read from the new
  `evmBlock` seam. Zero tips (the buy side) do not call it; an unmeasured base fee is named.
- `claimTipVerdict` is exported for the same arithmetic outside the quote path.
- No breaking changes: the old recovery-file path, the full restore and zero-tip quotes behave as before.

## 0.48.1 — 2026-10-21

A SWAP KEEPS ITS MONERO HEIGHT, AND A RECOVERED ORDER KNOWS WHERE TO SCAN.

- `swaps.start` measures the start height from the configured Monero nodes before it hands over recovery data. A
  node on another network, or no answer at all, is `xmr-no-nodes { step: "restore-height" }`; a swap without a
  height is not funded.
- The measured height is kept on the swap record and written into the recovery file. `openWatch` sends that
  Monero height; the settlement-chain block is named `evmBirthBlock` and stays the bound for the EVM log search.
- `findSwaps` derives a `startHeight` for every order it finds: the timestamp of the order's block, then the last
  Monero header at or before it, minus 60 blocks. The readers are seams (`evmBlockTime`, `moneroTip`,
  `moneroBlockTimestamp`); without them the order comes back with `startHeight: null` and a named reason.

## 0.48.0 — 2026-10-21

A SWAP CAN START FROM THE ONE RECOVERY KEY.

- `swaps.start` accepts `recoveryKey` (a BIP39 mnemonic or a key object). It derives the spend and view halves
  for the reserved swap number instead of generating a random pair, and writes no per-swap recovery file.
- A key created by the call is handed to `onRecoveryKey` once, before the funds are locked; a key already in the
  store is not shown again. The number is reserved before the order and retired only after the escrow exists.
- The old path is unchanged: without `recoveryKey`, `onRecoveryFile` still assembles and confirms a per-swap file.
- `buildOwnSideFromHalves` builds the order side and its DLEQ proof from supplied halves; `createRecord` accepts
  that side, so the recovery key remains the only taker secret.

## 0.47.0 — 2026-10-21

ONE RECOVERY KEY, AND THE NODE'S VIEW HALF COMES FROM IT.

- `@ninsei-labs/sdk/recovery` exposes a BIP39 12-word taker key: creation, import, fingerprint, the
  `ninsei-recovery-key-DO-NOT-DELETE-...` backup file (plain or AES-GCM/PBKDF2), and a storage adapter for the key.
- `takerHalves({ mnemonic, chainId, index })` derives the taker spend/view halves with
  `ninsei-taker-v1|<chainId>|<index>`, and the counterparty view half with `ninsei-maker-view-v1`. The taker sends
  the latter to the node (`viewHalfClaimer` on a direct quote, `viewHalfLocker` on a reverse ticket); the node
  accepts it and keeps the joint view key.
- `findSwaps({ mnemonic, chainId, factory, address?, evmLogs, ... })` reads `OrderCreated`, filters by the indexed
  locker/claimer when an address is given, matches `commitHalfLocker`/`commitHalfClaimer` locally, and stops after
  five numbers in a row with no order.
- Numbers are reserved in the store: released numbers are reused, numbers seen on chain are retired.
- The current per-swap recovery file and `swaps.start` are unchanged. The switch is a separate change.

## 0.46.2 — 2026-10-21

THE TESTNET CONFIG NAMES THE CLAIMTIP DEPLOYMENT.

- `arbitrum-sepolia` now points at factory `0x3eE25f12758ec28e5b3045d16132D89Cd0bf341F`, cashier
  `0x1123A3875775Da25FA181Af0d91EB278E94a5dfb` and implementation code hash
  `0xf97af2b4eed8c646d82bce001e52ff03c065d43127073f8ee52271b65c35d659` (release
  `contracts-testnet-2026.10.21`). The old factory did not know `claimTip`.
- A deployment through the release workflow does not create a maker registry (`DEPLOY_REGISTRY=false`); the node
  keeps naming an existing registry in `RFQ_REGISTRY_ADDRESS` until a fresh one is deployed and its keys are
  registered.

## 0.46.1 — 2026-10-21

THE FACTORY SELECTORS FOLLOW THE 20-FIELD QUOTE.

- `FACTORY_METHODS.predict` is `0x3e949279` and `createOrderAndFund` is `0x3a504547` (the 19-field values were
  `0x0824d205` and `0x4703a9d3`). With the old selectors the node's calldata reverted at the factory on the first
  call, so no order could be created even though the quote itself was correct.
- `tools/check-factory-selectors.mjs` derives both selectors from `QUOTE_FIELDS` and the ABI types, and a
  breaking run mutates a copy of the module to prove the check reddens. The pair can no longer go stale in
  silence when a field joins the signed tuple.

## 0.46.0 — 2026-10-21

THE QUOTE CARRIES THE CLAIM TIP, AND THE CLAIM PAYS IT.

- `claimTip` is the last field of the signed order quote and of `FactoryQuote`, and it is encoded into
  `createOrderAndFund`. The escrow pays it to whoever sends `claim` when that sender is not the claimer, out of the
  payout and in the same transaction (`router-escrow-evm` #19). Zero means no tip.
- `ORDER_QUOTE_VERSION` is 9. The field set changed, so every quote signed by this package is a version 9 quote and
  verifies only against an escrow that knows the field.
- A quote object without `claimTip` is refused by `quoteMissingFields` like any other absent condition: a missing tip
  is not read as zero.

## 0.45.0 — 2026-10-20

THE RECOVERY PATH WORKS WITHOUT THE APP, AND A PASSPHRASE IS A CHOICE.

- `sweep.plan` reads the counterparty's revealed half from the escrow with the `evmCall` the caller already
  passes (`revealedHalf()`, selector `0x3f267bb6`). A recovery page served from a static host has no
  `/escrow/revealed-half` route, so asking the app was the only path and the page could never withdraw there.
  The app route remains as the fallback for a caller with no chain read that configured an API base.
- An empty passphrase writes the recovery file without encryption. The envelope is version 3 with
  `alg: "NONE"` and carries the payload; `decryptFile` returns it without deriving a key, and `isEncrypted`
  tells a page whether to ask for a passphrase. A non-empty passphrase keeps the twelve character floor.
- `swaps.start`, `sweep.plan`, `sweep.destination` and `recovery.restoreHeight` accept an empty passphrase.

## 0.44.3 — 2026-10-20

A RESCAN THAT THE LIBRARY REFUSES DOES NOT STOP THE RESTORE.

- `sweep.restore` still asks for the rescan first. If the wallet library refuses it, the pass continues to the
  sync and the balance, exactly as a failed sync already did. A wallet opened from keys carries its height from
  creation, so a library that cannot rescan a chain can still serve the withdrawal. The spendable balance stays
  the verdict, not the rescan.

## 0.44.2 — 2026-10-20

REGTEST HAS A NAME THE PACKAGE KNOWS.

- `networkFromNode` accepts `fakechain`, the answer a `monerod` in regtest mode gives. Every stand and the CI
  contour run that mode, and the withdrawal page builds its wallet from the recovery file, so refusing the name
  stopped a run against a node the page is meant to test. The answer is passed through as `fakechain`; an unknown
  word is still `null`, not a guess.
- The type declaration and the wallet-factory check name the fourth answer.
- The `Swap` type is gone. Nothing in the package returned one, so a reader could build on `swap.sweep()`
  and find it at runtime. The working surfaces are unchanged: `swaps.get`/`swaps.toState`, `actions.markReady`,
  `actions.claim`, `actions.refund`, and `sweep` for the withdrawal.

## 0.44.1 — 2026-10-20

TWO ENTRIES A BACKEND NEEDS WHEN IT STOPS READING THE PAGE'S SOURCE.

- `./networks` names the registry the engine already holds: `CHAINS`, `DEX_CHAINS`, `DEFAULT_CHAIN` and
  `ASYNC_ROUTE_PROVIDERS`. A service that validates a chain id or a token against the same data the page
  reads cannot drift from it. Nothing is re-implemented; the entry only re-exports `engine/core/config.js`.
- `./core` now also exports `normalizeAmountInput`, the text a person typed reduced to a decimal string, so a
  backend does not carry a second reader of the same field.
- `./xmr` now names the block walk a watcher runs: `scanRange`, `viewKeyFormForAddress` and `laterBoundary`, all
  from `engine/monero/scan.js`. A backend watching a deposit no longer reaches into the page's source.

## 0.44.0 — 2026-10-19

THE WITHDRAWAL AND THE NODE NOW ASK THE PACKAGE INSTEAD OF CARRYING THEIR OWN COPIES. Every rule below was
implemented in the sweep page or in the node first, and each had a second reader or a second copy waiting to
diverge. Nothing here is a breaking change: the entries are new names, apart from two type-level declarations that
replace nothing.

- `sweep.restore` restores the wallet from a height with one second pass when coins exist but none is spendable,
  and `recovery.restoreHeight` answers the height with its source: the service wins when it knows one, the file is
  the fallback, and "no height" is a named state rather than a refusal.
- `sweep.wallet` builds the withdrawal wallet from the caller's monero-ts namespace. The network word becomes the
  library's enum inside the package, and `xmr.networkFromNode` reads the three known answers while anything else
  is null.
- `sweep.destination` compares a typed address with the address the recovery file promised and with the file's
  network, and `sweep.sign` now reports `fee` and `receive`: a withdrawal moves the whole remainder, so the fee
  comes out of it.
- `core.formatXmr` and `core.parseXmr` work in BigInt at twelve decimals. One atomic unit is `"0.000000000001"`,
  never `"0"`, and more than twelve decimals is refused instead of rounded.
- `xmr.decodeAddressKeys`, `xmr.scalarToLeHex`, `xmr.viewKeyMatchesAddress` and `xmr.unlockStateOf` read an arrival
  without a wallet: the address and its public keys, the daemon's little-endian scalar, the key check, and the
  `unlock_time` rule with its boundary named.
- `xmr.judgeDaemonAddress` is one policy for a node address: https anywhere, http on loopback, and http to a remote
  host only on stagenet and testnet. An unknown network is judged as mainnet.
- `xmr.moneroFeeEstimate` asks a node for `get_fee_estimate`, and `xmr.feeForBytes` turns a per-KB price into a sum,
  rounded up. `xmr.probeMoneroNode` answers a preflight with a height, a network and a named reason when it cannot.
- `core.scaleOf` and `core.msFromOrderSeconds` keep seconds at the chain and in the signed terms, milliseconds
  everywhere else, with one conversion at the boundary that refuses a value already in milliseconds.
- `ERROR_META` and `ERROR_SIDES` sit beside `ERROR_CODES`: whether another attempt has a chance, and who can act.
  A machine check keeps the two vocabularies exactly equal.

Verified by the package battery: 22 checks green, and every new rule has its own guard with a breaking run.

## 0.43.3 — 2026-10-18

THE SAME CONTENT AS 0.43.2, PUBLISHED UNDER A NEW NUMBER. The tag-triggered release for 0.43.2 stopped in
`pnpm/action-setup` before building anything: the workflow named pnpm 12.10.1 while `packageManager` names
12.11.2, and the action refuses two versions (`ERR_PNPM_BAD_PM_VERSION`). Nothing reached the registry. The
workflow now reads `packageManager` and pins no version of its own; this release carries that fix and the
0.43.2 content unchanged.

- `./provider` (Node only) and the two bound verification helpers in `./order` are as described in 0.43.2.
- The display-name draw uses `randomInt`, as fixed in 0.43.2.
- No package code changed between 0.43.2 and 0.43.3; only the release pipeline did.

## 0.43.2 — 2026-10-18

THE PROVIDER SIDE AND THE BOUND VERIFICATION HELPERS ARE PUBLIC. Two things the demo and the node used to reach
through the node's own files are now package surface: `./order` exports `orderQuoteMissingFields` and
`recoverOrderQuoteKey` (the spec functions bound to the SDK's primitives), and a new Node-only subpath
`./provider` carries the provider's identity, signing and env-file helpers. A consumer no longer re-derives the
provider code rule or the public-key path, and the browser entries stay free of `node:fs` and `node:crypto`.

- `./order` gains two names: `orderQuoteMissingFields(quote)` and `recoverOrderQuoteKey(quote)`. Both are the
  spec's own functions bound to `primitives.mjs`, so verification has one implementation, not two.
- `./provider` is a separate entry because it reaches the filesystem and `node:crypto`: the provider code of an
  address, the public key path beside a private key, key generation, payload signing and verification, and the
  settings-file helpers (`findEnvFile`, `readEnvFile`, `applyEnvFile`, `substituteEnvVars`).
- The checks gained a `provider` case: the provider code is the address's own name and stable, the public key
  path follows the private one, a settings file is found, read and applied, and the bound quote verification
  names what is missing and recovers nothing from an empty quote.

## 0.43.1 — 2026-10-12

THE DECLINE, THE REFUND AND THE MAKER'S RECLAIM EACH CARRY THEIR OWN STATE, AND THE TERMINAL CHECK READS THE
DECLARATIONS RATHER THAN ONLY THE MAP. A maker's decline is a terminal state of its own, a refund reports
`refunded_eth` instead of the `closed` fallback, the maker's reclaimed XMR is the phase code `xmr_reclaimed`, and
`xmr_returned` - a terminal no code path could ever produce - is gone from the public union and from the table.
Five comments that claimed this package keeps a second, byte-identical copy of the levels walk and of the EIP-712
spec are corrected: it keeps no such copy.

- A MAKER'S DECLINE IS A TERMINAL STATE OF ITS OWN (`declined`). The escrow's `Declined` event and the node's
  `declined` + `compliance` status are two independent sources of the same state and either one is enough; the
  wait for XMR stops at once, the state is written down, and it carries no reason, category or provider at any
  depth. It is told apart from an ordinary refund, which keeps `refunded_eth`.
- A REFUND REPORTS ITS OWN STATE, NOT THE FALLBACK. The terminal map in src/swaps.mjs was keyed by names no code
  path writes (`refunded` for a refund the engine writes as `kind: "refund_eth"`), so every refund missed its key
  and told the app `closed` about an order whose ETH was already back in the wallet. The map is now keyed by the
  kinds the engine and this package really write - `success`, `refund_eth`, `declined` - exhaustively, and a kind
  nobody knows still comes out as the declared fallback `closed` (`closed` is a fallback, not a key).
- THE MAKER'S RECLAIMED XMR IS A PHASE CODE OF ITS OWN: `state.phase === "xmr_reclaimed"` (engine/core/swap.js
  `derive`). It was visible only as a label - the shared `refund_available`, which the maker who never locked sets
  too - so an interface had to compare `state.phaseLabel` to tell the two apart. The code is what it branches on
  now; the maker who never locked keeps `refund_available`.
- `xmr_returned` IS REMOVED from the public `TerminalCode` union (index.d.ts), from the engine's `TERMINAL` table
  and from the code table in src/codes.mjs, with the reason named where each stood. No code path anywhere wrote
  it, and a declared terminal nothing can produce reads as coverage.
- BREAKING FOR A TYPESCRIPT CONSUMER, ON PURPOSE: a consumer that branched on `xmr_returned` no longer compiles,
  because the member is gone from the union. That is the intent, not a regression - no settlement with that kind
  exists, so no value could ever reach that branch.
- WHAT A CONSUMER SEES INSTEAD: a swap whose XMR the maker has taken back carries the phase code
  `xmr_reclaimed` with `terminal` still `null` (and not settled) - the depositor's ETH is still in the escrow, so
  the swap has NOT ended; it ends later as `refunded_eth` when the ETH goes back to the wallet.
- THE TERMINAL CHECK READS THE DECLARATIONS, NOT ONLY THE MAP: `node tools/check.mjs --only=terminal` compared the
  map against the writers, which is exactly how a dead entry outside the map survived. It now reads the engine's
  own `TERMINAL` table and the public `TerminalCode` union as well and asserts BOTH directions against the writers
  - every kind a writer produces has an entry, and every declared terminal is one a writer can produce (or the
  fallback an unknown kind comes out as). A declared-but-unwritable terminal is RED naming the declaration it came
  from. The check also drives the reclaim to its own phase and holds `terminal: null` there.
- `tools/check-terminal-mutations.mjs` exercises it with EIGHT breaking runs: the dead key put back, the refund's code
  sent to another declared code, a key nothing writes, the decline's own key dropped, a rename in the engine's
  mirror, a terminal with no writer in the engine's table, the same in the public union, and the reclaim's phase
  renamed - each RED, naming its own reason, every file restored byte for byte with sha256 compared.
- COMMENT-ONLY CORRECTIONS IN FIVE FILES (index.d.ts, src/index.mjs, src/levelsWalkSpec.mjs, src/quoteEip712.mjs,
  src/quoteEip712Spec.mjs): their headers claimed this package exists as two byte-identical copies of the levels
  walk and of the EIP-712 spec, pinned by sha256. Neither is true - only the package has the implementation, a
  node runs it from the entry and is bound to it by the guard on its imports, and the behaviour is pinned by the
  vectors. No assertion, no line of logic, no signature and no export name changed.

Checks: `node tools/check.mjs` - all 21 green; `node tools/check-terminal-mutations.mjs` (8 breaking runs),
`node tools/check-decline-mutations.mjs` (5), `node tools/check-types-mutations.mjs` (4), `node tools/check-refusals-mutations.mjs`
(5), `node tools/npm-tag.test.mjs` (28 cases) and `node tools/sweep-refusal.test.mjs` (11 checks) are green too.

## 0.42.1 — 2026-10-12

THE BID SIDE OF THE QUOTE WALK ROUNDED THE WRONG WAY. The specification fixes a rounding DIRECTION per side, and
the walk rounded both sides alike: a bid price came out up to 3 wei high and disagreed with the reference at a
level boundary.

- Per-level rounding follows the side now: a level's cost rounds up on the ask side, where the user pays, and down
  on the bid side, where the user is paid; the XMR amount a budget yields at a level rounds up on the bid side.
- The level-fits test is asymmetric: a level is taken whole when `remaining >= full` on the ask side and when
  `remaining > full` on the bid side.
- This removes a systematic 1-to-3-wei over-charge on bid prices and the disagreement with the reference at level
  boundaries.

Checks: `node tools/check.mjs` - all 19 green; `node tools/sync-version.mjs`, `node tools/npm-tag.test.mjs`, the two
mutations runs and `tools/sweep-refusal.test.mjs` are green too.

## 0.42.0 — 2026-10-12

EVERY ENTRY THIS PACKAGE PUBLISHES CARRIES ITS OWN DECLARATIONS, AND THE SWEEP PAGE'S TWO PRIMITIVES ARE ON
`./xmr`. A node that imported a subpath got no types at all - only the root had them - while a sweep page kept its
own copies of two rules the engine already carries. Both are closed here.

- `./xmr`, `./order`, `./evm`, `./core` and `./recovery` each carry a declaration file next to their barrel
  (`src/public/<entry>.d.ts`) declaring exactly the symbols that barrel re-exports, with the signatures read off the
  engine modules. `./recovery` opens the recovery file a sweep page reads back: `ENVELOPE_VERSION`, `FILE_MAGIC`,
  `PAYLOAD_VERSION`, `createRecoveryFile`, `decryptFile`, `scanStartHeight` and the rest of its 11 symbols.
- `./xmr` gains the sweep side: `spendKeysFromRevealedHalf` (the spend and view keys a revealed half yields, with the
  check that `(s_a + s_b)*G` equals the order's public spend key before anything is swept) and `scalarFromMoneroHex`
  (a Monero-notation key read as a number, never through `BigInt("0x" + key)`, which reverses the byte order).
- A `types` check keeps the declarations and the runtime equal in both directions: every subpath with an import or
  default target must declare `types` (a subpath left without them must be named, with its reason, in the check's own
  table - `./adapters` is), the declared file must exist and read as declarations, and every symbol the barrel
  re-exports must be declared, and nothing else. `tools/check-types-mutations.mjs` is its breaking run: four patches, each
  RED with its own named reason, each file restored byte for byte.
- `SDK_VERSION` is baked into `src/version.mjs` from `package.json` by `npm run sync:version`: a page cannot fetch
  `package.json`, so the version is a value in the code, and the `version` check refuses a mismatch and refuses a
  runtime read of the file. `engines.node` moves to `>=22`.
- `RouteRefusalCode` declares all 33 codes the four route providers refuse with, and a `refusals` check refuses to let
  the provider tables and the type drift apart in either direction.

Nothing that already existed changed behaviour: the synchronous swap path is untouched.

## 0.41.0 — 2026-10-11

THE DEPOSITOR PATH IS GONE. The factory no longer offers `createOrderAndFundByDepositor`, so the package must
stop building a call to a selector that does not exist in the deployed factory.

- `src/swap-flow.mjs` no longer carries or relays `depositorSignature`: the funding path is the one where the
  payer and the refund recipient are always the same address.
- The engine mirror loses `evm/depositor.js` (47 modules instead of 48) and the EIP-712 spec comment now names
  the order-quote form.
- A consumer that meant to fund someone else's quote funds through `createOrderAndFund`.

## 0.40.0 — 2026-10-11

THE ASYNCHRONOUS ROUTE PROVIDERS REACH `latest`. This release moves the tag from 0.39.3; the demo pins this exact
version rather than the tag.

- Four asynchronous route providers, each declaring what it settles: CoWSwap (native), KyberSwap Limit Order
  (wrapped: a liquidity leg, never the sole provider for a native need), UniswapX (native), and the relayed
  Uniswap route through the UniversalRouter (native).
- `submitUniswapxOrder` publishes an order through a submitter you name; the package never carries an API key.
- A route can be composed of two legs - liquidity to the wrapped token, then a native leg - and a provider that
  cannot carry the route to what the person needs can never be chosen alone.
- The engine mirror is regenerated from the source of truth and the vendored browser bundle is rebuilt.
- The config names the demo's current escrow (factory `0x1029D6bC53f6b9919F8ec6Ac922327F7e5A3DdF2`, cashier
  `0x7E84035B4f42219F3fCE22855c6Dd7D36942B019`, registry `0x416d548B497d3AE808807172a5Bc3549512a64E5`): the
  demo redeployed on 2026-10-11 and the retired router is gone from the configuration.
- The test wallet adapter signs on the demo network: `arbitrum-sepolia` is on its allowlist, and it no longer
  takes a gas price from a tick behind, which came out below the next block's base fee and was rejected.

The synchronous swap path is untouched: nothing that already existed changed behaviour.

## 0.40.0-develop.1 — 2026-10-10

A build of the asynchronous route-provider work, published for the demo and for our own testing. This build does NOT
move `latest`: install it as `@ninsei-labs/sdk@develop`, or pin this exact version.

- Four asynchronous route providers: CoWSwap (settles native), KyberSwap Limit Order (settles wrapped), UniswapX
  (settles native; publishing needs a Uniswap Trading API key and a submitter URL of your own), and the relayed
  Uniswap route through the UniversalRouter.
- `submitUniswapxOrder` publishes through a submitter you name; the package never carries an API key.
- A route can be composed of two legs - liquidity to the wrapped token, then a native leg - and a provider that
  cannot carry the route to what the person needs can never be chosen alone.
- The engine mirror is regenerated from the source of truth, and the vendored browser bundle is rebuilt.

Nothing that already existed changed behaviour: the synchronous swap path is untouched.

## Unreleased — 2026-10-09

THE ENGINE MIRROR IS SYNCED AGAIN AFTER THE DEMO'S BUNDLE REBUILD.

- All 45 `engine/**` modules are byte-for-byte copies of the demo repository's `sdk/engine` (regenerated by
  the demo's `tools/build-sdk-engine.mjs`). Two files changed since the previous sync, and only in the asset
  version stamp: `engine/recovery/restore.js` (`atomic-browser.js?v=77cc4725`) and `engine/sdk/bridge.js`
  (`sdk-browser.js?v=fbc82629`) — the demo's bundles were rebuilt after the repository-wide brand rename
  (`Arrakis` -> `Ninsei`, English comments), so their content hashes moved.
- No API, code table or message changed: this entry records a mirror refresh, not a behaviour change.

## Unreleased

- `check:monero-live` starts against a real `monerod` in regtest: it refuses a non-regtest nettype, generates a
  block range to an SDK-built address, runs `scanRange` over the range, and checks the daemon's `get_fee_estimate`
  shape. It runs in the nightly workflow, not on every PR.
- `check:types-consumer` compiles a minimal TypeScript consumer with `tsc --noEmit` against the package's own
  exports map. It imports the root, `./xmr` and `./recovery`, assigns the public interfaces and calls the declared
  entry points; a declaration that parses but cannot be consumed reddens here.
- `check-packed-consumer` packs the package, installs that tarball into an empty project and imports every public
  subpath, then checks the engine's relative assets. It catches a package that reads as complete but fails at the
  consumer's first import.
- `check-quote-binding` mutates every signed quote field one at a time: each must change the EIP-712 digest, each
  must be named when absent, and the signature bytes must stay outside the digest.
- `check-anvil-fork` now covers the refund and decline paths, a claim by a relayer with a non-zero `claimTip`, a
  wrong half, `markReady` from a non-locker and a reused salt. The refund must publish the locker half; the decline
  must publish none.
- `check-atomic-flow` calls `runAtomicOrder` itself with stand-in worker and funding seams: it proves the sequence
  reaches funding once, carries the salt, both commitments and the view point, returns the stand-in half and joint
  address, and refuses a rejected counterparty before funding.
- Pull-request CI now runs the complete registered check battery, not only the individually named steps. Storage,
  scan-range, funding receipt, sweep window/order/adapter, claim-tip, claim-sender, quote-rank, provider, compose,
  entries, version and settlement-profiles were registered in `check.mjs` but ran only in the release workflow.
- `check-live-contract` asks the configured RPC for the chain id, the factory and cashier code, and the
  implementation code hash. It is the cheapest check against the deployed contract.
- `check-anvil-fork` forks Arbitrum Sepolia, registers a provider in the deployed registry, signs a quote locally,
  runs `createOrderAndFund`, `markReady` and `claim`, and checks the event, escrow roles, revealed half and
  dump/rewind repeat. Both checks run in the regular CI; Anvil is pinned to the same Foundry version as the
  contract repository.
- `check:dex` runs the CoW, Kyber, UniswapX and Uniswap Relay agreement vectors (real order signatures, EIP-712
  digests, calldata and refusal tables) on every pull request; they used to run only in the release workflow.
- `check-anvil-uniswap` forks Ethereum mainnet and executes the SDK's UniversalRouter calldata against the real
  USDC/WETH pool, asserting native ETH reaches the recipient. It caught that Anvil's default account 2 has an
  EIP-7702 delegation, so the check uses a plain EOA as the recipient.
- `check-contract-vectors` pins three half commitments, the `OrderCreated` topic and both factory selectors against
  values produced by Foundry `cast`, not by the SDK's own curve and hash code. A copy that hashes the half number
  instead of its secp256k1 point reddens the check.
- `check-order-proof` also exercises `orderStep`: a foreign commitment, a foreign point and a missing commitment are
  refused before funding, not only by the builder in isolation.
- Pull-request CI now runs the guards that were previously release-only: sale authentication, backup confirmation,
  the one-key view half, arrival consensus, the recorded arrival fixture, order proof binding, both recovery-key
  paths and recovery file opening. `check-ci-scripts` also refuses a `check:*` script that no workflow names, with a
  breaking run; a guard that no pull request executes no longer counts as coverage.
- `recovery.open` parses the envelope before handing it to `restoreFromFile`, which takes the object. Every valid
  file used to fail as `recovery-failed { stage: "restore" }`; a non-JSON file now fails at its own `parse` stage,
  and a valid file opens from both text and `{ contents }`.
- The `types` group parses each declaration file with Node's TypeScript parser, not only its text. A missing comment
  opener in `index.d.ts` is now a named syntax failure; that opener is restored.
- `spendKeysFromRevealedHalf` reduces the revealed word modulo the secp256k1 order before adding it to our half. The
  escrow accepts `h + n` in `claim`/`refund`; that alias is the same key on secp256k1 but not on edwards25519, so
  reducing it makes such a swap withdrawable instead of refused as `revealedHalf`.
- The per-swap recovery file start path is gone. It was assembled before funding and could not carry the escrow
  address, so `sweep.plan` on that file reported `revealed-half` missing. Every start now requires the one recovery
  key; the key is shown and confirmed before the lock. `StartRequest.onRecoveryFile` is removed.
- `moneroFeeEstimate` reads the daemon's real units: `fee` and `fees` are atomic units per byte, and
  `quantization_mask` is kept as `quantizationMask`. `feeForBytes` multiplies by the size instead of dividing by
  1024, so a 1024-byte transaction at 20000/byte is 20,480,000, not 20,000. The old `feePerKB`/`medianFeePerKB`
  fields were never sent by a daemon and are gone.
- `scanRange` no longer reports a partial range as complete. A block that failed, a BUSY transaction answer, and a
  response missing a requested transaction hash now appear in `missingHeights` with `complete: false` and
  `incompleteReason: "blocks-unreadable"`; the per-address sums are still returned.
- A height lock is judged at the witnessing node's tip, not at the block that mined the transfer. A transfer mined at
  100 with `unlock_time` 101 is no longer `xmr-locked` at tip 120; confirmations still use the inclusion height.
  `matchTransaction` takes `tipHeight` (and `scanRange` passes its top); the duplicate unlock rule in
  `engine/monero/arrivalRead.js` now re-exports `engine/monero/unlock.js`.
- A split sweep reports the SUM of every signed transaction's fee, not the first one. Both wallet adapters use one
  helper; `sweep.sign` subtracts the total from the remainder, and `sweep.relay` already returns every txid. One
  unreadable fee makes the total unknown (`null`), never a partial figure.
- A failed settlement block-time read no longer drops every order already matched by `findSwaps`. The order is kept
  with `blockTime: null` and `startHeightReason: "block-time-read"`; the other orders keep their heights.
- The retired backend no longer decides a swap. A service watch row is an observation only: `receivedXmr > 0` is
  returned as `seen: false` with `next: "verify"` and never signs `markReady`, and a service `declined` status is
  no longer written into the record as a settlement. The escrow's `Declined` event remains the decline source.
- Storage failures are named, not silent. A failed read, corrupt JSON, a failed write and a failed remove raise
  `storage-unavailable` with `step` (`read`, `parse`, `write`, `serialize`, `remove`); only a missing value returns
  the empty state. A second client with a different adapter is refused with `step: "conflict"` instead of taking
  over the first client's records.
- The SDK names its own line on every body route it sends to a node: `quotes.firm`, `quotes.sale` and the funding
  mark carry `sdkVersion` from the package (`src/version.mjs`). A default node no longer refuses a current SDK with
  `422 sdk-version-absent`; the caller cannot claim a different line.
- Funding is no longer reported as complete from a sent transaction. `fundOrder` accepts only a status-1 receipt
  with an `OrderCreated` from the factory that was called, for the predicted escrow; a reverted receipt is
  `contract-reverted`, and a missing receipt, a missing event or a foreign event returns `pending` with a reason.
  `swaps.start` refuses with `funding-pending` and does not save an escrow or retire a recovery number.
- The recovery key has a salt-based v2 derivation: `ninsei-taker-v2|<chain>|<factory>|taker|<salt>`. The client draws
  a fresh public salt per order; the salt is already in `OrderCreated`, so recovery costs one derivation per order
  instead of an index scan. No index is reserved, and the same words on a second device or at another factory do not
  repeat a half. Existing v1 orders still recover through `ninsei-taker-v1|<chain>|<index>`.
- `swaps.start` accepts the client-owned `recoverySalt` and requires it to equal `order.salt`; without it the v1 index
  path is unchanged. `newRecoverySalt` and `recoverySaltOf` are exported for the quote client.
- `sweep.restore` reports `scanComplete: false` with `scanIncompleteReason: "sync-failed"`, `"behind-node"` or
  `"no-heights"` when the wallet did not reach the node's height. A zero balance after a failed sync is no longer
  reported as an empty wallet.
- `findSwaps` no longer stops after five empty numbers. It searches the whole allocator range by default and
  returns `complete: false` with `searchedUpTo` when a caller supplies a smaller `maxIndex`; `gap` is retained
  but ignored.
THE ENGINE MIRROR (`engine/**`) CROSSES OVER IN ENGLISH, WITHOUT THE OLD BRAND AND WITHOUT A HARDCODED DOMAIN.
All 45 modules are copied byte-for-byte from the demo repository's `sdk/engine` (`tools/build-sdk-engine.mjs`):
comments are concise technical English and message strings are translated one to one, `Arrakis` is renamed to
`Ninsei` (including environment constants and paths), the hardcoded domain is gone from the code - the page's own
address comes from `location.origin` and node addresses from one named place set at deploy - and the EIP-712
signing-domain name/version are read from the config, not from a literal in the signer.

## 0.39.3 — 2026-10-09

A NODE'S ADDRESS DENYLIST REFUSAL REACHES THE APP AS ITS OWN CODE, AND THE INTERFACE CAN CHECK ADDRESSES ITSELF (issue #16).
A maker's node refuses a firm quote to an address on the maker's denylist (`PUT /v1/denylist`) and answers
`{ok:false, code:"denied-address", why:"..."}`. Until now `quotes.firm` read the answer with `http.json`, which throws
`server-unavailable` and LOSES the body on any non-2xx: the app was told the node was unavailable when the node had
answered and refused, and it could not tell "did not answer" from "answered and refused".

- **`quotes.firm` reads the answer as a VALUE** (`http.tryJson`, `src/quotes.mjs`): a failed CONNECTION is still
  `server-unavailable`, while an answer that refused is its own refusal code (`quote-refused`), not "unavailable".
- **The node's `denied-address` refusal reaches the app under the SDK code `address-denied`** (`src/codes.mjs`,
  `index.d.ts`), WITHOUT the node's `why` text and WITHOUT the address: the node names both, and the interface shows
  its own neutral message. A backend relaying the quote passes the node's `code` through (the demo's
  `app/server.mjs` `/api/order-quote` relay now forwards it).
- **A new optional address check: `createNinsei({ ..., denylist: [addresses] })`** (`src/index.mjs`, `src/quotes.mjs`,
  `src/swaps.mjs`, `index.d.ts`). Compared WITHOUT CASE; an empty/absent list means "no check"; the SDK fetches
  nothing - the interface brings the list in. Before `quotes.firm` the order's `locker` is checked (on a purchase the
  claimer is the node's own address, so it is deliberately not checked); before `swaps.start` the ACTUAL sender is
  checked - the address the funding transaction will really be sent from, read from the wallet adapter's `address()`
  (`eth_accounts[0]`) at the moment of sending, because the person may have switched accounts. A barred address is
  refused with `address-denied` BEFORE any request; an adapter that cannot hand out the current account is refused
  with `bad-input` rather than skipping the policy silently.
- Checks (`tools/check-sdk.mjs`): the node's `denied-address` answer yields `address-denied` with neither the address
  nor the `why` in `params`; a plain refusal yields `quote-refused` while a failed connection yields
  `server-unavailable`; a denylisted `order.locker` is refused before any request (zero calls seen); a denylisted
  actual sender stops the lock before it signs (no transaction); the comparison is case-insensitive; an empty list
  changes nothing. The breaking run removes the `denied-address` mapping and the pre-send check and must redden.

## Unreleased — 2026-10-08

EVERY ORDER'S ESCROW IS A CLONE, AND THE CLIENT NOW CHECKS THE IMPLEMENTATION IT WILL EXECUTE (issue #114).
Since the contract change an order's escrow is an EIP-1167 minimal proxy of ONE shared implementation, and the
factory carries the pair (`implementation()`, `implementationCodeHash()`). The factory checks that pair before every
creation; the client now checks the SAME pair on chain, armed by the interface's own policy - `knownImplementationCodes`,
an array of known implementation build hashes, sitting next to `knownFactoryCodes`. The verdict reads the pair off the
factory, reads the CODE at the implementation's address and applies the same check the factory does - and re-hashes the
live code, so it does not trust the factory's own answer alone. A `delegatecall` to an address without code SUCCEEDS,
so a clone without an implementation would take the ETH and its `markReady`/`claim`/`refund` would appear to go through
while doing nothing: that case is refused by name (`implementation-has-no-code`).

- **`knownImplementationCodes`** (`src/quotes.mjs`, `src/index.mjs`, `index.d.ts`) - the interface's
  escrow-implementation policy, next to `knownFactoryCodes`. An empty/absent list means "no policy": the pair is not
  read and behaviour is as before (needed while a network still runs a factory of the OLDER build, which has no such
  getters and answers a revert - the deployed one does). A non-empty list refuses an implementation whose recorded
  hash is not a known build with `quote-factory-code-unknown`; a pair that cannot be read at all is refused with
  `quote-factory-unchecked`. Proven by four cases beside the existing factory-code ones: a known build is accepted,
  and a foreign one, a code whose hash does not match the recorded one, and an implementation without code are each
  refused by a named reason.
- **`verifyFactoryImplementationOnChain`** (`engine/evm/factory.js`) - one place that reads the pair and applies
  `verifyFactoryImplementation`, with the chain injected (`read` = `eth_call`, `code` = `eth_getCode`). The module
  stays pure (no imports, no network) and is the same helper the demo's node and watchtower call with their own reads.
- **The package source is re-synced from the source-of-truth tree**: `src/**`, `engine/**` and `index.d.ts` are
  byte-for-byte the demo repository's `sdk/`. The demo's interface config pins the known implementation hash - a
  protocol constant, because the implementation has no immutable fields, so its runtime code (and its hash) is the
  same on every network.
- **Claim and order-creation gas limits are the MEASURED ones** (`engine/evm/claimGas.js`, `engine/evm/funding.js`).
  `CLAIM_GAS_LIMIT` is raised from 120 000 to 200 000: an honest `claim` whose fee is the FIRST credit to the
  recipient's cashier costs 120 721 gas on a live chain (124 072 in `forge --gas-report`), so the former limit cut a
  valid claim. `GAS_CREATE_ORDER_AND_FUND` is lowered from 1 500 000 to 700 000, because an order's escrow is now an
  EIP-1167 clone - the measured full call is 315 530 gas (1 190 683 for the former full contract). The dead
  `GAS_CREATE_ORDER` constant (there is no separate creation path) is removed. The node's own claim in the
  source-of-truth tree signs with the SAME shared limit instead of its own literal.
- Checks: `node tools/check.mjs` - all green.

## 0.39.2 — 2026-10-08

`fakechain` IS A KNOWN MONERO NETWORK. The withdrawal page takes the Monero network FROM THE NODE, and monerod in
regtest mode reports its network as `fakechain` - the official name of that mode. On the CI contour (a regtest node)
the core therefore refused its OWN recovery file (`bad-input`, field `xmrNetwork`) and the withdrawal never started.
The name is now accepted by every check of the network value, and everything else is still refused by name.

- **`fakechain` joins the accepted networks** (`src/config.mjs`, `index.d.ts`): beside the engine registry's own
  names and the standard mainnet/stagenet/testnet it is a KNOWN name of the regtest mode. Anything else is still a
  `bad-input` refusal that names the known list - the value is checked, not "any word accepted".
- **The recovery-file reader accepts it as well** (`engine/recovery/recoveryFile.js`): a file whose wallet network is
  `fakechain` reads back; an unknown name is still rejected. Proven by a writer -> reader round trip, with the
  unknown-name case beside it.
- **The engine's network registry declares it** (`engine/core/config.js`): the Monero wallet adapter builds its list
  of known networks from `XMR_NETWORKS`, so `/adapters` knows the name too.
- **The package source is re-synced from the source-of-truth tree**: `src/**`, `engine/**` and `index.d.ts` are now
  byte-for-byte the demo repository's `sdk/`. Besides the change above this also carries two changes that were
  already in that tree: the escrow-implementation address/codehash read and verdict (`engine/evm/factory.js`,
  `verifyFactoryImplementation`) and the smallest-trade rule that reads the maker's SENT minimum rather than the
  effective set's first level (`src/levelsWalkSpec.mjs`, the `minAtomic` argument).
- **A withdrawal no longer loses its refusal code on a chain the wallet library cannot scan** (`src/sweep.mjs`):
  the FREE REMAINDER is read and judged BEFORE any input selection, and a failed `sync()` no longer pre-empts that
  verdict. On the CI contour (a regtest node) monero-ts `sync()` throws a bare `failed to get hashes`; that error
  used to escape ahead of the funds check, so an EMPTY wallet was refused with `code: null` + raw text instead of
  the named `insufficient-funds` - and the page had no phrase to translate, because the core had named nothing.
- **Every refusal keeps a code from the package's dictionary** (`src/sweep.mjs`, `walletStep`): a wallet step that
  fails with anything other than an `SdkError` is re-thrown as one, on `wallet-rejected`, with the library's own
  message kept as `params.why`. `code: null` + raw text is not a refusal an interface can show or a check assert.
- Proven by a unit run WITHOUT a browser or a contour (the source-of-truth tree's `tools/check-sweep-empty-wallet.mjs`,
  part of the fast gates): a zero remainder refuses with `insufficient-funds` and human words while input selection
  is never touched; a non-zero remainder reaches signing; a low-level library failure comes out WITH a code. Two
  breaking runs redden - cutting the remainder check (the refusal stops being named) and cutting the wrapper (the
  run then reproduces the exact CI symptom: `code: null` + `failed to get hashes`).
- Checks: `node tools/check.mjs` - all green.

 HEAD
## Unreleased — 2026-10-07

PRERELEASES GET THEIR OWN npm TAGS, AND `latest` STOPS MOVING BY ACCIDENT. The release workflow published whatever
version `package.json` carried under whatever tag npm chose on its own; now the tag is DERIVED from the version and
handed to `npm publish` by name. This entry rides the next version - nothing in `src/`, `engine/` or `index.d.ts`
changes here.

- **The tag comes from the version** (`tools/npm-tag.mjs`): `X.Y.Z` -> `latest`, `X.Y.Z-develop.N` -> `develop`,
  `X.Y.Z-preview.N` -> `preview`, read from the FIRST identifier of the prerelease part. Anything else is a named
  refusal, not a guess: a version that is not `X.Y.Z[...]`, a prerelease channel that is not declared, a tag that
  reads as a version.
- **A prerelease can never move `latest`.** The publish step works the tag out before it sends anything, and the
  derivation refuses, naming the case, when a prerelease would take `latest` - even under a manual override. The
  reverse is refused too: a plain version does not publish into a channel tag with no decision behind it.
- **The tag is passed explicitly.** "Publishing a package sets the `latest` tag to the published version unless
  the `--tag` option is used" (https://docs.npmjs.com/cli/v11/commands/npm-dist-tag), and the `tag` config defaults
  to `latest` (https://docs.npmjs.com/cli/v11/using-npm/config#tag) - so the step now ends in
  `npm publish --access public --provenance --tag <tag>` and never leans on that default.
- **A manual run may override the tag** with the new `tag` input; the step echoes the override and the tag the
  derivation would have produced into the log before the publish, so the decision is readable, not silent.
- **The cycle is written down** ([Releases and prereleases](https://github.com/Ninsei-Labs/sdk/blob/main/docs/releases.md#releases-and-prereleases)): a build for ourselves is a prerelease under
  `develop`/`preview`, the demo pins the EXACT version, and a release is a separate decision - a plain version, the
  only shape that moves `latest`.
- **Proven locally:** `node tools/npm-tag.test.mjs` walks the table - plain, both channels, build metadata, an
  undeclared channel, garbage, every override - 28 cases, all green. A breaking run that cuts the guard reddens 5
  of those 28, exactly the tooth's own cases, and `tools/npm-tag.mjs` was restored byte for byte. `node
  tools/check.mjs` stays green, and CI gained the same case table as its own named step.

## 0.39.1 — 2026-10-07

THE FIRST RELEASE CUT BY THE TAG-TRIGGERED WORKFLOW. The package's contents did not change: this entry and the
version field are the whole difference from 0.39.0, and the release exists to publish once through the
trusted-publisher setup on npm.

- **Why a release at all.** npm's trusted-publisher link for `@ninsei-labs/sdk` (GitHub Actions, repository `sdk`,
  workflow `release.yml`) reads "Pending validation" and only becomes active after one publish goes through that
  workflow. This is that publish.
- **Nothing in the package moved.** `src/**`, `engine/**` and `index.d.ts` are the same sources as 0.39.0; the only
  edits are `package.json` (0.39.0 to 0.39.1) and this entry. The dependencies are unchanged, so `pnpm-lock.yaml` is
  untouched.
- Checks: `node tools/check.mjs` - all 7 green (syntax, import, surface, mirror, language, pack, secrets).


## 0.39.0 — 2026-10-07

THE PACKAGE IS LEVEL WITH THE MAIN REPOSITORY AGAIN. The `sdk/src` and `sdk/engine` trees were re-synced
byte-for-byte from the demo repository's `sdk/`, so the mirrored engine and the core carry today's changes.

- **The order-quote signature carries the XMR amount** (`src/quoteEip712Spec.mjs`): the EIP-712 message grew
  `xmrAmount` - the XMR the level walk computes - so the provider now signs exactly the XMR the chain checks at
  order birth. The request-shape label moved `6 -> 8` together with the field set, and the domain name renamed
  `ArrakisEscrowFactory -> NinseiEscrowFactory`. The label and the domain version string move apart on purpose:
  the label tracks the message shape, the domain names the factory address and the chain.
- **A route provider declares the SHAPE of its swap** (`src/legs/evm.mjs`): `shape: "sync"` runs the swap inside
  the user's own transaction (the router AMMs), `"async"` settles later as a separate action (an intent
  auction). A path that assumes "swap and funding in one transaction" asks for a synchronous provider through the
  new `requireSyncProvider(id)` gate, which refuses an asynchronous one BY NAME (`provider-not-synchronous`,
  `provider-unknown`) instead of assuming it synchronous.
- **The order flow lost a duplicated set of lock-term keys** (`src/swap-flow.mjs`): `salt`,
  `claimWindowSeconds` and `readyWindowSeconds` were assembled into the terms twice.
- **The engine mirror follows the contract rename** (`engine/**`): the escrow and factory names in the comments
  and the calldata tables read `NinseiEscrow` / `NinseiEscrowFactory`, matching the deployed contracts.
- **The level walk is carried over, translated, and ON THE PACKAGE SURFACE** (`src/levelsWalkSpec.mjs`): the
  maker's level set in, the firm price out - the SAME walk the node runs (`rfq/lib/levelsWalkSpec.mjs`). Its
  comments were translated to English, so the language check stays green, and the twin no longer forces a single
  comment language: the guard now compares the CODE with the comments cut out, and what must never diverge is the
  BEHAVIOUR - 32 vectors still run through BOTH copies. Exported from the entry point and declared in
  `index.d.ts`: `checkLevels`, `xmrForAsset`, `assetForXmr`, `toBigInt`, `XMR_ATOMIC_PER_ONE`.
- **The docs no longer describe a provider without its `shape`:** the [provider requirement](https://github.com/Ninsei-Labs/sdk/blob/main/docs/networks.md#drivers-and-adapters) names `shape` (and
  `settled(...)` for `shape: "async"`), and the `routing` doc comment in `index.d.ts` carries the four lines on
  how a swap settles (one transaction or a separate later action).


THE PROGRESS SCREEN READS THE CORE. The swap-progress screen of the demo used to read the engine's record and
derive its state on the page; now the core owns that read and that derivation, and the screen only draws a snapshot.

- **`SwapsApi.progress(id)`** - the deal-progress snapshot: the record's own fields (`swap`), the wallet rebuilt from
  the halves (`swapWallet`, the recovery file is assembled from it) and the DERIVED state (`view`: phase,
  `can`, `deadlines`, `steps`, `xmr`/`xmrAmount`, `sellWindow`, `readyDeadline`, `terminal`). `null` - there is no
  such record. New interfaces `SwapProgress` / `SwapProgressView`.
- **The demonstration record's actions and write are methods, not page code:**
  `SwapsApi.confirmReady(id)`, `SwapsApi.refundEth(id, by?)` and `SwapsApi.sweepNow(id)` (mode `sim`; a live swap goes
  through `actions`), and `SwapsApi.setDestination(id, address)` - writes the record's `receiveAddress`, which is
  part of the recovery file.
- **`SwapsApi.addressNetwork(address)`** - the Monero network of an address by its shape, from the SAME module the
  Monero wallet adapter uses, so no interface keeps its own prefix table.

THE DEAL ENGINE IS A PACKAGE MODULE. The order flow used to live on the page (`www/js/core/swap-flow.js`) and be
mirrored into the package; the page imported it directly. It is now `sdk/src/swap-flow.mjs` - ONE implementation
inside the package - and the page reaches it through a single seam (`www/js/sdk/bridge.js`, facade
`order.status`/`order.deadlines`). The engine file is gone, the mirror no longer carries it, and the fallback
"call the engine directly if the bundle did not load" is gone with it: there is no second copy to fall back to,
and a missing bundle is a NAMED refusal.

- **`OrderApi.status(escrow)`** - the on-chain order state (escrow `status()`): `isFunded`, `isClaimed`,
  `isRefunded` and the remainder `balance`. Read by a CALL, not derived from logs. New interface `OrderStatus`.
- **`OrderApi.deadlines(escrow)`** - `t1`, `readyBy` and `termsHash` read from the chain; the screen needs them to
  say whether the order is already in the dead zone. New interface `OrderDeadlines`.
- **Both reads take the same chain-read seam as the actions** (`deps.call`, bound to the caller's `evmCall` by the
  facade), so the wallet that reads is the wallet that signs; without a caller reader they keep the engine default.
- **The engine seam changed.** `engine.swapFlow` is removed; the seam now exposes `orderClient` (the half worker),
  `rfqSource` (the order quote under the deal) and `claimGas` (the shared claim gas limit) - the modules the moved
  flow reads through it. `sdk/src/actions.mjs` and `sdk/src/lock.mjs` call the package module (`./swap-flow.mjs`)
  instead of the mirror.
- **The module keeps the engine's names:** `escrowFactoryAddress`, `escrowCashierAddress`, `runAtomicOrder`,
  `orderStatus`, `orderDeadlines`, `orderLiveSlots`, `assertOrderSlots`, `claimOrder`, `refundOrder`,
  `markReadyOrder`. Refusals are codes (`SdkError`), not text; `onStage`/`onStep` details are tokens.


## 0.38.0 — 2026-10-02

XMR that is ON the address but BARRED by the transaction's `unlock_time` is not an arrival, and the ready mark is
not signed under it (issue #84).

- **A third answer with its own code.** `swaps.watch` already named two answers - the arrival (a fact) and the
  expired wait (`xmr-timeout`). Money that is on the address but cannot be spent until a height or a date is a
  THIRD one: the refusal `xmr-locked`, with `params.lockedXmr` and `params.untilHeight`/`untilTime` (numbers and
  their kind, never text). A `xmr_locked` session status is enough - the core does not re-derive arrival from the
  amount.
- **ONE rule, read from its owner.** "Has the XMR arrived" is decided by the service, which alone reads the
  chain's outputs (`app/indexer.mjs`, `unlockStateOf`: `0` - arrival; below 500 000 000 - a block height; at or
  above - a unix time). The core and the page consume the NAMED state instead of writing a second rule.
- **The dictionary says until WHEN.** `www/js/sdk/codes.js` carries the phrase for `xmr-locked` on both languages
  and renders `untilTime` as a UTC date.
- Checks: SDK 231 (was 229), the code dictionary 29, the order flow 26, the guard 257 - all green; the new
  `tools/check-xmr-unlock.mjs` holds the rule, the store, the core and the dictionary, plus a live section that
  feeds a REAL chain transaction (with its `unlock_time` changed in one field) through the indexer's own scan.

## 0.37.0 — 2026-10-02

The package is SELF-SUFFICIENT: `import "@ninsei-labs/sdk"` works from a directory OUTSIDE the repository — it
creates a client and answers calls.

- **The engine seam no longer reaches outside the package.** `sdk/src/engine.mjs` re-exported the engine through
  `../../www/js/...`; inside a tarball those files do not exist, so a consumer's import died with
  `ERR_MODULE_NOT_FOUND` while the types still compiled. The modules the core depends on now live under
  `sdk/engine/` and the seam points there.
- **Why a verified mirror and not a move.** The same modules are loaded by the demo page in the browser, and the
  production web root is `www/` alone — the `sdk/` directory is not served there. Lifting the files out of `www/js`
  would 404 every engine import on the live site, and dozens of repository checks read those sources by their
  `www/js` path. So the single source of truth stays `www/js`; `tools/build-sdk-engine.mjs` generates the copy and
  `tools/check-sdk-engine.mjs` verifies it byte-for-byte (the rule `build-sweep` already uses for `sweep/lib` and
  `rfq/lib`).
- **37 modules are mirrored**: the 16 seam roots plus everything they import statically or dynamically inside
  `www/js`. The heavy vendor bundles stay external (`assets/vendors/...`), loaded dynamically inside functions.
- **Two check expectations moved to the new location.** `tools/check-sdk.mjs` shares module state with the core
  through `store.js`/`auth.js`; those imports now point at `sdk/engine/...`, the modules the SDK actually loads —
  the assertion kept its meaning, only the path followed the module. `tools/check-sdk-package.mjs` scans
  `sdk/engine` for bare imports too, and `tools/validate.mjs` fails if the mirror drifts from `www/js`.
- **Proven** (outside the repository): `npm pack` -> install -> import creates a client and answers six calls;
  `tsc --noEmit` on the consumer is green; and removing one mirrored file makes the same import fail with
  `ERR_MODULE_NOT_FOUND` naming that exact file. The rebuilt browser bundle is byte-identical to one built from the
  `www/js` sources.
- Checks: SDK 229, the package 17, the engine mirror 8 (new), the guard 257, the sell page 42, the book 41, the code
  dictionary 28, assets 13, the order flow 26, browser ones 21/6/18, the live lock run 32 — all green.

## 0.36.0 — 2026-10-02

The indicative quote book on the form comes FROM THE CORE: the form migration is on the bridge.

- **`quotes.watch` asks the book for the size the caller named.** A new optional field `QuoteRequest.size` (in units
  of `unit`: buy — XMR, sell — token). Whoever has already aligned the volume to the provider's grid hands it here —
  the core asks for EXACTLY it, rather than deriving the size from `amount` anew. Without `size` the behaviour is as
  before: the size is derived from the amount and refined on the next tick.
- **The snapshot carries the fields the screen draws.** For an offer and for a refusal — the pair's sides
  (`asset`/`currency`), both networks and the "named" marker (`assetNetwork`/`currencyNetwork`/`networkStated`),
  `networksDerived`/`networksUnnamed`, the provider's reason `why`, the package's signature `signature`/`keyId`, the
  age `ageMs` and the maturity level `finality`; a REFUSAL is returned as a whole row (the range, the price and the
  mark are not trimmed — the screen has something to name the provider's boundary with). The previous assembled view
  of the networks (`networks`) is kept. The selection and priority rules did not change: they stay in `readBook`.
- **`QuoteSnapshot.best`** — the best for the requested volume and side, AS THE SERVICE NAMED IT (pair and node).
  The core does not recompute the price: the interface confirms its own "best" mark with it.
- **A named coarsening:** a connection refusal in the snapshot is called by a CODE (`quote-unavailable`), not by the
  transport's text; the words for a person are made by the interface's dictionary (`www/js/sdk/codes.js`).
- Checks: SDK 229, the guard 257, the sell page 42, the book-at-the-core 14 (a new probe
  `tools/check-quotes-core.mjs`), rfq-ui 41, the code dictionary 28, assets 13, the order flow 26, browser ones
  21/6/18.

## 0.32.0 — 2026-10-01

The "server" step: the swap is recorded with us, the XMR arrival is watched, and the wait names itself.

- `swaps.start` NO LONGER runs into `not-implemented {step:"server"}`: after the lock the swap is recorded with our
  service BY THE SAME request as the interface's — `POST /api/evm-swaps`, body
  `{ id, network, escrow, quoteId, providerId, hashlock, amount, t0, t1 }` (www/js/evm/auth.js:111-125;
  accepted by `app/server.mjs:1230`, a pass is mandatory — `app/server.mjs:1232`) — and a watch is opened on the
  joint Monero address: `POST /api/swaps` with the address, the VIEW key and the expected amount
  (www/js/ui/views/confirm.js:581-588, www/js/core/chainSource.js:178). The NAMED state `step: "xmr-incoming"` is
  returned with the fields `server` and `watch`, not "success".
- A new `swaps.watch({ id, escrow?, pollMs?, timeoutMs?, expect?, wallet?, onStep? })`: it polls
  `GET /api/swaps/{id}` — the same path as the page — and either returns the FACT of the arrival (the amount, the
  confirmations, the txid) or refuses with a SEPARATE code `xmr-timeout`. An empty response is not counted as an
  arrival (`server-unavailable { why: "bad-response" }`, answers immediately); a zero at the address is "we are
  waiting" (the timeout). When `expect` and `wallet` are passed, after the arrival the ready mark
  (`actions.markReady`) is called WITH THESE expectations: the slot check against the chain stands in it before the
  signature. Expectations without a wallet (and vice versa) — `bad-input`.
- New codes: `server-refused` (the service answered and did not accept: the status and its reason in `params`) and
  `xmr-timeout`. "Did not answer", "answered and refused" and "the wait expired" are three different states with
  three codes.
- New options: `serverAuth` — a pass to our service (only a wallet can sign the sign-in message, so the sign-in
  remains the interface's: www/js/evm/auth.js, `signIn`; an empty pass gives a named 401 refusal, not silence) and
  `watch: { pollMs, timeoutMs }` — the rate and the timeout of the watch polling; the defaults are taken from the
  engine's settings (`API.pollMs`; `blockTimeReal x confirmTarget`), not hardcoded.
- The "server" step's paths are named BY NAMES and declared in the routes table: `swap` (`/swaps/{id}`) and
  `evmSwaps` (`/evm-swaps`) next to the previous `swaps`, `orderQuote`, `revealedHalf`, `swept`.
- The escrow address FROM THE RECEIPT and the funding height (`birthHeight`) are written into the swap record:
  previously, after the lock, the record remained with the predicted address and the watch went out with height 0.
- Checks: 226 (was 200), 0 failures. New cases: the mark's path/method/body, the pass in `Authorization`, the
  service's refusal and its unavailability by separate codes, the arrival seen as a fact, emptiness not counted as an
  arrival, the timeout actually waited out, the ready mark signed only after the arrival and only with expectations.
  Breaking runs: "an empty response is an arrival" (a copy with weakened parsing), a substituted mark body field, a
  substituted mark path — all three go red; `sdk/src/swaps.mjs` was restored byte for byte.
- **A live run on the local contour** (`node tools/live-lock-run.mjs`, the key only from the environment/file): the
  mark went to the same path and with the same body (`POST /api/evm-swaps -> 201, saved: true`), the watch was opened
  (`POST /api/swaps -> 201`, a real stagenet address), the state was named "waiting for XMR at the address", and the
  wait ended with the code `xmr-timeout` after the assigned timeout. The run's result: 32, 0 failures. There was no
  XMR arrival at the address — that is NAMED by the waiting step, not passed off as completion.

# Changelog

Format: version — date. Before 1.0 a breaking change bumps the minor version and is accompanied by a migration
instruction. Entries are not deleted.

## 0.35.0 — 2026-10-02

Words instead of codes and the XMR withdrawal page on the core — the interface migration is closed.

- **The refusal dictionary**: `www/js/sdk/codes.js` — the single place where a core code becomes a phrase (en+ru),
  with detail from the params (the step, the field, the status, what was lacking). **An unknown code is shown as is**
  — swallowing it would mean hiding future errors. The check `tools/check-error-words.mjs` (28) requires a phrase
  for EVERY core code and breaks if an unknown code is replaced with the word "unknown". The copy for the withdrawal
  page is verified by sha256: there cannot be a second revision of the phrases.
- **The XMR withdrawal page on the core**: parsing the file — `recovery.open`, the plan — `sweep.plan`, the keys —
  `sweep.keys`, the wallet — the Monero adapter, the balance and height — from the node, the withdrawal —
  `sweep.sign` (signing WITHOUT sending) and `sweep.relay`, the repeat report — `sweep.report`. The order and the
  rule "an empty remainder stops the withdrawal" are counted by the core; the page does not repeat them.
- The core grew for this: `sweep.sign`/`relay`/`report` (the "sign without sending" point is separated from sending —
  otherwise the page would have to repeat the step order), the `SweepApi` contract, the XMR networks from one list
  (`STANDARD_XMR_NETWORKS` — previously the contract promised three networks, but only one was accepted).
- Defects found and closed along the way: the browser bundle did not return ready-made Monero adapters; a
  discrepancy in the XMR network list; a missing path for the repeat report.
- **A named incompleteness (not patched in place)**: `recovery.open` and `sweep.plan` do not carry the DISPLAY fields
  (the receive address, the network, the date), so the page additionally parses the file with the same shared module;
  on the withdrawal page's origin `recovery.open` does not open an old file with a mnemonic (it needs a monero-js
  build that is not there) — the page says this aloud.
- Checks: SDK 229, the code dictionary 28, assets 13, the order flow 26, the guard 257, the sell page 42, the browser
  one 21, the core in the browser 6, the deal in the browser 18.
## 0.34.0 — 2026-10-02

The swap path in the interface goes through the core — from the quote to waiting for the XMR.

- `www/js/ui/views/confirm.js`: the record, the order side (DLEQ, deadlines, halves, points), the lock, the mark on
  our server and the watch — all done by the CORE through `swaps.start`. The page lost `createSwap`,
  `runAtomicOrder`, the manual assembly of the record fields, `saveServerSwap`, the manual registration of the watch
  and the re-issuing of the recovery file after the lock. The core hands out the recovery file BEFORE the lock via
  `onRecoveryFile`, and the person saves it before signing — AND NOT after: a file that appears after the lock
  promises what did not exist at the moment of signing.
- The bridge (`www/js/sdk/bridge.js`) is the one that knows about the core; the page gained `sdkOrderTerms`,
  `sdkStartSwap`, `sdkWatchSwap`.
- **Core defects found and fixed that made the live path fail:** the firm quote rejected a claimer that came from
  the provider; `acceptCounterparty` did not know the facade's own quote fields; the record lost the receive address
  and the order-quote identifier.
- A new probe `tools/check-deal-browser.mjs` (18 checks, a real browser): it walks the path ALONG THE SCREEN —
  connecting the wallet, the form, the quote, the sign screen, the password and both checkboxes, the signature — and
  confirms that the wallet sent EXACTLY ONE transaction, the hash was taken FROM THE NODE, the escrow address — from
  the receipt, and the mark and the watch were accepted by our app.
- Checks: SDK 229, assets 13, the order flow 26, the guard 257, the sell page 42, the browser one 21, the core in the
  browser 6. A named incompleteness: `swapForm.js` (the indicative quote book) is NOT migrated — the book's snapshot
  has a different shape, and that is separate display work.
## 0.33.0 — 2026-10-02

The core is built for the browser, the facade performs the start itself — the swap path is open.

- **Building the core for the browser**: `tools/build-sdk.mjs` + `tools/sdk-browser-entry.mjs` (esbuild, ESM,
  261 KB) → `www/assets/vendors/sdk/sdk-browser.js` with the version `?v=<hash>` in the asset registry. The heavy
  vendor bundles (WalletConnect, monero-js, atomic) are left EXTERNAL: without this the output was 3.9 MB, and they
  are loaded only when needed. The bundle returns the whole facade (`createNinsei`) — start, quotes, actions,
  recovery and the browser adapters; the test-contour and Monero (WASM) adapters are not included in it — and this is
  named at the entry point.
- **The facade brings the swap to the lock itself**: the order side is built by the core ONCE and used both for the
  record and for the lock terms (previously the record and the order could diverge, so a record injection was
  required). The injection remains a CAPABILITY for whoever needs their own side. The contract was brought into
  line: `StartRequest` gained the terms and the counterparty's side, `Ninsei` — the `actions` namespace.
- **The live run was moved onto the facade path** (without a record injection) and passes: the lock transaction
  `0xcbe282bc…` in block 29, the escrow address taken from the `OrderCreated` event, the mark accepted by our app
  (201), the core reached the XMR wait — 32 checks, 0 failures.
- **The page really loads the core**: `tools/check-sdk-browser.mjs` (6 checks, a real browser): the core loads as a
  module, the bundle returns the facade, the swap start in the browser reaches the lock, the bridge goes into the
  facade's `swaps.start` and answers with a CODE, not `null`. Mutations: without the bundle file — 5 failures.
- Why this matters: previously only the surfaces that did not drag the primitives were migrated to the core; now
  everything is available to the page, and the swap path can be migrated as a whole.
- Checks: SDK 229 (was 226), assets 13, the order flow 26, the guard 257, the sell page 42, the browser one 21.
## 0.31.0 — 2026-10-01

The Monero wallet became a full wallet-adapter.

- A new `sdk/src/adapters/monero-wallet.mjs`: `vm`, `connect`, `disconnect`, `close`, `address`, `chainId`,
  `unlockedBalance`, `sync`, `subscribe`, `driver`. The existing XMR withdrawal adapter is untouched: the withdrawal
  and the leg wallet are different roles, and mixing them would mean giving the withdrawal the right to sign anything.
- **A live run against a local stagenet node** (not a substitution): its own address was derived by the library and
  checked against the keys; the restore height = the node's height minus one and **read back from the wallet**; the
  wallet reads EXACTLY this node (its height matched an independent `get_info`); the new wallet's free remainder is
  zero FROM THE NODE — we put no money in for this, so the zero is honest.
- A negative control that makes the check a check: the same adapter with a dead node fails
  ("Wallet is not connected to daemon") — so the numbers are not substituted but come from the node.
- The key and the height are constructor fields, not `connect` arguments: the core calls `connect({})` for Monero.
  This is named, because it departs from the common shape.
- `send`/`receipt` on this adapter REFUSE with a code: sending XMR is the XMR withdrawal's business
  (`sweepUnlocked`/`relayTxs`), not the leg wallet's.
- A known limitation: `XMR_NETWORKS` in the registry declares only stagenet, so the adapter rejects mainnet (the type
  in the contract names it). When the registry declares it — the adapter will pick it up with no edits.
- Checks: 200 (was 191). Breaking run: a removed guard in `address()` reddens two checks; the file was restored byte
  for byte. The live part is skipped if there is no local node — the skip is printed, not passed off as success.
## 0.30.0 — 2026-10-01

A live run by the direct path — and a blind token substitution found along the way.

- **`swaps.start` reaches the signature by the direct path.** The guards get what the core has (the order amount in
  wei, the native-coin marker, the test contour), and the decision is taken by `blocks === true` — the engine's rule
  — and not by `ok === false`. Previously the start ran into "the amount to fund is unknown" before any chain.
- `preflight`: the `escrow-points` and `slots` checks are turned on only when their data has been brought. At the
  order-creation step there is nothing to compare against by construction — previously the unconditional check locked
  the signature on an empty input.
- `lock.factoryOf` takes the factory address from the network registry (and refuses with a code if there is none),
  not from the module where such a function never existed.
- `lock.send` no longer hides the refusal reason under `server-unavailable`: the reason is named briefly and without
  keys.
- **The receipt's shape is normalised at the core's boundary** (`{hash} -> hash`): the strict browser adapter
  declares `receipt(txHash: string)`, while the engine passes an object. Previously this gave a silent substitution
  of the PREDICTED escrow address instead of the one from the receipt.
- `order.acceptCounterparty`: the point of an explicitly passed side is normalised symmetrically to the proven one —
  the same number in two forms no longer gives a false refusal.
- The Node test wallet gained **an explicit whitelist of test networks** (the local anvil): the engine's "production
  network" rule today does not trigger on any recorded network, because all have `escrow.mode: simulated`.
- **A BLIND TOKEN SUBSTITUTION** (`sdk/src/config.mjs`): there was a call `tokensOf(chain.chainId)` — a number where
  the engine expects a slug. The network was never found, and the engine silently returned the default network's
  tokens: ANY network got the `arbitrum-sepolia` list, while its own identifier stood in the response. The error was
  invisible — the list looked plausible. Now the network is looked up by number honestly, absence is a refusal, and
  the list is checked against the record of the network ITSELF.
- Checks: 191 (was 179). Breaking runs: substituting the escrow address instead of the receipt reddens the run;
  returning the previous tokens call reddens the check "no network gets the tokens of ANOTHER network" (the refusal
  report shows: `local-anvil` got `eth|usdc|weth` when its own were `eth`).
- A live run by the direct path: transaction `0x639b3657…5e06`, block 17, escrow `0x13d0da53…e9b1` taken from the
  receipt, and exactly the order amount lies on the escrow.
## 0.29.0 — 2026-10-01

The first LIVE run: the lock really goes on-chain.

- A new test-contour tool: `sdk/src/adapters/node-test-evm-wallet.mjs` — an EVM wallet for Node. The key comes ONLY
  from the environment or a file (never read from arguments), refusal on an unknown network, signing with its own key
  and reading the chain. This is a verification tool, not a path for production use.
- A new scenario `tools/live-lock-run.mjs` (23 checks): it runs a swap through the core, but with a REAL anvil — the
  node and the wallet are not substituted. Exactly two seams are substituted, both named: the recovery file's
  confirmation and the counterparty's side (the engine's builder builds it).
- Proof of the live run: transaction `0x11642a1a…47eb5`, block 9, status 0x1, input with the selector
  `createOrderAndFund`; the escrow address `0x35f4421e…c9f606` IS VISIBLE IN THE RECEIPT'S LOGS and matched the one
  the core named. Balances were checked against anvil before and after.
- A chain-read seam for Node: the `evmCall` option; without it the success path is unverifiable, because the engine's
  read requires the page's wallet.
- Fixed along the way: the guards were failing with a `TypeError` without a code — `preflight.mjs` reads the network
  as `config.evmNetwork`, while the configuration returns it as `settlement.chain`; the names were brought together
  in `index.mjs`.

### What the live run revealed (substitutions did not show this)

- **The receipt flows past the adapter contract:** `funding.js` calls `receipt({hash})` with an object, while the
  contract declares `receipt(txHash: string)`. A strict browser adapter would answer with a refusal, the refusal
  would be swallowed by the wait, and the escrow address would be SILENTLY substituted with the predicted one. That
  is, the declared guarantee "the address from the receipt" does not work in the browser today — and that is exactly
  why in the live run the adapter accepts both forms.
- **`acceptCounterparty` is asymmetric:** the proven point is normalised to the `0x` form, but the `edPub` of an
  explicitly passed side is not; the same number in different forms gives `quote-refused {step:"proof"}`.
- **The engine's points come without the `0x` prefix**, while the calldata encoder requires the prefix: the page
  normalises them at the boundary, the core does not.
- **The "production network" rule does not trigger on any recorded network:** all production networks have
  `escrow.mode: "simulated"`, so by the letter of the rule they are not production, and the test key would sign on
  them. The real line of defense today is the refusal on an unknown network.

### Core defects found by the run (not fixed in this PR, named)

- `swaps.start` calls `preflight(quote, {})` without the interface's data and counts `ok === false` as a refusal,
  whereas the engine locks the signature only at `blocks === true`. The start runs into "the amount is unknown"
  before any chain.
- `lock.factoryOf()` always returns `null`: it looks into a module where such a function does not exist.
- `lock.send` turns ANY error without a code into `server-unavailable`, so the real reason does not get through.
## 0.28.0 — 2026-10-01

The Monero balance and switching the wallet's network — the last two named gaps.

- `wallet.balances` for a Monero wallet takes the balance from the adapter (`unlockedBalance`) and returns **atomic
  units** (1 XMR = 10¹² piconero) with the named precision. There is no unit arithmetic of its own: the source is the
  same method the XMR withdrawal uses.
- `wallet.switchChain` goes **by the same path as the page**: `wallet_switchEthereumChain`, and on an unknown network
  (4902) — `wallet_addEthereumChain`, the network parameters taken from the engine's registry through the seam, not
  from a private table; a user refusal — `wallet-rejected`. **After the switch the network is re-read:** "switched" is
  the wallet's assertion, not a fact, and it cannot be trusted.
- The reason the switch is reproduced in the adapter, rather than taken from the engine: the engine's `switchChain` is
  bound to the page's provider, into which the adapter's provider cannot be substituted. Taking it as is would mean
  breaking both the SDK usage and the switching that works in the interface today.
- The virtual-machine name for Monero is `monero` (`XMR_VM`). There is no such name in the network registry (there it
  is evm, bitcoin, solana, tron), so it is declared in `wallet.mjs` as a constant and explained in a comment.
- Checks: 179 (was 172). Breaking run: removing the network check after the switch reddens the check
  "'switched' without a network change"; the file was restored byte for byte (the hash matched).
- A known gap, named plainly: **the Monero wallet as a full wallet-adapter is not done** — `moneroWallet` (for the XMR
  withdrawal) does not implement the wallet interface (connect/address/chainId/subscribe/driver). The checks use a
  substituted adapter. Working from the browser needs an adapter over monero-ts.
## 0.27.0 — 2026-10-01

The lock: the core really locks funds.

- `swaps.start` no longer throws `not-implemented { step: "lock" }`: the wallet comes from outside (`request.wallet`),
  the core calls the finished `lock.send`, waits for the receipt and takes **the escrow address from the receipt**,
  not from a prediction. After that the next step is named — `server` (stage 4).
- **Without a wallet — a refusal with a code, and nothing goes on-chain.** Without a confirmed recovery file the lock
  is not done either: a file with nothing to open it with is worse than no money on the escrow.
- `lock.send(request, wallet, deps)` gained the `deps.call` seam — without it the success path is unverifiable at
  all: the engine's chain read requires a connected provider, which bare Node does not have. Backward compatible.
- The lock terms are taken from `request.order` (eight fields the DLEQ proof is bound to), not from the record: at
  this point the record has no commitments and no claimer point. `amount` is already in wei.
- Checks: 172 (was 164). New: a lock without a wallet and without a file sends nothing; with a wallet — exactly one
  send, and **the escrow address is taken from the receipt, even when the prediction gives a different address**.
- An API-contract decision, said aloud: the wallet at `start` is passed inside the request itself (`request.wallet`),
  not as a second argument as in `lock.send`/`actions`. That way the request stays one object together with
  `onRecoveryFile`. If you want a uniform shape — it is a pinpoint edit.
## 0.26.0 — 2026-10-01

Checking the slots before signing — and the check that breaks it.

- `createActions({ call })`: what reads the chain is also a seam. This is not only for the checks: **the slot check
  and the signature must go one way**, otherwise part of the check goes past the wallet and part does not. Default —
  the engine's read.
- The check by a run covers THE VERY case that was named unclosed: **the slots on the chain are not the ones we
  assembled**. The composition matches, the values differ — so the order is foreign or substituted, and it must not be
  signed. The run confirms: there is no signature (`contract-reverted`), and nothing went on-chain.
- Why this is a separate check and not "obvious anyway": the check compares the order's points and commitments with
  what lies on the chain, and its refusal is the only thing between the signature and a foreign order. A mark on a
  foreign order allows a foreign address to take the settlement; claiming and refunding reveal your own half, and
  that is irreversible.
- The number of checks became 143.
## 0.26.1 — 2026-10-01

Fixing the signing-guards tooth after the extended seam.

- The `check-signing-guards` check looks in the flow's source for the SLOT CHECK before the claim and before the
  ready mark and makes sure its removal goes red. After the call gained a fourth argument (`deps`), the guard stopped
  finding the call and rightly cried out: "NOT FOUND in the source" and "removal does not go red".
- The expectation was updated and remained strict: the call must be a separate `await` line, and the seam (`deps`) is
  allowed. Otherwise the guard would go red from exactly what we were after — from the fact that the check went
  through the adapter.
- The run: `check-signing-guards` — 257 checks, 0 failed.
- A lesson for the future worth keeping: the guard has expectations about the TEXT of the call, and any signature
  edit must be accompanied by a run of exactly this guard, not just the profile suites.
## 0.25.0 — 2026-10-01

Order actions: marking ready, claiming, refunding — all through one wallet seam.

- `actions.markReady/claim/refund` — wrappers over the engine: the wallet comes as an adapter (`send`/`receipt`), the
  chain read is the engine's, refusals come as CODES (`bad-input`, `contract-reverted`), and the texts remain the
  interface's.
- **`expect` IS MANDATORY.** The slot check compares the order we assembled with what lies on the chain; without
  expectations there is nothing to compare against, and the signature goes out under an order whose commitments
  nobody checked. For the mark that is granting a foreign address the right to take the settlement; for the claim and
  the refund it is revealing your own half (irreversible). In all three cases the transaction still looks successful.
- The halves are also mandatory where they are revealed: `halfClaimer` on the claim, `halfLocker` on the refund.
- The engine's seam (`swapFlow`) was added to `engine.mjs` — the core keeps no path of its own to the order flow.
- The number of checks became 141. The check by a run also makes sure that none of the refusals REACHED sending.
- What the check does not yet do, and this is named: the case "the slots on the chain did not match the expectations"
  (a refusal before the signature when the slots match in composition but differ in value). This is the next step:
  there a stand-in chain reader with an exact slot composition is needed, and I do not want to pick it at random.
## 0.24.0 — 2026-10-01

The wallet seam was extended to the order actions (steps 1+2 of the plan).

- `orderLiveSlots`, `assertOrderSlots`, `markReadyOrder`, `claimOrder`, `refundOrder` accept `deps` with `call` and
  `send` (the defaults are as before). Now **all four steps** — lock, ready mark, claim, refund — can go through ONE
  wallet seam rather than partly past it.
- **The slot check was added to the refund** (`refundOrder`, when expectations are given). A refund REVEALS a half,
  that is, it is as irreversible as a claim: signing it under an order whose commitments we did not check is not
  allowed for the same reason as a claim. The expectations are optional for the sake of the previous calls; the core
  always passes them.
- Why this matters at all: the slot check goes in two stages (`assertOrderSlots` → `orderLiveSlots` → reading from the
  chain), and without the extended seam the read would keep going to the chain by its own path — half of the step
  through the adapter, half past it.
- The checks covering this already existed: `tools/check-atomic-flow.mjs` (26 checks) and the SDK suite (137). Both
  runs are green — the behaviour for the previous calls did not change.
## 0.23.0 — 2026-10-01

Sending the lock: the deadlines are checked before it, the wallet is an adapter.

- `lock.send(request, wallet)` — sending the lock. The chain work is done by the engine (`fundOrder`), and the wallet
  comes as an adapter: signing is possible only in it, and the core keeps no path into the chain of its own.
- **THE DEADLINES ARE CHECKED BEFORE SENDING, and the refusal names exactly the deadline**
  (`bad-input { field: "readyBy" }`). The point here is not tidiness: a transaction with violated deadlines LOOKS
  successful until the contract rejects it — and it will reject it later and more expensively. The check by a run
  makes sure that on such a refusal NOTHING went on-chain.
- The order terms and the sending name the same field differently (`amount` versus `amountWei`): the rules are checked
  on the sending form, the core normalises the names, and the rules stay with the engine.
- **The escrow address is taken from the receipt, not from a prediction:** a prediction could diverge from what was
  actually created, and it would diverge silently.
- The EVM wallet role accepts `gas`: every contract call (lock, ready mark, claim, refund) has its own estimate, and
  it comes from the engine's EVM layer together with the calldata.
- The number of checks became 137.
## 0.22.0 — 2026-10-01

The lock terms: assembled and checked BEFORE sending.

- `lock.terms(request)` — the order terms for the contract. They are assembled by the ENGINE
  (`www/js/evm/escrow.js`, `orderTerms`), because the contract sets the rules; the core has no copy of the rules — a
  copy would drift from the contract right where the error is visible only as a rejected transaction.
- Refusals come as CODES: `bad-input { field: "readyBy", why: "not-in-future" }`, `{ field: "t1",
  why: "not-after-readyBy" }`, and incomplete terms name the missing fields. The interface need not parse foreign
  texts, and we need not repeat their wording.
- `lock.factoryOf(chainSlug)` — the escrow factory address by the same path as the engine's: the core keeps no address
  list of its own.
- What is NOT here, and this is named: the sending itself. It needs an EVM wallet (the `send`/`receipt` role already
  exists) and a call to `fundOrderLive` from the engine's EVM layer — the next step, not covered by a stub.
- The number of checks became 135.
## 0.21.0 — 2026-10-01

Sending a transaction and the receipt — what is indispensable for locking funds.

- `WalletAdapter.send({ to, data, value })` — sending a leg transaction. For EVM this is `eth_sendTransaction` with
  `{ from, to, data, value }` (the amount in wei, hexadecimal), the response — the transaction hash. Without a
  connected wallet — the refusal `wallet-not-connected`, not sending "into the void".
- `WalletAdapter.receipt(txHash)` — the receipt by hash (`eth_getTransactionReceipt`).
- **THERE IS DELIBERATELY NO POLLING INSIDE THE ADAPTER:** `receipt` asks ONCE and returns the receipt or `null` if
  the transaction is not in a block yet. The waiting policy (how long, how often, what on refusal) is set by the
  caller: a policy of its own inside the adapter would mean two calls wait differently.
- The check by a run: the adapter calls EXACTLY those methods and with those arguments — the sender, the recipient,
  the data and the amount in wei; the receipt by hash is returned as is; a receipt without a hash — a data error.
- The number of checks became 131.
## 0.20.0 — 2026-10-01

The heavy run of the counterparty's side with a real DLEQ proof.

- `tools/check-sdk-order-proof.mjs` — a SEPARATE run, not part of the shared suite: the proof computation takes
  seconds (the measurement in the output: ~3.6 s and ~3.2 s), and in the battery it would slow down every edit.
- Three things are checked, and all three are about money: a real side for THESE terms is accepted; **a real side for
  OTHER terms is rejected** (the proof is bound to the order context); **a substituted half with a foreign proof is
  rejected** (the proven point must match the one that will go into the contract).
- All three checks go through the SDK facade (`sdk.order.verifyCounterparty`), that is, the path the interface uses is
  checked, not the engine's internals.
- The shared suite still has 127 checks: the heavy run is deliberately not part of it and is started separately
  (`node tools/check-sdk-order-proof.mjs`).
## 0.19.0 — 2026-10-01

The counterparty's side and the joint address — what is checked BEFORE signing.

- `order.context(terms)` — the order context string (`arrakis-order-v3`, the fields and order taken from the engine
  module). The same context the quote signature is bound to.
- `order.verifyCounterparty({ side, order, sealed?, ownEncPriv? })` — TWO mandatory checks in one engine call: the
  proof stands in the context of THIS order and the proven ed25519 point matches the one that will go into the
  contract. It did not pass — `quote-refused { step: "proof" }`, not a string.
  Why the second one: without it the counterparty could prove one point and substitute another. On our side
  everything would look sound, and the discrepancy would surface when claiming the XMR, with nothing left to fix.
- `order.jointAddress({ ownSpendHalf, ownViewHalf, otherSpendPoint, otherViewPoint, network })` — the joint Monero
  address by the same encoder as the wallet's: a second one would drift from the first right where the error is
  visible only by sending XMR.
- There is no cryptography of the core's own: the engine does everything, the core passes the primitives and turns
  the verdict into a CODE.
- What is deliberately ABSENT from the checks: a positive case with a real DLEQ proof. It takes seconds and would
  slow the whole suite; its place is a separate run on the live contour. Here is checked what must be cheap and
  breaks silently: garbage is rejected with a code, not a crash; incomplete terms — a data error; the joint address
  needs both your half and the other's point.
- The number of checks became 127.
## 0.18.0 — 2026-10-01

Binding the quote to OUR order terms — the second half of the same rule.

- The signature confirms the provider signed THIS quote, but not that it is about our swap. We are responsible for
  the binding: `quotes.firm` computes the context string from OUR terms with the engine module (`orderContextString`,
  format `arrakis-order-v3`) and requires the provider to return exactly it. There is deliberately no copy of the
  format in the SDK: a copy would silently drift from the protocol — I already proved that on myself by guessing the
  field list.
- It did not match — `quote-refused { step: "context", why: "other-terms" }`. There is no context string at all —
  also a refusal (`why: "not-reported"`): there is nothing to check the binding with, and silence is not consent. The
  same rule as with the signature flag.
- Incomplete order terms — `bad-input { field: "order" }`: a data error, not a provider refusal.
- THE ORDER OF THE GATES: signature first, then binding — so a refusal names the nearest reason.
- The fields and their order are part of the protocol (`chainId, factory, locker, claimer, amount, readyBy, t1,
  salt`): rearranging them would change the context and instantly devalue all issued quotes.
- The number of checks became 122.
## 0.17.0 — 2026-10-01

A firm quote for an order — and why the backend's silence is not counted as consent.

- `quotes.firm({ providerId, order })` works: POST to `routes.orderQuote` (default `/order-quote`) with the body
  `{ providerId, order }` — the same path and body as the engine's (`requestOrderQuote`). Before this the facade
  answered `not-implemented`.
- **A quote is accepted ONLY with a confirmed signature.** It carries a commitment under keys, so an unverified
  signature is not "probably fine". The backend verifies the signature (it holds the provider's key) and reports the
  result in a field; on our side it remains not to mistake silence for consent: **a missing flag counts as an
  unverified signature** just like `false`.
- The different refusal reasons are named differently: `why: "not-verified"` — the backend checked and it did not
  match; `why: "not-reported"` — nothing was said about a check. For the interface these are different pieces of
  advice.
- The number of checks became 119.
## 0.16.0 — 2026-10-01

The swap record and our order side — the start of the second half of the work (the swap).

- `sdk/src/record.mjs`: `createRecord` creates the swap record (the engine's `createSwap`) and puts OUR order side
  into it — a spend-key half, a view-key half and their points. The field names are the ones the engine reads them by
  (`half`, `viewHalf`, `ownSpendPoint`, `ownViewPoint`): otherwise the recovery file would end up without halves, and
  its own validator would reject it — rightly.
- `swaps.start` creates the record itself if the interface did not bring its own, and **goes further not into the file
  but into the order**. This is not a rearrangement for convenience: the counterparty's halves and the open points,
  without which the file is empty, appear exactly at the order step (clarified against the engine's code in 0.8.1).
- Naming honestly: the DLEQ proof is bound to the ORDER CONTEXT (the terms, deadlines, salt, escrow address,
  chainid), and the terms do not exist before a firm quote. So `start` reaches the order step and names it
  (`not-implemented`, `step: "order"`, `missing: ["counterparty-half"]`, `swapId`).
- The first run of the new check went red twice, and both times for a reason: the checks were written for the previous
  behaviour, and the code itself was failing with "Cannot access 'record' before initialization" — the module import
  was named the same as a variable inside `start`. This is visible only by a run.
- The number of checks became 111.
## 0.15.0 — 2026-10-01

The withdrawal mark — and why it cannot declare the withdrawal unsuccessful.

- `sweep.run`, after sending, tells the service about the withdrawal: POST to `routes.swept` (default
  `/swaps/{id}/swept`) with the body `{ txid }` — the same path and body as the sweep page. As a result the `reported`
  flag appeared.
- **THE REPORT DOES NOT AFFECT THE TRANSFER.** The XMR is already on the network; a failed report gives
  `reported: false`, so the interface offers to report again. Declaring such a withdrawal unsuccessful would mean
  lying about money, so the check by a run watches exactly this: on a service refusal the withdrawal stays successful
  and the transactions are returned.
- The report is made only when there is both a swap and a transfer hash: there is nothing to report — we do not
  report.
- The number of checks became 111.
## 0.14.0 — 2026-10-01

The withdrawal keys from the revealed half — with the check the contract cannot do.

- `sweep.keys({ file, passphrase })` assembles the spend key and the view key: 64 hexadecimal characters, byte order
  as in Monero (little-endian — the same way the engine returns them).
- **The check is mandatory and is done before any syncing**: `(s_a + s_b)*G` must match the order's public spend key.
  The contract cannot check this — it only makes sure the hash of the revealed half matched the commitment, and there
  is no ed25519 in EVM. A half from another order — the refusal `bad-input { step: "verify" }`, not an attempt to
  send. The check by a run builds REAL halves and makes sure a foreign one is rejected.
- "Not revealed yet" is a state: `bad-input { field: "revealedHalf", why: "not-revealed" }`. No one has the spend key
  before the reveal.
- The halves' math is taken through the engine's seam (`halves`, `halvesSweep`), and the primitives — from the core:
  it is verified by a run that `(a+b)G == aG + bG` on these primitives.
- The number of checks became 108.
## 0.13.0 — 2026-10-01

The counterparty's revealed half — from the chain via the app.

- `sweep.plan` asks the app for the half **by the same path and body as the sweep page**: POST to
  `routes.revealedHalf` (default `/escrow/revealed-half`) with the body `{ network, address }`, where `address` is the
  **escrow** address, not the Monero address (verified by reading the page's code). The `revealedHalf` flag appeared
  in the plan.
- **"Not revealed yet" is a state, not an error.** The half is published by the settlement that moves the ETH (a
  claim or a refund); before that no one has the spend key. So the app's refusal and "not revealed" both give
  `revealedHalf: false` and `missing: ["revealed-half"]`, not an exception.
- The transport was taught the method and the body: `json(path, { method, headers, body })`. Without this a POST with
  a body would silently leave as a GET, and the app would answer with a refusal to a request it did not understand —
  the check catches this.
- What is not there yet, and this is named: the derivation of the spend key from the half itself
  (`spendKeysFromRevealedHalf`, together with the mandatory check `(s_a + s_b)*G` against the order's key) — the next
  step.
- The number of checks became 104.
## 0.12.1 — 2026-10-01

The "refusal, not a breakdown" check — in the wake of a manual merge.

- A manual branch merge left an unnamed object in `sweep.mjs`, and `sweep.run` was failing with a `ReferenceError`
  (`api is not defined`) — that is a **breakdown, not a refusal**. The neighbouring check then went red not for its
  own reason, and the cause had to be reached separately.
- A new check walks EVERY public method (18 calls) with deliberately invalid arguments and requires the answer to be
  a value or an `SdkError` with a code. Any other error (`TypeError`, `ReferenceError`) is a breakdown and is named
  aloud, with the method's name.
- Along the way the check asserts that the surface was really walked (not "a couple of methods"): otherwise the check
  would silently degenerate into an empty one.
- The number of checks became 98.
## 0.12.0 — 2026-10-01

Addresses and paths are set from outside. The default is our service and our explorers.

- `endpoints: { explorer: { evmTx, evmAddr, evmName, xmrTx }, rpc: { evm, monero } }`: the defaults are taken from
  the network registry (`explorerTx`, `explorerAddr`, `explorerName`, `rpcUrl`), the options override them.
- `routes: { swaps, revealedHalf, swept }` — **the paths are named by names, not by strings in code**:
  `config.route("swept", { id })` substitutes and encodes the parameter. An unknown name — `bad-input`: a typo must
  not silently fall back to the default.
- A RULE: **addresses are configurable, not checks**. Your own API, your own node, your own explorer, foreign paths —
  fine; the pre-signature guards (the price, the amount coverage, the token allowance, the deadlines from the chain)
  stay enabled under any configuration. Otherwise "maximum configurability" would become a way to switch the checks
  off with a single field. The check by a run watches exactly this: the list of checks does not change on an override.
- `sweep.plan` goes by the named path, so changing the host or using a third-party server is an edit of an object, not
  a fork of the core.
- The number of checks became 88.
## 0.11.0 — 2026-10-01

The XMR withdrawal as a whole: the wallet comes as an adapter, the core holds the order.

- `sweep.run({ file, passphrase, to, connectWallet })` works: plan -> wallet -> sync ->
  free remainder -> **sign WITHOUT sending** (`sweepUnlocked({ relay: false })`) -> sending (`relayTxs`) -> closing.
  The order is checked by a run against a substituted wallet.
- **An empty remainder stops the withdrawal BEFORE signing** (`insufficient-funds`): otherwise the wallet would sign a
  transaction for zero, and the refusal would look like success. The check watches both this and the fact that there
  was no signature-with-sending at zero at all.
- `moneroWallet` in `@ninsei-labs/sdk/adapters`: the Monero wallet role over the library the page provides. The method
  names are the ones the sweep page already calls on monero-ts (`sync`, `getUnlockedBalance`, `sweepUnlocked`,
  `relayTxs`, `close`), so the core stays without DOM and without a 3.6 MB worker.
- A half-adapter is rejected BEFORE opening the wallet and names which methods are missing.
- Adapter refusals — with codes, without user-facing phrases (this is checked by machine across all of `sdk/src`).
- The number of checks became 89.
## 0.10.0 — 2026-10-01

The XMR withdrawal (what the sweep page does) — the surface in the core. The user's requirement: the SDK must make
it possible to run the whole swap fully and programmatically, including the withdrawal.

- `sweep.plan({ file, passphrase })` works: it decrypts the recovery file, checks the composition, takes the joint
  Monero address, asks the app for the restore height BY ADDRESS (exactly as the sweep page does — `GET /swaps`, the
  field `restoreHeight`) and says with codes what is missing: `restore-height`, `spendable`, `revealed-half`. The
  withdrawal steps are named: `unlock`, `sync`, `sweep`, `relay`.
- An unavailable app is not a refusal: the plan is returned, and the missing height is named in `missing`. Silent
  emptiness here would be worse than a refusal: the person would not know the withdrawal will not go.
- `sweep.run(...)` is named honestly: it needs a Monero wallet adapter (`moneroWallet`), because syncing,
  `sweepUnlocked` and `relayTxs` live where there is WASM. The core stays without DOM and without the 3.6 MB worker.
- The number of checks became 83.
## 0.9.0 — 2026-10-01

Atomic swap primitives — from the same npm packages as the page bundle (the user's decision: do not drag a hashed
build artefact into the core).

- `sdk/src/primitives.mjs`: `ed25519`, `secp256k1`, `keccak256`, `sha3_512`, `randomBytes` and the `primitives` set
  in the shape `createOrderBuilder` expects. The order-side build modules do not import the primitives — they arrive
  as parameters, so the core can return its own.
- **keccak_256 is taken from the curves-and-hashes package, not from the separate `keccak256`.** That one accepts only
  a Buffer of its own instance and refuses `invalid type` on bytes from another module (verified by a run). The value
  is checked against a known one: keccak256 of the empty string =
  c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470.
- The check distinguishes keccak256 and SHA3-512 on values: the commitment for a half is computed with keccak256 (as
  in Solidity), the proof — SHA3-512. Swapping one for the other looks like a typo and costs a swap.
- The number of checks became 75. What this check does NOT assert, and this is said aloud: the compatibility of the
  set with the side builder (`createOrderBuilder`/`newSide`) — the next step, not a claimed property.
## 0.8.1 — 2026-10-01

The start step order was corrected against the engine. The key halves (`spendHalf`, `viewHalf`, the counterparty's
open points) are generated by the ORDER (`www/js/atomic/order-worker.js`, `createOrderBuilder`; in the engine they are
fetched by `halvesWalletOf`), so the recovery file cannot be assembled before the order. The order: guards -> swap
record -> order -> recovery file and confirmation -> LOCKING THE FUNDS -> server -> watch. The property "funds are not
locked before the file's confirmation" did not change.

## 0.8.0 — 2026-10-01

The recovery file and the confirmation gate — for real, not with a stub.

- `swaps.start` performs steps 2 and 3 for real: it assembles the file's passport (`buildPayload`), CHECKS it before
  the person (`validatePayload`), encrypts it with the passphrase (`createRecoveryFile`) and hands the interface
  `{ name, contents }`. A file that will not open is worse than no file: it will be relied upon.
- A passphrase shorter than 12 characters is not accepted (`bad-input` with `{ field: "passphrase", min: 12 }`): a
  file with a weak passphrase is a file strangers will open.
- THE GATE: until `onRecoveryFile` returns `true`, no action that locks funds is performed. The person's refusal and
  silence are `recovery-declined`, not consent.
- There is no swap record yet: only the interface with a browser wallet can do it. It arrives in `createSwaps` from
  outside (`createRecord`), so the whole path AFTER it is written and checked already now.
- The number of checks became 69. The key new one: the file handed to the person is decrypted back with its own
  passphrase and carries the halves (version 3) — that is, the file really is a file, not a string of plausible
  length.

## 0.7.0 — 2026-10-01

Network -> virtual machine -> driver.

- The SDK keeps no network table: the source of truth is the engine's registry (`CHAINS` in
  `www/js/core/config.js`). `vmOfChain(chainId)` returns the network's `vm`, `legForChain(chainId)` — the leg driver
  for it.
- A network without a driver is a NAMED refusal `not-implemented` with `{ surface: "legs", vm, implemented: [...] }`:
  you can see which virtual machine is not supported and which are. "Silently assumed EVM" is forbidden, and this is
  checked across the WHOLE registry: every network either gets a driver or is refused with the vm named. Right now the
  registry has 11 networks: the EVM ones are supported, bitcoin/tron/solana are refused by name.
- An unknown network — a separate code `bad-input` (this is a data error, not an unfinished capability).
- In the swap state `counterparty.vm` is taken from the registry; for an unknown network — `"unknown"`, not the
  network's name and not a guess "probably EVM".
- The number of checks became 63. Along the way: the SDK copy in the breaking runs gained the engine seam with
  absolute paths (otherwise relative imports from the copy's directory do not find `www/js`) — exactly why the seam is
  made as a single file.

## 0.6.0 — 2026-10-01

Swap state outwards and the start order. The first step of stage 2.

- `swaps.list()` and `swaps.get(id)` work: swaps are raised from the core's storage, that is, after a page reload, not
  from memory. The engine's record is translated into contract names (`toState`): the direction, the amounts, the
  steps, the deadlines, the counterparty's leg, the allowed actions, what is simulated, the terminal state.
- The steps in the contract begin with `awaiting_funding`, which is not in the engine (the engine considers the swap
  already created from the `funded` step) — waiting for payment is a state the interface must show.
- The step gained a `failed` flag (the maker did not lock the XMR): the interface draws a failure, not "still running".
- `swaps.start(request)` holds the step order: guards → record and recovery file → the person's confirmation → order
  and halves → server → watching the Monero address. It is checked that a guard's refusal stops the swap WITH ITS OWN
  CODE, that before the refusal the file is not shown to the person, that without the file handler the swap does not
  start at all (`bad-input`), and that on a clean guard report the start reaches exactly the record-creation step,
  naming the unclosed step (`not-implemented`, `step: "create-swap"`, stage 2).
- What is NOT in this release, and this is named: creating the swap record, the order and its halves, sending to the
  server and the watch — they require a browser wallet and are done in stage 2 in full.
- The number of checks became 57.

## 0.5.0 — 2026-10-01

Storages — outside, like everything else. The first DOM seams of the engine were removed.

- `www/js/core/store.js` (the state of unfinished swaps) and `www/js/evm/auth.js` (the agent session) accept a storage
  adapter (`get`/`set`/`remove`). By default — web storage, if it is present in the environment, otherwise process
  memory: the module must load both in Node and in the SDK, which promises "no DOM". Silently not saving is not
  allowed — an unfinished swap would be lost after a reload.
- `www/js/evm/session.js`: subscribing to window events (`pageshow`, `visibilitychange`) is done only where there is
  a window. Previously it stood without an environment check, and the module failed on load in Node — that is, it
  broke everything that pulls it in.
- The `storage` option in the SDK is no longer a promise in the types: the storage brought by the interface becomes
  the core's storage (both swaps and the agent session).
- The number of checks became 44: the core's storages load in Node without DOM, the state is saved to the substituted
  storage, clearing it wipes it, an incomplete adapter is rejected, a storage refusal on write does not break the
  engine, and the storage from the SDK's options reaches the core.

## 0.4.0 — 2026-10-01

Balances and the route-provider registry.

- `wallet.balances(tokens?)` works: the native coin via `eth_getBalance`, tokens via `balanceOf` in `eth_call`. The
  selector `0x70a08231` is not "from memory": it is checked against the node's registry (`rfq/evm.mjs`) by a check,
  and an SDK copy with a substituted selector reddens it. `decimals` are taken from the registry; the chain's answer
  carries only the number in minimal units.
- An unread balance comes as `null`, not zero (zero would look like an empty wallet). On a foreign network the balance
  is not read at all: the code `wrong-chain`. Without a wallet — `wallet-not-connected`, an unknown token in the list
  — `bad-input`.
- **The route-provider registry** in the EVM driver: `routeProviders()` / `routeProviderFor(id)`, a requirement for a
  provider — `id`, `kind`, `plan(...)`. One is declared today: `declared` (our declared routes; execution — stage 3).
  An external aggregator (1inch and the like) is added by a file and a line in the registry, and the pre-signature
  guards stay shared by all providers.
- The order of preference comes through options (`routing: { prefer: [...] }`) and is checked against the registry: an
  unknown identifier — `bad-input`, not "we'll try and see". One provider beating another is set explicitly, not by
  whoever answered over the network first.
- The number of checks became 38 (13 breaking runs): reading balances with a substituted provider, the address word
  in the calldata, refusals on a foreign network and an unknown token, the completeness of the provider registry, a
  refusal to an unknown provider, and a breaking run on a half-added aggregator.

## 0.3.0 — 2026-10-01

Live indicative quotes: `quotes.watch` works.

- The SDK's own quote client (the package must work without `www/js`): parsing the book in three envelope forms, the
  row's two rates, zero as "no direction", the lifetime from its own mark, snapping the size to the provider's grid
  down. For now the demo screen computes with its own copy: it is a test bench.
- `quotes.watch({ direction, token, amount }, onSnapshot)` — the subscription; the last one to unsubscribe stops the
  polling. `quotes.snapshot()` returns the last snapshot without waiting.
- The snapshot was extended: `size`, `unit`, `sizeCode` (`bad-size` | `below-min` | `above-max` | `no-offer`), `seq`,
  `offers`, `refused` (the codes `malformed` | `disabled` | `stale`), `references`, `ok`, `error.code`. A connection
  refusal is not replaced with past numbers: `ok` is cleared, `error.code` names the reason.
- `config.limits.quotePollMs` and `httpTimeoutMs` are taken from the engine's settings, not from numbers in the SDK.
- The number of checks became 25 (9 breaking runs), among the new ones: the book's rules and the derivation of numbers
  on fixtures, a removed division-by-zero guard (the copy goes red), a removed quote-lifetime check (the copy goes
  red), the absence of a market named by a code, not zero.

## 0.2.0 — 2026-10-01

The settlement network is named by the pair "network + virtual machine", the wallet is connected by an adapter, and
the swap state by a leg role. This is preparation for Tron and Solana (the first expected extensions) without
rewriting the core.

**Breaking changes (before 1.0 we bump the minor):**

- `evmNetwork: "arbitrum-sepolia"` → `settlement: { chain: "arbitrum-sepolia", vm?: "evm" }`. `vm` may be omitted —
  it is taken from the engine's network registry, but a foreign one cannot be substituted: a network that has no leg
  driver answers `not-implemented` with the fields `{ surface: "settlement.vm", vm, implemented }` instead of being
  silently assumed EVM.
- `wallet.use(eip1193Provider)` → `wallet.use(adapter)`. A ready-made EVM adapter: `evmWallet(provider)` from
  `@ninsei-labs/sdk/adapters`. A bare provider is no longer accepted: substituting the adapter with magic means
  hiding from the interface what exactly it connected. Another VM's adapter will be a separate export of the same
  directory.
- In the swap state the field `evm: { escrow, status, txs }` → `counterparty: { chain, vm, leg, status, txs }`. The
  word "escrow" is about the EVM implementation, not the role: Tron and Solana will have their contract, Bitcoin — a
  script.
- `sdk.config.evmNetwork` → `sdk.config.settlement.chain` (+ `sdk.config.settlement.vm`); every network in
  `sdk.config.chains` gained a `vm` field.

**New:**

- The leg driver registry `sdk/src/legs/` (`vm → driver`) and a requirement for a driver: `vm`, `walletChainId`,
  `sameChain`. Adding Tron or Solana — put a file next to it and register it; the quotes, the Monero leg and the state
  machine do not change.
- The `sdk/src/adapters/` directory — the only place allowed to know about the environment: `evmWallet` (EIP-1193),
  `localStorageAdapter`, `memoryAdapter`.
- `wallet.driver()` in the contract: what the adapter signs and reads the chain with (for EVM — the provider). Needed
  by the leg driver; by the interface — only if it wants to hand it to its own extension.

**Checks:** 18 (was 10), of which 7 breaking runs. Added: the completeness of the driver registry, a refusal of a
network without a driver with the vm named, a breaking run on a half-added driver, connecting an adapter of any origin
by interface, a refusal of a foreign-vm adapter, a refusal to a bare provider.

## 0.1.0 — 2026-10-01

The first release: the contract and the skeleton.

- `index.d.ts` — the API contract: options, configuration, wallet, quotes, checks, swap, recovery, sandbox, code
  tables. This is what the interface can lay out screens against.
- Implemented and works: `config` (networks, tokens, limits, codes), `wallet` (an EIP-1193 provider from outside),
  `preflight` (the engine's guards, codes instead of text), `recovery.open`, `sim` (sandbox scenarios and clock).
- Declared, but answering with the code `not-implemented`: `quotes.firm`, `swaps.*` — these are stages 2 and 3: they
  require the quote engine and the swap orchestration to move under `sdk/` (right now they live in `www/js` and are
  loaded by relative paths through `sdk/src/engine.mjs`).
- The invariants are checked by machine (`tools/check-sdk.mjs`): the SDK loads in bare Node without DOM, its exported
  surface matches `index.d.ts`, the check codes cover all the engine's guard kinds, and the SDK code has no
  user-facing strings.

## 0.0.1 — 2026-10-01

- The `sdk/` directory, created at the interface's request (issue #32).
