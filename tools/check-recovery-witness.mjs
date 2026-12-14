#!/usr/bin/env node
// THE PLAIN-MONEROD WITNESS READ. The witness must see the same whole windows whatever the exact start inside a
// window, must read every height and every transaction hash, and must not stop at the matching block. A short body
// is unknown, and a resume re-reads the whole window that contains the checkpoint.
// Run: node tools/check-recovery-witness.mjs
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readRecovery, readRecoveryWitness, verifyArrival, verifyRecovery } from "../src/xmr-arrival.mjs";
import { witnessCheckpointMessage, witnessSliceRoot } from "../src/witness-slice.mjs";
import { addressFromKeys } from "../engine/monero/address.js";
import {
  amountMaskCommitment, bytesToHex, derivedOutputKey, hashToScalar, hexToBytes, keyDerivation, viewTagOf,
  scalarToBytesLE, varint,
} from "../engine/monero/scan.js";

const G = ed25519.Point.BASE;
const VIEW = 11n, SPEND = 13n, R = 17n;
const SPEND_PUB = G.multiply(SPEND).toHex();
const VIEW_PUB = G.multiply(VIEW).toHex();
const ADDRESS = addressFromKeys({ network: "stagenet", kind: "primary", spendPub: SPEND_PUB, viewPub: VIEW_PUB }, { keccak256 });
const le8 = (value) => { const out = new Uint8Array(8); let v = BigInt(value); for (let i = 0; i < 8; i++) { out[i] = Number(v & 0xffn); v >>= 8n; } return out; };
const xor = (bytes, factor) => bytes.map((byte, i) => byte ^ (factor[i] || 0));
const factorOf = (label, scalarLE) => {
  const name = new TextEncoder().encode(label);
  const buf = new Uint8Array(name.length + scalarLE.length);
  buf.set(name); buf.set(scalarLE, name.length);
  return keccak256(buf);
};
const fixture = (amount) => {
  const txPublicKey = G.multiply(R).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalarLE = scalarToBytesLE(hashToScalar(derivation, varint(0)));
  const amountCipher = xor(Array.from(le8(amount)), factorOf("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  return { version: 2, unlock_time: 0, extra: [1, ...hexToBytes(txPublicKey)],
    vout: [{ amount: 0, target: { tagged_key: { key: derivedOutputKey(derivation, 0, SPEND_PUB), view_tag: viewTagOf(derivation, 0) } } }],
    rct_signatures: { type: 6, ecdhInfo: [{ amount: bytesToHex(Uint8Array.from(amountCipher)) }], outPk: [amountMaskCommitment(amount, mask)] } };
};
const H = (height) => (height < 0 ? "00" : height.toString(16).padStart(2, "0")).repeat(32);
const PAYOUT = "a".repeat(64), FILLER = "c".repeat(64);
const TXS = { 6: { [PAYOUT]: fixture(100_000_000_000n), [FILLER]: { version: 2, unlock_time: 0, extra: [], vout: [], rct_signatures: { type: 6, ecdhInfo: [], outPk: [] } } } };

function daemon({ failAt: initialFailAt = null, shortAt = null, hashShift: initialHashShift = 0, height = 11 } = {}) {
  const calls = [];
  let failAt = initialFailAt, hashShift = initialHashShift;
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const path = new URL(url).pathname;
    calls.push({ path, method: body.method || null, height: body.params && body.params.height, hashes: body.txs_hashes || null });
    if (body.method === "get_info") return { ok: true, json: async () => ({ result: { height, synchronized: true, nettype: "stagenet" } }) };
    if (body.method === "get_block") {
      const height = Number(body.params.height);
      if (height === failAt) return { ok: false, status: 503 };
      const hashes = TXS[height] ? Object.keys(TXS[height]) : [];
      return { ok: true, json: async () => ({ result: { block_header: { height, hash: H(height + hashShift), prev_hash: H(height - 1 + hashShift), num_txes: hashes.length }, tx_hashes: hashes } }) };
    }
    if (path.endsWith("/get_transaction_pool_hashes")) return { ok: true, json: async () => ({ tx_hashes: [] }) };
    if (path.endsWith("/get_transactions")) {
      const hashes = body.txs_hashes || [];
      const height = Number(Object.keys(TXS).find((h) => TXS[h][hashes[0]]));
      if (height === shortAt) return { ok: true, json: async () => ({ txs: [], txs_as_json: [] }) };
      return { ok: true, json: async () => ({
        txs: hashes.map((hash) => ({ tx_hash: hash, block_height: height, confirmations: 3, in_pool: false })),
        txs_as_json: hashes.map((hash) => JSON.stringify(TXS[height][hash])),
      }) };
    }
    return { ok: false, status: 404 };
  };
  return { calls, fetch, setFailAt: (value) => { failAt = value; }, setHashShift: (value) => { hashShift = value; } };
}

const request = (fetch, checkpoint = null, extra = {}) => ({ node: { url: "https://witness.example", operator: "witness" },
  address: ADDRESS, viewSecret: VIEW, spendPub: SPEND_PUB, fromHeight: 5, tipHeight: 10, blockRead: "single", fetch, checkpoint, ...extra });
const memoryCheckpoint = () => { let saved = null; return { read: () => saved, save: (value) => { saved = structuredClone(value); }, discard: () => { saved = null; }, get value() { return saved; } }; };
const sliceDaemon = ({ height = 11, headers = true, pair = null, tamperHeight = null, omitCheckpointSlice = null } = {}) => {
  const calls = [];
  const sliceHash = (blockHeight) => (tamperHeight !== null && blockHeight === Number(tamperHeight)
    ? "f".repeat(64) : H(blockHeight));
  const blocksFor = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => {
    const blockHeight = from + i;
    const txids = TXS[blockHeight] ? Object.keys(TXS[blockHeight]) : [];
    return { height: blockHeight, hash: sliceHash(blockHeight), txids,
      ...(headers ? { prev_hash: sliceHash(blockHeight - 1), num_txes: txids.length } : {}) };
  });
  const fetch = async (url, init) => {
    const body = JSON.parse(String(init.body || "{}"));
    const path = new URL(url).pathname;
    calls.push({ path, body });
    if (path === "/json_rpc" && body.method === "get_info") {
      return { ok: true, json: async () => ({ result: { height, synchronized: true, nettype: "stagenet" } }) };
    }
    if (path === "/v1/witness/slice") {
      const from = Number(body.slice) * Number(body.grid);
      const to = Math.min(from + Number(body.grid) - 1, height - 1);
      const blocks = blocksFor(from, to);
      const complete = to === from + 19;
      const answer = { version: 1, network: "stagenet", grid: 20, slice: body.slice,
        from, to, complete, blocks,
        tip: complete ? null : { height: to, hash: blocks[blocks.length - 1].hash } };
      if (!pair) return { ok: true, json: async () => answer };
      if (omitCheckpointSlice !== null && Number(body.slice) === Number(omitCheckpointSlice)) {
        return { ok: true, json: async () => answer };
      }
      const publicKey = Buffer.from(createPublicKey(pair.privateKey).export({ type: "spki", format: "der" }).subarray(-32)).toString("hex");
      const root = witnessSliceRoot(answer.blocks);
      const checkpoint = { version: 2, network: answer.network, grid: answer.grid, slice: answer.slice, root,
        tip: answer.tip, operatorKey: publicKey,
        signature: sign(null, Buffer.from(witnessCheckpointMessage(answer), "utf8"), pair.privateKey).toString("hex") };
      return { ok: true, json: async () => ({ ...answer, checkpoint }) };
    }
    if (path === "/get_transaction_pool_hashes") return { ok: true, json: async () => ({ tx_hashes: [] }) };
    if (path === "/get_transactions") {
      return { ok: true, json: async () => ({
        txs: body.txs_hashes.map((hash) => ({ tx_hash: hash, block_height: 6, confirmations: 5, in_pool: false })),
        txs_as_json: body.txs_hashes.map((hash) => JSON.stringify(Object.values(TXS).find((set) => set[hash])[hash])),
      }) };
    }
    return { ok: false, status: 404 };
  };
  return { calls, fetch };
};
const problems = [];
let checks = 0;
const check = (condition, message) => { checks += 1; if (condition) console.log("  ok    " + message); else problems.push(message); };

{
  let refused = null;
  try { await readRecoveryWitness(request(daemon().fetch, null, { keyImages: ["ab".repeat(32)] })); }
  catch (error) { refused = error; }
  check(refused && refused.code === "bad-input" && refused.params.field === "keyImages",
    "a witness was allowed to receive key images");
}

const witness = daemon();
const cold = await readRecoveryWitness(request(witness.fetch));
check(cold.complete === true && cold.transfers.length === 1, "the whole fixed window is read and the transfer is returned");
{
  const ownTop = await readRecoveryWitness(request(daemon({ height: 12 }).fetch, null, { tipHeight: 10 }));
  check(ownTop.complete === true && ownTop.transfers[0].confirmations === 6,
    "a witness counts confirmations from its own top, not from the primary's target");
}
{
  const withoutSpend = await readRecoveryWitness(request(daemon().fetch, null, { spendPub: undefined }));
  check(withoutSpend.complete === true && withoutSpend.transfers.length === 1
    && withoutSpend.transfers[0].txid === PAYOUT,
  "readRecoveryWitness derives the spend key from the address");
}
const heights = witness.calls.filter((call) => call.method === "get_block").map((call) => call.height);
check(heights.join(",") === "0,1,2,3,4,5,6,7,8,9,10", "every height of the window is requested, including before the start");
check(heights.slice(heights.indexOf(6) + 1).join(",") === "7,8,9,10", "a matching transfer does not stop the window");
const txBatches = witness.calls.filter((call) => call.hashes);
check(txBatches.some((call) => call.hashes.includes(PAYOUT) && call.hashes.includes(FILLER)),
  "the transaction request carries every hash of the block, not only the payout");
check(witness.calls.every((call) => call.path !== "/v1/witness/slice"), "the plain daemon is never asked for a slice route");

{
  const closed = daemon();
  const verdict = await readRecoveryWitness(request(closed.fetch, null, { toHeight: 7 }));
  const requested = closed.calls.filter((call) => call.method === "get_block").map((call) => call.height);
  check(verdict.complete === true && verdict.toHeight === 7 && verdict.transfers.length === 1,
    "a closed witness window returns the transfer and completes");
  check(requested.join(",") === "0,1,2,3,4,5,6,7,8,9,10",
    `a closed witness window did not read the whole grid window: ${requested.join(",")}`);
}

// THREE ENDS INSIDE ONE WINDOW ARE ONE WITNESS REQUEST. A plain daemon must not learn which block is the order's
// exact end from the last block it is asked for.
{
  const sequences = [];
  for (const end of [112, 117, 119]) {
    const wide = daemon({ height: 130 });
    await readRecoveryWitness(request(wide.fetch, null, { toHeight: end, tipHeight: 130, fromHeight: 101 }));
    sequences.push(wide.calls.filter((call) => call.method === "get_block").map((call) => call.height).join(","));
  }
  check(sequences[0] === sequences[1] && sequences[1] === sequences[2],
    "three ends inside one window produced different witness requests");
  check(sequences[0].endsWith(",119"),
    `the witness request ended before the grid window: ${sequences[0].slice(-40)}`);
}

const sameWindow = daemon();
const inside = await readRecoveryWitness(request(sameWindow.fetch, null, { fromHeight: 6 }));
check(inside.complete === true && inside.transfers.length === 1, "a start inside the same window is read from the same window");
check(JSON.stringify(sameWindow.calls) === JSON.stringify(witness.calls),
  "two start heights inside one window produce the identical request sequence");

for (const [start, tip, expected] of [
  [19, 19, Array.from({ length: 20 }, (_, i) => i)],
  [20, 20, [20]],
  [21, 21, [20, 21]],
]) {
  const table = daemon({ height: tip + 1 });
  await readRecoveryWitness(request(table.fetch, null, { fromHeight: start, tipHeight: tip }));
  const requested = table.calls.filter((call) => call.method === "get_block").map((call) => call.height);
  check(requested.join(",") === expected.join(","), "the grid boundary is exact at height " + start);
}

const interrupted = daemon({ failAt: 8 });
const checkpoint = memoryCheckpoint();
const first = await readRecoveryWitness(request(interrupted.fetch, checkpoint));
check(first.complete === false && first.through && first.through.height === 7 && first.transfers.length === 1,
  "an interrupted witness read keeps the complete prefix");
interrupted.setFailAt(null);
const resumed = await readRecoveryWitness(request(interrupted.fetch, checkpoint));
check(checkpoint.value && checkpoint.value.kind === "witness" && checkpoint.value.grid === 20,
  "the witness checkpoint is marked as a grid record");
check(resumed.complete === true && resumed.transfers.length === 1, "the resumed witness read completes without duplicates");
{
  const firstBlock = daemon({ failAt: 8 });
  const firstBlockCheckpoint = memoryCheckpoint();
  await readRecoveryWitness(request(firstBlock.fetch, firstBlockCheckpoint));
  firstBlock.setFailAt(0);
  const kept = await readRecoveryWitness(request(firstBlock.fetch, firstBlockCheckpoint));
  check(kept.complete === false && kept.through && kept.through.height === 7 && kept.transfers.length === 1
    && kept.checkpoint !== null, "a resume whose first window block fails keeps the checkpoint prefix");
}
const resumedHeights = interrupted.calls.filter((call) => call.method === "get_block").map((call) => call.height);
check(resumedHeights.slice(-11).join(",") === "0,1,2,3,4,5,6,7,8,9,10",
  "the resume re-reads the whole window that contains the checkpoint");

const short = await readRecoveryWitness(request(daemon({ shortAt: 6 }).fetch));
check(short.complete === false && short.failed.length === 1, "a short transaction body makes the witness answer incomplete");

{
  const ahead = sliceDaemon({ height: 12 });
  const aheadVerdict = await readRecoveryWitness({ ...request(ahead.fetch), tipHeight: 10,
    node: { url: "https://witness.example", operator: "witness", protocol: "witness-v1" } });
  check(aheadVerdict.complete === true && aheadVerdict.failed.length === 0,
    "a witness one block above the primary tip is propagation and completes");

  const far = sliceDaemon({ height: 14 });
  const farVerdict = await readRecoveryWitness({ ...request(far.fetch), tipHeight: 10,
    node: { url: "https://witness.example", operator: "witness", protocol: "witness-v1" } });
  check(farVerdict.complete === false && farVerdict.failed.some((failure) => failure.why === "witness-ahead"),
    "a witness three blocks above the primary tip stays incomplete");
}

{
  const reorg = daemon({ failAt: 8 });
  const reorgCheckpoint = memoryCheckpoint();
  await readRecoveryWitness(request(reorg.fetch, reorgCheckpoint));
  reorg.setFailAt(null);
  reorg.setHashShift(100);
  const replayed = await readRecoveryWitness(request(reorg.fetch, reorgCheckpoint));
  check(replayed.complete === true && replayed.transfers.length === 1,
    "a reorganisation replays the whole window and returns the same transfer");
}

// A checkpoint from the other reader is not trusted; each read starts from its own boundary.
{
  const primary = daemon();
  const primaryCheckpoint = memoryCheckpoint();
  await readRecovery(request(primary.fetch, primaryCheckpoint));
  const witnessWithPrimary = daemon();
  const witnessVerdict = await readRecoveryWitness(request(witnessWithPrimary.fetch, primaryCheckpoint));
  check(witnessVerdict.complete === true
    && witnessWithPrimary.calls.filter((call) => call.method === "get_block").map((call) => call.height).join(",") === "0,1,2,3,4,5,6,7,8,9,10",
    "a primary checkpoint is ignored by the witness and starts at its grid boundary");
}
{
  const witnessOnly = daemon();
  const witnessCheckpoint = memoryCheckpoint();
  await readRecoveryWitness(request(witnessOnly.fetch, witnessCheckpoint));
  const primaryAgain = daemon();
  const primaryVerdict = await readRecovery(request(primaryAgain.fetch, witnessCheckpoint));
  check(primaryVerdict.complete === true
    && primaryAgain.calls.filter((call) => call.method === "get_block").map((call) => call.height).join(",") === "5,6,7,8,9,10",
    "a witness checkpoint is ignored by the primary read and starts at fromHeight");
}

const behind = await readRecoveryWitness(request(daemon().fetch, null, { tipHeight: 12 }));
check(behind.complete === false && behind.failed.some((failure) => failure.why === "witness-behind"),
  "a witness below the primary top is incomplete");

// THE SLICE READER. A witness-v1 node is asked for one fixed slice per window, never for an exact height.
{
  const slice = sliceDaemon();
  const verdict = await readRecoveryWitness({ ...request(slice.fetch), node: {
    url: "https://witness.example", operator: "witness", protocol: "witness-v1",
  } });
  check(verdict.complete === true && verdict.transfers.length === 1 && verdict.transfers[0].txid === PAYOUT,
    "the slice witness returns the transfer from the fixed window");
  const sliceCalls = slice.calls.filter((call) => call.path === "/v1/witness/slice");
  check(sliceCalls.length === 1 && Object.keys(sliceCalls[0].body).sort().join(",") === "grid,network,slice,version",
    "the slice witness is asked for a slice, not an exact height");
  check(slice.calls.every((call) => call.path !== "/json_rpc" || call.body.method !== "get_block"),
    "the slice witness receives no get_block");
  check(slice.calls.filter((call) => call.path === "/get_transactions").length === 1,
    "the whole slice's transactions are fetched in one batch");

  // #554: a slice witness that moves one block during the read is propagation, not a failed witness.
  const movingFirst = sliceDaemon({ height: 11 });
  const movingNext = sliceDaemon({ height: 12 });
  let sliceInfoCalls = 0;
  const movingSlice = async (url, init) => {
    const body = JSON.parse(String(init.body || "{}"));
    if (body.method === "get_info") {
      sliceInfoCalls += 1;
      return (sliceInfoCalls === 1 ? movingFirst : movingNext).fetch(url, init);
    }
    return movingNext.fetch(url, init);
  };
  const movedSliceVerdict = await readRecoveryWitness({ ...request(movingSlice), node: {
    url: "https://witness.example", operator: "witness", protocol: "witness-v1",
  } });
  check(movedSliceVerdict.complete === true && movedSliceVerdict.transfers.length === 1
    && movedSliceVerdict.failed.length === 0,
    "a slice witness that moves one block during the read still completes within tolerance");

  const oldShape = sliceDaemon({ headers: false });
  const refused = await readRecoveryWitness({ ...request(oldShape.fetch), node: {
    url: "https://witness.example", operator: "witness", protocol: "witness-v1",
  } });
  check(refused.complete === false && refused.failed.some((failure) => failure.why === "witness-header-missing"),
    "a slice without the new header fields is refused by the slice recovery path");
}

// THE PRODUCTION RECOVERY READ, NOT THE SHADOW. A signed witness root is part of the evidence that opens ready:
// two distinct pinned operators must agree on a shared fixed slice, and a single pinned operator is one-node.
{
  const publicHex = (pair) => Buffer.from(createPublicKey(pair.privateKey).export({ type: "spki", format: "der" }).subarray(-32)).toString("hex");
  const pairA = generateKeyPairSync("ed25519");
  const pairB = generateKeyPairSync("ed25519");
  const pairC = generateKeyPairSync("ed25519");
  const witnessHosts = ["w.example", "x.example", "y.example"];
  const recovery = async (witnesses, { height = 11, witnessHeight = height } = {}) => {
    const primary = daemon({ height });
    const witnessDaemons = witnesses.map((witness) => sliceDaemon({ ...witness, height: witnessHeight }));
    const fetch = async (url, init) => {
      const host = new URL(url).hostname;
      if (host === "a.example") return primary.fetch(url, init);
      const index = witnessHosts.indexOf(host);
      if (index < 0 || !witnessDaemons[index]) return { ok: false, status: 404 };
      return witnessDaemons[index].fetch(url, init);
    };
    const nodes = [
      { url: "https://a.example", operator: "A" },
      ...witnesses.map((witness, index) => ({
        url: "https://" + witnessHosts[index],
        operator: witness.operator || (index === 0 ? "W" : "X"), protocol: "witness-v1",
        ...(witness.pair ? { operatorKey: publicHex(witness.pair) } : {}),
      })),
    ];
    const verdict = await verifyRecovery({ nodes, address: ADDRESS, viewSecret: VIEW, spendPub: SPEND_PUB,
      fromHeight: 5, minConfirmations: 1, blockRead: "single", fetch });
    return { ...verdict, request: { nodes, address: ADDRESS, viewSecret: VIEW, spendPub: SPEND_PUB,
      fromHeight: 5, minConfirmations: 1, blockRead: "single", fetch } };
  };

  const agreeing = await recovery([{ pair: pairA }, { pair: pairB }]);
  check(agreeing.state === "ready" && agreeing.complete === true
    && agreeing.checkpoints && agreeing.checkpoints.operators.length === 2
    && agreeing.checkpoints.rootsAgree === true && agreeing.checkpoints.commonRoots > 0,
    "two pinned production witnesses with the same root form a signed ready quorum");

  const aheadWitnesses = await recovery([{ pair: pairA }, { pair: pairB }], { witnessHeight: 12 });
  check(aheadWitnesses.state === "ready" && aheadWitnesses.complete === true
    && aheadWitnesses.failed.length === 0 && aheadWitnesses.transfers.length === 1,
    "two production slice witnesses one block ahead are propagation, not a failed read");

  const disagreeing = await recovery([{ pair: pairA }, { pair: pairB, tamperHeight: 7 }]);
  check(disagreeing.state === "one-node" && disagreeing.complete === false
    && disagreeing.checkpoints && disagreeing.checkpoints.rootsAgree === false
    && disagreeing.availableAtomic === null,
    "two pinned production witnesses with different roots cannot open ready or a known balance");

  const onePin = await recovery([{ pair: pairA }, {}]);
  check(onePin.state === "one-node" && onePin.complete === false
    && onePin.checkpoints && onePin.checkpoints.operators.length === 1,
    "one pinned production witness is one-node, not ready");

  const onePinArrival = await verifyArrival({ ...onePin.request, expectedAtomic: "100000000000" });
  check(onePinArrival.state === "one-node" && onePinArrival.seen === false && onePinArrival.amountAtomic === null,
    "the arrival verdict also refuses to call one pinned operator an arrival");

  const duplicateOperator = await recovery([{ pair: pairA, operator: "W" }, { pair: pairB, operator: "W" }]);
  check(duplicateOperator.state === "one-node" && duplicateOperator.complete === false
    && duplicateOperator.checkpoints && duplicateOperator.checkpoints.operators.length === 1,
    "two instances of the same production operator are still one operator");

  const sameKeyTwoOperators = await recovery([{ pair: pairA, operator: "W" }, { pair: pairA, operator: "X" }]);
  check(sameKeyTwoOperators.state === "one-node" && sameKeyTwoOperators.complete === false
    && sameKeyTwoOperators.checkpoints && sameKeyTwoOperators.checkpoints.operators.length === 1,
    "one key under two operator names is one signer, not two");

  const bothMissingRoot = await recovery([
    { pair: pairA, omitCheckpointSlice: 1 },
    { pair: pairB, omitCheckpointSlice: 1 },
  ], { height: 30 });
  check(bothMissingRoot.state === "one-node" && bothMissingRoot.complete === false
    && bothMissingRoot.checkpoints && bothMissingRoot.checkpoints.missingSlices.includes(1)
    && bothMissingRoot.checkpoints.signedQuorum === false && bothMissingRoot.availableAtomic === null,
    "a served slice with no signed root at all cannot complete the quorum");

  const partialSlices = await recovery([
    { pair: pairA, omitCheckpointSlice: 1 },
    { pair: pairB },
  ], { height: 30 });
  check(partialSlices.state === "one-node" && partialSlices.checkpoints
    && partialSlices.checkpoints.slices === 2 && partialSlices.checkpoints.commonRoots === 1
    && partialSlices.checkpoints.signedQuorum === false,
    "a root signed by one operator on a later slice cannot complete the quorum");

  const sameOperatorConflict = await recovery([
    { pair: pairA, operator: "W" },
    { pair: pairB, operator: "W", tamperHeight: 7 },
    { pair: pairC, operator: "X", tamperHeight: 7 },
  ]);
  check(sameOperatorConflict.state === "one-node" && sameOperatorConflict.complete === false
    && sameOperatorConflict.checkpoints && sameOperatorConflict.checkpoints.rootsAgree === false
    && sameOperatorConflict.checkpoints.signedQuorum === false
    && sameOperatorConflict.checkpoints.disagreements.some((item) => item.against === "same-operator"),
    "one operator signing two different roots poisons the whole root verdict even when another operator matches one of them");

  const noPins = await recovery([{}, {}]);
  check(noPins.state === "ready" && noPins.complete === true
    && noPins.checkpoints && noPins.checkpoints.operators.length === 0,
    "without pins the legacy observation quorum is unchanged");
}

if (problems.length) {
  console.error("recovery witness: FAILED (" + problems.length + ")");
  for (const problem of problems) console.error("  FAIL  " + problem);
  process.exit(1);
}
console.log("recovery witness: " + checks + " checks passed");
