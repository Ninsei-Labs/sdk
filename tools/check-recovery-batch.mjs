#!/usr/bin/env node
// THE BATCH BLOCK READER IN THE SDK. The real binary parser fixture is served through a fake daemon; the default
// /get_blocks_by_height.bin walk must match the legacy JSON walk, a partial or malformed batch must stay an
// incomplete read, and the plain witness must ask for one whole grid window per batch.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRecovery, readRecoveryWitness, readWithdrawalCheck } from "../src/xmr-arrival.mjs";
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

const check = (condition, message) => {
  if (!condition) {
    console.log("  FAIL  " + message);
    process.exit(1);
  }
  console.log("  ok    " + message);
};

function daemon({
  binary = twenty,
  binaryFor = null,
  topHeight = 2271620,
  decodedBlocks = decoded,
  blockHashes = BLOCK_HASHES,
} = {}) {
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
      const bytes = binaryFor ? await binaryFor(requestHeights(init.body)) : binary;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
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
    if (path.endsWith("/is_key_image_spent")) {
      const images = body && Array.isArray(body.key_images) ? body.key_images : [];
      return { ok: true, json: async () => ({ status: "OK", spent_status: images.map(() => 0) }) };
    }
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
const watchedTx = (extra) =>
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
const syntheticChain = (startHeight, blockCount, txCount, extraLength, payment = null) => {
  const entries = [];
  let previous = new Uint8Array(32);
  for (let i = 0; i < blockCount; i += 1) {
    const height = startHeight + i;
    const txs = [];
    const txHashes = [];
    for (let j = 0; j < txCount; j += 1) {
      const sequence = i * txCount + j;
      const isPayment = payment && payment.block === i && payment.tx === j;
      const blob = isPayment
        ? watchedTx(watchedExtra(Math.max(extraLength, watchedExtraPrefix.length), sequence))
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
const syntheticDaemon = (entries) => {
  const byHeight = new Map(entries.map((entry) => [entry.height, entry]));
  return daemon({
    binaryFor: (heights) => syntheticResponse(heights.map((height) => byHeight.get(height))),
    decodedBlocks: { blocks: [], txs: [], miner_hashes: [] },
    blockHashes: [],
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

console.log("monero block batch: all checks passed");
