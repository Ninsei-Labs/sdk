#!/usr/bin/env node
// THE SHADOW CHECK IS A COMPARISON, NOT A SWAP DECISION.
//
// It runs the real exact `verifyArrival` and the real witness-v1 client against one fixture. The check proves:
//   * the witness is asked for a slice, never for the order's start or the payout height;
//   * the slice reading agrees with the exact reading on txid, block, amount and height;
//   * a different block hash is reported, not accepted;
//   * a standard URL without `protocol: "witness-v1"` is refused by name.
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { verifyArrivalShadow } from "../src/xmr-arrival.mjs";
import { witnessCheckpointMessage, witnessSliceRoot } from "../src/witness-slice.mjs";
import {
  amountMaskCommitment, bytesToHex, derivedOutputKey, hashToScalar, hexToBytes,
  keyDerivation, scalarToBytesLE, varint, viewTagOf,
} from "../engine/monero/scan.js";
import { addressFromKeys } from "../engine/monero/address.js";

const G = ed25519.Point.BASE;
const TXID = "a".repeat(64);
const TXID_TIE = "c".repeat(64);
const BLOCK_HASH = "b".repeat(64);
const AMOUNT = 1_000_000_000n;
const VIEW = 11n;
const SPEND = 13n;
const R = 17n;

function isHost(url, host) {
  try { return new URL(url).hostname === host; } catch { return false; }
}
function isWitness(url) {
  try { return /^witness\d*\.example$/.test(new URL(url).hostname); } catch { return false; }
}

let pass = 0;
const problems = [];
const ok = (name) => { pass += 1; console.log("  ok    " + name); };
const bad = (name) => { problems.push(name); console.log("  FAIL  " + name); };

function le8(value) {
  const out = new Uint8Array(8);
  let v = BigInt(value);
  for (let i = 0; i < 8; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}
function xorBytes(bytes, factor) {
  const out = bytes.slice();
  for (let i = 0; i < out.length && i < factor.length; i++) out[i] ^= factor[i];
  return out;
}
function factor(label, scalarLE) {
  const name = new TextEncoder().encode(label);
  const buf = new Uint8Array(name.length + scalarLE.length);
  buf.set(name, 0); buf.set(scalarLE, name.length);
  return keccak256(buf);
}
function fixture(txR = R) {
  const spendPub = G.multiply(SPEND).toHex();
  const txPublicKey = G.multiply(txR).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalar = hashToScalar(derivation, varint(0));
  const scalarLE = scalarToBytesLE(scalar);
  const amountCipher = xorBytes(le8(AMOUNT), factor("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  const outPk = amountMaskCommitment(AMOUNT, mask);
  const key = derivedOutputKey(derivation, 0, spendPub);
  return {
    version: 2,
    unlock_time: 0,
    extra: [1, ...hexToBytes(txPublicKey)],
    vout: [{ amount: 0, target: { tagged_key: { key, view_tag: viewTagOf(derivation, 0) } } }],
    rct_signatures: { type: 6, ecdhInfo: [{ amount: bytesToHex(amountCipher) }], outPk: [outPk] },
  };
}

const spendPub = G.multiply(SPEND).toHex();
const viewPub = G.multiply(VIEW).toHex();
const address = addressFromKeys({ network: "stagenet", kind: "primary", spendPub, viewPub }, { keccak256 });
const tx = fixture();
const txTie = fixture(19n);
const requests = [];

const blockHashAt = (height) => (height === 105 ? BLOCK_HASH : String(height).padStart(64, "0"));
const signedPairs = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
const publicHex = (pair) => Buffer.from(createPublicKey(pair.privateKey).export({ type: "spki", format: "der" }).subarray(-32)).toString("hex");
const signedPubs = signedPairs.map(publicHex);
function signedCheckpoint(slice, pair) {
  const root = witnessSliceRoot(slice.blocks);
  return { ...slice, checkpoint: {
    version: 2, network: slice.network, grid: slice.grid, slice: slice.slice, root,
    tip: slice.tip, operatorKey: publicHex(pair),
    signature: sign(null, Buffer.from(witnessCheckpointMessage(slice), "utf8"), pair.privateKey).toString("hex"),
  } };
}
function blockFor(height, tie = false) {
  const hash = blockHashAt(height);
  return { block_header: { hash, prev_hash: blockHashAt(height - 1) }, tx_hashes: height === 105 ? (tie ? [TXID, TXID_TIE] : [TXID]) : [] };
}

function witnessIndex(url) {
  try {
    const match = /^witness(\d*)\.example$/.exec(new URL(url).hostname);
    return match ? (match[1] ? Number(match[1]) - 1 : 0) : -1;
  } catch { return -1; }
}
const perWitness = (values, index, fallback) => Array.isArray(values) && index >= 0 && index < values.length
  ? values[index] : fallback;

function fetchBoth({ tie = false, witnessHash = BLOCK_HASH, witnessHashes = null, witnessTop = 119, witnessTops = null,
  witnessTxids = null, witnessInfoTop = null, exactInfoHeight = 120,
  exactStaleHeight = null, witnessPartialAt = null, witnessPartialTo = null, witnessPartialTos = null,
  witnessBroken = null, witnessFailAt = null, network = "stagenet", signed = false,
  witnessTamperedHeight = null, witnessTamperedHashes = null } = {}) {
  return async (url, init) => {
    const body = JSON.parse(String(init.body || "{}"));
    const witnessAt = isWitness(url) ? witnessIndex(url) : -1;
    requests.push({ url, body });
    if (isWitness(url) && url.endsWith("/v1/witness/slice")) {
      if (body.height !== undefined || body.txid !== undefined) return { ok: false, status: 400, json: async () => ({}) };
      if (witnessFailAt !== null && Number(body.slice) === Number(witnessFailAt)) {
        return { ok: false, status: 503, json: async () => ({ code: "busy" }) };
      }
      const from = Number(body.slice) * Number(body.grid);
      const sliceEnd = from + Number(body.grid) - 1;
      const ownTop = perWitness(witnessTops, witnessAt, witnessTop);
      const limit = witnessPartialAt !== null && Number(body.slice) === Number(witnessPartialAt)
        ? perWitness(witnessPartialTos, witnessAt, Number(witnessPartialTo)) : ownTop;
      const to = Math.min(sliceEnd, limit);
      const blocks = Array.from({ length: to - from + 1 }, (_, i) => {
        const height = from + i;
        const normalHash = height === 105 ? perWitness(witnessHashes, witnessAt, witnessHash) : String(height).padStart(64, "0");
        const hash = witnessTamperedHeight !== null && height === Number(witnessTamperedHeight)
          ? perWitness(witnessTamperedHashes, witnessAt, normalHash) : normalHash;
        return {
          height,
          hash,
          txids: height === 105 && perWitness(witnessTxids, witnessAt, TXID) ? (tie ? [TXID, TXID_TIE] : [TXID]) : [],
        };
      });
      const complete = to === sliceEnd;
      const tip = complete ? null : { height: witnessBroken === "wrong-tip" ? to - 1 : to, hash: blocks[blocks.length - 1].hash };
      const answer = { version: 1, network, grid: 20, slice: body.slice,
        from, to, complete: witnessBroken === "claims-complete" ? true : complete, blocks,
        tip: witnessBroken === "claims-complete" ? null : tip };
      const pair = signed && witnessAt >= 0 && witnessAt < signedPairs.length ? signedPairs[witnessAt] : null;
      return { ok: true, json: async () => (pair ? signedCheckpoint(answer, pair) : answer) };
    }
    if (body.method === "get_info") {
      const stale = isHost(url, "b.example") && exactStaleHeight !== null;
      const height = isWitness(url) ? Number(perWitness(witnessTops, witnessAt, witnessInfoTop ?? witnessTop)) + 1
        : stale ? Number(exactStaleHeight) : Number(exactInfoHeight ?? 121);
      return { ok: true, json: async () => ({ result: { height, synchronized: !stale, status: "OK", nettype: network } }) };
    }
    if (body.method === "get_block") {
      return { ok: true, json: async () => ({ result: blockFor(Number(body.params.height), tie) }) };
    }
    if (String(url).endsWith("/get_transaction_pool_hashes")) {
      return { ok: true, json: async () => ({ tx_hashes: [] }) };
    }
    if (typeof body.method === "string") {
      const ids = tie ? [TXID, TXID_TIE] : [TXID];
      return { ok: true, json: async () => ({ txs: ids.map((txid) => ({ tx_hash: txid, block_height: 105, confirmations: 16 })),
        txs_as_json: ids.map((_, i) => JSON.stringify(tie && i === 1 ? txTie : tx)) }) };
    }
    if (Array.isArray(body.txs_hashes)) {
      const ids = tie ? [TXID, TXID_TIE] : [TXID];
      return { ok: true, json: async () => ({ txs: ids.map((txid) => ({ tx_hash: txid, block_height: 105, confirmations: 16 })),
        txs_as_json: ids.map((_, i) => JSON.stringify(tie && i === 1 ? txTie : tx)) }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

function fetchEmpty() {
  return async (url, init) => {
    const body = JSON.parse(String(init.body || "{}"));
    if (isHost(url, "missing.example")) return { ok: false, status: 404, json: async () => ({}) };
    if (body.method === "get_info") return { ok: true, json: async () => ({ result: { height: 121, synchronized: true } }) };
    if (body.method === "get_block") {
      const height = Number(body.params.height);
      return { ok: true, json: async () => ({ result: { block_header: { hash: blockHashAt(height), prev_hash: blockHashAt(height - 1) }, tx_hashes: [] } }) };
    }
    if (String(url).endsWith("/get_transaction_pool_hashes")) {
      return { ok: true, json: async () => ({ tx_hashes: [] }) };
    }
    if (Array.isArray(body.txs_hashes)) return { ok: true, json: async () => ({ txs: [], txs_as_json: [] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

async function shadow({ fromHeight = 100, exactThird = false, expectedAtomic = AMOUNT,
  witnessOperators = ["W"], network = "stagenet", signed = false, signedPins = signed, ...overrides } = {}) {
  const nodes = [{ url: "https://a.example", operator: "A" }, { url: "https://b.example", operator: "B" }];
  if (exactThird) nodes.push({ url: "https://c.example", operator: "C" });
  const witnessNodes = witnessOperators.map((operator, index) => ({
    url: index === 0 ? "https://witness.example" : `https://witness${index + 1}.example`,
    operator, protocol: "witness-v1",
    ...((Array.isArray(signedPins) ? signedPins[index] : signedPins) ? { operatorKey: signedPubs[index] || signedPubs[0] } : {}),
  }));
  return verifyArrivalShadow({
    nodes,
    witnessNodes,
    address, viewSecret: VIEW, spendPub, expectedAtomic, minConfirmations: 1, network,
    fromHeight, blockRead: "single", fetch: fetchBoth({ ...overrides, network, signed }),
  });
}

console.log("=== 1) THE EXACT AND SLICE READINGS AGREE ===");
{
  requests.length = 0;
  const result = await shadow();
  if (result.exact && result.exact.state === "arrived") ok("the exact path still arrives");
  else bad("exact path: " + JSON.stringify(result.exact || result.exactError, (key, value) => typeof value === "bigint" ? value.toString() : value));
  if (result.witness.state === "seen" && result.witness.txid === TXID && result.witness.height === 105) ok("the slice walk finds the same transaction");
  else bad("slice walk: " + JSON.stringify(result.witness));
  if (result.agrees === true && result.problems.length === 0) ok("the two readings agree");
  else bad("agreement: " + JSON.stringify(result.problems));
  const witnessCalls = requests.filter((entry) => isHost(entry.url, "witness.example"));
  if (!witnessCalls.some((entry) => entry.url.endsWith("/json_rpc") && entry.body.method === "get_block")) ok("the witness never receives a get_block request");
  else bad("a get_block reached the witness");
  const sliceCalls = witnessCalls.filter((entry) => entry.url.endsWith("/v1/witness/slice"));
  if (sliceCalls.length && sliceCalls.every((entry) => Object.keys(entry.body).sort().join(",") === "grid,network,slice,version")) ok("the slice body has no height or txid");
  else bad("slice body: " + JSON.stringify(sliceCalls.map((entry) => entry.body)));
  if (!sliceCalls.some((entry) => entry.body.height === 100 || entry.body.height === 105)) ok("the exact start and payout heights are not on the witness wire");
  else bad("an exact height reached the witness");
}

console.log("=== 2) A DIFFERENT BLOCK HASH IS NAMED ===");
{
  const result = await shadow({ witnessHash: "c".repeat(64) });
  if (result.agrees === false && result.problems.includes("blockHash")) ok("the mismatch is reported as a block hash problem");
  else bad("mismatch: " + JSON.stringify({ agrees: result.agrees, problems: result.problems }));
}

console.log("=== 3) A STANDARD URL IS NOT GUESSED INTO A WITNESS ===");
{
  let refused = null;
  try {
    await verifyArrivalShadow({
      nodes: [{ url: "https://a.example", operator: "A" }, { url: "https://b.example", operator: "B" }],
      witnessNodes: [{ url: "https://witness.example", operator: "W" }],
      address, viewSecret: VIEW, spendPub, expectedAtomic: AMOUNT, minConfirmations: 1, fromHeight: 100,
      blockRead: "single", fetch: fetchBoth(),
    });
  } catch (error) { refused = error; }
  if (refused && refused.code === "bad-input" && refused.params && refused.params.why === "no-witness-v1") ok("a URL without the protocol is refused by name");
  else bad("standard URL: " + JSON.stringify(refused && { code: refused.code, params: refused.params }));
}

console.log("=== 4) ABSENCE NEEDS THE WITNESS WALK, NOT A SILENT SERVER ===");
{
  const result = await verifyArrivalShadow({
    nodes: [{ url: "https://a.example", operator: "A" }, { url: "https://b.example", operator: "B" }],
    witnessNodes: [{ url: "https://missing.example", operator: "W", protocol: "witness-v1" }],
    address, viewSecret: VIEW, spendPub, expectedAtomic: AMOUNT, minConfirmations: 1, fromHeight: 100,
    blockRead: "single", fetch: fetchEmpty(),
  });
  if (result.exact && result.exact.absent === true) ok("the exact path reports absence");
  else bad("exact absence: " + JSON.stringify(result.exact || result.exactError));
  if (result.witness.completed === false && result.witness.failed.length > 0) ok("the empty witness did not complete the slice walk");
  else bad("witness evidence: " + JSON.stringify({ completed: result.witness.completed, failed: result.witness.failed }));
  if (result.agrees === false && result.problems.includes("witness:not-completed")) ok("absence without a witness walk is not agreement");
  else bad("false agreement: " + JSON.stringify({ agrees: result.agrees, problems: result.problems }));
}

console.log("=== 5) A TIP SLICE IS PARTIAL, NOT A REFUSAL ===");
{
  requests.length = 0;
  const result = await shadow({ witnessTop: 115 });
  if (result.witness.state === "seen" && result.witness.completed === false) {
    ok("a witness behind the exact top still finds a transaction but does not complete the walk");
  } else bad("partial witness walk: " + JSON.stringify({ state: result.witness.state, completed: result.witness.completed, failed: result.witness.failed }));
  if (result.witness.checked[0] && result.witness.checked[0].state === "partial") ok("the witness record names the partial walk");
  else bad("partial witness state: " + JSON.stringify(result.witness.checked));
  if (result.agrees === false && result.problems.includes("witness:not-completed")) {
    ok("the partial tip cannot agree with the exact reading");
  } else bad("partial tip agreement: " + JSON.stringify(result.problems));
  const slices = requests.filter((entry) => isHost(entry.url, "witness.example") && entry.url.endsWith("/v1/witness/slice"));
  if (slices.length === 1 && slices[0].body.slice === 5) ok("the last request is still one fixed slice");
  else bad("partial slice requests: " + JSON.stringify(slices.map((entry) => entry.body)));
}

console.log("=== 6) A BROKEN PARTIAL SLICE IS NOT AN ANSWER ===");
{
  const result = await shadow({ witnessTop: 115, witnessBroken: "claims-complete" });
  if (result.witness.state !== "seen" && result.witness.failed.length > 0) ok("a partial slice that claims to be complete is refused");
  else bad("broken partial: " + JSON.stringify({ state: result.witness.state, failed: result.witness.failed }));

  const wrongTip = await shadow({ witnessTop: 115, witnessBroken: "wrong-tip" });
  if (wrongTip.witness.state !== "seen" && wrongTip.witness.failed.length > 0) ok("a partial slice whose tip does not match the walk is refused");
  else bad("wrong tip: " + JSON.stringify({ state: wrongTip.witness.state, failed: wrongTip.witness.failed }));
}

console.log("=== 7) THE WALK GUARDS ARE LOAD-BEARING ===");
{
  const nonTip = await shadow({ witnessTop: 139, witnessPartialAt: 5, witnessPartialTo: 115 });
  if (nonTip.witness.state !== "seen" && nonTip.witness.completed === false && nonTip.witness.failed.length > 0) {
    ok("a partial slice before the tip slice is refused");
  } else bad("non-tip partial: " + JSON.stringify({ state: nonTip.witness.state, completed: nonTip.witness.completed, failed: nonTip.witness.failed }));

  const wrongTop = await shadow({ witnessTop: 115, witnessInfoTop: 116 });
  if (wrongTop.witness.state !== "seen" && wrongTop.witness.completed === false && wrongTop.witness.failed.length > 0) {
    ok("a partial tip that does not match the caller's top is refused");
  } else bad("tip height: " + JSON.stringify({ state: wrongTop.witness.state, completed: wrongTop.witness.completed, failed: wrongTop.witness.failed }));

  const empty = await shadow({ fromHeight: 200, witnessTop: 115 });
  if (empty.witness.completed === false) ok("an empty slice range is not a completed walk");
  else bad("empty range: " + JSON.stringify({ completed: empty.witness.completed }));
}

console.log("=== 8) A NEW TIP DURING THE WALK RAISES THE TARGET ===");
{
  const raced = await shadow({ witnessTop: 115, witnessTops: [115, 115], witnessPartialAt: 5,
    witnessPartialTos: [115, 116], exactInfoHeight: 115, witnessOperators: ["W", "X"] });
  const short = raced.witness.checked.find((entry) => entry.operator === "W");
  if (short && short.state !== "ok") ok("a witness that served 115 is not complete when another served 116");
  else bad("served-tip target: " + JSON.stringify({ checked: raced.witness.checked }));
  if (raced.witness.quorum && raced.witness.quorum.ok === false
    && raced.witness.quorum.completed.join(",") === "X") {
    ok("the 116 tip raises the common target and leaves W below it");
  } else bad("served-tip quorum: " + JSON.stringify(raced.witness.quorum));
  if (raced.agrees === false && raced.problems.includes("witness:not-completed")) {
    ok("a newer tip served by one witness is not agreement for a witness that never read it");
  } else bad("served-tip agreement: " + JSON.stringify({ agrees: raced.agrees, problems: raced.problems }));
}

console.log("=== 9) A LAGGING WITNESS CANNOT COMPLETE THE ABSENCE ===");
{
  const result = await shadow({ fromHeight: 117, witnessTop: 115 });
  if (result.exact && result.exact.absent === true) ok("the exact path reports absence above the witness top");
  else bad("exact absence: " + JSON.stringify(result.exact || result.exactError));
  if (result.witness.completed === false) ok("the witness did not complete a walk above its own top");
  else bad("lagging witness completed: " + JSON.stringify(result.witness));
  if (result.agrees === false && result.problems.includes("witness:not-completed")) {
    ok("absence above a lagging witness top is not agreement");
  } else bad("lagging witness agreement: " + JSON.stringify({ agrees: result.agrees, problems: result.problems }));
}

console.log("=== 10) A WITNESS BELOW THE EXACT TOP DOES NOT PROVE ABSENCE ===");
{
  const result = await shadow({ fromHeight: 106, witnessTop: 118 });
  if (result.exact && result.exact.absent === true) ok("the exact path reports absence below the exact top");
  else bad("exact absence: " + JSON.stringify(result.exact || result.exactError));
  if (result.witness.completed === false) ok("the witness walk did not reach the exact top");
  else bad("short witness completed: " + JSON.stringify(result.witness));
  if (result.agrees === false && result.problems.includes("witness:not-completed")) {
    ok("a witness below the exact top cannot agree on absence");
  } else bad("short witness agreement: " + JSON.stringify({ agrees: result.agrees, problems: result.problems }));
}

console.log("=== 11) THE WITNESS TOP INSIDE THE SAME SLICE DOES NOT COMPLETE THE WALK ===");
{
  const result = await shadow({ fromHeight: 106, witnessTop: 112, exactInfoHeight: 119 });
  if (result.exact && result.exact.absent === true) ok("the exact path reports absence below the exact top");
  else bad("exact absence: " + JSON.stringify(result.exact || result.exactError));
  if (result.witness.completed === false) ok("a witness that stops inside the same slice did not complete the walk");
  else bad("same-slice witness completed: " + JSON.stringify(result.witness));
  if (result.witness.checked[0] && result.witness.checked[0].state === "behind") ok("a witness with no transaction above its top is recorded as behind");
  else bad("same-slice witness state: " + JSON.stringify(result.witness.checked));
  if (result.agrees === false && result.problems.includes("witness:not-completed")) {
    ok("a same-slice witness below the exact top cannot agree on absence");
  } else bad("same-slice witness agreement: " + JSON.stringify({ agrees: result.agrees, problems: result.problems }));
}

console.log("=== 12) A STALE EXACT NODE DOES NOT INFLATE THE TARGET ===");
{
  const result = await shadow({ fromHeight: 106, witnessTop: 120, exactStaleHeight: 1001, exactThird: true,
    witnessOperators: ["W", "X"] });
  if (result.exact && result.exact.absent === false) ok("a stale exact node leaves absence unproven");
  else bad("stale exact absence: " + JSON.stringify(result.exact || result.exactError));
  if (result.witness.completed === true) ok("a stale exact height does not keep an honest witness below the target");
  else bad("stale exact height: " + JSON.stringify(result.witness));
  if (result.agrees === null && result.problems.length === 0) ok("there is no absence for the witness to agree on");
  else bad("stale exact agreement: " + JSON.stringify({ agrees: result.agrees, problems: result.problems }));
}

console.log("=== 13) A LATER SLICE FAILURE DOES NOT ERASE A FOUND CANDIDATE ===");
{
  const result = await shadow({ witnessTop: 120, witnessFailAt: 6, expectedAtomic: AMOUNT * 2n });
  if (result.witness.state === "seen" && result.witness.txid === TXID) {
    ok("a candidate read before the failed slice is still reported");
  } else bad("candidate retention: " + JSON.stringify(result.witness));
  if (result.witness.failed.length > 0 && result.witness.checked[0] && result.witness.checked[0].state === "error") {
    ok("the failed slice is named beside the candidate");
  } else bad("candidate failure record: " + JSON.stringify({ failed: result.witness.failed, checked: result.witness.checked }));
}

console.log("=== 14) THE SHADOW NAMES ITS WITNESS QUORUM ===");
{
  const one = await shadow({ witnessTop: 119, exactInfoHeight: 120, witnessOperators: ["W"] });
  if (one.witness.quorum && one.witness.quorum.ok === false && one.witness.quorum.completed.join(",") === "W") {
    ok("one completed witness is below the required quorum");
  } else bad("single witness quorum: " + JSON.stringify(one.witness.quorum));

  const oneAbsent = await shadow({ fromHeight: 106, witnessTop: 120, witnessOperators: ["W"] });
  if (oneAbsent.exact && oneAbsent.exact.absent === true && oneAbsent.agrees === false
    && oneAbsent.problems.includes("witness:no-quorum")) {
    ok("one completed witness cannot agree on absence");
  } else bad("single-witness absence: " + JSON.stringify({ agrees: oneAbsent.agrees, problems: oneAbsent.problems }));

  const duplicate = await shadow({ witnessTop: 119, exactInfoHeight: 120, witnessOperators: ["W", "W"] });
  if (duplicate.witness.quorum && duplicate.witness.quorum.ok === false
    && duplicate.witness.quorum.completed.length === 1) {
    ok("two instances of one operator count once");
  } else bad("duplicate operator quorum: " + JSON.stringify(duplicate.witness.quorum));

  const two = await shadow({ witnessTop: 119, exactInfoHeight: 120, witnessOperators: ["W", "X"] });
  if (two.witness.quorum && two.witness.quorum.ok === true
    && two.witness.quorum.completed.length === 2) {
    ok("two distinct completed operators meet the quorum");
  } else bad("two-operator quorum: " + JSON.stringify(two.witness.quorum));

  const mainnetWalker = await shadow({ network: "mainnet", witnessTop: 119, exactInfoHeight: 120,
    witnessOperators: ["Ninsei", "X"] });
  if (mainnetWalker.witness.quorum && mainnetWalker.witness.quorum.ok === false
    && mainnetWalker.witness.quorum.independent.join(",") === "X") {
    ok("the Ninsei walker is not one of the two mainnet votes");
  } else bad("mainnet walker quorum: " + JSON.stringify(mainnetWalker.witness.quorum));

  const mainnetIndependent = await shadow({ network: "mainnet", witnessTop: 119, exactInfoHeight: 120,
    witnessOperators: ["A", "B"] });
  if (mainnetIndependent.witness.quorum && mainnetIndependent.witness.quorum.ok === true
    && mainnetIndependent.witness.quorum.independent.length === 2) {
    ok("two independent mainnet operators meet the quorum");
  } else bad("mainnet independent quorum: " + JSON.stringify(mainnetIndependent.witness.quorum));
}

console.log("=== 15) COMPLETION USES THE HIGHEST TOP, NOT EACH WITNESS TOP ===");
{
  const result = await shadow({ fromHeight: 106, witnessTop: 119, exactInfoHeight: 120,
    witnessOperators: ["W", "X"], witnessTops: [119, 139] });
  const short = result.witness.checked.find((entry) => entry.operator === "W");
  if (result.witness.quorum && result.witness.quorum.ok === false
    && result.witness.quorum.completed.join(",") === "X"
    && short && short.state !== "ok") {
    ok("a witness below another witness top does not count as completed");
  } else {
    bad("cross-witness top: " + JSON.stringify({ quorum: result.witness.quorum, checked: result.witness.checked,
      completed: result.witness.completed, agrees: result.agrees, problems: result.problems }));
  }
  if (result.agrees === false && result.problems.includes("witness:no-quorum")) {
    ok("an absence behind the highest witness top is not agreement");
  } else bad("cross-witness absence: " + JSON.stringify({ agrees: result.agrees, problems: result.problems }));
}

console.log("=== 16) A CONTRADICTING WITNESS IS NAMED, NOT HIDDEN BY THE FIRST CANDIDATE ===");
{
  const differentHash = await shadow({ witnessTop: 119, exactInfoHeight: 120,
    witnessOperators: ["W", "X"], witnessHashes: [BLOCK_HASH, "c".repeat(64)] });
  const named = (differentHash.witness.disagreements || []).some((entry) =>
    entry.field === "blockHash" && entry.operators.includes("W") && entry.operators.includes("X"));
  if (differentHash.agrees === false && differentHash.problems.includes("blockHash") && named
    && differentHash.witness.quorum && differentHash.witness.quorum.ok === false) {
    ok("two witnesses on different blocks disagree, are named, and do not form a quorum");
  } else {
    bad("witness disagreement: " + JSON.stringify({ agrees: differentHash.agrees, problems: differentHash.problems,
      quorum: differentHash.witness.quorum,
      disagreements: differentHash.witness.disagreements, observations: differentHash.witness.observations }));
  }

  const empty = await shadow({ witnessTop: 119, exactInfoHeight: 120,
    witnessOperators: ["W", "X"], witnessTxids: [TXID, null] });
  const emptyNamed = (empty.witness.disagreements || []).some((entry) =>
    entry.field === "seen" && entry.operators.join(",") === "W,X");
  if (empty.agrees === false && empty.problems.includes("witness:disagreement") && emptyNamed
    && empty.witness.quorum && empty.witness.quorum.ok === false) {
    ok("a witness that reports the payment and one that completes empty do not agree");
  } else {
    bad("witness empty disagreement: " + JSON.stringify({ agrees: empty.agrees, problems: empty.problems,
      quorum: empty.witness.quorum,
      disagreements: empty.witness.disagreements, observations: empty.witness.observations }));
  }

  const reversed = await shadow({ witnessTop: 119, exactInfoHeight: 120,
    witnessOperators: ["W", "X"], witnessHashes: ["c".repeat(64), BLOCK_HASH] });
  if (reversed.agrees === false && reversed.problems.includes("blockHash")) {
    ok("the disagreement is order-independent when the mismatching witness is first");
  } else {
    bad("reversed witness disagreement: " + JSON.stringify({ agrees: reversed.agrees, problems: reversed.problems }));
  }
}

console.log("=== 17) A PERFECT CANDIDATE BELOW THE TIP DOES NOT END THE WALK ===");
{
  const result = await shadow({ fromHeight: 100, witnessTop: 139, exactInfoHeight: 140,
    witnessOperators: ["W", "X"] });
  if (result.witness.completed === true) {
    ok("a witness that found the payment in the first slice still walks to the tip");
  } else {
    bad("early completion: " + JSON.stringify({ completed: result.witness.completed,
      checked: result.witness.checked, quorum: result.witness.quorum }));
  }
  if (result.agrees === true && result.problems.length === 0 && result.witness.quorum
    && result.witness.quorum.ok === true) {
    ok("the deep payment agrees with the exact walk and forms a quorum");
  } else {
    bad("deep-payment agreement: " + JSON.stringify({ agrees: result.agrees, problems: result.problems,
      quorum: result.witness.quorum, witness: result.witness }));
  }
}

console.log("=== 18) EQUAL CANDIDATES PICK THE SAME TXID IN BOTH WALKS ===");
{
  const result = await shadow({ tie: true, expectedAtomic: AMOUNT * 2n, witnessOperators: ["W", "X"] });
  const chosen = result.exact && result.exact.txid;
  const witnessChosen = result.witness && result.witness.txid;
  if (chosen === TXID && witnessChosen === TXID) {
    ok("two equal-score payments resolve to the lower txid in the exact and shadow walks");
  } else {
    bad("tie break: " + JSON.stringify({ exact: result.exact, witness: result.witness }));
  }
}

console.log("=== 19) TWO SIGNED OPERATORS MUST AGREE ON THE SLICE ROOT ===");
{
  const result = await shadow({ witnessOperators: ["W", "X"], signed: true });
  const checkpoints = result.witness && result.witness.checkpoints;
  if (result.witness.quorum && result.witness.quorum.ok === true && checkpoints
    && checkpoints.operators.length === 2 && checkpoints.commonRoots > 0 && checkpoints.rootsAgree === true) {
    ok("two pinned operators with the same root form a quorum");
  } else {
    bad("signed quorum: " + JSON.stringify({ quorum: result.witness.quorum, checkpoints,
      disagreements: result.witness.disagreements }));
  }
}

console.log("=== 20) A CHANGED ROOT IS A DISAGREEMENT, NOT A SECOND OPINION ===");
{
  const result = await shadow({ witnessOperators: ["W", "X"], signed: true,
    witnessHashes: ["c".repeat(64), BLOCK_HASH] });
  const rootDisagreement = (result.witness.disagreements || []).some((item) => item.field === "sliceRoot");
  if (rootDisagreement && result.witness.quorum && result.witness.quorum.ok === false
    && result.witness.checkpoints && result.witness.checkpoints.rootsAgree === false) {
    ok("two signed roots that differ are a named disagreement and refuse the quorum");
  } else {
    bad("root disagreement: " + JSON.stringify({ quorum: result.witness.quorum,
      checkpoints: result.witness.checkpoints, disagreements: result.witness.disagreements }));
  }
}

console.log("=== 21) AN UNSIGNED SLICE IS NOT ACCEPTED BY A PINNED NODE ===");
{
  const result = await shadow({ witnessOperators: ["W", "X"], signed: false, signedPins: true });
  const refused = (result.witness.failed || []).some((item) => String(item.why || "").includes("witness-checkpoint"));
  if (refused) ok("a node with a pinned key refuses an unsigned slice");
  else bad("unsigned pinned slice: " + JSON.stringify({ failed: result.witness.failed }));
}

console.log("=== 22) A MIXED SIGNED/UNSIGNED PAIR IS NOT A SIGNED QUORUM ===");
{
  const result = await shadow({ witnessOperators: ["W", "X"], signed: true, signedPins: [true, false] });
  const checkpoints = result.witness.checkpoints;
  if (result.witness.quorum && result.witness.quorum.ok === false && checkpoints
    && checkpoints.operators.length === 1 && checkpoints.commonRoots === 0) {
    ok("one pinned and one unpinned operator does not become a signed quorum");
  } else {
    bad("mixed signed quorum: " + JSON.stringify({ quorum: result.witness.quorum, checkpoints }));
  }
}

console.log("=== 23) A ROOT-ONLY DISAGREEMENT IS NOT A BLOCK DISAGREEMENT ===");
{
  const normal106 = String(106).padStart(64, "0");
  const result = await shadow({ witnessOperators: ["W", "X"], signed: true,
    witnessTamperedHeight: 106, witnessTamperedHashes: ["c".repeat(64), normal106] });
  const fields = (result.witness.disagreements || []).map((item) => item.field);
  if (fields.includes("sliceRoot") && !fields.includes("blockHash")
    && result.witness.checkpoints && result.witness.checkpoints.rootsAgree === false
    && result.witness.quorum && result.witness.quorum.ok === false) {
    ok("a root that differs outside the payment block is named without a false blockHash refusal");
  } else {
    bad("root-only disagreement: " + JSON.stringify({ fields, checkpoints: result.witness.checkpoints,
      quorum: result.witness.quorum, disagreements: result.witness.disagreements }));
  }
}

console.log("=== 24) ONE PINNED OPERATOR IS ONE-NODE, NOT READY ===");
{
  const result = await shadow({ witnessOperators: ["W"], signed: true });
  const checkpoints = result.witness.checkpoints;
  if (result.witness.quorum && result.witness.quorum.ok === false && checkpoints
    && checkpoints.operators.length === 1 && checkpoints.commonRoots === 0) {
    ok("a single pinned operator does not become a signed quorum");
  } else {
    bad("single signed operator: " + JSON.stringify({ quorum: result.witness.quorum, checkpoints }));
  }
}

console.log("=== 25) TWO INSTANCES OF ONE PINNED OPERATOR ARE STILL ONE OPINION ===");
{
  const result = await shadow({ witnessOperators: ["W", "W"], signed: true });
  const checkpoints = result.witness.checkpoints;
  if (result.witness.quorum && result.witness.quorum.ok === false && checkpoints
    && checkpoints.operators.length === 1 && checkpoints.commonRoots === 0) {
    ok("a duplicate pinned operator counts once and cannot form a quorum");
  } else {
    bad("duplicate signed operator: " + JSON.stringify({ quorum: result.witness.quorum, checkpoints }));
  }
}

console.log("=== 26) ONE OPERATOR'S TWO INSTANCES MAY NOT DISAGREE ON THE ROOT ===");
{
  const normal106 = String(106).padStart(64, "0");
  const result = await shadow({ witnessOperators: ["W", "W"], signed: true,
    witnessTamperedHeight: 106, witnessTamperedHashes: ["c".repeat(64), normal106] });
  const sameOperatorRoot = (result.witness.disagreements || []).some((item) =>
    item.field === "sliceRoot" && item.against === "same-operator");
  if (sameOperatorRoot && result.witness.quorum && result.witness.quorum.ok === false) {
    ok("two instances of one operator with different roots are a named disagreement");
  } else {
    bad("same-operator root disagreement: " + JSON.stringify({ disagreements: result.witness.disagreements,
      quorum: result.witness.quorum }));
  }
}

if (problems.length) {
  console.log("FAILED: " + problems.length + " problem(s) (passed " + pass + ")");
  process.exit(1);
}
console.log("arrival shadow: " + pass + " checks passed");
