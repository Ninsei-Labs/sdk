#!/usr/bin/env node
// THE BATCH BLOCK READER IN THE SDK. The real binary parser fixture is served through a fake daemon; the default
// /get_blocks_by_height.bin walk must match the legacy JSON walk, a partial or malformed batch must stay an
// incomplete read, and the plain witness must ask for one whole grid window per batch.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRecovery, readRecoveryWitness } from "../src/xmr-arrival.mjs";
import { addressFromKeys } from "../engine/monero/address.js";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { decodeBlocksResponse } from "../engine/monero/blocks-parser/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = (name) => new Uint8Array(readFileSync(join(ROOT, "tools/fixtures/monero-blocks-parser", name)));
const twenty = fixture("stagenet-20.bin");
const genesis = fixture("stagenet-genesis-3.bin");
const req20 = fixture("req20.bin");
const decoded = decodeBlocksResponse(twenty, { includeMinerHashes: true });
const genesisDecoded = decodeBlocksResponse(genesis, { includeMinerHashes: true });
const G = ed25519.Point.BASE;
const VIEW = 11n;
const SPEND = 13n;
const SPEND_PUB = G.multiply(SPEND).toHex();
const VIEW_PUB = G.multiply(VIEW).toHex();
const ADDRESS = addressFromKeys(
  { network: "stagenet", kind: "primary", spendPub: SPEND_PUB, viewPub: VIEW_PUB },
  { keccak256 },
);
const BLOCK_HASHES = decoded.block_hashes;
const GENESIS_HASHES = genesisDecoded.block_hashes;
const bytesOf = (hex) =>
  Uint8Array.from(
    String(hex)
      .toLowerCase()
      .match(/../g)
      .map((part) => parseInt(part, 16)),
  );
const findBytes = (haystack, needle) => {
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    let found = true;
    for (let j = 0; j < needle.length; j += 1)
      if (haystack[i + j] !== needle[j]) {
        found = false;
        break;
      }
    if (found) return i;
  }
  return -1;
};

const check = (condition, message) => {
  if (!condition) {
    console.log("  FAIL  " + message);
    process.exit(1);
  }
  console.log("  ok    " + message);
};

function daemon({ binary = twenty, topHeight = 2271620, decodedBlocks = decoded, blockHashes = BLOCK_HASHES } = {}) {
  const calls = [];
  const byHeight = new Map(
    decodedBlocks.blocks.map((block, i) => [
      Number(block.miner_tx.vin[0].gen.height),
      { block, hash: blockHashes[i], minerHash: decodedBlocks.miner_hashes[i] },
    ]),
  );
  const byHash = new Map();
  for (let i = 0; i < decodedBlocks.blocks.length; i++) {
    for (let j = 0; j < decodedBlocks.txs[i].length; j++)
      byHash.set(decodedBlocks.blocks[i].tx_hashes[j], {
        height: Number(decodedBlocks.blocks[i].miner_tx.vin[0].gen.height),
        tx: decodedBlocks.txs[i][j],
      });
  }
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const method = body && body.method ? body.method : null;
    calls.push({
      path,
      method,
      body: init.body,
      contentType: init.headers ? init.headers["Content-Type"] || init.headers["content-type"] || null : null,
    });
    if (path.endsWith("/get_blocks_by_height.bin")) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength),
      };
    }
    if (path.endsWith("/json_rpc") && method === "get_info") {
      return {
        ok: true,
        json: async () => ({ result: { status: "OK", height: topHeight, synchronized: true, nettype: "stagenet" } }),
      };
    }
    if (path.endsWith("/json_rpc") && method === "get_block") {
      const height = Number(body.params && body.params.height);
      const entry = byHeight.get(height);
      if (!entry) return { ok: false, status: 404 };
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: {
              height,
              hash: entry.hash,
              prev_hash: entry.block.prev_id,
              num_txes: entry.block.tx_hashes.length,
              miner_tx_hash: entry.minerHash,
            },
            tx_hashes: entry.block.tx_hashes,
            json: JSON.stringify(entry.block),
          },
        }),
      };
    }
    if (path.endsWith("/get_transactions")) {
      const hashes = body.txs_hashes || [];
      const txs = [],
        txsAsJson = [];
      for (const hash of hashes) {
        const entry = byHash.get(String(hash).toLowerCase());
        if (!entry) continue;
        txs.push({ tx_hash: hash, block_height: entry.height, confirmations: 3 });
        txsAsJson.push(JSON.stringify(entry.tx));
      }
      return { ok: true, json: async () => ({ status: "OK", txs, txs_as_json: txsAsJson }) };
    }
    if (path.endsWith("/get_transaction_pool_hashes"))
      return { ok: true, json: async () => ({ status: "OK", tx_hashes: [] }) };
    if (path.endsWith("/is_key_image_spent"))
      return { ok: true, json: async () => ({ status: "OK", spent_status: [] }) };
    return { ok: false, status: 404 };
  };
  return { fetch, calls };
}

const request = (d, extra = {}) => ({
  node: { url: "https://stagenet.example", operator: "stagenet" },
  address: ADDRESS,
  viewSecret: VIEW,
  spendPub: SPEND_PUB,
  fromHeight: 2271600,
  toHeight: 2271619,
  fetch: d.fetch,
  spentStatus: false,
  ...extra,
});

// The default walk uses the binary batch route and ties every block to the fixture's hash.
{
  const d = daemon();
  const read = await readRecovery(request(d));
  check(
    read.complete === true && read.through && read.through.height === 2271619 && read.through.hash === BLOCK_HASHES[19],
    "the default read completes through the binary batch",
  );
  const batchCalls = d.calls.filter((call) => call.path.endsWith("/get_blocks_by_height.bin"));
  check(batchCalls.length === 1, "20 blocks use one batch request");
  check(
    JSON.stringify(Array.from(batchCalls[0].body)) === JSON.stringify(Array.from(req20)),
    "the request body matches the recorded get_blocks_by_height.bin bytes",
  );
  check(
    batchCalls[0].contentType === "text/plain",
    "the batch request uses text/plain so a browser needs no CORS preflight",
  );
  check(
    !d.calls.some((call) => call.method === "get_block" || call.path.endsWith("/get_transactions")),
    "the batch read keeps the per-block JSON paths off the wire",
  );
}

// The legacy option is explicit and returns the same answer.
{
  const d = daemon();
  const single = await readRecovery(request(d, { blockRead: "single" }));
  const batch = await readRecovery(request(daemon()));
  check(
    single.complete === true &&
      batch.complete === true &&
      JSON.stringify(single.through) === JSON.stringify(batch.through) &&
      JSON.stringify(single.transfers) === JSON.stringify(batch.transfers),
    "blockRead: single keeps the legacy JSON walk and returns the same answer",
  );
  check(
    d.calls.some((call) => call.method === "get_block") &&
      !d.calls.some((call) => call.path.endsWith("/get_blocks_by_height.bin")),
    "blockRead: single uses get_block and never the batch route",
  );
  let invalid = null;
  try {
    await readRecovery(request(daemon(), { blockRead: "two-in-flight" }));
  } catch (error) {
    invalid = error;
  }
  check(
    invalid && invalid.code === "bad-input" && invalid.params && invalid.params.field === "blockRead",
    "an unknown block-read strategy is a named bad-input refusal",
  );
}

// The plain witness asks for one whole aligned grid window, even when the start is inside that window.
{
  const d = daemon({ binary: twenty, topHeight: 2271620 });
  const witness = await readRecoveryWitness({
    node: { url: "https://witness.example", operator: "witness" },
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: 2271605,
    tipHeight: 2271619,
    fetch: d.fetch,
  });
  const batchCalls = d.calls.filter((call) => call.path.endsWith("/get_blocks_by_height.bin"));
  check(witness.complete === true && batchCalls.length === 1, "one 20-block witness window uses one batch request");
  check(
    JSON.stringify(Array.from(batchCalls[0].body)) === JSON.stringify(Array.from(req20)),
    "the witness batch starts at the grid window start, not at fromHeight",
  );
  check(!d.calls.some((call) => call.method === "get_block"), "the plain witness uses no per-block get_block");
}

// A partial answer is a failed read, never an empty range.
{
  const d = daemon({ binary: genesis, decodedBlocks: genesisDecoded, blockHashes: GENESIS_HASHES, topHeight: 2271620 });
  const partial = await readRecovery(request(d));
  check(
    partial.complete === false &&
      partial.through === null &&
      partial.transfers.length === 0 &&
      partial.failed.some((failure) => failure.why === "partial-answer"),
    "a batch with fewer blocks than requested stops as an incomplete read",
  );
  check(!d.calls.some((call) => call.method === "get_block"), "a partial batch does not fall back to the legacy route");
  const truncated = daemon({ binary: twenty.slice(0, Math.floor(twenty.length / 2)) });
  const malformed = await readRecovery(request(truncated));
  check(
    malformed.complete === false &&
      malformed.through === null &&
      malformed.failed.some((failure) => failure.why === "bad-answer" && failure.parserCode === "truncated"),
    "a truncated binary answer is a named bad-answer failure",
  );
  const down = daemon({ binary: null });
  const downFetch = async (url, init) => {
    if (new URL(url).pathname.endsWith("/get_blocks_by_height.bin")) return { ok: false, status: 404 };
    return down.fetch(url, init);
  };
  const missing = await readRecovery(request({ fetch: downFetch }));
  check(
    missing.complete === false && missing.through === null && missing.failed.some((failure) => failure.status === 404),
    "a node that does not answer the batch leaves the read incomplete, not empty",
  );
}

// A linked range shifted to another height is a failed read, not a block at the position it was requested for.
{
  const d = daemon();
  const shifted = await readRecovery(request(d, { fromHeight: 2271599, toHeight: 2271618 }));
  check(
    shifted.complete === false &&
      shifted.through === null &&
      shifted.transfers.length === 0 &&
      shifted.failed.some((failure) => failure.why === "block-ambiguous" && failure.height === 2271599),
    "a batch block at another height is a failed read, not credited to the requested height",
  );
  check(
    !d.calls.some((call) => call.method === "get_block"),
    "a height-shifted batch does not fall back to the legacy route",
  );
}

// A broken parent link inside the batch is an incomplete read, not an empty range or a legacy fallback.
{
  const parentAt = findBytes(twenty, bytesOf(decoded.blocks[1].prev_id));
  check(parentAt >= 0, "the tampered-batch fixture finds the second block parent link");
  const tampered = twenty.slice();
  tampered[parentAt] ^= 1;
  const d = daemon({ binary: tampered });
  const read = await readRecovery(request(d));
  check(
    read.complete === false &&
      read.through === null &&
      read.transfers.length === 0 &&
      read.failed.some((failure) => failure.why === "reorg"),
    "a batch whose parent link is broken is an incomplete reorg read",
  );
  check(
    !d.calls.some((call) => call.method === "get_block"),
    "a broken batch chain does not fall back to the legacy route",
  );
}

console.log("monero block batch: all checks passed");
