# Monero block batch parser

`engine/monero/blocks-parser/` is a pure JavaScript decoder for the binary response of a Monero daemon's
`POST /get_blocks_by_height.bin` route. It replaces one `get_block` plus `/get_transactions` round trip per block
with one request for up to 20 blocks, while keeping every block, transaction body and miner transaction tied to its
block hash.

## Route and upstream source

- Route: `POST /get_blocks_by_height.bin` (the daemon also registers `/getblocks_by_height.bin`).
- Request body: an epee portable-storage map with the single field `heights` (`uint64` array); the SDK encodes it
  with `encodeBlocksByHeightRequest(heights)` and sends it with `Content-Type: text/plain`, so a browser avoids a
  CORS preflight.
- Response body: an epee portable-storage map (`status`, `untrusted`, `blocks[]`); each block entry carries the
  cryptonote block blob (header, miner transaction and transaction hashes) and the matching transaction blobs.
- Upstream registration and handler: Monero `v0.18.5.5`, `src/rpc/core_rpc_server.h` lines 105-106 and
  `src/rpc/core_rpc_server.cpp` lines 812-816:
  <https://github.com/monero-project/monero/blob/v0.18.5.5/src/rpc/core_rpc_server.h#L105-L106>,
  <https://github.com/monero-project/monero/blob/v0.18.5.5/src/rpc/core_rpc_server.cpp#L812-L816>.
  The route is not marked deprecated or for removal at that release.

## What the decoder does

`decodeBlocksResponse(bytes, { includeMinerHashes })` reads:

- the block header, miner transaction and transaction hashes of every block;
- every transaction blob (v1 and v2, RingCT types 0 through 6);
- the block identifier from the header, transaction tree root and length-prefixed hashing blob, including the
  Monero block `202612` consensus exception;
- every transaction hash and binds each transaction body to its block's `tx_hashes` entry.

It performs no network requests and makes no arrival or absence decision. A malformed, truncated, duplicate,
unsupported or hash-mismatched answer throws `ParserError` with a machine-readable `code` (and an offset where
useful). The response shape follows monero-ts `binaryBlocksToJson`:

```js
{
  blocks: [/* block JSON, including miner_tx and tx_hashes */],
  txs: [[/* transaction JSON for each block */]],
  block_hashes: [/* block identifiers */],
  status: "OK",
  untrusted: false,
  miner_hashes: [/* only when includeMinerHashes is true */],
}
```

Limits are enforced before allocation: `MAX_TX_BYTES` (1,000,000), `MAX_BLOCK_BYTES` (4 MiB),
`MAX_RESPONSE_BYTES` (16 MiB), a 2,000,000-byte total `extra` budget per multi-block response (a single block uses
the 4 MiB block budget), and Monero's vin, vout and key-offset caps. When a batch answer exceeds the response cap or
the total `extra` budget, the parser marks the error with `batchLimit: true` and the SDK retries the requested heights
in smaller contiguous parts. A single block gets a block-sized extra budget so a valid block over the batch budget is
still read. `untrusted` is returned as a real boolean; a string value is refused with `bad-bool`.

## FCMP++ / Carrot boundary

The decoder covers the transaction format of the current release line: RingCT types 0 through 6 and the
legacy output variants. FCMP++ transactions are not decoded yet:

- RingCT type 7 is refused with `bad-rct-type` (`unsupported RingCT type 7`);
- a version 2 output carrying tag `0x01` is the Carrot output variant, and is refused with `bad-output-type`
  instead of being read as the old `txout_to_scripthash` variant;
- a version 1 `txout_to_scripthash` output remains readable.

The boundary is fail-closed: a batch containing an FCMP++ transaction fails with a `ParserError` and is never
reported as an empty range or as a partial block.

## SDK integration and switch

The recovery reads use a block-read strategy selected by `blockRead`:

| Value | Behaviour |
| --- | --- |
| `"batch"` (default) | `/get_blocks_by_height.bin`, up to 20 blocks per request |
| `"single"` | The legacy `get_block` + `/get_transactions` JSON walk |
| omitted | `"batch"` |

`blockRead` is available on `readRecovery`, `readRecoveryWitness`, `readWithdrawalCheck` (full-read fallback),
`verifyRecovery` and the arrival requests that call them. An unknown value is `bad-input { field: "blockRead" }`.

- **No silent fallback.** A node that does not answer the batch route, or answers it in part, produces an
  incomplete read with a named failure (`http`, `partial-answer` or `bad-answer`). It is never treated as an empty
  range and never switches to the legacy path by itself.
- **Whole blocks only.** The SDK validates the block hash, parent link, transaction count, every transaction hash,
  the miner transaction hash, the requested height of every block (the miner transaction's genesis height must
  match the request, so a linked range shifted to another height is a failed read) and the absence of a miner
  transaction inside `tx_hashes`. The miner transaction is passed through the same scanner as ordinary
  transactions.
- **Caller fetch and bytes.** A caller-supplied `fetch` used by arrival or recovery reads must return the raw body
  as bytes: `arrayBuffer()` or a readable `body` stream. A fetch that returns only JSON/text fails binary batch
  reads with `bad-answer`; pass `blockRead: "single"` only when a legacy JSON transport is intentional.
- **Witness windows.** `readRecoveryWitness` still requests whole 20-block grid windows only. A batch request
  starts at the window start and covers the window; a split into 20-block chunks never starts or ends inside a
  window.
- **No wallet library.** The decoder imports only `@noble/hashes/sha3.js`, a dependency the SDK already uses.
  Neither `monero-ts` nor WASM is loaded by the arrival check; `monero-ts` is a devDependency used only as the
  oracle in the parser tests.

## Tests and fixtures

- `tools/check-monero-blocks-parser.mjs` runs the parser tests and the monero-ts oracle tests.
- `tools/check-recovery-batch.mjs` drives the real binary fixture through the SDK's `readRecovery` and
  `readRecoveryWitness`, compares the batch answer with the legacy answer, checks the recorded request bytes
  (`tools/fixtures/monero-blocks-parser/req20.bin`) and checks partial, truncated and unreachable batch failures.
- Fixtures in `tools/fixtures/monero-blocks-parser/` are real daemon answers: stagenet `2271600..2271619` (20
  blocks), stagenet genesis `0..2`, stagenet `1100000..1100009` (RingCT type 5), mainnet `1150008` (v1 transfer),
  mainnet `1300000` (types 1-2), `1700005` (type 3), `1800000` (type 4), `202612` and the recorded 20-height
  request. `manifest.json` records heights and SHA-256 checksums.

## Benchmarks

Decoding only (module loader and fixture fetch excluded), measured on 14 December 2026 on a Windows development
machine with Node `v25.9.0` and headless Chrome at `BENCH_CPU_RATE=6`; median of 11 runs in Node and 9 in Chrome.

### Node

| Fixture | Blocks | Txs | Bytes | Median | Max | MB/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `stagenet-20.bin` | 20 | 10 | 23,483 | 2.93 ms | 5.35 ms | 7.64 |
| `stagenet-genesis-3.bin` | 3 | 0 | 854 | 0.17 ms | 0.62 ms | 4.67 |
| `stagenet-type5-10.bin` | 10 | 29 | 50,715 | 3.58 ms | 7.09 ms | 13.50 |
| `mainnet-v1-transfer.bin` | 1 | 3 | 2,553 | 0.16 ms | 0.19 ms | 15.22 |
| `mainnet-type1-2.bin` | 1 | 3 | 39,598 | 0.73 ms | 0.92 ms | 51.96 |
| `mainnet-type3.bin` | 1 | 9 | 34,899 | 1.11 ms | 1.67 ms | 29.91 |
| `mainnet-type4.bin` | 1 | 2 | 5,552 | 0.20 ms | 0.26 ms | 25.90 |
| `mainnet-block-202612.bin` | 1 | 513 | 73,079 | 6.89 ms | 8.97 ms | 10.11 |

### Headless Chrome, CPU 6x

| Fixture | Blocks | Txs | Bytes | Median | Max | MB/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `stagenet-20.bin` | 20 | 10 | 23,483 | 31.5 ms | 43.3 ms | 0.71 |
| `stagenet-genesis-3.bin` | 3 | 0 | 854 | 1.8 ms | 2.8 ms | 0.45 |
| `stagenet-type5-10.bin` | 10 | 29 | 50,715 | 33.2 ms | 41.9 ms | 1.46 |
| `mainnet-v1-transfer.bin` | 1 | 3 | 2,553 | 2.2 ms | 2.8 ms | 1.11 |
| `mainnet-type1-2.bin` | 1 | 3 | 39,598 | 8.3 ms | 9.2 ms | 4.55 |
| `mainnet-type3.bin` | 1 | 9 | 34,899 | 12.7 ms | 14.3 ms | 2.62 |
| `mainnet-type4.bin` | 1 | 2 | 5,552 | 2.4 ms | 4.0 ms | 2.21 |
| `mainnet-block-202612.bin` | 1 | 513 | 73,079 | 69.7 ms | 95.8 ms | 1.00 |

In the phone-profile spike (240 ms latency, 1.6 Mbit/s, CPU 6x, 151 stagenet blocks), the 20-block batch took
9.0-9.8 s and 8 batch POSTs against 64.6-66.3 s for the per-block JSON walk; binary decoding was 2.9-3.3 s of that
browser CPU. The parser in the SDK worker removes the main-thread blocking: the same 151-block range measured
7.0 s with `longTaskMs: 0` on the page. Compare trends between runs; hardware and throttling dominate absolute
numbers.
