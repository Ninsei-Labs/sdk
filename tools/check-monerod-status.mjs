#!/usr/bin/env node
// A MONEROD ANSWER WITHOUT status: "OK" IS NOT AN EMPTY OR COMPLETE ANSWER.
//
// The daemon answers with `status: "OK"` on a usable answer. A missing status, BUSY or a foreign status means the
// answer cannot be used as evidence: a read must become unknown with the node named, never an empty block, an empty
// pool or an absent transaction. This guard drives the recorded stagenet answers through the primary read, the
// plain witness, scanRange, the height search, the withdrawal read and the node probe with one changed status.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRecovery, readRecoveryWitness, readWithdrawalState, recoveryEndHeight } from "../src/xmr-arrival.mjs";
import { scanRange } from "../engine/monero/scan.js";
import { decodeBlocksResponse } from "../engine/monero/blocks-parser/index.mjs";
import { probeMoneroNode } from "../src/public/xmr.mjs";
import { assertDecodeAsJson, RECORDED, recorded, recordedWireDaemon } from "./monerod-recorded.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

const arrival = readJson("tools/fixtures/stagenet-arrival.json");
const presentBlock = recorded("present-block");
const recordedHeader = recorded("header-2227758");
const decoded = decodeBlocksResponse(
  new Uint8Array(readFileSync(join(ROOT, "tools/fixtures/monero-blocks-parser/stagenet-20.bin"))),
  { includeMinerHashes: true },
);
const heights = decoded.blocks.map((block) => Number(block.miner_tx.vin[0].gen.height));
const firstHeight = heights[0];
const lastHeight = heights[heights.length - 1];
const infoHeight = lastHeight + 1;
const node = { url: "https://stagenet.example", operator: "stagenet" };

const blocksByHeight = new Map(
  decoded.blocks.map((block, i) => [
    heights[i],
    { block, hash: decoded.block_hashes[i], minerHash: decoded.miner_hashes[i] },
  ]),
);
const txsByHash = new Map();
decoded.blocks.forEach((block, i) =>
  block.tx_hashes.forEach((hash, j) => txsByHash.set(hash, { height: heights[i], tx: decoded.txs[i][j] })),
);

const reply = (body) => ({ ok: true, status: 200, json: async () => body });

function applyStatus(target, mode) {
  if (!mode) return;
  if (mode === "missing") delete target.status;
  else target.status = mode;
}

function recordedDaemon({ infoStatus = null, blockStatus = null, transactionsStatus = null, poolStatus = null } = {}) {
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const request = typeof init.body === "string" ? JSON.parse(init.body) : null;
    if (path.endsWith("/json_rpc")) {
      if (request.method === "get_info") {
        const result = { status: "OK", height: infoHeight, synchronized: true, nettype: "stagenet" };
        applyStatus(result, infoStatus);
        return reply({ jsonrpc: "2.0", id: "info", result });
      }
      if (request.method === "get_block") {
        const height = Number(request.params && request.params.height);
        const entry = blocksByHeight.get(height);
        if (!entry) return { ok: false, status: 404, json: async () => ({}) };
        const result = {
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
        };
        applyStatus(result, blockStatus);
        return reply({ jsonrpc: "2.0", id: "block", result });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (path.endsWith("/get_transactions")) {
      assertDecodeAsJson(request);
      const hashes = request.txs_hashes || [];
      const txs = [];
      const txsAsJson = [];
      for (const hash of hashes) {
        const found = txsByHash.get(String(hash).toLowerCase());
        if (!found) continue;
        txs.push({ tx_hash: hash, block_height: found.height, confirmations: 3, in_pool: false });
        txsAsJson.push(JSON.stringify(found.tx));
      }
      const body = { status: "OK", credits: 0, txs, txs_as_json: txsAsJson };
      applyStatus(body, transactionsStatus);
      return reply(body);
    }
    if (path.endsWith("/get_transaction_pool_hashes")) {
      const body = { status: "OK", credits: 0, tx_hashes: [] };
      applyStatus(body, poolStatus);
      return reply(body);
    }
    throw new Error("unexpected route " + url);
  };
  return { fetch };
}

const primaryRequest = (daemon, extra = {}) => ({
  node,
  address: arrival.address,
  viewSecret: arrival.viewSecret,
  spendPub: arrival.spendPub,
  fromHeight: firstHeight,
  toHeight: lastHeight,
  blockRead: "single",
  fetch: daemon.fetch,
  ...extra,
});
const witnessRequest = (daemon, extra = {}) => ({
  node: { url: "https://witness.example", operator: "witness" },
  address: arrival.address,
  viewSecret: arrival.viewSecret,
  spendPub: arrival.spendPub,
  fromHeight: firstHeight,
  toHeight: lastHeight,
  tipHeight: lastHeight,
  blockRead: "single",
  fetch: daemon.fetch,
  ...extra,
});
const scanRequest = (daemon) => ({
  daemonUrl: "https://stagenet.example",
  fromHeight: firstHeight,
  toHeight: lastHeight,
  watched: [],
  fetchImpl: daemon.fetch,
});

const withdrawalKeyImage = arrival.tx.vin[0].key.k_image;
const withdrawalRequest = (daemon) => ({
  node,
  txid: arrival.txid,
  keyImages: [withdrawalKeyImage],
  fetch: daemon.fetch,
});
function withdrawalDaemon({ transactionsStatus = null, headerStatus = null } = {}) {
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const request = JSON.parse(init.body);
    if (path.endsWith("/get_transactions")) {
      assertDecodeAsJson(request);
      const body = structuredClone(presentBlock);
      applyStatus(body, transactionsStatus);
      return reply(body);
    }
    if (path.endsWith("/json_rpc")) {
      const result = structuredClone(recordedHeader.result);
      applyStatus(result, headerStatus);
      return reply({ jsonrpc: "2.0", id: request.id, result });
    }
    throw new Error("unexpected route " + url);
  };
  return { fetch };
}

const rangeFixture = readJson("tools/fixtures/height-ranges.json").ranges.stagenet;
const rangeHeaders = new Map(
  rangeFixture.headers.map(([height, timestamp]) => [
    height,
    { height, timestamp, hash: height.toString(16).padStart(64, "0") },
  ]),
);
const rangeTop = rangeFixture.to;
const rangeNode = { url: "https://height.example", operator: "height" };

function rangeDaemon({ infoStatus = null, headerStatus = null, rangeStatus = null } = {}) {
  const fetch = async (url, init = {}) => {
    const request = JSON.parse(init.body);
    const respond = (result) => reply({ jsonrpc: "2.0", id: request.id, result });
    if (request.method === "get_info") {
      const result = { status: "OK", height: rangeTop + 1, synchronized: true, nettype: "stagenet" };
      applyStatus(result, infoStatus);
      return respond(result);
    }
    if (request.method === "get_block_header_by_height") {
      const height = Number(request.params.height);
      const entry = rangeHeaders.get(height);
      if (!entry) return { ok: false, status: 404, json: async () => ({}) };
      const result = { status: "OK", block_header: entry };
      applyStatus(result, headerStatus);
      return respond(result);
    }
    if (request.method === "get_block_headers_range") {
      const from = Number(request.params.start_height);
      const to = Number(request.params.end_height);
      const headers = [];
      for (let height = from; height <= to; height += 1) {
        const entry = rangeHeaders.get(height);
        if (!entry) return { ok: false, status: 404, json: async () => ({}) };
        headers.push(entry);
      }
      const result = { status: "OK", headers };
      applyStatus(result, rangeStatus);
      return respond(result);
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetch };
}

let checks = 0;
const problems = [];
const check = (condition, message) => {
  checks += 1;
  if (condition) console.log("  ok    " + message);
  else {
    problems.push(message);
    console.log("  FAIL  " + message);
  }
};

const failedNode = (result, url) =>
  result.complete === false &&
  Array.isArray(result.failed) &&
  result.failed.some((failure) => failure && failure.url === url);

console.log("=== 1) THE RECORDED STAGENET READS ARE COMPLETE WITH status: OK ===");
{
  const primary = await readRecovery(primaryRequest(recordedDaemon()));
  check(primary.complete === true, "the recorded primary read is complete");
  const witness = await readRecoveryWitness(witnessRequest(recordedDaemon()));
  check(witness.complete === true, "the recorded witness read is complete");
  const scanned = await scanRange(scanRequest(recordedDaemon()));
  check(scanned.complete === true, "the recorded scanRange read is complete");
  const height = await recoveryEndHeight({
    node: rangeNode,
    t1: rangeHeaders.get(rangeTop - 200).timestamp,
    marginSeconds: 0,
    fetch: rangeDaemon().fetch,
  });
  check(Number.isSafeInteger(height.toHeight), "the recorded height search returns a height");
  const withdrawal = await readWithdrawalState(withdrawalRequest(withdrawalDaemon()));
  check(
    withdrawal.complete === true && withdrawal.target && withdrawal.target.txid === arrival.txid,
    "the recorded withdrawal read finds the transaction",
  );
  const probe = await probeMoneroNode({
    url: "https://probe.example",
    fetchImpl: recordedDaemon().fetch,
  });
  check(probe.ok === true, "the recorded node probe succeeds");
}

const singleBlockRequest = (fetch) => ({
  node,
  address: arrival.address,
  viewSecret: arrival.viewSecret,
  spendPub: arrival.spendPub,
  fromHeight: RECORDED.blockHeight,
  toHeight: RECORDED.blockHeight,
  blockRead: "single",
  fetch,
});
const applyRecordedStatus =
  (mode) =>
  ({ name, body }) => {
    const holder =
      name === "get-info" || name === "get-block-2227758" || name === "header-2227758" ? body.result : body;
    if (mode === "missing") delete holder.status;
    else holder.status = mode;
  };

console.log("=== 1b) THE RECORDED SINGLE-BLOCK ANSWERS ARE ACCEPTED AND SEALED BY THE SAME STATUS GATE ===");
{
  const d = recordedWireDaemon();
  const primary = await readRecovery(singleBlockRequest(d.fetch));
  check(
    primary.complete === true && primary.through && primary.through.height === RECORDED.blockHeight,
    "the recorded single-block read completes through the captured block",
  );
  check(
    primary.transfers.length === 1 && primary.transfers[0].txid === RECORDED.blockTxid,
    "the recorded single-block read finds the captured transaction",
  );
  check(
    ["get-info", "get-block-2227758", "present-block"].every((name) => d.served.includes(name)),
    "the primary read served the recorded info, block and transaction answers",
  );
  const txRequests = d.requests.filter((entry) => entry.path.endsWith("/get_transactions"));
  check(
    txRequests.length > 0 &&
      txRequests.every(
        (entry) =>
          entry.request.decode_as_json === true &&
          Array.isArray(entry.request.txs_hashes) &&
          entry.request.txs_hashes.length > 0,
      ),
    "every /get_transactions request asks decode_as_json and names hashes",
  );
  const probe = await probeMoneroNode({ url: "https://stagenet.example", fetchImpl: d.fetch });
  check(probe.ok === true && probe.nettype === "stagenet", "the node probe accepts the recorded get_info answer");
}
for (const [label, image, spent, pool] of [
  ["a block spend", RECORDED.blockKeyImage, 1, false],
  ["a pool spend", RECORDED.poolKeyImage, 1, true],
  ["an unspent input", RECORDED.unspentKeyImage, 0, false],
]) {
  const d = recordedWireDaemon();
  const state = await readWithdrawalState({
    node,
    txid: RECORDED.unknownTxid,
    keyImages: [image],
    fetch: d.fetch,
  });
  const expectedName = spent === 1 ? (pool ? "spent-pool" : "spent-block") : "unspent";
  check(
    state.complete === true &&
      state.target === null &&
      state.spends.length === spent &&
      (spent === 0 || state.spends[0].pool === pool),
    `the recorded withdrawal read handles ${label}`,
  );
  check(
    d.served.includes("unknown") && d.served.includes(expectedName),
    `the recorded withdrawal read served the captured unknown and ${expectedName} answers`,
  );
  const txRequests = d.requests.filter((entry) => entry.path.endsWith("/get_transactions"));
  check(
    txRequests.length > 0 && txRequests.every((entry) => entry.request.decode_as_json === true),
    `every /get_transactions request for ${label} asks decode_as_json`,
  );
}
for (const mode of ["missing", "BUSY"]) {
  for (const name of ["get-info", "get-block-2227758", "present-block"]) {
    const d = recordedWireDaemon({ mutate: applyRecordedStatus(mode) });
    const read = await readRecovery(singleBlockRequest(d.fetch));
    check(
      read.complete === false && failedNode(read, node.url),
      `the recorded primary read refuses ${mode} on ${name}`,
    );
  }
  for (const [label, image] of [
    ["the unknown transaction", RECORDED.unspentKeyImage],
    ["the spent-block answer", RECORDED.blockKeyImage],
  ]) {
    const d = recordedWireDaemon({ mutate: applyRecordedStatus(mode) });
    const state = await readWithdrawalState({
      node,
      txid: RECORDED.unknownTxid,
      keyImages: [image],
      fetch: d.fetch,
    });
    check(
      state.complete === false && failedNode(state, node.url),
      `the recorded withdrawal read refuses ${mode} on ${label}`,
    );
  }
}

for (const mode of ["missing", "BUSY"]) {
  const name = mode === "missing" ? "a missing status" : "a BUSY status";
  const status = mode === "missing" ? "missing" : "BUSY";

  console.log("=== 2) THE PRIMARY READ REFUSES " + name.toUpperCase() + " ===");
  for (const [label, options] of [
    ["info", { infoStatus: status }],
    ["block", { blockStatus: status }],
    ["transactions", { transactionsStatus: status }],
    ["pool", { poolStatus: status }],
  ]) {
    const result = await readRecovery(primaryRequest(recordedDaemon(options)));
    check(
      result.complete === false && failedNode(result, node.url),
      `the primary read keeps ${name} on ${label} unknown`,
    );
  }

  console.log("=== 3) THE WITNESS READ REFUSES " + name.toUpperCase() + " ===");
  for (const [label, options] of [
    ["info", { infoStatus: status }],
    ["block", { blockStatus: status }],
    ["transactions", { transactionsStatus: status }],
  ]) {
    const result = await readRecoveryWitness(witnessRequest(recordedDaemon(options)));
    check(
      result.complete === false && failedNode(result, "https://witness.example"),
      `the witness read keeps ${name} on ${label} unknown`,
    );
  }

  console.log("=== 4) scanRange REFUSES " + name.toUpperCase() + " ===");
  {
    const block = await scanRange(scanRequest(recordedDaemon({ blockStatus: status })));
    check(
      block.complete === false &&
        block.missingHeights.length === heights.length &&
        block.incompleteReason === "blocks-unreadable",
      `scanRange marks every block missing for ${name} on a block answer`,
    );
    const txs = await scanRange(scanRequest(recordedDaemon({ transactionsStatus: status })));
    check(
      txs.complete === false && txs.missingHeights.length > 0 && txs.incompleteReason === "blocks-unreadable",
      `scanRange marks the transaction blocks missing for ${name} on a transactions answer`,
    );
  }

  console.log("=== 5) THE HEIGHT SEARCH REFUSES " + name.toUpperCase() + " ===");
  for (const [label, options] of [
    ["info", { infoStatus: status }],
    ["header", { headerStatus: status }],
    ["range", { rangeStatus: status }],
  ]) {
    let error = null;
    try {
      await recoveryEndHeight({
        node: rangeNode,
        t1: rangeHeaders.get(rangeTop - 200).timestamp,
        marginSeconds: 0,
        fetch: rangeDaemon(options).fetch,
      });
    } catch (caught) {
      error = caught;
    }
    check(
      Boolean(error && error.code === "xmr-no-nodes" && error.params && error.params.node === rangeNode.url),
      `the height search refuses ${name} on the ${label} answer with its node`,
    );
  }

  console.log("=== 6) THE WITHDRAWAL READ REFUSES " + name.toUpperCase() + " ===");
  for (const [label, options] of [
    ["transactions", { transactionsStatus: status }],
    ["header", { headerStatus: status }],
  ]) {
    const result = await readWithdrawalState(withdrawalRequest(withdrawalDaemon(options)));
    check(
      result.complete === false && failedNode(result, node.url),
      `the withdrawal read keeps ${name} on a ${label} answer unknown`,
    );
  }

  console.log("=== 7) THE NODE PROBE REFUSES " + name.toUpperCase() + " ===");
  {
    const result = await probeMoneroNode({
      url: "https://probe.example",
      fetchImpl: recordedDaemon({ infoStatus: status }).fetch,
    });
    const expectedWhy = mode === "BUSY" ? "busy" : "rpc-status";
    check(result.ok === false && result.why === expectedWhy, `the node probe refuses ${name} on get_info`);
  }
}

console.log("=== 8) A FOREIGN NON-BUSY get_info STATUS KEEPS ITS BUSY REFUSAL ===");
{
  const primary = await readRecovery(primaryRequest(recordedDaemon({ infoStatus: "PAYMENT REQUIRED" })));
  check(
    primary.complete === false &&
      failedNode(primary, node.url) &&
      primary.failed.some((failure) => failure && failure.why === "busy"),
    "the primary read refuses a foreign non-BUSY get_info status as busy",
  );
  let error = null;
  try {
    await recoveryEndHeight({
      node: rangeNode,
      t1: rangeHeaders.get(rangeTop - 200).timestamp,
      marginSeconds: 0,
      fetch: rangeDaemon({ infoStatus: "PAYMENT REQUIRED" }).fetch,
    });
  } catch (caught) {
    error = caught;
  }
  check(
    Boolean(
      error &&
      error.code === "xmr-no-nodes" &&
      error.params &&
      error.params.node === rangeNode.url &&
      error.params.why === "busy",
    ),
    "the height search refuses a foreign non-BUSY get_info status as busy",
  );
}

console.log("");
console.log(
  problems.length
    ? "FAILED: " + problems.length + " (passed " + checks + ")"
    : "monerod status: " + checks + " checks passed.",
);
if (problems.length) process.exit(1);
