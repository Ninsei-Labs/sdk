#!/usr/bin/env node
// AN UNTRUSTED NODE ANSWER IS NOT A VERDICT.
//
// The node marks some answers `untrusted: true`: the answer has not been proved against the chain. Every Monero read
// that can end in "no XMR", "unspent" or "arrived" must make the read unknown and name the node instead of using
// that answer. This guard drives the recorded stagenet block set and the recorded stagenet header range through
// the primary read, the plain witness, scanRange, the height search and the node probe with one changed field.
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

function recordedDaemon({ untrusted = null } = {}) {
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const request = typeof init.body === "string" ? JSON.parse(init.body) : null;
    if (path.endsWith("/json_rpc")) {
      if (request.method === "get_info") {
        const result = { status: "OK", height: infoHeight, synchronized: true, nettype: "stagenet" };
        if (untrusted === "info") result.untrusted = true;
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
        if (untrusted === "block") result.untrusted = true;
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
      if (untrusted === "transactions") body.untrusted = true;
      return reply(body);
    }
    if (path.endsWith("/get_transaction_pool_hashes")) {
      const body = { status: "OK", credits: 0, tx_hashes: [] };
      if (untrusted === "pool") body.untrusted = true;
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
function withdrawalDaemon({ untrusted = null } = {}) {
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const request = JSON.parse(init.body);
    if (path.endsWith("/get_transactions")) {
      assertDecodeAsJson(request);
      const body = structuredClone(presentBlock);
      if (untrusted === "transactions") body.untrusted = true;
      return reply(body);
    }
    if (path.endsWith("/json_rpc")) {
      const result = structuredClone(recordedHeader.result);
      if (untrusted === "header") result.untrusted = true;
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

function rangeDaemon({ untrusted = null } = {}) {
  const fetch = async (url, init = {}) => {
    const request = JSON.parse(init.body);
    const respond = (result) => reply({ jsonrpc: "2.0", id: request.id, result });
    if (request.method === "get_info") {
      const result = { status: "OK", height: rangeTop + 1, synchronized: true, nettype: "stagenet" };
      if (untrusted === "info") result.untrusted = true;
      return respond(result);
    }
    if (request.method === "get_block_header_by_height") {
      const height = Number(request.params.height);
      const entry = rangeHeaders.get(height);
      if (!entry) return { ok: false, status: 404, json: async () => ({}) };
      const result = { status: "OK", block_header: entry };
      if (untrusted === "header") result.untrusted = true;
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
      if (untrusted === "range") result.untrusted = true;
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

console.log("=== 1) THE RECORDED STAGENET READ IS COMPLETE WITHOUT THE MARKER ===");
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
const markRecordedUntrusted = ({ name, body }) => {
  if (name === "get-info" || name === "get-block-2227758" || name === "header-2227758") body.result.untrusted = true;
  else body.untrusted = true;
};

console.log("=== 1b) THE RECORDED SINGLE-BLOCK ANSWERS ARE ACCEPTED AND MARKED WHEN UNTRUSTED ===");
{
  const d = recordedWireDaemon();
  const primary = await readRecovery(singleBlockRequest(d.fetch));
  check(
    primary.complete === true && primary.through && primary.through.height === RECORDED.blockHeight,
    "the recorded single-block read completes through the captured block",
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
for (const name of ["get-info", "get-block-2227758", "present-block"]) {
  const d = recordedWireDaemon({ mutate: markRecordedUntrusted });
  const read = await readRecovery(singleBlockRequest(d.fetch));
  check(
    read.complete === false && failedNode(read, node.url),
    `the recorded primary read keeps an untrusted ${name} answer unknown`,
  );
}
{
  const d = recordedWireDaemon({ mutate: markRecordedUntrusted });
  const probe = await probeMoneroNode({ url: "https://stagenet.example", fetchImpl: d.fetch });
  check(
    probe.ok === false && probe.why === "untrusted",
    "the node probe refuses an untrusted recorded get_info answer",
  );
}
for (const [label, image] of [
  ["the unknown transaction", RECORDED.unspentKeyImage],
  ["the spent-block answer", RECORDED.blockKeyImage],
]) {
  const d = recordedWireDaemon({ mutate: markRecordedUntrusted });
  const state = await readWithdrawalState({
    node,
    txid: RECORDED.unknownTxid,
    keyImages: [image],
    fetch: d.fetch,
  });
  check(
    state.complete === false && failedNode(state, node.url),
    `the recorded withdrawal read keeps untrusted ${label} unknown`,
  );
}
{
  const d = recordedWireDaemon();
  const state = await readWithdrawalState({
    node,
    txid: RECORDED.unknownTxid,
    keyImages: [RECORDED.unspentKeyImage],
    fetch: d.fetch,
  });
  check(
    state.complete === true && state.target === null && state.spends.length === 0,
    "the recorded unknown and unspent answers are accepted without the marker",
  );
}

console.log("=== 2) THE PRIMARY READ REFUSES EVERY UNTRUSTED ANSWER ===");
for (const [label, untrusted, expectedWhy] of [
  ["info", "info", "untrusted"],
  ["block", "block", "untrusted"],
  ["transactions", "transactions", "untrusted"],
  ["pool", "pool", "pool-read"],
]) {
  const result = await readRecovery(primaryRequest(recordedDaemon({ untrusted })));
  check(
    result.complete === false &&
      failedNode(result, node.url) &&
      result.failed.some((failure) => failure.why === expectedWhy),
    `the primary read keeps an untrusted ${label} answer unknown`,
  );
}

console.log("=== 3) THE WITNESS READ REFUSES EVERY UNTRUSTED ANSWER ===");
for (const [label, untrusted] of [
  ["info", "info"],
  ["block", "block"],
  ["transactions", "transactions"],
]) {
  const result = await readRecoveryWitness(witnessRequest(recordedDaemon({ untrusted })));
  check(
    result.complete === false && failedNode(result, "https://witness.example"),
    `the witness read keeps an untrusted ${label} answer unknown`,
  );
}

console.log("=== 4) scanRange REFUSES EVERY UNTRUSTED ANSWER ===");
{
  const block = await scanRange(scanRequest(recordedDaemon({ untrusted: "block" })));
  check(
    block.complete === false &&
      block.missingHeights.length === heights.length &&
      block.incompleteReason === "blocks-unreadable",
    "scanRange marks every block missing for an untrusted block answer",
  );
  const txs = await scanRange(scanRequest(recordedDaemon({ untrusted: "transactions" })));
  check(
    txs.complete === false && txs.missingHeights.length > 0 && txs.incompleteReason === "blocks-unreadable",
    "scanRange marks the transaction blocks missing for an untrusted transactions answer",
  );
}

console.log("=== 5) THE HEIGHT SEARCH REFUSES EVERY UNTRUSTED ANSWER ===");
for (const [label, untrusted] of [
  ["info", "info"],
  ["header", "header"],
  ["range", "range"],
]) {
  let error = null;
  try {
    await recoveryEndHeight({
      node: rangeNode,
      t1: rangeHeaders.get(rangeTop - 200).timestamp,
      marginSeconds: 0,
      fetch: rangeDaemon({ untrusted }).fetch,
    });
  } catch (caught) {
    error = caught;
  }
  check(
    Boolean(error && error.code === "xmr-no-nodes" && error.params && error.params.node === rangeNode.url),
    `the height search refuses an untrusted ${label} answer with its node`,
  );
}

console.log("=== 6) THE WITHDRAWAL READ REFUSES UNTRUSTED ANSWERS ===");
for (const [label, untrusted] of [
  ["transactions", "transactions"],
  ["header", "header"],
]) {
  const result = await readWithdrawalState(withdrawalRequest(withdrawalDaemon({ untrusted })));
  check(
    result.complete === false && failedNode(result, node.url),
    `the withdrawal read keeps an untrusted ${label} answer unknown`,
  );
}

console.log("=== 7) THE NODE PROBE REFUSES AN UNTRUSTED get_info ANSWER ===");
{
  const result = await probeMoneroNode({
    url: "https://probe.example",
    fetchImpl: recordedDaemon({ untrusted: "info" }).fetch,
  });
  check(result.ok === false && result.why === "untrusted", "the node probe refuses an untrusted get_info answer");
}

console.log("");
console.log(
  problems.length
    ? "FAILED: " + problems.length + " (passed " + checks + ")"
    : "monerod untrusted: " + checks + " checks passed.",
);
if (problems.length) process.exit(1);
