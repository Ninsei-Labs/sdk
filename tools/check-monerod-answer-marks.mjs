#!/usr/bin/env node
// A BLOCK OR HEADER ANSWER FOR ANOTHER HEIGHT, AN ORPHAN HEADER, A POOL TRANSACTION IN A BLOCK READ, A TRANSACTION
// BODY FOR ANOTHER HASH OR A TRANSACTION WITHOUT OUTPUTS OR WITH A MISMATCHED OUTPK COUNT IS NOT A VERDICT. The
// reads that walk blocks, prepare a withdrawal, scan a range or search a recovery height must keep such answers
// unknown with the node named; pool reads keep accepting the pool's normal `in_pool` shape and the miner transaction
// keeps its type 0 shape without outPk.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readRecovery,
  readRecoveryWitness,
  readWithdrawalCheck,
  readWithdrawalState,
  recoveryEndHeight,
} from "../src/xmr-arrival.mjs";
import { bytesToHex, hexToBytes, scanRange, transactionShapeRefusal } from "../engine/monero/scan.js";
import {
  decodeBlocksResponse,
  decodePortableStorage,
  decodeTransactionBlob,
} from "../engine/monero/blocks-parser/index.mjs";
import { RECORDED, recordedWireDaemon } from "./monerod-recorded.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const arrival = readJson("tools/fixtures/stagenet-arrival.json");
const presentBlock = readJson("tools/fixtures/monerod-reconcile/present-block.json");
const presentPool = readJson("tools/fixtures/monerod-reconcile/present-pool.json");
const poolBody = presentPool.txs_as_json[0];
const windowBytes = new Uint8Array(readFileSync(join(ROOT, "tools/fixtures/monero-blocks-parser/stagenet-20.bin")));
const decoded = decodeBlocksResponse(windowBytes, { includeMinerHashes: true });
const windowStorage = decodePortableStorage(windowBytes);
const heights = decoded.blocks.map((block) => Number(block.miner_tx.vin[0].gen.height));
const firstHeight = heights[0];
const lastHeight = heights[heights.length - 1];
const blocksByHeight = new Map(
  decoded.blocks.map((block, i) => [
    heights[i],
    { block, hash: decoded.block_hashes[i], minerHash: decoded.miner_hashes[i] },
  ]),
);
const txsByHash = new Map();
decoded.blocks.forEach((block, i) =>
  block.tx_hashes.forEach((hash, j) =>
    txsByHash.set(hash, {
      height: heights[i],
      tx: decoded.txs[i][j],
      asHex: bytesToHex(windowStorage.blocks[i].txs[j]),
    }),
  ),
);
const reply = (body) => ({ ok: true, status: 200, json: async () => structuredClone(body) });
const node = { url: "https://stagenet.example", operator: "stagenet" };

// The witness walks a fixed grid window over the same recorded stagenet block set; the mutation touches only the
// answer kind under test so the positive path stays the real recording.
function windowDaemon({
  blockHeader = null,
  txWrapper = null,
  swapBody = false,
  missed = false,
  txBody = null,
  blockJson = null,
  noBlob = false,
  binary = null,
} = {}) {
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/get_blocks_by_height.bin")) {
      if (!binary) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength),
      };
    }
    const request = typeof init.body === "string" ? JSON.parse(init.body) : null;
    if (path.endsWith("/json_rpc")) {
      if (request.method === "get_info") {
        return reply({
          jsonrpc: "2.0",
          id: "info",
          result: { status: "OK", height: lastHeight + 1, synchronized: true, nettype: "stagenet" },
        });
      }
      if (request.method === "get_block") {
        const height = Number(request.params && request.params.height);
        const entry = blocksByHeight.get(height);
        if (!entry) return { ok: false, status: 404, json: async () => ({}) };
        const header = {
          height,
          hash: entry.hash,
          prev_hash: entry.block.prev_id,
          num_txes: entry.block.tx_hashes.length,
          miner_tx_hash: entry.minerHash,
          orphan_status: false,
        };
        if (blockHeader) blockHeader(header, height);
        const blockBody = structuredClone(entry.block);
        if (blockJson) blockJson(blockBody, height);
        return reply({
          jsonrpc: "2.0",
          id: "block",
          result: {
            status: "OK",
            block_header: header,
            tx_hashes: entry.block.tx_hashes,
            json: JSON.stringify(blockBody),
          },
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (path.endsWith("/get_transactions")) {
      const hashes = request.txs_hashes || [];
      const txs = [];
      const txsAsJson = [];
      for (const hash of hashes) {
        const found = txsByHash.get(String(hash).toLowerCase());
        if (!found) continue;
        const tx = structuredClone(found.tx);
        if (txBody) txBody(tx, hash);
        const wrapper = {
          tx_hash: hash,
          block_height: found.height,
          confirmations: 3,
          in_pool: false,
          ...(noBlob ? {} : { as_hex: found.asHex, as_json: JSON.stringify(tx) }),
        };
        if (txWrapper) txWrapper(wrapper, found);
        txs.push(wrapper);
        txsAsJson.push(swapBody ? poolBody : JSON.stringify(tx));
      }
      return reply({
        status: "OK",
        credits: 0,
        txs,
        txs_as_json: txsAsJson,
        ...(noBlob ? {} : { txs_as_hex: txs.map((wrapper) => wrapper.as_hex) }),
        ...(missed ? { missed_tx: hashes } : {}),
      });
    }
    if (path.endsWith("/get_transaction_pool_hashes")) {
      return reply({ status: "OK", credits: 0, tx_hashes: [] });
    }
    throw new Error("unexpected route " + url);
  };
  return { fetch };
}

const checks = [];
const problems = [];
const check = (condition, message) => {
  checks.push(message);
  if (condition) console.log("  ok    " + message);
  else {
    problems.push(message);
    console.log("  FAIL  " + message);
  }
};
const failedNode = (result, url) =>
  result &&
  result.complete === false &&
  Array.isArray(result.failed) &&
  result.failed.some((failure) => failure && failure.url === url);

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
const witnessRequest = (fetch) => ({
  node: { url: "https://witness.example", operator: "witness" },
  address: arrival.address,
  viewSecret: arrival.viewSecret,
  spendPub: arrival.spendPub,
  fromHeight: firstHeight,
  toHeight: lastHeight,
  tipHeight: lastHeight,
  blockRead: "single",
  fetch,
});
const scanRequest = (fetch) => ({
  daemonUrl: "https://stagenet.example",
  fromHeight: RECORDED.blockHeight,
  toHeight: RECORDED.blockHeight,
  watched: [],
  fetchImpl: fetch,
});
const withdrawalRequest = (fetch, txid = RECORDED.blockTxid, keyImages = [RECORDED.blockKeyImage]) => ({
  node,
  txid,
  keyImages,
  fetch,
});

console.log("=== 1) THE RECORDED ANSWERS STAY ACCEPTED WITHOUT A CHANGE ===");
{
  const d = recordedWireDaemon();
  const primary = await readRecovery(singleBlockRequest(d.fetch));
  check(primary.complete === true, "the recorded primary block read is complete");
  const witness = await readRecoveryWitness(witnessRequest(windowDaemon().fetch));
  check(witness.complete === true, "the recorded witness block read is complete");
  const scanned = await scanRange(scanRequest(d.fetch));
  check(scanned.complete === true, "the recorded scanRange read is complete");
  const state = await readWithdrawalState(withdrawalRequest(d.fetch));
  check(
    state.complete === true && state.target && state.target.txid === RECORDED.blockTxid,
    "the recorded withdrawal read is complete",
  );
  const poolState = await readWithdrawalState(
    withdrawalRequest(recordedWireDaemon().fetch, RECORDED.poolTxid, [RECORDED.poolKeyImage]),
  );
  check(
    poolState.complete === true && poolState.target && poolState.target.pool === true,
    "a pool transaction answer with in_pool and no block_height stays accepted",
  );
}

console.log("=== 2) A BLOCK HEADER FOR ANOTHER HEIGHT OR ORPHANED IS UNKNOWN ===");
for (const [label, mutate] of [
  [
    "another height",
    ({ name, body }) => {
      if (name === "get-block-2227758") body.result.block_header.height = RECORDED.blockHeight + 1;
    },
  ],
  [
    "orphan_status",
    ({ name, body }) => {
      if (name === "get-block-2227758") body.result.block_header.orphan_status = true;
    },
  ],
]) {
  const primary = await readRecovery(singleBlockRequest(recordedWireDaemon({ mutate }).fetch));
  check(failedNode(primary, node.url), `the primary block read keeps a block ${label} answer unknown`);
  const witness = await readRecoveryWitness(
    witnessRequest(
      windowDaemon({
        blockHeader: (header) => {
          if (label === "another height") header.height += 1;
          else header.orphan_status = true;
        },
      }).fetch,
    ),
  );
  check(failedNode(witness, "https://witness.example"), `the witness block read keeps a block ${label} answer unknown`);
  const scanned = await scanRange(scanRequest(recordedWireDaemon({ mutate }).fetch));
  check(
    scanned.complete === false && scanned.missingHeights.includes(RECORDED.blockHeight),
    `scanRange marks the block missing for a block ${label} answer`,
  );
}

console.log("=== 3) A HEADER ANSWER FOR ANOTHER HEIGHT OR ORPHANED IS UNKNOWN ===");
for (const [label, mutate] of [
  [
    "another height",
    ({ name, body }) => {
      if (name === "header-2227758") body.result.block_header.height = RECORDED.blockHeight + 1;
    },
  ],
  [
    "orphan_status",
    ({ name, body }) => {
      if (name === "header-2227758") body.result.block_header.orphan_status = true;
    },
  ],
]) {
  const state = await readWithdrawalState(withdrawalRequest(recordedWireDaemon({ mutate }).fetch));
  check(failedNode(state, node.url), `the withdrawal read keeps a header ${label} answer unknown`);
}

console.log("=== 4) A TRANSACTION FROM A BLOCK MARKED POOL OR WITHOUT HEIGHT IS UNKNOWN ===");
for (const [label, mutate] of [
  [
    "in_pool",
    ({ name, body }) => {
      if (name === "present-block") body.txs[0].in_pool = true;
    },
  ],
  [
    "no block_height",
    ({ name, body }) => {
      if (name === "present-block") delete body.txs[0].block_height;
    },
  ],
]) {
  const primary = await readRecovery(singleBlockRequest(recordedWireDaemon({ mutate }).fetch));
  check(failedNode(primary, node.url), `the primary block read keeps a transaction with ${label} unknown`);
  const witness = await readRecoveryWitness(
    witnessRequest(
      windowDaemon({
        txWrapper: (wrapper) => {
          if (label === "in_pool") wrapper.in_pool = true;
          else delete wrapper.block_height;
        },
      }).fetch,
    ),
  );
  check(
    failedNode(witness, "https://witness.example"),
    `the witness block read keeps a transaction with ${label} unknown`,
  );
  const scanned = await scanRange(scanRequest(recordedWireDaemon({ mutate }).fetch));
  check(
    scanned.complete === false && scanned.missingHeights.includes(RECORDED.blockHeight),
    `scanRange marks the block missing for a transaction with ${label}`,
  );
}

console.log("=== 5) THE HEIGHT SEARCH REJECTS BAD HEADER AND RANGE ANSWERS ===");
const rangeFixture = readJson("tools/fixtures/height-ranges.json").ranges.stagenet;
const rangeHeaders = new Map(
  rangeFixture.headers.map(([height, timestamp]) => [
    height,
    { height, timestamp, hash: height.toString(16).padStart(64, "0") },
  ]),
);
const rangeTop = rangeFixture.to;
const rangeNode = { url: "https://height.example", operator: "height" };
const rangeDaemon = (mutate) => {
  const fetch = async (url, init = {}) => {
    const request = JSON.parse(init.body);
    const respond = (result) => reply({ jsonrpc: "2.0", id: request.id, result });
    if (request.method === "get_info") {
      return respond({ status: "OK", height: rangeTop + 1, synchronized: true, nettype: "stagenet" });
    }
    if (request.method === "get_block_header_by_height") {
      const height = Number(request.params.height);
      const entry = structuredClone(rangeHeaders.get(height));
      if (!entry) return { ok: false, status: 404, json: async () => ({}) };
      if (mutate) mutate(entry, "header");
      return respond({ status: "OK", block_header: entry });
    }
    if (request.method === "get_block_headers_range") {
      const from = Number(request.params.start_height);
      const to = Number(request.params.end_height);
      const headers = [];
      for (let height = from; height <= to; height += 1) {
        const entry = rangeHeaders.get(height);
        if (!entry) return { ok: false, status: 404, json: async () => ({}) };
        headers.push(structuredClone(entry));
      }
      if (mutate && headers.length) mutate(headers[0], "range", headers);
      return respond({ status: "OK", headers });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetch };
};
const heightRequest = (daemon) => ({
  node: rangeNode,
  t1: rangeHeaders.get(rangeTop - 200).timestamp,
  marginSeconds: 0,
  fetch: daemon.fetch,
});
{
  const good = await recoveryEndHeight(heightRequest(rangeDaemon()));
  check(Number.isSafeInteger(good.toHeight), "the recorded height search returns a height");
  for (const [label, mutate] of [
    [
      "header height",
      (entry, where) => {
        if (where === "header") entry.height += 1;
      },
    ],
    [
      "header orphan",
      (entry, where) => {
        if (where === "header") entry.orphan_status = true;
      },
    ],
    [
      "range height",
      (entry, where) => {
        if (where === "range") entry.height += 1;
      },
    ],
    [
      "range orphan",
      (entry, where) => {
        if (where === "range") entry.orphan_status = true;
      },
    ],
  ]) {
    let error = null;
    try {
      await recoveryEndHeight(heightRequest(rangeDaemon(mutate)));
    } catch (caught) {
      error = caught;
    }
    check(Boolean(error), `the height search rejects a ${label} answer`);
  }
}

console.log("=== 6) A TRANSACTION BODY FOR ANOTHER HASH IS UNKNOWN ===");
{
  const swapBody = ({ name, body }) => {
    if (name === "present-block") body.txs_as_json[0] = presentPool.txs_as_json[0];
  };
  const swapWrapperBody = ({ name, body }) => {
    if (name === "present-block") body.txs[0].as_json = presentPool.txs_as_json[0];
  };
  const primary = await readRecovery(singleBlockRequest(recordedWireDaemon({ mutate: swapBody }).fetch));
  check(failedNode(primary, node.url), "the primary block read keeps another transaction's body unknown");
  const wrapperPrimary = await readRecovery(singleBlockRequest(recordedWireDaemon({ mutate: swapWrapperBody }).fetch));
  check(failedNode(wrapperPrimary, node.url), "the primary block read keeps another body in the wrapper unknown");
  const witness = await readRecoveryWitness(witnessRequest(windowDaemon({ swapBody: true }).fetch));
  check(
    failedNode(witness, "https://witness.example"),
    "the witness block read keeps another transaction's body unknown",
  );
  const scanned = await scanRange(scanRequest(recordedWireDaemon({ mutate: swapBody }).fetch));
  check(
    scanned.complete === false && scanned.missingHeights.includes(RECORDED.blockHeight),
    "scanRange marks the block missing for another transaction's body",
  );
  const state = await readWithdrawalState(withdrawalRequest(recordedWireDaemon({ mutate: swapBody }).fetch));
  check(failedNode(state, node.url), "the withdrawal read keeps another transaction's body unknown");
}

console.log("=== 7) A TRANSACTION WITHOUT OUTPUTS OR WITH A MISMATCHED OUTPK COUNT IS UNKNOWN ===");
{
  const recordedBody = JSON.parse(presentBlock.txs_as_json[0]);
  const recordedBlock = readJson("tools/fixtures/monerod-reconcile/get-block-2227758.json");
  const minerBody = JSON.parse(recordedBlock.result.json).miner_tx;
  check(transactionShapeRefusal(recordedBody) === null, "the recorded RingCT transaction shape is accepted");
  check(
    transactionShapeRefusal(minerBody) === null,
    "the recorded miner transaction shape with type 0 and no outPk is accepted",
  );
  const parseBody = (raw) => (typeof raw === "string" ? JSON.parse(raw) : structuredClone(raw));
  const mutateRecordedBody =
    (mutateTx) =>
    ({ name, body }) => {
      if (name !== "present-block") return;
      const tx = parseBody(body.txs_as_json[0]);
      mutateTx(tx);
      body.txs_as_json[0] = JSON.stringify(tx);
    };
  const mutateRecordedWrapper =
    (mutateTx) =>
    ({ name, body }) => {
      if (name !== "present-block") return;
      const tx = parseBody(body.txs[0].as_json);
      mutateTx(tx);
      body.txs[0].as_json = JSON.stringify(tx);
    };
  const mutateRecordedMiner =
    (mutateTx) =>
    ({ name, body }) => {
      if (name !== "get-block-2227758") return;
      const json = parseBody(body.result.json);
      mutateTx(json.miner_tx);
      body.result.json = JSON.stringify(json);
    };
  const dropOutputs = (tx) => {
    tx.vout = [];
  };
  const removeVout = (tx) => {
    delete tx.vout;
  };
  const dropOneOutPk = (tx) => {
    const outPk = tx.rct_signatures && tx.rct_signatures.outPk;
    if (Array.isArray(outPk)) tx.rct_signatures.outPk = outPk.slice(0, -1);
    else if (tx.rct_signatures) tx.rct_signatures.outPk = [];
  };
  const removeOutPk = (tx) => {
    if (tx.rct_signatures) delete tx.rct_signatures.outPk;
  };
  for (const [label, mutateTx] of [
    ["no outputs", dropOutputs],
    ["missing vout", removeVout],
    ["one outPk fewer than outputs", dropOneOutPk],
    ["missing outPk", removeOutPk],
  ]) {
    const recorded = recordedWireDaemon({ mutate: mutateRecordedBody(mutateTx) }).fetch;
    const primary = await readRecovery(singleBlockRequest(recorded));
    check(failedNode(primary, node.url), `the primary block read keeps a transaction with ${label} unknown`);
    const witness = await readRecoveryWitness(witnessRequest(windowDaemon({ txBody: mutateTx }).fetch));
    check(
      failedNode(witness, "https://witness.example"),
      `the witness block read keeps a transaction with ${label} unknown`,
    );
    const scanned = await scanRange(scanRequest(recorded));
    check(
      scanned.complete === false && scanned.missingHeights.includes(RECORDED.blockHeight),
      `scanRange marks the block missing for a transaction with ${label}`,
    );
    const state = await readWithdrawalState(withdrawalRequest(recorded));
    check(failedNode(state, node.url), `the withdrawal read keeps a transaction with ${label} unknown`);
  }
  const wrapperPrimary = await readRecovery(
    singleBlockRequest(recordedWireDaemon({ mutate: mutateRecordedWrapper(removeVout) }).fetch),
  );
  check(failedNode(wrapperPrimary, node.url), "the primary block read keeps a wrapper body without outputs unknown");
  const minerPrimary = await readRecovery(
    singleBlockRequest(recordedWireDaemon({ mutate: mutateRecordedMiner(dropOutputs) }).fetch),
  );
  check(failedNode(minerPrimary, node.url), "the primary block read keeps a miner transaction without outputs unknown");
  const minerWitness = await readRecoveryWitness(
    witnessRequest(
      windowDaemon({
        blockJson: (block) => {
          dropOutputs(block.miner_tx);
        },
      }).fetch,
    ),
  );
  check(
    failedNode(minerWitness, "https://witness.example"),
    "the witness block read keeps a miner transaction without outputs unknown",
  );
  const minerScanned = await scanRange(
    scanRequest(recordedWireDaemon({ mutate: mutateRecordedMiner(dropOutputs) }).fetch),
  );
  check(
    minerScanned.complete === false && minerScanned.missingHeights.includes(RECORDED.blockHeight),
    "scanRange marks the block missing for a miner transaction without outputs",
  );
  const positive = await readRecovery(singleBlockRequest(recordedWireDaemon().fetch));
  const transfer = positive.transfers && positive.transfers[0];
  const arrivalImages = (transfer ? transfer.outputs : []).map((output, i) => ({
    keyImage: String(i + 1)
      .padStart(2, "0")
      .repeat(32),
    outputKey: output.key,
  }));
  const arrivalRecord = {
    state: "arrived",
    keep: true,
    signedAtomic: arrival.expectedAtomic,
    address: arrival.address,
    network: arrival.network,
    fromHeight: RECORDED.blockHeight,
    toHeight: RECORDED.blockHeight,
    transfers: [{ ...transfer, agreed: true }],
  };
  const arrivalCheck = (fetch) =>
    readWithdrawalCheck({
      node,
      arrival: arrivalRecord,
      address: arrival.address,
      network: arrival.network,
      fromHeight: RECORDED.blockHeight,
      toHeight: RECORDED.blockHeight,
      keyImages: arrivalImages,
      fetch,
    });
  const mutateRecordedBodyWithoutBlob = (mutateTx) => (event) => {
    mutateRecordedBody(mutateTx)(event);
    if (event.name !== "present-block") return;
    if (Array.isArray(event.body.txs)) {
      for (const wrapper of event.body.txs) {
        delete wrapper.as_hex;
        delete wrapper.as_json;
      }
    }
    delete event.body.txs_as_hex;
  };
  for (const [label, mutateTx] of [
    ["no outputs", dropOutputs],
    ["missing vout", removeVout],
    ["one outPk fewer than outputs", dropOneOutPk],
    ["missing outPk", removeOutPk],
  ]) {
    const noBlob = recordedWireDaemon({ mutate: mutateRecordedBodyWithoutBlob(mutateTx) }).fetch;
    const primary = await readRecovery(singleBlockRequest(noBlob));
    check(
      failedNode(primary, node.url),
      `the primary block read keeps a transaction with ${label} unknown without a blob`,
    );
    const witness = await readRecoveryWitness(witnessRequest(windowDaemon({ txBody: mutateTx, noBlob: true }).fetch));
    check(
      failedNode(witness, "https://witness.example"),
      `the witness block read keeps a transaction with ${label} unknown without a blob`,
    );
    const scanned = await scanRange(scanRequest(noBlob));
    check(
      scanned.complete === false && scanned.missingHeights.includes(RECORDED.blockHeight),
      `scanRange marks the block missing for a transaction with ${label} without a blob`,
    );
    const state = await readWithdrawalState(withdrawalRequest(noBlob));
    check(failedNode(state, node.url), `the withdrawal read keeps a transaction with ${label} unknown without a blob`);
  }
  for (const [label, mutateTx] of [
    ["no outputs", dropOutputs],
    ["one outPk fewer than outputs", dropOneOutPk],
  ]) {
    for (const [blobLabel, mutate] of [
      ["with blob", mutateRecordedBody],
      ["without blob", mutateRecordedBodyWithoutBlob],
    ]) {
      const checkResult = await arrivalCheck(recordedWireDaemon({ mutate: mutate(mutateTx) }).fetch);
      check(
        failedNode(checkResult, node.url) &&
          checkResult.fromArrival === true &&
          checkResult.failed.some((failure) => failure.why === "tx-shape"),
        `the kept arrival check keeps a transaction with ${label} unknown ${blobLabel}`,
      );
    }
  }
  // THE BINARY BATCH READER CARRIES THE SAME RULE. Replace one recorded transaction blob with a same-length
  // transaction that has no outputs, update its hash in the block's tx list, and require the batch walk to fail
  // with tx-shape instead of counting the block.
  {
    const encodeVarint = (n) => {
      const out = [];
      let value = n;
      do {
        let b = value & 0x7f;
        value = Math.floor(value / 128);
        if (value) b |= 0x80;
        out.push(b);
      } while (value);
      return out;
    };
    let blockIndex = -1;
    let txIndex = -1;
    for (let i = 0; i < decoded.blocks.length && blockIndex < 0; i += 1) {
      if (decoded.blocks[i].tx_hashes.length) {
        blockIndex = i;
        txIndex = 0;
      }
    }
    if (blockIndex >= 0) {
      const blockView = windowStorage.blocks[blockIndex].block;
      const txView = windowStorage.blocks[blockIndex].txs[txIndex];
      const blockOffset = blockView.byteOffset - windowBytes.byteOffset;
      const txOffset = txView.byteOffset - windowBytes.byteOffset;
      let extraLength = txView.length - 7;
      while (6 + encodeVarint(extraLength).length + extraLength + 1 !== txView.length) {
        extraLength -= 1;
      }
      const malformedTx = Uint8Array.from([
        2,
        0,
        1,
        0xff,
        1,
        0,
        ...encodeVarint(extraLength),
        ...new Array(extraLength).fill(0),
        0,
      ]);
      const newHash = hexToBytes(decodeTransactionBlob(malformedTx).hash);
      const oldHash = hexToBytes(decoded.blocks[blockIndex].tx_hashes[txIndex]);
      let hashOffset = -1;
      for (let i = 0; i + 32 <= blockView.length; i += 1) {
        let same = true;
        for (let j = 0; j < 32; j += 1) {
          if (blockView[i + j] !== oldHash[j]) {
            same = false;
            break;
          }
        }
        if (same) {
          hashOffset = i;
          break;
        }
      }
      check(hashOffset >= 0, "the recorded batch block carries the transaction hash to replace");
      if (hashOffset >= 0) {
        const malformed = windowBytes.slice();
        malformed.set(malformedTx, txOffset);
        malformed.set(newHash, blockOffset + hashOffset);
        const read = await readRecovery({
          ...witnessRequest(windowDaemon({ binary: malformed }).fetch),
          blockRead: "batch",
        });
        check(
          failedNode(read, "https://witness.example") && read.failed.some((failure) => failure.why === "tx-shape"),
          "the batch block walk keeps a transaction without outputs unknown",
        );
      }
    }
  }
}

console.log("=== 8) A HASH NAMED IN MISSED_TX AND RETURNED WITH A BODY IS UNKNOWN ===");
{
  const missedBlock = ({ name, body }) => {
    if (name === "present-block") body.missed_tx = [RECORDED.blockTxid];
  };
  const missedPool = ({ name, body }) => {
    if (name === "present-pool") body.missed_tx = [RECORDED.poolTxid];
  };
  const recorded = recordedWireDaemon({ mutate: missedBlock }).fetch;
  const primary = await readRecovery(singleBlockRequest(recorded));
  check(failedNode(primary, node.url), "the primary block read keeps a missed-and-present transaction unknown");
  const witness = await readRecoveryWitness(witnessRequest(windowDaemon({ missed: true }).fetch));
  check(
    failedNode(witness, "https://witness.example"),
    "the witness block read keeps a missed-and-present transaction unknown",
  );
  const scanned = await scanRange(scanRequest(recorded));
  check(
    scanned.complete === false && scanned.missingHeights.includes(RECORDED.blockHeight),
    "scanRange marks the block missing for a missed-and-present transaction",
  );
  const blockState = await readWithdrawalState(withdrawalRequest(recorded));
  check(failedNode(blockState, node.url), "the withdrawal read keeps a missed-and-present block transaction unknown");
  const poolState = await readWithdrawalState(
    withdrawalRequest(recordedWireDaemon({ mutate: missedPool }).fetch, RECORDED.poolTxid, [RECORDED.poolKeyImage]),
  );
  check(failedNode(poolState, node.url), "the withdrawal read keeps a missed-and-present pool transaction unknown");
}

console.log("");
if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("FAILED: " + problems.length + " problem(s)");
  process.exit(1);
}
console.log("monerod answer marks: " + checks.length + " checks passed.");
