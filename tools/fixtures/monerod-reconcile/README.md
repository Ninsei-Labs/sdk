# Reconcile answers recorded from monerod

The answers in this directory are raw responses captured from running monerod nodes. `tools/check-sweep-reconcile.mjs`
and the node-answer guards serve them unchanged; no field is rewritten by hand.

## Restricted stagenet answers

Recorded on 2026-12-08 from `https://stagenet.xmr.kernal.eu:38089` (monerod v0.18.5.4, stagenet, restricted RPC).

| File | Request | Meaning |
| --- | --- | --- |
| `present-block.json` | `get_transactions {txs_hashes: ["fe8e3c3a10d65933fb50bb7fd3e1e67dbaba67b8e44ccf1244f9f320e0b6a933"], decode_as_json: true}` | the transaction is in block 2227758 |
| `header-2227758.json` | JSON-RPC `get_block_header_by_height {height: 2227758}` | the block hash for that transaction |
| `unknown.json` | `get_transactions {txs_hashes: ["ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"], decode_as_json: true}` | the hash is unknown: `missed_tx` is present and `txs` is omitted |
| `spent-block.json` | `is_key_image_spent {key_images: ["eb7337c52cd9afbb629e0c3727087ea139b556611e82d791ca9c57e492b90fe9"]}` | status `1`, the input is spent in a block |
| `unspent.json` | `is_key_image_spent {key_images: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}` | status `0`, the input is unspent |

The first key image belongs to `fe8e3c3a10d65933fb50bb7fd3e1e67dbaba67b8e44ccf1244f9f320e0b6a933`. This transaction and
its block are also used by `stagenet-arrival.json`.

## Single-block status captures

Recorded on 2026-12-20 from `https://stagenet.xmr.kernal.eu:38089` (stagenet, restricted RPC).

| File | Request | Meaning |
| --- | --- | --- |
| `get-info.json` | JSON-RPC `get_info` | the node's reachable tip and its answer fields |
| `get-block-2227758.json` | JSON-RPC `get_block {height: 2227758}` | block 2227758 with the recorded transaction |

## Pool answers

Recorded on 2026-12-08 from `https://xmr-node.cakewallet.com:18081` (mainnet, full RPC). The stagenet pools answered
empty while the answers were taken, so the pool cases use the same monerod response shape from a live mainnet pool.

| File | Request | Meaning |
| --- | --- | --- |
| `present-pool.json` | `get_transactions {txs_hashes: ["1dad4034717215aa1fbbace7d7d0b8f72f9d894a207137c5102c04eb95de7610"], decode_as_json: true}` | the transaction is in the pool: `in_pool: true` and no `block_height` |
| `spent-pool.json` | `is_key_image_spent {key_images: ["b30beaa080ceadb6382ac38b98f9f43e3ddf4b5969e8b0f7c9b81349e605500b"]}` | status `2`, the input is spent in the pool |

The key image belongs to the first input of the pool transaction.

## Reproducing the recordings

Use the direct endpoints, not JSON-RPC, for the three direct methods:

    curl -sS -H 'Content-Type: application/json' \
      -d '{"txs_hashes":["<hash>"],"decode_as_json":true}' \
      https://stagenet.xmr.kernal.eu:38089/get_transactions

    curl -sS -H 'Content-Type: application/json' \
      -d '{"key_images":["<key image>"]}' \
      https://stagenet.xmr.kernal.eu:38089/is_key_image_spent

The block header is a JSON-RPC call:

    curl -sS -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":"header","method":"get_block_header_by_height","params":{"height":2227758}}' \
      https://stagenet.xmr.kernal.eu:38089/json_rpc

A pool recording is valid only while its transaction is still in the pool; `is_key_image_spent` answers `2` then.
