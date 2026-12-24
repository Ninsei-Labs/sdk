#!/usr/bin/env node
// TWO NODES MUST AGREE ON THE WHOLE ARRIVAL, NOT JUST ON A BLOCK HASH.
//
// The defect this check closes: `verifyArrival` grouped witnesses by block hash and then took the LARGEST
// decoded amount over every node. One node could flip a bit of `ecdhInfo.amount` (no key needed), report the same
// block hash and make a 0.001 XMR payment look like an arrival of 1 XMR. The fix has two independent parts:
//   1) the decoded amount must match its Pedersen commitment `mask*G + amount*H = outPk`;
//   2) witnesses must agree on the transaction id, the block, every output key and amount, and the unlock state.
//
// The fixture is built with the primitives the scanner uses, and the encoded amount and mask are produced
// independently of `matchTransaction` (the same formulas, but written here on the bytes).
//
// Run: node tools/check-arrival-consensus.mjs
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { verifyArrivalLegacy as verifyArrival } from "../src/xmr-arrival.mjs";
import {
  amountMaskCommitment,
  bytesToHex,
  derivedOutputKey,
  hashToScalar,
  hexToBytes,
  keyDerivation,
  viewTagOf,
  scalarToBytesLE,
  varint,
} from "../engine/monero/scan.js";
import { addressFromKeys } from "../engine/monero/address.js";

const G = ed25519.Point.BASE;
const TXID = "a".repeat(64);
const BLOCK_HASH = "b".repeat(64);
const AMOUNT = 1_000_000_000n; // 0.001 XMR
const VIEW = 11n;
const SPEND = 13n;
const R = 17n;

let pass = 0;
const fails = [];
const ok = (m) => {
  pass += 1;
  console.log("  ok    " + m);
};
const bad = (m) => {
  fails.push(m);
  console.log("  FAIL  " + m);
};

function le8(value) {
  const out = new Uint8Array(8);
  let v = BigInt(value);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
function xorBytes(bytes, mask) {
  const out = bytes.slice();
  for (let i = 0; i < out.length && i < mask.length; i++) out[i] ^= mask[i];
  return out;
}
function factor(label, scalarLE) {
  const name = new TextEncoder().encode(label);
  const buf = new Uint8Array(name.length + scalarLE.length);
  buf.set(name, 0);
  buf.set(scalarLE, name.length);
  return keccak256(buf);
}

function fixture({ amount = AMOUNT, unlockTime = 0 } = {}) {
  const spendPub = G.multiply(SPEND).toHex();
  const txPublicKey = G.multiply(R).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalar = hashToScalar(derivation, varint(0));
  const scalarLE = scalarToBytesLE(scalar);
  const amountCipher = xorBytes(le8(amount), factor("amount", scalarLE));
  // TYPES 4-6 SEND NO mask FIELD. The receiver derives it as Hs("commitment_mask" || sharedSec); a fixture
  // that supplied a mask here would test an encoding no node produces.
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  const outPk = amountMaskCommitment(amount, mask);
  const key = derivedOutputKey(derivation, 0, spendPub);
  return {
    version: 2,
    unlock_time: unlockTime,
    extra: [1, ...hexToBytes(txPublicKey)],
    vout: [{ amount: 0, target: { tagged_key: { key, view_tag: viewTagOf(derivation, 0) } } }],
    rct_signatures: {
      type: 6,
      ecdhInfo: [{ amount: bytesToHex(amountCipher) }],
      outPk: [outPk],
    },
  };
}

function rpcFor(txByHost, { synchronized = true, confirmations = {} } = {}) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info") {
      return {
        ok: true,
        json: async () => ({
          result: { status: "OK", height: 100 + (confirmations[new URL(url).hostname] ?? 21), synchronized },
        }),
      };
    }
    if (body.method === "get_block") {
      const at = Number(body.params && body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: { status: "OK", block_header: { height: at, hash: BLOCK_HASH }, tx_hashes: at === 100 ? [TXID] : [] },
        }),
      };
    }
    const tx =
      Object.entries(txByHost).find(([base]) => base !== "default" && url.startsWith(base))?.[1] || txByHost.default;
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: [{ tx_hash: TXID, block_height: 100, confirmations: confirmations[new URL(url).hostname] ?? 21 }],
        txs_as_json: [JSON.stringify(tx)],
      }),
    };
  };
}

const spendPub = G.multiply(SPEND).toHex();
const viewPub = G.multiply(VIEW).toHex();
const address = addressFromKeys({ network: "stagenet", kind: "primary", spendPub, viewPub }, { keccak256 });

async function run({
  nodes,
  txByHost,
  expectedAtomic = AMOUNT,
  minConfirmations = 10,
  txid = TXID,
  confirmations = {},
}) {
  const verdict = await verifyArrival({
    nodes,
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic,
    minConfirmations,
    fromHeight: 100,
    txid,
    fetch: rpcFor(txByHost, { confirmations }),
  });
  return verdict;
}

console.log("=== 1b) A RESTRICTED NODE ACCEPTS THE WALK IN BATCHES OF AT MOST 100 ===");
{
  const tx = fixture();
  const many = Array.from({ length: 102 }, (_, i) => (i === 101 ? TXID : String(i + 1).padStart(64, "0")));
  const requests = [];
  const restrictedFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info") {
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    }
    if (body.method === "get_block") {
      const at = Number(body.params && body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: { status: "OK", block_header: { height: at, hash: BLOCK_HASH }, tx_hashes: at === 100 ? many : [] },
        }),
      };
    }
    const hashes = (body.txs_hashes || []).map((hash) => String(hash).toLowerCase());
    requests.push(hashes.length);
    // THE PUBLIC NODE'S RESTRICTED LIMIT. A request over 100 gets the documented status, not partial bodies.
    if (hashes.length > 100) {
      return { ok: true, json: async () => ({ status: "Too many transactions requested in restricted mode" }) };
    }
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: hashes.map((hash) => ({ tx_hash: hash, block_height: 100, confirmations: 21 })),
        txs_as_json: hashes.map((hash) =>
          JSON.stringify(hash === TXID ? tx : { extra: [], vout: [{ target: { key: "00".repeat(32) } }] }),
        ),
      }),
    };
  };
  let verdict = null;
  let error = null;
  try {
    verdict = await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address,
      viewSecret: VIEW,
      spendPub,
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: restrictedFetch,
    });
  } catch (e) {
    error = e;
  }
  if (!error && verdict && verdict.state === "arrived" && verdict.txid === TXID) {
    ok("a 102-transaction block is read through batched requests");
  } else {
    bad(
      "restricted 102-transaction block: " + JSON.stringify({ error: error && (error.code || error.message), verdict }),
    );
  }
  if (requests.length > 0 && requests.every((count) => count <= 100)) {
    ok("every /get_transactions request names at most 100 hashes");
  } else bad("request sizes: " + JSON.stringify(requests));

  // THE FAILURE NAMES THE BATCH, NOT JUST ITS SIZE. The second request is the two-hash tail; if it comes back
  // partial, the caller must see batchStart 100 / batchEnd 102 / total 102 in the recorded failure.
  const partialFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block") {
      const at = Number(body.params && body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: { status: "OK", block_header: { height: at, hash: BLOCK_HASH }, tx_hashes: at === 100 ? many : [] },
        }),
      };
    }
    const hashes = (body.txs_hashes || []).map((hash) => String(hash).toLowerCase());
    if (hashes.length > 100)
      return { ok: true, json: async () => ({ status: "Too many transactions requested in restricted mode" }) };
    const kept = hashes.length === 2 ? hashes.slice(0, 1) : hashes;
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: kept.map((hash) => ({ tx_hash: hash, block_height: 100, confirmations: 21 })),
        txs_as_json: kept.map((hash) =>
          JSON.stringify(hash === TXID ? tx : { extra: [], vout: [{ target: { key: "00".repeat(32) } }] }),
        ),
      }),
    };
  };
  let partialError = null;
  try {
    await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address,
      viewSecret: VIEW,
      spendPub,
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: partialFetch,
    });
  } catch (e) {
    partialError = e;
  }
  const partialFailure =
    partialError && partialError.params && Array.isArray(partialError.params.nodes)
      ? partialError.params.nodes.find((node) => node.why === "partial-transactions")
      : null;
  if (
    partialFailure &&
    partialFailure.batchStart === 100 &&
    partialFailure.batchEnd === 102 &&
    partialFailure.total === 102
  ) {
    ok("a partial tail batch reports its exact offset");
  } else {
    bad(
      "partial batch offset: " +
        JSON.stringify({
          code: partialError && partialError.code,
          failure: partialFailure,
          nodes: partialError && partialError.params && partialError.params.nodes,
        }),
    );
  }
}

console.log("=== 1c) A POOL TRANSFER IS REPORTED WITH A TXID, BUT IS NOT AN ARRIVAL ===");
{
  const tx = fixture();
  const other = "c".repeat(64);
  let poolHashesSeen = null;
  let poolTxRequestHashes = null;
  const poolFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block")
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: { height: Number(body.params.height), hash: BLOCK_HASH },
            tx_hashes: [],
          },
        }),
      };
    if (url.endsWith("/get_transaction_pool_hashes")) {
      poolHashesSeen = ["not-a-txid", TXID, other];
      return { ok: true, json: async () => ({ status: "OK", tx_hashes: poolHashesSeen }) };
    }
    const hashes = (body.txs_hashes || []).map((hash) => String(hash).toLowerCase());
    poolTxRequestHashes = hashes;
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: hashes.map((hash) => ({ tx_hash: hash, block_height: null, confirmations: 0 })),
        txs_as_json: hashes.map((hash) =>
          JSON.stringify(hash === TXID ? tx : { extra: [], vout: [{ target: { key: "00".repeat(32) } }] }),
        ),
      }),
    };
  };
  let verdict = null;
  let error = null;
  try {
    verdict = await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address,
      viewSecret: VIEW,
      spendPub,
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: poolFetch,
    });
  } catch (e) {
    error = e;
  }
  if (
    !error &&
    verdict &&
    verdict.state === "pool" &&
    verdict.txid === TXID &&
    verdict.seen === false &&
    verdict.confirmations === 0 &&
    verdict.height === null &&
    verdict.amountAtomic === AMOUNT.toString()
  ) {
    ok("a pool match is reported as pool with its txid and zero confirmations");
  } else {
    bad("pool verdict: " + JSON.stringify({ error: error && (error.code || error.message), verdict }));
  }
  if (Array.isArray(poolHashesSeen) && poolHashesSeen.includes(TXID) && poolHashesSeen.includes(other)) {
    ok("the whole pool is requested, not the watched txid");
  } else bad("pool request: " + JSON.stringify(poolHashesSeen));
  if (Array.isArray(poolTxRequestHashes) && poolTxRequestHashes.includes(TXID) && poolTxRequestHashes.includes(other)) {
    ok("the transaction request carries the unrelated pool hash too");
  } else bad("pool transaction request: " + JSON.stringify(poolTxRequestHashes));
}

console.log("=== 1d) A FAILED POOL READ DOES NOT COUNT AS AN ABSENT WITNESS ===");
{
  const quorumFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block")
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: { height: Number(body.params.height), hash: BLOCK_HASH },
            tx_hashes: [],
          },
        }),
      };
    if (url.endsWith("/get_transaction_pool_hashes")) {
      if (new URL(url).hostname === "a.example") return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ status: "OK", tx_hashes: [] }) };
    }
    throw new Error("unexpected request " + url);
  };
  let verdict = null;
  let error = null;
  try {
    verdict = await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address,
      viewSecret: VIEW,
      spendPub,
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: quorumFetch,
    });
  } catch (e) {
    error = e;
  }
  if (
    !error &&
    verdict &&
    verdict.state === "pending" &&
    verdict.absent === false &&
    Array.isArray(verdict.failed) &&
    verdict.failed.some((entry) => entry.why === "pool-read")
  ) {
    ok("a failed pool read keeps the verdict pending, not absent");
  } else {
    bad("pool-read quorum: " + JSON.stringify({ error: error && (error.code || error.message), verdict }));
  }
}

console.log("=== 1) TWO HONEST NODES AGREE ===");
{
  const tx = fixture();
  if (tx.rct_signatures.ecdhInfo[0].mask === undefined)
    ok("the fixture has the compact type-6 shape: no ecdhInfo.mask");
  else bad("the fixture supplied a mask that a type-6 transaction does not carry");
  const verdict = await run({
    nodes: [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
    ],
    txByHost: { default: tx },
  });
  if (verdict.seen === true && verdict.state === "arrived") ok("the honest pair returns arrived");
  else bad("honest pair: " + JSON.stringify(verdict, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
  if (verdict.amountAtomic === AMOUNT.toString()) ok("the amount comes from the agreed observation");
  else bad("arrived amount: " + verdict.amountAtomic);
  if (verdict.confirmations === 21) ok("confirmations are reported");
  else bad("confirmations: " + verdict.confirmations);
  if (verdict.checked && verdict.checked.length === 2 && verdict.checked.every((r) => Number(r.height) > 0))
    ok("an answered witness carries its height");
  else bad("checked heights: " + (verdict.checked || []).map((r) => r.height).join(","));
}

// Synthetic nodes agree on the transaction and differ only in their chain tips.
for (const [a, b, expected, state] of [
  [9, 12, 9, "pending"],
  [12, 9, 9, "pending"],
  [10, 12, 10, "arrived"],
  [12, 10, 10, "arrived"],
  [11, 12, 11, "arrived"],
]) {
  const verdict = await run({
    nodes: [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
    ],
    txByHost: { default: fixture() },
    confirmations: { "a.example": a, "b.example": b },
  });
  if (
    verdict.confirmations === expected &&
    verdict.state === state &&
    verdict.amountAtomic === AMOUNT.toString() &&
    verdict.checked?.length === 2
  )
    ok(`confirmation boundary ${a}/${b} uses ${expected}`);
  else
    bad(
      `confirmation boundary ${a}/${b}: ` +
        JSON.stringify(verdict, (_, value) => (typeof value === "bigint" ? String(value) : value)),
    );
}

console.log("=== 1a0) A DUST TRANSFER BEFORE THE FULL PAYOUT IS NOT THE ARRIVAL ===");
{
  const DUST_ID = "d".repeat(64);
  const dust = fixture({ amount: 1n });
  const full = fixture();
  const rpc = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block") {
      const at = Number(body.params && body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: { height: at, hash: BLOCK_HASH },
            tx_hashes: at === 100 ? [DUST_ID, TXID] : [],
          },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: [
          { tx_hash: DUST_ID, block_height: 100, confirmations: 21 },
          { tx_hash: TXID, block_height: 100, confirmations: 21 },
        ],
        txs_as_json: [JSON.stringify(dust), JSON.stringify(full)],
      }),
    };
  };
  const verdict = await verifyArrival({
    nodes: [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: DUST_ID,
    fetch: rpc,
  });
  if (
    verdict.seen === true &&
    verdict.state === "arrived" &&
    verdict.txid === TXID &&
    verdict.amountAtomic === AMOUNT.toString()
  ) {
    ok("the full payout wins over an earlier dust transfer named by the hint");
  } else bad("dust before payout: " + JSON.stringify(verdict, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

console.log("=== 1a0b) A DUST TRANSFER IN ANOTHER BLOCK DOES NOT HIDE THE FULL PAYOUT ===");
{
  const DUST_ID = "d".repeat(64);
  const dust = fixture({ amount: 1n });
  const full = fixture();
  const rpc = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block") {
      const height = Number(body.params.height);
      const hashes = height === 100 ? [DUST_ID] : height === 105 ? [TXID] : [];
      return {
        ok: true,
        json: async () => ({
          result: { status: "OK", block_header: { height, hash: String(height).padStart(64, "0") }, tx_hashes: hashes },
        }),
      };
    }
    const hash = String(body.txs_hashes[0]);
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: [{ tx_hash: hash, block_height: hash === DUST_ID ? 100 : 105, confirmations: hash === DUST_ID ? 21 : 16 }],
        txs_as_json: [JSON.stringify(hash === DUST_ID ? dust : full)],
      }),
    };
  };
  const verdict = await verifyArrival({
    nodes: [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: null,
    fetch: rpc,
  });
  if (verdict.seen === true && verdict.state === "arrived" && verdict.txid === TXID && verdict.height === 105) {
    ok("the full payout in a later block wins over earlier dust");
  } else bad("cross-block dust: " + JSON.stringify(verdict, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

console.log("=== 1a0c) AN UNLOCKED FULL PAYOUT WINS OVER A LOCKED FULL PAYOUT ===");
{
  const LOCKED_ID = "e".repeat(64);
  const locked = fixture({ unlockTime: 999 });
  const full = fixture();
  const rpc = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block") {
      const at = Number(body.params && body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: { height: at, hash: BLOCK_HASH },
            tx_hashes: at === 100 ? [LOCKED_ID, TXID] : [],
          },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: [
          { tx_hash: LOCKED_ID, block_height: 100, confirmations: 21 },
          { tx_hash: TXID, block_height: 100, confirmations: 21 },
        ],
        txs_as_json: [JSON.stringify(locked), JSON.stringify(full)],
      }),
    };
  };
  const verdict = await verifyArrival({
    nodes: [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: null,
    fetch: rpc,
  });
  if (verdict.seen === true && verdict.state === "arrived" && verdict.txid === TXID) {
    ok("the unlocked full payout wins over a locked full payout");
  } else bad("locked vs unlocked: " + JSON.stringify(verdict, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

console.log("=== 1a) A FAILED NODE IS NAMED, AND ONE COMPLETE WALK IS STILL PENDING ===");
{
  const emptyBlock = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block")
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: { height: Number(body.params.height), hash: "c".repeat(64) },
            tx_hashes: [],
          },
        }),
      };
    return { ok: true, json: async () => ({ status: "OK", txs: [], txs_as_json: [] }) };
  };
  const fetchOneDown = async (url, init) => {
    if (url.startsWith("https://down.example")) throw new TypeError("fetch failed");
    return emptyBlock(url, init);
  };
  const verdict = await verifyArrival({
    nodes: [
      { url: "https://down.example", operator: "A" },
      { url: "https://empty.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: TXID,
    fetch: fetchOneDown,
  });
  if (verdict.state === "pending") ok("one complete walk with nothing found is pending, not xmr-no-nodes");
  else bad("one complete walk returned " + JSON.stringify(verdict));
  if (verdict.failed && verdict.failed.length === 1 && verdict.failed[0].code === "network")
    ok("the failed node is named with its code");
  else bad("failed list: " + JSON.stringify(verdict.failed));
  const fetchBothDown = async () => {
    throw new TypeError("fetch failed");
  };
  let allDown = null;
  try {
    await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address,
      viewSecret: VIEW,
      spendPub,
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: fetchBothDown,
    });
  } catch (error) {
    allDown = error;
  }
  if (
    allDown &&
    allDown.code === "xmr-no-nodes" &&
    Array.isArray(allDown.params.nodes) &&
    allDown.params.nodes.length === 2
  )
    ok("an unreachable list names every node");
  else bad("all down: " + JSON.stringify(allDown && (allDown.params || allDown.message)));
  const fetchHttp = async (url, init) => {
    if (url.startsWith("https://http.example")) return { ok: false, status: 503 };
    return emptyBlock(url, init);
  };
  const httpVerdict = await verifyArrival({
    nodes: [
      { url: "https://http.example", operator: "A" },
      { url: "https://empty.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: TXID,
    fetch: fetchHttp,
  });
  if (httpVerdict.failed && httpVerdict.failed[0].code === "http" && httpVerdict.failed[0].status === 503)
    ok("an HTTP failure carries its status");
  else bad("http failure: " + JSON.stringify(httpVerdict.failed));
  const fetchBadJson = async (url, init) => {
    if (url.startsWith("https://bad.example"))
      return {
        ok: true,
        json: async () => {
          throw new Error("bad json");
        },
      };
    return emptyBlock(url, init);
  };
  const badVerdict = await verifyArrival({
    nodes: [
      { url: "https://bad.example", operator: "A" },
      { url: "https://empty.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: TXID,
    fetch: fetchBadJson,
  });
  if (badVerdict.failed && badVerdict.failed[0].code === "bad-answer" && badVerdict.failed[0].why === "bad-json")
    ok("a bad answer is bad-answer");
  else bad("bad answer: " + JSON.stringify(badVerdict.failed));
}

console.log("=== 1a2) A BROWSER TIMEOUT IS NAMED A TIMEOUT ===");
{
  const emptyBlock = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized: true } }) };
    if (body.method === "get_block")
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: { height: Number(body.params.height), hash: "c".repeat(64) },
            tx_hashes: [],
          },
        }),
      };
    return { ok: true, json: async () => ({ status: "OK", txs: [], txs_as_json: [] }) };
  };
  const timeoutFetch = async (url, init) => {
    if (url.startsWith("https://timeout.example")) {
      const error = new Error("signal timed out");
      error.name = "TimeoutError";
      throw error;
    }
    if (url.startsWith("https://body.example")) {
      return {
        ok: true,
        json: async () => {
          const error = new Error("signal timed out");
          error.name = "TimeoutError";
          throw error;
        },
      };
    }
    return emptyBlock(url, init);
  };
  const verdict = await verifyArrival({
    nodes: [
      { url: "https://timeout.example", operator: "A" },
      { url: "https://empty.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: TXID,
    fetch: timeoutFetch,
  });
  if (verdict.failed && verdict.failed[0].code === "timeout") ok("a browser TimeoutError is timeout, not network");
  else bad("browser timeout: " + JSON.stringify(verdict.failed));
  const body = await verifyArrival({
    nodes: [
      { url: "https://body.example", operator: "A" },
      { url: "https://empty.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: TXID,
    fetch: timeoutFetch,
  });
  if (body.failed && body.failed[0].code === "timeout") ok("a body cut by the timeout is timeout, not bad-answer");
  else bad("body timeout: " + JSON.stringify(body.failed));
}

console.log("=== 1b) A HEIGHT LOCK IS JUDGED AT THE WITNESS'S TIP ===");
{
  // Mined at 100 with unlock_time 101; both witnesses are at 121 (top 120). The lock has matured, so this is an
  // arrival - the inclusion height alone used to keep it xmr-locked forever.
  const matured = fixture({ unlockTime: 101 });
  const verdict = await run({
    nodes: [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
    ],
    txByHost: { default: matured },
  });
  if (verdict.seen === true && verdict.state === "arrived") ok("a matured height lock is an arrival");
  else bad("a matured height lock returned " + JSON.stringify(verdict));
  let stillLocked = null;
  try {
    await run({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      txByHost: { default: fixture({ unlockTime: 130 }) },
    });
  } catch (error) {
    stillLocked = error;
  }
  if (stillLocked && stillLocked.code === "xmr-locked") ok("a future height lock is still xmr-locked");
  else bad("a future height lock returned " + (stillLocked ? stillLocked.code : "a verdict"));
  if (stillLocked && Array.isArray(stillLocked.params && stillLocked.params.failed))
    ok("the lock carries the failed nodes");
  else
    bad(
      "the lock does not carry failed: " + JSON.stringify(stillLocked && (stillLocked.params || stillLocked.message)),
    );
  let underpaid = null;
  try {
    await run({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      txByHost: { default: fixture() },
      expectedAtomic: AMOUNT + 1n,
    });
  } catch (error) {
    underpaid = error;
  }
  if (underpaid && underpaid.code === "xmr-underpaid" && Array.isArray(underpaid.params && underpaid.params.failed))
    ok("the shortfall carries the failed nodes");
  else bad("underpaid: " + JSON.stringify(underpaid && (underpaid.params || underpaid.message)));
}

console.log("=== 2) ONE ALTERED AMOUNT DEFEATS THE OLD MAXIMUM ===");
{
  const honest = fixture();
  const lying = structuredClone(honest);
  const c = hexToBytes(lying.rct_signatures.ecdhInfo[0].amount);
  c[7] ^= 0x80;
  lying.rct_signatures.ecdhInfo[0].amount = bytesToHex(c);
  let error = null;
  try {
    await run({
      nodes: [
        { url: "https://honest.example", operator: "A" },
        { url: "https://lying.example", operator: "B" },
      ],
      txByHost: { "https://honest.example": honest, "https://lying.example": lying, default: honest },
    });
  } catch (e) {
    error = e;
  }
  if (error && error.code === "xmr-nodes-disagree") ok("an altered amount is a named disagreement");
  else bad("altered amount returned " + (error ? error.code : "a verdict"));
  if (error && /amount-unverified/.test(JSON.stringify(error.params || error)))
    ok("the refusal names the unverified amount");
  else bad("the refusal does not name amount-unverified: " + JSON.stringify(error && (error.params || error.message)));
}

console.log("=== 2b) TWO NODES THAT AGREE ON A FORGED AMOUNT ARE STILL REFUSED ===");
{
  const forged = fixture();
  const c = hexToBytes(forged.rct_signatures.ecdhInfo[0].amount);
  c[7] ^= 0x80;
  forged.rct_signatures.ecdhInfo[0].amount = bytesToHex(c);
  let error = null;
  try {
    await run({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      txByHost: { default: forged },
    });
  } catch (e) {
    error = e;
  }
  if (error && error.code === "xmr-nodes-disagree") ok("agreement on a forged amount is not an arrival");
  else bad("two forged nodes returned " + (error ? error.code : "a verdict"));
  if (error && /amount-unverified/.test(JSON.stringify(error.params || error)))
    ok("the commitment check names the forged amount");
  else bad("the refusal does not name amount-unverified: " + JSON.stringify(error && (error.params || error.message)));
}

console.log("=== 3) ONE NODE WHOSE OUTPUT KEY DIFFERS IS ALSO A DISAGREEMENT ===");
{
  const one = fixture();
  const two = structuredClone(one);
  two.vout[0].target.tagged_key.key = G.multiply(99n).toHex();
  // The second output no longer matches the watched address, so that node reports no-output.
  let error = null;
  try {
    await run({
      nodes: [
        { url: "https://one.example", operator: "A" },
        { url: "https://two.example", operator: "B" },
      ],
      txByHost: { "https://one.example": one, "https://two.example": two, default: one },
    });
  } catch (e) {
    error = e;
  }
  if (error && error.code === "xmr-nodes-disagree") ok("a different output key is a disagreement");
  else bad("different output key returned " + (error ? error.code : "a verdict"));
}

console.log("=== 3b) UNSYNCHRONIZED WITNESSES ARE UNKNOWN, NOT ABSENT ===");
{
  const verdict = await verifyArrival({
    nodes: [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
    ],
    address,
    viewSecret: VIEW,
    spendPub,
    expectedAtomic: AMOUNT,
    minConfirmations: 10,
    fromHeight: 100,
    txid: TXID,
    fetch: rpcFor({ default: fixture() }, { synchronized: false }),
  });
  if (verdict.state === "pending" && verdict.absent === false)
    ok("two unsynchronized witnesses give pending, not absent");
  else bad("unsynchronized witnesses -> " + JSON.stringify(verdict));
  if (verdict.failed && verdict.failed.length === 2 && verdict.failed.every((f) => f.code === "stale")) {
    ok("both stale witnesses are named");
  } else bad("stale failures: " + JSON.stringify(verdict.failed));
}

console.log("=== 3c) A KEY THAT DOES NOT BELONG TO THE ADDRESS IS REFUSED ===");
{
  let error = null;
  try {
    await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address,
      viewSecret: VIEW + 1n,
      spendPub,
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: rpcFor({ default: fixture() }),
    });
  } catch (e) {
    error = e;
  }
  if (error && error.code === "xmr-address-mismatch" && error.params && error.params.field === "viewSecret") {
    ok("the other byte-order/key reading is refused before the network walk");
  } else bad("wrong view key -> " + JSON.stringify(error && (error.code || error.message)));
  let spendError = null;
  try {
    await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address,
      viewSecret: VIEW,
      spendPub: G.multiply(SPEND + 1n).toHex(),
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: rpcFor({ default: fixture() }),
    });
  } catch (e) {
    spendError = e;
  }
  if (
    spendError &&
    spendError.code === "xmr-address-mismatch" &&
    spendError.params &&
    spendError.params.field === "spendPub"
  ) {
    ok("a spend key from another address is refused");
  } else bad("wrong spend key -> " + JSON.stringify(spendError && (spendError.code || spendError.message)));
  const subaddress = addressFromKeys({ network: "stagenet", kind: "subaddress", spendPub, viewPub }, { keccak256 });
  let subError = null;
  try {
    await verifyArrival({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      address: subaddress,
      viewSecret: VIEW,
      spendPub,
      expectedAtomic: AMOUNT,
      minConfirmations: 10,
      fromHeight: 100,
      txid: TXID,
      fetch: rpcFor({ default: fixture() }),
    });
  } catch (e) {
    subError = e;
  }
  if (subError && subError.code === "bad-input" && subError.params && subError.params.why === "not-a-primary-address") {
    ok("a subaddress is refused by name instead of a spend-pub mismatch");
  } else bad("subaddress -> " + JSON.stringify(subError && (subError.code || subError.message)));
}

console.log("=== 4) A SHORTFALL IS STILL NAMED, NOT ACCEPTED ===");
{
  const tx = fixture({ amount: AMOUNT });
  let error = null;
  try {
    await run({
      nodes: [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
      ],
      txByHost: { default: tx },
      expectedAtomic: AMOUNT + 1n,
    });
  } catch (e) {
    error = e;
  }
  if (error && error.code === "xmr-underpaid") ok("the shortfall has its own code");
  else bad("shortfall returned " + (error ? error.code : "a verdict"));
}

console.log("");
console.log(
  fails.length
    ? "FAILED: " + fails.length + " (passed " + pass + ")"
    : "arrival consensus: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
