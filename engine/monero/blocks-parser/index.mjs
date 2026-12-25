import { decodePortableStorage } from "./portable-storage.mjs";
import { decodeBlockBlob, decodeTransactionBlob } from "./cryptonote.mjs";
import { MAX_BLOCK_BYTES, MAX_RESPONSE_BYTES, MAX_TOTAL_EXTRA_BYTES } from "./binary.mjs";
import { fail } from "./errors.mjs";

export { decodePortableStorage } from "./portable-storage.mjs";
export { decodeBlockBlob, decodeTransactionBlob } from "./cryptonote.mjs";
export { ParserError } from "./errors.mjs";
export { encodeBlocksByHeightRequest } from "./request.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true });

const text = (bytes, what) => {
  if (!(bytes instanceof Uint8Array)) fail("bad-shape", `${what} is not a byte string`);
  try {
    return utf8.decode(bytes);
  } catch {
    fail("bad-utf8", `${what} is not UTF-8`);
  }
};

/**
 * Decode a /get_blocks_by_height.bin response.
 *
 * The response is an epee portable-storage map: status, untrusted and blocks[].
 * Each block entry carries a cryptonote binary block blob (header, miner tx and
 * tx hashes), and optionally the matching transaction blobs in `txs`.
 * The returned shape follows the daemon's JSON conversion used by the SDK:
 *   { blocks: [...], txs: [[...]], block_hashes: [...], status, untrusted }
 * No network access, no implicit verification decisions: every hash and field
 * is validated here, and a malformed or inconsistent answer throws ParserError.
 */
export function decodeBlocksResponse(bytes, options = {}) {
  if (bytes instanceof Uint8Array && bytes.length > MAX_RESPONSE_BYTES) {
    fail("limits", `response length ${bytes.length} exceeds ${MAX_RESPONSE_BYTES}`, null, { batchLimit: true });
  }
  const root = decodePortableStorage(bytes);
  const status = text(root.status, "status");
  if (root.untrusted !== undefined && typeof root.untrusted !== "boolean") {
    fail("bad-bool", "untrusted is not a boolean");
  }
  // Intentional contract: a real boolean (monero-ts exposes the same value as
  // the strings "true"/"false", which is easy to misuse in conditions).
  const untrusted = root.untrusted === true;
  if (status !== "OK") fail("status-not-ok", `daemon status: ${status}`);
  if (root.blocks === undefined) {
    return {
      blocks: [],
      txs: [],
      block_hashes: [],
      status,
      untrusted,
      ...(options.includeMinerHashes === true ? { miner_hashes: [] } : {}),
      ...(options.includeSources === true ? { sources: [] } : {}),
    };
  }
  if (!Array.isArray(root.blocks)) fail("bad-shape", "blocks is not an array");
  const blocks = [];
  const txs = [];
  const blockHashes = [];
  const minerHashes = options.includeMinerHashes === true ? [] : null;
  const sources = options.includeSources === true ? [] : null;
  const extraBudgetLimit = root.blocks.length === 1 ? MAX_BLOCK_BYTES : MAX_TOTAL_EXTRA_BYTES;
  const extraBudget = { remaining: extraBudgetLimit, limit: extraBudgetLimit };
  for (let i = 0; i < root.blocks.length; i++) {
    const entry = root.blocks[i];
    if (!entry || typeof entry !== "object" || !(entry.block instanceof Uint8Array)) {
      fail("bad-shape", `blocks[${i}] has no block blob`);
    }
    if (entry.pruned !== undefined && typeof entry.pruned !== "boolean") {
      fail("bad-bool", `blocks[${i}].pruned is not a boolean`);
    }
    if (entry.pruned === true) fail("unsupported-pruned", `blocks[${i}] is marked pruned`);
    const decodedBlock = decodeBlockBlob(entry.block, { extraBudget });
    const blockTxs = entry.txs ?? [];
    if (!Array.isArray(blockTxs)) fail("bad-shape", `blocks[${i}].txs is not an array`);
    if (blockTxs.length !== decodedBlock.json.tx_hashes.length) {
      fail(
        "tx-count-mismatch",
        `blocks[${i}] has ${blockTxs.length} txs for ${decodedBlock.json.tx_hashes.length} hashes`,
      );
    }
    const outTxs = new Array(blockTxs.length);
    for (let j = 0; j < blockTxs.length; j++) {
      if (!(blockTxs[j] instanceof Uint8Array)) fail("bad-shape", `blocks[${i}].txs[${j}] is not a blob`);
      const decodedTx = decodeTransactionBlob(blockTxs[j], { extraBudget });
      if (decodedTx.hash !== decodedBlock.json.tx_hashes[j]) {
        fail("tx-hash-mismatch", `blocks[${i}].txs[${j}] hash ${decodedTx.hash} != ${decodedBlock.json.tx_hashes[j]}`);
      }
      outTxs[j] = decodedTx.json;
    }
    blocks.push(decodedBlock.json);
    txs.push(outTxs);
    blockHashes.push(decodedBlock.hash);
    if (minerHashes) minerHashes.push(decodedBlock.minerHash);
    if (sources)
      sources.push({ block: entry.block, txs: blockTxs, hash: decodedBlock.hash, minerHash: decodedBlock.minerHash });
  }
  return {
    blocks,
    txs,
    block_hashes: blockHashes,
    status,
    untrusted,
    ...(minerHashes ? { miner_hashes: minerHashes } : {}),
    ...(sources ? { sources } : {}),
  };
}

/** The same decode, yielding between blocks so a browser page can answer while a 20-block batch is parsed. */
export async function decodeBlocksResponseAsync(bytes, options = {}, afterEach = null) {
  if (bytes instanceof Uint8Array && bytes.length > MAX_RESPONSE_BYTES) {
    fail("limits", `response length ${bytes.length} exceeds ${MAX_RESPONSE_BYTES}`, null, { batchLimit: true });
  }
  const root = decodePortableStorage(bytes);
  const status = text(root.status, "status");
  if (root.untrusted !== undefined && typeof root.untrusted !== "boolean") {
    fail("bad-bool", "untrusted is not a boolean");
  }
  const untrusted = root.untrusted === true;
  if (status !== "OK") fail("status-not-ok", `daemon status: ${status}`);
  if (root.blocks === undefined) {
    return {
      blocks: [],
      txs: [],
      block_hashes: [],
      status,
      untrusted,
      ...(options.includeMinerHashes === true ? { miner_hashes: [] } : {}),
      ...(options.includeSources === true ? { sources: [] } : {}),
    };
  }
  if (!Array.isArray(root.blocks)) fail("bad-shape", "blocks is not an array");
  const blocks = [];
  const txs = [];
  const blockHashes = [];
  const minerHashes = options.includeMinerHashes === true ? [] : null;
  const sources = options.includeSources === true ? [] : null;
  const extraBudgetLimit = root.blocks.length === 1 ? MAX_BLOCK_BYTES : MAX_TOTAL_EXTRA_BYTES;
  const extraBudget = { remaining: extraBudgetLimit, limit: extraBudgetLimit };
  for (let i = 0; i < root.blocks.length; i++) {
    const entry = root.blocks[i];
    if (!entry || typeof entry !== "object" || !(entry.block instanceof Uint8Array)) {
      fail("bad-shape", `blocks[${i}] has no block blob`);
    }
    if (entry.pruned !== undefined && typeof entry.pruned !== "boolean") {
      fail("bad-bool", `blocks[${i}].pruned is not a boolean`);
    }
    if (entry.pruned === true) fail("unsupported-pruned", `blocks[${i}] is marked pruned`);
    const decodedBlock = decodeBlockBlob(entry.block, { extraBudget });
    const blockTxs = entry.txs ?? [];
    if (!Array.isArray(blockTxs)) fail("bad-shape", `blocks[${i}].txs is not an array`);
    if (blockTxs.length !== decodedBlock.json.tx_hashes.length) {
      fail(
        "tx-count-mismatch",
        `blocks[${i}] has ${blockTxs.length} txs for ${decodedBlock.json.tx_hashes.length} hashes`,
      );
    }
    const outTxs = new Array(blockTxs.length);
    for (let j = 0; j < blockTxs.length; j++) {
      if (!(blockTxs[j] instanceof Uint8Array)) fail("bad-shape", `blocks[${i}].txs[${j}] is not a blob`);
      const decodedTx = decodeTransactionBlob(blockTxs[j], { extraBudget });
      if (decodedTx.hash !== decodedBlock.json.tx_hashes[j]) {
        fail("tx-hash-mismatch", `blocks[${i}].txs[${j}] hash ${decodedTx.hash} != ${decodedBlock.json.tx_hashes[j]}`);
      }
      outTxs[j] = decodedTx.json;
      if (typeof afterEach === "function") await afterEach(i, j);
    }
    blocks.push(decodedBlock.json);
    txs.push(outTxs);
    blockHashes.push(decodedBlock.hash);
    if (minerHashes) minerHashes.push(decodedBlock.minerHash);
    if (sources)
      sources.push({ block: entry.block, txs: blockTxs, hash: decodedBlock.hash, minerHash: decodedBlock.minerHash });
    if (typeof afterEach === "function") await afterEach(i, root.blocks.length);
  }
  return {
    blocks,
    txs,
    block_hashes: blockHashes,
    status,
    untrusted,
    ...(minerHashes ? { miner_hashes: minerHashes } : {}),
    ...(sources ? { sources } : {}),
  };
}
