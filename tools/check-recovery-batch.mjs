#!/usr/bin/env node
/* global ReadableStream */
// THE BATCH BLOCK READER IN THE SDK. The real binary parser fixture is served through a fake daemon; the default
// /get_blocks_by_height.bin walk must match the legacy JSON walk, a partial or malformed batch must stay an
// incomplete read, and the plain witness must ask for one whole grid window per batch.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearRecoveryPageMemory,
  exportRecoveryPageMemory,
  importRecoveryPageMemory,
  readRecovery,
  readRecoveryWitness,
  readWithdrawalCheck,
  verifyArrival,
} from "../src/xmr-arrival.mjs";
import { addressFromKeys } from "../engine/monero/address.js";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import {
  amountMaskCommitment,
  derivedOutputKey,
  hashToScalar,
  keyDerivation,
  scalarToBytesLE,
  varint,
} from "../engine/monero/scan.js";
import { decodeBlockBlob, decodeBlocksResponse, decodeTransactionBlob } from "../engine/monero/blocks-parser/index.mjs";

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
const requestHeights = (body) => {
  const bytes = body instanceof Uint8Array ? body : Uint8Array.from(body);
  const count = bytes[19] >> 2;
  const heights = [];
  for (let i = 0; i < count; i += 1) {
    let height = 0;
    for (let j = 7; j >= 0; j -= 1) height = height * 256 + bytes[20 + i * 8 + j];
    heights.push(height);
  }
  return heights;
};

let daemonSequence = 0;
const check = (condition, message) => {
  if (!condition) {
    console.log("  FAIL  " + message);
    process.exit(1);
  }
  console.log("  ok    " + message);
};

function responseOf(bytes, onBytes) {
  let offset = 0;
  const chunkSize = 64 * 1024;
  const body = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.length, offset + chunkSize);
      const chunk = bytes.slice(offset, end);
      offset = end;
      if (onBytes) onBytes(chunk.length);
      controller.enqueue(chunk);
    },
  });
  return {
    ok: true,
    status: 200,
    body,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}
const jsonResponse = (value, onBytes) => responseOf(new TextEncoder().encode(JSON.stringify(value)), onBytes);
const binaryResponse = (bytes, onBytes) => responseOf(bytes, onBytes);

function daemon({
  binary = twenty,
  binaryFor = null,
  headers = null,
  topHeight = 2271620,
  decodedBlocks = decoded,
  blockHashes = BLOCK_HASHES,
  poolHashes = [],
  poolBody = null,
} = {}) {
  const nodeUrl = `https://stagenet-${++daemonSequence}.example`;
  const calls = [];
  let bytes = 0;
  const bytesByPath = {};
  const count = (path) => (n) => {
    bytes += n;
    bytesByPath[path] = (bytesByPath[path] || 0) + n;
  };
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
  const poolHashSet = new Set((poolHashes || []).map((hash) => String(hash).toLowerCase()));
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
      const bytesOut = binaryFor ? await binaryFor(requestHeights(init.body)) : binary;
      return binaryResponse(bytesOut, count(path));
    }
    if (path.endsWith("/json_rpc") && method === "get_info") {
      return jsonResponse(
        { result: { status: "OK", height: topHeight, synchronized: true, nettype: "stagenet" } },
        count(path),
      );
    }
    if (path.endsWith("/json_rpc") && method === "get_block_header_by_height") {
      const height = Number(body.params && body.params.height);
      const header = (headers && headers.get(height)) || byHeight.get(height);
      if (!header) return { ok: false, status: 404 };
      return jsonResponse(
        {
          result: {
            status: "OK",
            block_header: { height, hash: header.hash, orphan_status: false },
          },
        },
        count(path),
      );
    }
    if (path.endsWith("/json_rpc") && method === "get_block") {
      const height = Number(body.params && body.params.height);
      const entry = byHeight.get(height);
      if (!entry) return { ok: false, status: 404 };
      return jsonResponse(
        {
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
        },
        count(path),
      );
    }
    if (path.endsWith("/get_transactions")) {
      const hashes = body.txs_hashes || [];
      const txs = [],
        txsAsJson = [];
      for (const hash of hashes) {
        const normalized = String(hash).toLowerCase();
        const entry = byHash.get(normalized);
        if (!entry) {
          if (poolBody && poolHashSet.has(normalized)) {
            txs.push({ tx_hash: normalized, in_pool: true, block_height: 0 });
            txsAsJson.push(JSON.stringify(poolBody));
            continue;
          }
          continue;
        }
        txs.push({ tx_hash: hash, block_height: entry.height, confirmations: 3 });
        txsAsJson.push(JSON.stringify(entry.tx));
      }
      return jsonResponse({ status: "OK", txs, txs_as_json: txsAsJson }, count(path));
    }
    if (path.endsWith("/get_transaction_pool_hashes"))
      return jsonResponse({ status: "OK", tx_hashes: poolHashes }, count(path));
    if (path.endsWith("/is_key_image_spent")) {
      const images = body && Array.isArray(body.key_images) ? body.key_images : [];
      return jsonResponse({ status: "OK", spent_status: images.map(() => 0) }, count(path));
    }
    return { ok: false, status: 404 };
  };
  return {
    fetch,
    calls,
    url: nodeUrl,
    get bytes() {
      return bytes;
    },
    bytesByPath,
    resetBytes() {
      bytes = 0;
      for (const key of Object.keys(bytesByPath)) delete bytesByPath[key];
    },
  };
}

const request = (d, extra = {}) => ({
  node: { url: d.url || "https://stagenet.example", operator: "stagenet" },
  address: ADDRESS,
  viewSecret: VIEW,
  spendPub: SPEND_PUB,
  fromHeight: 2271600,
  toHeight: 2271619,
  fetch: d.fetch,
  spentStatus: false,
  ...extra,
});

const cryptonoteVarint = (n) => {
  const out = [];
  let value = BigInt(n);
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value) byte |= 0x80;
    out.push(byte);
  } while (value);
  return Uint8Array.from(out);
};
const concatBytes = (...parts) => {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const portableVarint = (n) => {
  if (n < 0x40) return Uint8Array.of(n << 2);
  if (n < 0x4000) return Uint8Array.of(((n << 2) | 1) & 0xff, (n >> 6) & 0xff);
  if (n < 0x40000000) {
    return Uint8Array.of(((n << 2) | 2) & 0xff, (n >> 6) & 0xff, (n >> 14) & 0xff, (n >> 22) & 0xff);
  }
  const out = new Uint8Array(8);
  let value = (BigInt(n) << 2n) | 3n;
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
};
const portableHeader = Uint8Array.from([0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01]);
const portableString = (bytes) => concatBytes(portableVarint(bytes.length), bytes);
const portableField = (name, type, value) => {
  const nameBytes = Uint8Array.from(Buffer.from(name, "utf8"));
  return concatBytes(Uint8Array.of(nameBytes.length), nameBytes, Uint8Array.of(type), value);
};
const portableSection = (fields) => concatBytes(portableVarint(fields.length), ...fields);
const portableMap = (fields) => concatBytes(portableHeader, portableSection(fields));

const RELAY_EXTRA_BYTES = 1060;
const WATCHED_AMOUNT = 150_000_000_000n;
const SYNTHETIC_KEY = Uint8Array.from({ length: 32 }, (_, i) => (i + 1) & 0xff);
const SYNTHETIC_KEY_IMAGE = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + (i % 32));
const watchedTxPublicKey = G.multiply(17n).toHex();
const watchedDerivation = keyDerivation(watchedTxPublicKey, VIEW);
const watchedScalarLE = scalarToBytesLE(hashToScalar(watchedDerivation, varint(0)));
const watchedMask = hashToScalar(new TextEncoder().encode("commitment_mask"), watchedScalarLE);
const watchedOutPk = amountMaskCommitment(WATCHED_AMOUNT, watchedMask);
const watchedOutputKey = derivedOutputKey(watchedDerivation, 0, SPEND_PUB).toLowerCase();
const le8Bytes = (value) => {
  const out = new Uint8Array(8);
  let rest = BigInt(value);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
};
const factorBytes = (label, scalarLE) => {
  const name = new TextEncoder().encode(label);
  const input = new Uint8Array(name.length + scalarLE.length);
  input.set(name, 0);
  input.set(scalarLE, name.length);
  return keccak256(input);
};
const watchedAmountCipher = (() => {
  const plain = le8Bytes(WATCHED_AMOUNT);
  const mask = factorBytes("amount", watchedScalarLE);
  return plain.map((byte, index) => byte ^ (mask[index] || 0));
})();
const watchedExtraPrefix = concatBytes(Uint8Array.of(0x01), Uint8Array.from(Buffer.from(watchedTxPublicKey, "hex")));
const watchedExtra = (length, sequence) => {
  if (length < watchedExtraPrefix.length) throw new Error("watched extra is too short");
  if (length === watchedExtraPrefix.length) return watchedExtraPrefix;
  let payloadLength = length - watchedExtraPrefix.length - 2;
  while (watchedExtraPrefix.length + 1 + cryptonoteVarint(payloadLength).length + payloadLength !== length) {
    payloadLength -= 1;
  }
  const payload = new Uint8Array(payloadLength);
  payload[0] = sequence & 0xff;
  payload[1] = (sequence >> 8) & 0xff;
  return concatBytes(watchedExtraPrefix, Uint8Array.of(0x03), cryptonoteVarint(payloadLength), payload);
};
const watchedTx = (extra, unlockTime = 0) =>
  concatBytes(
    cryptonoteVarint(2),
    cryptonoteVarint(unlockTime),
    cryptonoteVarint(1),
    Uint8Array.of(0x02),
    cryptonoteVarint(0),
    cryptonoteVarint(1),
    cryptonoteVarint(0),
    SYNTHETIC_KEY_IMAGE,
    cryptonoteVarint(1),
    cryptonoteVarint(0),
    Uint8Array.of(0x02),
    Uint8Array.from(Buffer.from(watchedOutputKey, "hex")),
    cryptonoteVarint(extra.length),
    extra,
    Uint8Array.of(6),
    cryptonoteVarint(0),
    watchedAmountCipher,
    Uint8Array.from(Buffer.from(watchedOutPk, "hex")),
    cryptonoteVarint(1),
    new Uint8Array(6 * 32),
    cryptonoteVarint(6),
    new Uint8Array(6 * 32),
    cryptonoteVarint(6),
    new Uint8Array(6 * 32),
    new Uint8Array(32),
    new Uint8Array(64),
    new Uint8Array(32),
  );
const syntheticExtra = (length, sequence) => {
  let payloadLength = length - 2;
  while (1 + cryptonoteVarint(payloadLength).length + payloadLength !== length) payloadLength -= 1;
  const payload = new Uint8Array(payloadLength);
  payload[0] = sequence & 0xff;
  payload[1] = (sequence >> 8) & 0xff;
  return concatBytes(Uint8Array.of(0x03), cryptonoteVarint(payloadLength), payload);
};
const syntheticTx = (extra) =>
  concatBytes(
    cryptonoteVarint(2),
    cryptonoteVarint(0),
    cryptonoteVarint(1),
    Uint8Array.of(0x02),
    cryptonoteVarint(0),
    cryptonoteVarint(1),
    cryptonoteVarint(0),
    SYNTHETIC_KEY_IMAGE,
    cryptonoteVarint(1),
    cryptonoteVarint(0),
    Uint8Array.of(0x02),
    SYNTHETIC_KEY,
    cryptonoteVarint(extra.length),
    extra,
    Uint8Array.of(0),
  );
const syntheticMinerTx = (height) =>
  concatBytes(
    cryptonoteVarint(2),
    cryptonoteVarint(0),
    cryptonoteVarint(1),
    Uint8Array.of(0xff),
    cryptonoteVarint(height),
    cryptonoteVarint(1),
    cryptonoteVarint(0),
    Uint8Array.of(0x02),
    SYNTHETIC_KEY,
    cryptonoteVarint(0),
    Uint8Array.of(0),
  );
const syntheticChain = (startHeight, blockCount, txCount, extraLength, payment = null, startPrev = null) => {
  const entries = [];
  let previous = startPrev ? Uint8Array.from(Buffer.from(startPrev, "hex")) : new Uint8Array(32);
  for (let i = 0; i < blockCount; i += 1) {
    const height = startHeight + i;
    const txs = [];
    const txHashes = [];
    for (let j = 0; j < txCount; j += 1) {
      const sequence = i * txCount + j;
      const isPayment = payment && payment.block === i && payment.tx === j;
      const blob = isPayment
        ? watchedTx(watchedExtra(Math.max(extraLength, watchedExtraPrefix.length), sequence), payment.unlockTime || 0)
        : syntheticTx(syntheticExtra(extraLength, sequence));
      txs.push(blob);
      txHashes.push(decodeTransactionBlob(blob).hash);
    }
    const miner = syntheticMinerTx(height);
    const minerHash = decodeTransactionBlob(miner).hash;
    const header = concatBytes(
      cryptonoteVarint(16),
      cryptonoteVarint(0),
      cryptonoteVarint(1700000000 + height),
      previous,
      Uint8Array.of(1, 0, 0, 0),
    );
    const blockBlob = concatBytes(
      header,
      miner,
      cryptonoteVarint(txCount),
      ...txHashes.map((hash) => Uint8Array.from(Buffer.from(hash, "hex"))),
    );
    const blockHash = decodeBlockBlob(blockBlob).hash;
    entries.push({ height, blockBlob, txs, txHashes, hash: blockHash, minerHash });
    previous = Uint8Array.from(Buffer.from(blockHash, "hex"));
  }
  return entries;
};
const syntheticResponse = (entries) =>
  portableMap([
    portableField("status", 10, portableString(Uint8Array.from(Buffer.from("OK", "utf8")))),
    portableField("untrusted", 11, Uint8Array.of(0)),
    portableField(
      "blocks",
      0x80 | 12,
      concatBytes(
        portableVarint(entries.length),
        ...entries.map((entry) =>
          portableSection([
            portableField("block", 10, portableString(entry.blockBlob)),
            portableField(
              "txs",
              0x80 | 10,
              concatBytes(portableVarint(entry.txs.length), ...entry.txs.map((tx) => portableString(tx))),
            ),
          ]),
        ),
      ),
    ),
  ]);
const syntheticDaemon = (entries, extra = {}) => {
  const byHeight = new Map(entries.map((entry) => [entry.height, entry]));
  return daemon({
    binaryFor: (heights) => syntheticResponse(heights.map((height) => byHeight.get(height))),
    headers: byHeight,
    decodedBlocks: { blocks: [], txs: [], miner_hashes: [] },
    blockHashes: [],
    ...extra,
  });
};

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

// The default binary batch transport is checked for the same request-shape rule as the single-block guard: a
// payment and a stranger's transaction in its place must produce equal per-node request shapes.
{
  const shapeOf = (call) => {
    const path = String(call.path || "");
    const pathname = path.startsWith("http") ? new URL(path).pathname : path;
    if (pathname.endsWith("/get_blocks_by_height.bin")) return "batch:" + requestHeights(call.body).join(",");
    if (pathname.endsWith("/json_rpc")) {
      const parsed = JSON.parse(call.body);
      if (parsed.method === "get_info") return "info";
      if (parsed.method === "get_block") return "block:" + parsed.params.height;
      if (parsed.method === "get_block_header_by_height") return "header:" + parsed.params.height;
      return "rpc:" + parsed.method;
    }
    if (pathname.endsWith("/get_transaction_pool_hashes")) return "pool-hashes";
    if (pathname.endsWith("/get_transactions")) {
      const parsed = JSON.parse(call.body);
      return "txs:" + ((parsed.txs_hashes && parsed.txs_hashes.length) || 0);
    }
    return pathname;
  };
  const runBatchProfile = async (payment) => {
    const entries = syntheticChain(2271600, 20, 2, 4, payment);
    const first = syntheticDaemon(entries);
    const second = syntheticDaemon(entries);
    const firstOrigin = new URL(first.url).origin;
    const fetchImpl = async (url, init) => {
      const origin = new URL(url).origin;
      return (origin === firstOrigin ? first : second).fetch(url, init);
    };
    const verdict = await verifyArrival({
      nodes: [
        { url: first.url, operator: "batch-a" },
        { url: second.url, operator: "batch-b" },
      ],
      address: ADDRESS,
      viewSecret: VIEW,
      spendPub: SPEND_PUB,
      expectedAtomic: WATCHED_AMOUNT,
      minConfirmations: 1,
      fromHeight: 2271600,
      toHeight: 2271619,
      amountRule: "sale-105",
      timeoutMs: 10000,
      fetch: fetchImpl,
    });
    return {
      verdict,
      first: first.calls.map(shapeOf),
      second: second.calls.map(shapeOf),
      batchCalls: first.calls.filter((call) => shapeOf(call).startsWith("batch:")).length,
    };
  };
  const paid = await runBatchProfile({ block: 15, tx: 0 });
  const stranger = await runBatchProfile(null);
  check(
    paid.verdict.state === "arrived" && paid.verdict.amountRule === "sale-105" && stranger.verdict.seen === false,
    "batch default: the sale-rule payment arrives and the stranger read does not",
  );
  check(
    paid.batchCalls >= 1 &&
      JSON.stringify(paid.first) === JSON.stringify(stranger.first) &&
      JSON.stringify(paid.second) === JSON.stringify(stranger.second),
    "batch default: every node receives the same request shape for a payment and a stranger",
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

// A checkpointed witness read reads its window from the node on resume, even when page memory holds the blocks.
{
  const d = daemon({ binary: twenty, topHeight: 2271620 });
  let saved = null;
  const checkpoint = {
    read: () => saved,
    save: (value) => {
      saved = structuredClone(value);
    },
    discard: () => {
      saved = null;
    },
  };
  const witnessRequest = {
    node: { url: "https://witness-checkpoint.example", operator: "witness" },
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: 2271605,
    tipHeight: 2271619,
    fetch: d.fetch,
    checkpoint,
  };
  const cold = await readRecoveryWitness(witnessRequest);
  const coldBatchCalls = d.calls.filter((call) => call.path.endsWith("/get_blocks_by_height.bin"));
  d.calls.length = 0;
  const resumed = await readRecoveryWitness(witnessRequest);
  const resumedBatchCalls = d.calls.filter((call) => call.path.endsWith("/get_blocks_by_height.bin"));
  check(
    cold.complete === true &&
      resumed.complete === true &&
      coldBatchCalls.length === 1 &&
      resumedBatchCalls.length === 1,
    "a checkpointed witness read requests its window again on resume, not from page blocks",
  );
  check(
    resumedBatchCalls.length === 1 &&
      JSON.stringify(Array.from(resumedBatchCalls[0].body)) === JSON.stringify(Array.from(req20)),
    "the resumed witness batch still covers the whole grid window",
  );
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

// 20 blocks with 150 relay-limit extra transactions exceed the parser's total extra budget for one response.
// The reader must fetch smaller contiguous parts, never call the node bad; the verdict matches ordinary blocks,
// the watched payment survives the split, the withdrawal walk uses the same read, and a damaged block is refused.
{
  const heights = Array.from({ length: 20 }, (_, i) => 2271600 + i);
  const payment = { block: 15, tx: 0 };
  const largeChain = syntheticChain(2271600, 20, 150, RELAY_EXTRA_BYTES, payment);
  const ordinaryChain = syntheticChain(2271600, 20, 150, 4, payment);
  const largePaymentTx = largeChain[15].txHashes[0];
  const ordinaryPaymentTx = ordinaryChain[15].txHashes[0];
  const largeDaemon = syntheticDaemon(largeChain);
  const large = await readRecovery(request(largeDaemon));
  const largeTransfer = large.transfers[0];
  check(
    large.complete === true &&
      large.through &&
      large.through.height === 2271619 &&
      large.transfers.length === 1 &&
      largeTransfer &&
      largeTransfer.txid === largePaymentTx &&
      largeTransfer.height === 2271615 &&
      largeTransfer.amountAtomic === WATCHED_AMOUNT.toString() &&
      largeTransfer.amountVerified === true &&
      largeTransfer.locked === false &&
      largeTransfer.outputs.length === 1 &&
      largeTransfer.outputs[0].key === watchedOutputKey &&
      largeTransfer.outputs[0].amountVerified === true &&
      large.failed.length === 0,
    "20 blocks with 150 relay-limit extra transactions read completely with the watched payment",
  );
  const batchCalls = largeDaemon.calls.filter((call) => call.path.endsWith("/get_blocks_by_height.bin"));
  const sentHeights = batchCalls.map((call) => requestHeights(call.body));
  check(
    JSON.stringify(sentHeights) === JSON.stringify([heights, heights.slice(0, 10), heights.slice(10)]),
    "the oversized answer is requested again in smaller contiguous parts",
  );
  const ordinary = await readRecovery(request(syntheticDaemon(ordinaryChain)));
  check(
    ordinary.complete === true &&
      ordinary.transfers.length === 1 &&
      ordinary.transfers[0].txid === ordinaryPaymentTx &&
      ordinary.transfers[0].amountAtomic === WATCHED_AMOUNT.toString() &&
      ordinary.failed.length === 0,
    "ordinary blocks contain the same watched payment",
  );
  const normalizeTransfers = (read) =>
    (read.transfers || []).map((transfer) => ({
      ...transfer,
      txid: "<txid>",
      blockHash: "<blockHash>",
      url: "<url>",
      agreedBy: (transfer.agreedBy || []).map((entry) => ({ ...entry, url: "<url>" })),
    }));
  const verdict = (read) =>
    JSON.stringify({
      complete: read.complete,
      tip: read.tip,
      fromHeight: read.fromHeight,
      toHeight: read.toHeight,
      throughHeight: read.through ? read.through.height : null,
      transfers: normalizeTransfers(read),
      spends: read.spends,
      failed: read.failed,
      blocked: read.blocked,
      receivedAtomic: read.receivedAtomic,
      spentAtomic: read.spentAtomic,
      unspentAtomic: read.unspentAtomic,
      availableAtomic: read.availableAtomic,
      withdrawalState: read.withdrawalState,
    });
  check(verdict(large) === verdict(ordinary), "the oversized blocks give the same verdict as ordinary blocks");

  const keyImages = [{ keyImage: "11".repeat(32), outputKey: watchedOutputKey }];
  const withdrawal = await readWithdrawalCheck(request(syntheticDaemon(largeChain), { spentStatus: true, keyImages }));
  check(
    withdrawal.complete === true &&
      withdrawal.fromArrival === false &&
      withdrawal.failed.length === 0 &&
      withdrawal.transfers.length === 1 &&
      withdrawal.transfers[0].txid === largePaymentTx &&
      withdrawal.receivedAtomic === WATCHED_AMOUNT.toString() &&
      withdrawal.unspentAtomic === WATCHED_AMOUNT.toString() &&
      withdrawal.availableAtomic === WATCHED_AMOUNT.toString() &&
      withdrawal.withdrawalState === "unspent",
    "the withdrawal walk reads the same oversized blocks with the watched payment",
  );
  const ordinaryWithdrawal = await readWithdrawalCheck(
    request(syntheticDaemon(ordinaryChain), { spentStatus: true, keyImages }),
  );
  check(
    ordinaryWithdrawal.complete === true &&
      ordinaryWithdrawal.transfers.length === 1 &&
      ordinaryWithdrawal.transfers[0].txid === ordinaryPaymentTx &&
      ordinaryWithdrawal.withdrawalState === "unspent",
    "the withdrawal walk has the same watched payment on ordinary blocks",
  );
  const withdrawalVerdict = (read) =>
    JSON.stringify({
      complete: read.complete,
      withdrawalState: read.withdrawalState,
      receivedAtomic: read.receivedAtomic,
      spentAtomic: read.spentAtomic,
      unspentAtomic: read.unspentAtomic,
      availableAtomic: read.availableAtomic,
      transfers: normalizeTransfers(read),
      failed: read.failed,
    });
  check(
    withdrawalVerdict(withdrawal) === withdrawalVerdict(ordinaryWithdrawal),
    "the withdrawal walk gives the same verdict as ordinary blocks",
  );

  const damagedChain = largeChain.map((entry, index) =>
    index === 15
      ? {
          ...entry,
          txs: entry.txs.map((tx, txIndex) => {
            if (txIndex !== 0) return tx;
            const damaged = tx.slice();
            damaged[damaged.length - 2] ^= 1;
            return damaged;
          }),
        }
      : entry,
  );
  const damaged = await readRecovery(request(syntheticDaemon(damagedChain)));
  check(
    damaged.complete === false &&
      damaged.through === null &&
      damaged.failed.some((failure) => failure.why === "bad-answer" && failure.parserCode === "tx-hash-mismatch"),
    "a damaged block in the oversized batch is still refused",
  );
}

// One valid block over the multi-block extra budget must still be read, not failed as a bad answer.
{
  const largeSingle = syntheticDaemon(syntheticChain(2271600, 1, 1900, RELAY_EXTRA_BYTES));
  const read = await readRecovery(request(largeSingle, { fromHeight: 2271600, toHeight: 2271600 }));
  const batchCalls = largeSingle.calls.filter((call) => call.path.endsWith("/get_blocks_by_height.bin"));
  check(
    read.complete === true &&
      read.through &&
      read.through.height === 2271600 &&
      read.transfers.length === 0 &&
      read.failed.length === 0 &&
      batchCalls.length === 1,
    "one valid block over the batch extra budget is still read",
  );
  const ordinaryRead = await readRecovery(
    request(syntheticDaemon(syntheticChain(2271600, 1, 1900, 4)), { fromHeight: 2271600, toHeight: 2271600 }),
  );
  const verdict = (result) =>
    JSON.stringify({
      complete: result.complete,
      tip: result.tip,
      fromHeight: result.fromHeight,
      toHeight: result.toHeight,
      throughHeight: result.through ? result.through.height : null,
      transfers: result.transfers,
      failed: result.failed,
      blocked: result.blocked,
    });
  check(
    verdict(read) === verdict(ordinaryRead),
    "the single oversized block gives the same verdict as an ordinary block",
  );
}

// THE PAGE BLOCK CACHE HOLDS THE LONGEST CHECK, FOR EVERY OPERATOR. 170 blocks of 52 transactions are read once;
// a second check with one new block downloads only that new block, and the header check validates the cached tip.
{
  const chain = syntheticChain(2271600, 171, 52, 1980);
  const averageBytes =
    chain.reduce((sum, entry) => sum + entry.blockBlob.length + entry.txs.reduce((n, tx) => n + tx.length, 0), 0) /
    chain.length;
  check(
    averageBytes > 90 * 1024 && averageBytes < 120 * 1024,
    `the 170-block fixture is about 105 KB per block (${Math.round(averageBytes / 1024)} KB)`,
  );
  const firstEntries = chain.slice(0, 170);
  const first = syntheticDaemon(firstEntries, { topHeight: 2271770 });
  const second = syntheticDaemon(chain, { topHeight: 2271771 });
  let active = first;
  const node = { url: "https://stagenet-cache.example", operator: "stagenet" };
  const firstFetch = (url, init) => active.fetch(url, init);
  const firstRead = await readRecovery(
    request(first, { fetch: firstFetch, node, fromHeight: 2271600, toHeight: null }),
  );
  check(
    firstRead.complete === true && firstRead.through && firstRead.through.height === 2271769,
    "170 blocks of 52 transactions read completely in the first check",
  );
  active = second;
  const secondFetch = (url, init) => active.fetch(url, init);
  const secondRead = await readRecovery(
    request(second, { fetch: secondFetch, node, fromHeight: 2271600, toHeight: null }),
  );
  const secondBlocks = second.calls.filter((call) => call.path.endsWith("/get_blocks_by_height.bin"));
  const secondHeights = secondBlocks.flatMap((call) => requestHeights(call.body));
  check(
    secondRead.complete === true &&
      secondRead.through &&
      secondRead.through.height === 2271770 &&
      secondHeights.length === 1 &&
      secondHeights[0] === 2271770,
    "the second check with a new fetch wrapper downloads only the new block after 170 cached blocks",
  );
}

// AFTER A REORGANISATION OF ANY DEPTH THE ANSWER IS THE FRESH-PAGE ANSWER. The cache walks down to the common
// ancestor, drops only the suffix above it and keeps the prefix that is still in the chain.
for (const depth of [1, 2, 9]) {
  const base = syntheticChain(2271600, 60, 2, 4);
  const forkAt = base.length - depth;
  const prefix = base.slice(0, forkAt);
  const branch = [
    ...prefix,
    ...syntheticChain(base[0].height + forkAt, depth, 2, 4, null, prefix[prefix.length - 1].hash),
  ];
  const cachedDaemon = syntheticDaemon(base, { topHeight: 2271660 });
  const branchDaemon = syntheticDaemon(branch, { topHeight: 2271660 });
  let active = cachedDaemon;
  const sharedFetch = (url, init) => active.fetch(url, init);
  const node = { url: `https://stagenet-reorg-${depth}.example`, operator: "stagenet" };
  const first = await readRecovery(
    request(cachedDaemon, { fetch: sharedFetch, node, fromHeight: 2271600, toHeight: 2271659 }),
  );
  active = branchDaemon;
  const after = await readRecovery(
    request(branchDaemon, { fetch: sharedFetch, node, fromHeight: 2271600, toHeight: 2271659 }),
  );
  const fresh = await readRecovery(
    request(syntheticDaemon(branch, { topHeight: 2271660 }), {
      node: { url: `https://stagenet-fresh-${depth}.example`, operator: "stagenet" },
      fromHeight: 2271600,
      toHeight: 2271659,
    }),
  );
  const heights = branchDaemon.calls
    .filter((call) => call.path.endsWith("/get_blocks_by_height.bin"))
    .flatMap((call) => requestHeights(call.body));
  const verdict = (read) =>
    JSON.stringify({
      complete: read.complete,
      through: read.through,
      transfers: read.transfers,
      failed: read.failed,
    });
  check(
    first.complete === true &&
      after.complete === true &&
      verdict(after) === verdict(fresh) &&
      heights.every((height) => height >= base[0].height + forkAt),
    `reorganisation depth ${depth} matches a fresh page and keeps the valid cached prefix`,
  );
}

// A REORGANISATION BETWEEN TWO BATCHES OF ONE READ leaves no blocks of the old branch in page memory. Without the
// reset, the replay reuses the old prefix below the new branch, hits the same broken parent link and stays incomplete
// until the page is reloaded.
{
  const start = 2271600;
  const base = syntheticChain(start, 40, 2, 4);
  const forkOffset = 15;
  const prefix = base.slice(0, forkOffset);
  const payment = { block: 7, tx: 0 };
  const branch = [
    ...prefix,
    ...syntheticChain(start + forkOffset, base.length - forkOffset, 2, 4, payment, prefix[prefix.length - 1].hash),
  ];
  const oldDaemon = syntheticDaemon(base, { topHeight: start + 40 });
  const newDaemon = syntheticDaemon(branch, { topHeight: start + 40 });
  let active = oldDaemon;
  let batches = 0;
  const switchingFetch = (url, init) => {
    if (String(url).includes("/get_blocks_by_height.bin")) {
      batches += 1;
      if (batches === 2) active = newDaemon;
    }
    return active.fetch(url, init);
  };
  const node = { url: "https://stagenet-reorg-between-batches.example", operator: "stagenet" };
  const read = await readRecovery(
    request(oldDaemon, { fetch: switchingFetch, node, fromHeight: start, toHeight: start + 39 }),
  );
  const fresh = await readRecovery(
    request(syntheticDaemon(branch, { topHeight: start + 40 }), {
      node: { url: "https://stagenet-reorg-between-batches-fresh.example", operator: "stagenet" },
      fromHeight: start,
      toHeight: start + 39,
    }),
  );
  const normalizeTransfers = (result) =>
    (result.transfers || []).map((transfer) => ({
      ...transfer,
      url: "<url>",
      agreedBy: (transfer.agreedBy || []).map((entry) => ({ ...entry, url: "<url>" })),
    }));
  const verdict = (result) =>
    JSON.stringify({
      complete: result.complete,
      through: result.through,
      transfers: normalizeTransfers(result),
      failed: result.failed,
    });
  check(
    read.complete === true &&
      read.transfers.length === 1 &&
      read.transfers[0].height === start + forkOffset + payment.block &&
      verdict(read) === verdict(fresh),
    "a reorganisation between two batches of one read completes with the fresh-page answer",
  );

  const witnessOld = syntheticDaemon(base, { topHeight: start + 40 });
  const witnessNew = syntheticDaemon(branch, { topHeight: start + 40 });
  let witnessActive = witnessOld;
  let witnessBatches = 0;
  const witnessFetch = (url, init) => {
    if (String(url).includes("/get_blocks_by_height.bin")) {
      witnessBatches += 1;
      if (witnessBatches === 2) witnessActive = witnessNew;
    }
    return witnessActive.fetch(url, init);
  };
  const witnessRequest = (d, fetchImpl, nodeUrl) => ({
    node: { url: nodeUrl, operator: "stagenet" },
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start,
    tipHeight: start + 39,
    fetch: fetchImpl || d.fetch,
  });
  const witness = await readRecoveryWitness(
    witnessRequest(witnessOld, witnessFetch, "https://stagenet-reorg-witness.example"),
  );
  const freshWitness = await readRecoveryWitness(
    witnessRequest(
      syntheticDaemon(branch, { topHeight: start + 40 }),
      null,
      "https://stagenet-reorg-witness-fresh.example",
    ),
  );
  check(
    witness.complete === true &&
      witness.transfers.length === 1 &&
      witness.transfers[0].height === start + forkOffset + payment.block &&
      verdict(witness) === verdict(freshWitness),
    "a witness read with a reorganisation between two batches completes with the fresh-witness answer",
  );
}

// A FULL POOL IS ADVISORY: THE PAYMENT IN A BLOCK GIVES THE SAME VERDICT, WITH LESS THAN 10 MB MORE DOWNLOAD.
// The partial pool is named apart from a failed pool read, never proves absence, and a repeat does not spend the
// budget again.
{
  const payment = { block: 15, tx: 0 };
  const chain = syntheticChain(2271600, 20, 2, 4, payment);
  const poolHashes = Array.from({ length: 35000 }, (_, i) =>
    (BigInt(i + 1) * 0x9e3779b97f4a7c15n).toString(16).padStart(64, "0").slice(-64),
  );
  const poolBody = decodeTransactionBlob(syntheticTx(syntheticExtra(1000, 7))).json;
  const emptyDaemon = syntheticDaemon(chain);
  const fullDaemon = syntheticDaemon(chain, { poolHashes, poolBody });
  const baseRequest = (d, extra = {}) => ({
    nodes: [
      { url: "https://stagenet-pool-a.example", operator: "stagenet-a" },
      { url: "https://stagenet-pool-b.example", operator: "stagenet-b" },
    ],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: 2271600,
    toHeight: 2271619,
    expectedAtomic: WATCHED_AMOUNT,
    minConfirmations: 1,
    amountRule: "exact",
    spentStatus: false,
    fetch: d.fetch,
    ...extra,
  });
  const wrapFetch = (d) => (url, init) => d.fetch(url, init);
  const withEmpty = await verifyArrival(baseRequest({ fetch: wrapFetch(emptyDaemon) }));
  const withFull = await verifyArrival(baseRequest({ fetch: wrapFetch(fullDaemon) }));
  check(
    withEmpty.state === "arrived" &&
      withEmpty.seen === true &&
      withFull.state === withEmpty.state &&
      withFull.seen === withEmpty.seen &&
      withFull.absent === false &&
      withFull.poolIncomplete === "budget" &&
      !withFull.failed.some((failure) => failure.why === "pool-read"),
    "a payment in a block keeps its verdict with a 35,000-transaction pool and names the partial pool",
  );
  const difference = fullDaemon.bytes - emptyDaemon.bytes;
  check(difference < 10 * 1024 * 1024, `the 35,000-transaction pool adds less than 10 MB (${difference} bytes)`);
  fullDaemon.resetBytes();
  const repeated = await verifyArrival(baseRequest({ fetch: wrapFetch(fullDaemon) }));
  const poolBytes =
    (fullDaemon.bytesByPath["/get_transaction_pool_hashes"] || 0) + (fullDaemon.bytesByPath["/get_transactions"] || 0);
  check(
    repeated.poolIncomplete === "budget" && repeated.absent === false && poolBytes === 0,
    "a repeat check with a new fetch wrapper remembers the over-budget pool and spends no pool budget",
  );
  const realNow = Date.now;
  const baseNow = realNow();
  try {
    Date.now = () => baseNow + 30000;
    fullDaemon.resetBytes();
    await verifyArrival(baseRequest({ fetch: wrapFetch(fullDaemon) }));
    const midPoolBytes =
      (fullDaemon.bytesByPath["/get_transaction_pool_hashes"] || 0) +
      (fullDaemon.bytesByPath["/get_transactions"] || 0);
    fullDaemon.resetBytes();
    Date.now = () => baseNow + 61000;
    const afterMinute = await verifyArrival(baseRequest({ fetch: wrapFetch(fullDaemon) }));
    const afterPoolBytes =
      (fullDaemon.bytesByPath["/get_transaction_pool_hashes"] || 0) +
      (fullDaemon.bytesByPath["/get_transactions"] || 0);
    check(
      midPoolBytes === 0 && afterPoolBytes > 0 && afterMinute.poolIncomplete === "budget",
      "a repeat inside the minute does not extend it, and the pool is read again after the interval",
    );
  } finally {
    Date.now = realNow;
  }

  const noPay = syntheticChain(2271600, 20, 2, 4);
  const emptyNoPay = syntheticDaemon(noPay);
  const fullNoPay = syntheticDaemon(noPay, { poolHashes, poolBody });
  const absentEmpty = await verifyArrival({
    ...baseRequest(emptyNoPay),
    nodes: [
      { url: "https://stagenet-absent-a.example", operator: "stagenet-a" },
      { url: "https://stagenet-absent-b.example", operator: "stagenet-b" },
    ],
  });
  const absentFull = await verifyArrival({
    ...baseRequest(fullNoPay),
    nodes: [
      { url: "https://stagenet-absent-c.example", operator: "stagenet-c" },
      { url: "https://stagenet-absent-d.example", operator: "stagenet-d" },
    ],
  });
  check(
    absentEmpty.absent === true &&
      absentFull.absent === false &&
      absentFull.poolIncomplete === "budget" &&
      !absentFull.failed.some((failure) => failure.why === "pool-read"),
    "a pool that was not read in full never gives absent: true and is named apart from a failed pool read",
  );

  const smallThird = syntheticDaemon(noPay);
  const largeThird = syntheticDaemon(noPay, { poolHashes, poolBody });
  const routerFetch = (url, init) => {
    const host = new URL(url).hostname;
    return host.includes("third-large") ? largeThird.fetch(url, init) : smallThird.fetch(url, init);
  };
  const threeNodes = await verifyArrival({
    ...baseRequest(smallThird),
    fetch: routerFetch,
    nodes: [
      { url: "https://stagenet-third-small-a.example", operator: "stagenet-a" },
      { url: "https://stagenet-third-small-b.example", operator: "stagenet-b" },
      { url: "https://stagenet-third-large-c.example", operator: "stagenet-c" },
    ],
  });
  check(
    threeNodes.absent === false &&
      threeNodes.poolIncomplete === "budget" &&
      !threeNodes.failed.some((failure) => failure.why === "pool-read"),
    "a quorum of pool-complete nodes cannot prove absence while another configured node's pool was not read",
  );
}

// A REPEATED CHECK COMPUTES ONLY WHAT IS NEW. On 170 blocks of 52 transactions for three operators, a
// second check with nothing new takes at most a tenth of the processor time; with one new block every operator is
// asked only for that block, once, and its payment is found. The scan results stay in page memory with the block
// cache, never on disk.
{
  const start = 2271600;
  const prefix = `stagenet-incremental-${++daemonSequence}`;
  const nodes = ["a", "b", "c"].map((letter) => ({
    url: `https://${prefix}-${letter}.example`,
    operator: `${prefix}-${letter}`,
  }));
  const routes = (daemons) => {
    const byHost = new Map(nodes.map((node, index) => [new URL(node.url).hostname, daemons[index]]));
    return (url, init) => byHost.get(new URL(url).hostname).fetch(url, init);
  };
  const checkRequest = (fetch) => ({
    nodes,
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start,
    toHeight: null,
    expectedAtomic: WATCHED_AMOUNT,
    minConfirmations: 1,
    amountRule: "exact",
    spentStatus: false,
    fetch,
  });
  const chain170 = syntheticChain(start, 170, 52, 1980);
  const firstDaemons = nodes.map(() => syntheticDaemon(chain170, { topHeight: start + 170 }));
  const firstFetch = routes(firstDaemons);
  const cpuFirstStart = process.cpuUsage();
  const firstVerdict = await verifyArrival(checkRequest(firstFetch));
  const cpuFirst = process.cpuUsage(cpuFirstStart);
  check(
    firstVerdict.state === "pending" || firstVerdict.state === "arrived",
    `three operators read 170 blocks of 52 transactions (${firstVerdict.state})`,
  );
  const memory = exportRecoveryPageMemory();
  const clonedMemory = structuredClone(memory);
  clearRecoveryPageMemory();
  importRecoveryPageMemory(clonedMemory);
  check(
    clonedMemory.blocks instanceof Map && nodes.every((node) => clonedMemory.blocks.has(node.url)),
    "page memory crosses a structured clone with every operator cache",
  );
  const secondDaemons = nodes.map(() => syntheticDaemon(chain170, { topHeight: start + 170 }));
  const secondFetch = routes(secondDaemons);
  const cpuSecondStart = process.cpuUsage();
  const secondVerdict = await verifyArrival(checkRequest(secondFetch));
  const cpuSecond = process.cpuUsage(cpuSecondStart);
  const firstCpu = firstVerdict && cpuFirst.user + cpuFirst.system;
  const secondCpu = cpuSecond.user + cpuSecond.system;
  check(
    secondVerdict.state === firstVerdict.state &&
      secondCpu <= firstCpu / 10 &&
      secondDaemons.every((d) => !d.calls.some((call) => call.path.endsWith("/get_blocks_by_height.bin"))),
    `a second check with nothing new takes at most a tenth of the processor time (${Math.round(secondCpu / 1000)} ms of ${Math.round(firstCpu / 1000)} ms)`,
  );

  const chain171 = syntheticChain(start, 171, 52, 1980, { block: 170, tx: 0 });
  const thirdDaemons = nodes.map(() => syntheticDaemon(chain171, { topHeight: start + 171 }));
  const thirdFetch = routes(thirdDaemons);
  const cpuThirdStart = process.cpuUsage();
  const thirdVerdict = await verifyArrival(checkRequest(thirdFetch));
  const cpuThird = process.cpuUsage(cpuThirdStart);
  const thirdHeights = thirdDaemons.map((d) =>
    d.calls
      .filter((call) => call.path.endsWith("/get_blocks_by_height.bin"))
      .flatMap((call) => requestHeights(call.body)),
  );
  check(
    thirdVerdict.state === "arrived" &&
      thirdVerdict.seen === true &&
      thirdVerdict.height === start + 170 &&
      thirdHeights.every((heights) => heights.length === 1 && heights[0] === start + 170) &&
      cpuThird.user + cpuThird.system <= firstCpu / 10,
    `one new block is searched once for every operator and its payment is found (${thirdVerdict.state})`,
  );
}

// A PAYMENT MOVES TO ANOTHER BLOCK IN A REORGANISATION OF DEPTH 1, 2 AND 9. The cached prefix stays, the old suffix
// is dropped and the verdict equals a fresh page on the new branch.
for (const depth of [1, 2, 9]) {
  const start = 2271700;
  const prefix = `stagenet-incremental-reorg-${depth}-${++daemonSequence}`;
  const nodes = ["a", "b", "c"].map((letter) => ({
    url: `https://${prefix}-${letter}.example`,
    operator: `${prefix}-${letter}`,
  }));
  const routes = (daemons) => {
    const byHost = new Map(nodes.map((node, index) => [new URL(node.url).hostname, daemons[index]]));
    return (url, init) => byHost.get(new URL(url).hostname).fetch(url, init);
  };
  const requestFor = (fetch) => ({
    nodes,
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start,
    toHeight: null,
    expectedAtomic: WATCHED_AMOUNT,
    minConfirmations: 1,
    amountRule: "exact",
    spentStatus: false,
    fetch,
  });
  const base = syntheticChain(start, 40, 2, 4);
  const forkAt = base.length - depth;
  const shared = base.slice(0, forkAt);
  const oldPayment = { block: 0, tx: 0 };
  const newPayment = depth === 1 ? { block: 0, tx: 1 } : { block: depth - 1, tx: 0 };
  const oldChain = [
    ...shared,
    ...syntheticChain(start + forkAt, depth, 2, 4, oldPayment, shared[shared.length - 1].hash),
  ];
  const branch = [
    ...shared,
    ...syntheticChain(start + forkAt, depth, 2, 4, newPayment, shared[shared.length - 1].hash),
  ];
  const oldDaemons = nodes.map(() => syntheticDaemon(oldChain, { topHeight: start + 40 }));
  const oldVerdict = await verifyArrival(requestFor(routes(oldDaemons)));
  const branchDaemons = nodes.map(() => syntheticDaemon(branch, { topHeight: start + 40 }));
  const branchVerdict = await verifyArrival(requestFor(routes(branchDaemons)));
  const freshNodes = nodes.map((node) => ({
    url: `https://${prefix}-fresh-${new URL(node.url).hostname}`,
    operator: node.operator,
  }));
  const freshDaemons = freshNodes.map(() => syntheticDaemon(branch, { topHeight: start + 40 }));
  const freshByHost = new Map(freshNodes.map((node, index) => [new URL(node.url).hostname, freshDaemons[index]]));
  const freshRoute = (url, init) => freshByHost.get(new URL(url).hostname).fetch(url, init);
  const freshVerdict = await verifyArrival({ ...requestFor(freshRoute), nodes: freshNodes });
  const normalize = (value) =>
    JSON.parse(JSON.stringify(value), (key, item) =>
      typeof item === "string" && /^https:\/\//.test(item) ? "<url>" : item,
    );
  const oldTransfer = (oldVerdict.transfers || [])[0] || null;
  const newTransfer = (branchVerdict.transfers || [])[0] || null;
  const freshTransfer = (freshVerdict.transfers || [])[0] || null;
  check(
    oldVerdict.state === "arrived" &&
      branchVerdict.state === "arrived" &&
      freshVerdict.state === "arrived" &&
      oldTransfer &&
      newTransfer &&
      freshTransfer &&
      newTransfer.height === freshTransfer.height &&
      newTransfer.blockHash === freshTransfer.blockHash &&
      newTransfer.blockHash !== oldTransfer.blockHash &&
      JSON.stringify(normalize(branchVerdict)) === JSON.stringify(normalize(freshVerdict)),
    `a payment moved to another block in a reorganisation of depth ${depth} matches a fresh page`,
  );
}

// A TRANSACTION THAT STILL WAITS IN THE POOL IS NOT SEARCHED AGAIN FOR THE SAME ADDRESS, AND A CHANGED BODY UNDER
// THE SAME TXID IS SEARCHED LIKE A FRESH PAGE.
{
  const start = 2271800;
  const prefix = `stagenet-incremental-pool-${++daemonSequence}`;
  const nodes = ["a", "b"].map((letter) => ({
    url: `https://${prefix}-${letter}.example`,
    operator: `${prefix}-${letter}`,
  }));
  const routes = (daemons) => {
    const byHost = new Map(nodes.map((node, index) => [new URL(node.url).hostname, daemons[index]]));
    return (url, init) => byHost.get(new URL(url).hostname).fetch(url, init);
  };
  const poolBlob = watchedTx(watchedExtra(1980, 0));
  const poolDecoded = decodeTransactionBlob(poolBlob);
  const poolHash = poolDecoded.hash;
  const poolBody = poolDecoded.json;
  const chain = syntheticChain(start, 20, 2, 4);
  const requestFor = (fetch) => ({
    nodes,
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start,
    toHeight: null,
    expectedAtomic: WATCHED_AMOUNT,
    minConfirmations: 1,
    amountRule: "exact",
    spentStatus: false,
    fetch,
  });
  const firstDaemons = nodes.map(() =>
    syntheticDaemon(chain, { topHeight: start + 20, poolHashes: [poolHash], poolBody }),
  );
  const first = await verifyArrival(requestFor(routes(firstDaemons)));
  const secondDaemons = nodes.map(() =>
    syntheticDaemon(chain, { topHeight: start + 20, poolHashes: [poolHash], poolBody }),
  );
  const second = await verifyArrival(requestFor(routes(secondDaemons)));
  check(
    first.state === "pool" && first.keep === true && second.state === "pool" && second.keep === true,
    "a waiting pool transaction keeps its verdict on the next check",
  );
  const otherBody = decodeTransactionBlob(syntheticTx(syntheticExtra(1980, 99))).json;
  const changedDaemons = nodes.map(() =>
    syntheticDaemon(chain, { topHeight: start + 20, poolHashes: [poolHash], poolBody: otherBody }),
  );
  const changed = await verifyArrival(requestFor(routes(changedDaemons)));
  check(
    changed.state !== "pool" && changed.keep === false,
    `a different body under the same waiting txid is searched again (${changed.state})`,
  );
}

// A WAITING POOL PAYMENT KEEPS ITS TIME LOCK WHEN THE CALLER GIVES NO CLOCK, AND A CACHED BLOCK PAYMENT IS REPLAYED
// WITH CURRENT CONFIRMATIONS. A later block read that fails still returns the lock refreshed at the caller's clock.
{
  const start = 2271900;
  const future = Math.floor(Date.now() / 1000) + 3600;
  const prefix = `stagenet-incremental-locked-pool-${++daemonSequence}`;
  const node = { url: `https://${prefix}-a.example`, operator: `${prefix}-a` };
  const poolDecoded = decodeTransactionBlob(watchedTx(watchedExtra(1980, 1), future));
  const chain = syntheticChain(start, 3, 1, 4);
  const requestFor = (fetch, nowSec) => ({
    nodes: [node],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start + 100,
    toHeight: null,
    spentStatus: false,
    ...(nowSec === undefined ? {} : { nowSec }),
    fetch,
  });
  const firstDaemon = syntheticDaemon(chain, {
    topHeight: start + 3,
    poolHashes: [poolDecoded.hash],
    poolBody: poolDecoded.json,
  });
  const first = await readRecovery(requestFor((url, init) => firstDaemon.fetch(url, init)));
  const locked = (first.transfers || []).find((transfer) => transfer.pool === true) || null;
  check(
    locked &&
      locked.locked === true &&
      locked.unlock &&
      locked.unlock.locked === true &&
      locked.unlock.code === "locked_time" &&
      locked.unlock.untilTime === future,
    "a waiting pool payment keeps its time lock when no clock is passed",
  );
  const secondDaemon = syntheticDaemon(chain, {
    topHeight: start + 3,
    poolHashes: [poolDecoded.hash],
    poolBody: poolDecoded.json,
  });
  const second = await readRecovery(requestFor((url, init) => secondDaemon.fetch(url, init), future + 1));
  const unlocked = (second.transfers || []).find((transfer) => transfer.pool === true) || null;
  check(
    unlocked && unlocked.locked === false && unlocked.unlock && unlocked.unlock.code === "unlocked",
    "a waiting pool payment opens at the caller's clock after its time lock",
  );
}

{
  const start = 2271940;
  const prefix = `stagenet-incremental-cached-payment-${++daemonSequence}`;
  const node = { url: `https://${prefix}-a.example`, operator: `${prefix}-a` };
  const firstChain = syntheticChain(start, 20, 2, 4, { block: 19, tx: 0 });
  const secondChain = syntheticChain(start, 21, 2, 4, { block: 19, tx: 0 });
  const requestFor = (fetch) => ({
    node,
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start,
    toHeight: null,
    spentStatus: false,
    fetch,
  });
  const firstDaemon = syntheticDaemon(firstChain, { topHeight: start + 20 });
  const first = await readRecovery(requestFor((url, init) => firstDaemon.fetch(url, init)));
  const secondDaemon = syntheticDaemon(secondChain, { topHeight: start + 21 });
  const second = await readRecovery(requestFor((url, init) => secondDaemon.fetch(url, init)));
  const firstTransfer = (first.transfers || [])[0] || null;
  const secondTransfer = (second.transfers || [])[0] || null;
  const fetchedHeights = secondDaemon.calls
    .filter((call) => call.path.endsWith("/get_blocks_by_height.bin"))
    .flatMap((call) => requestHeights(call.body));
  check(
    firstTransfer &&
      secondTransfer &&
      secondTransfer.txid === firstTransfer.txid &&
      secondTransfer.height === start + 19 &&
      secondTransfer.confirmations === 2 &&
      secondTransfer.blockHash === firstTransfer.blockHash &&
      fetchedHeights.length === 1 &&
      fetchedHeights[0] === start + 20,
    "a cached block payment keeps its transfer and updates confirmations when the tip grows",
  );
}

{
  const start = 2271960;
  const future = Math.floor(Date.now() / 1000) + 7200;
  const prefix = `stagenet-incremental-stale-lock-${++daemonSequence}`;
  const node = { url: `https://${prefix}-a.example`, operator: `${prefix}-a` };
  const chain = syntheticChain(start, 20, 2, 4, { block: 0, tx: 0, unlockTime: future });
  const requestFor = (fetch, nowSec, checkpoint) => ({
    node,
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start,
    toHeight: null,
    spentStatus: false,
    nowSec,
    ...(checkpoint ? { checkpoint } : {}),
    fetch,
  });
  const firstDaemon = syntheticDaemon(chain, { topHeight: start + 20 });
  const first = await readRecovery(requestFor((url, init) => firstDaemon.fetch(url, init), future - 100));
  const firstTransfer = (first.transfers || [])[0] || null;
  const failingDaemon = () => syntheticDaemon(chain, { topHeight: start + 21 });
  const failingFetch = (responder) => async (url, init) => {
    if (new URL(url).pathname.endsWith("/get_blocks_by_height.bin") && requestHeights(init.body).includes(start + 20)) {
      return { ok: false, status: 503 };
    }
    return responder.fetch(url, init);
  };
  const plainDaemon = failingDaemon();
  const plain = await readRecovery(requestFor(failingFetch(plainDaemon), future + 1));
  const plainTransfer = (plain.transfers || [])[0] || null;
  check(
    firstTransfer &&
      firstTransfer.locked === true &&
      plain.complete === false &&
      plainTransfer &&
      plainTransfer.locked === false &&
      plainTransfer.unlock &&
      plainTransfer.unlock.code === "unlocked",
    "a failed later block still returns the cached payment with its lock refreshed",
  );
  let saved = null;
  const checkpoint = {
    read: () => null,
    save: async (record) => {
      saved = record;
    },
    discard: async () => {},
  };
  const checkpointDaemon = failingDaemon();
  const withCheckpoint = await readRecovery(requestFor(failingFetch(checkpointDaemon), future + 1, checkpoint));
  const checkpointTransfer = (saved && (saved.transfers || [])[0]) || null;
  check(
    withCheckpoint.complete === false &&
      checkpointTransfer &&
      checkpointTransfer.locked === false &&
      checkpointTransfer.unlock &&
      checkpointTransfer.unlock.code === "unlocked",
    "a checkpoint saved before a failed block carries the refreshed lock",
  );
}

{
  const start = 2271980;
  const prefix = `stagenet-incremental-pool-cpu-${++daemonSequence}`;
  const node = { url: `https://${prefix}-a.example`, operator: `${prefix}-a` };
  const hashes = Array.from({ length: 80 }, (_, index) => (index + 1).toString(16).padStart(64, "0"));
  const poolDecoded = decodeTransactionBlob(watchedTx(watchedExtra(1980, 0)));
  const chain = syntheticChain(start, 3, 1, 4);
  const requestFor = (fetch) => ({
    nodes: [node],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: start + 100,
    toHeight: null,
    spentStatus: false,
    fetch,
  });
  const firstDaemon = syntheticDaemon(chain, { topHeight: start + 3, poolHashes: hashes, poolBody: poolDecoded.json });
  const cpuFirstStart = process.cpuUsage();
  const first = await readRecovery(requestFor((url, init) => firstDaemon.fetch(url, init)));
  const cpuFirst = process.cpuUsage(cpuFirstStart);
  const secondDaemon = syntheticDaemon(chain, { topHeight: start + 3, poolHashes: hashes, poolBody: poolDecoded.json });
  const cpuSecondStart = process.cpuUsage();
  const second = await readRecovery(requestFor((url, init) => secondDaemon.fetch(url, init)));
  const cpuSecond = process.cpuUsage(cpuSecondStart);
  const firstCpu = cpuFirst.user + cpuFirst.system;
  const secondCpu = cpuSecond.user + cpuSecond.system;
  check(
    first.complete === true &&
      second.complete === true &&
      (second.transfers || []).length === (first.transfers || []).length &&
      secondCpu <= firstCpu / 2,
    `a second pool check does not search the waiting transactions again (${Math.round(secondCpu / 1000)} ms of ${Math.round(firstCpu / 1000)} ms)`,
  );
}

console.log("monero block batch: all checks passed");
