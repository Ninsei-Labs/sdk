#!/usr/bin/env node
// A READ OF AN ADDRESS MUST ASK EVERY NODE THE SAME QUESTIONS WHETHER OR NOT THE PAYMENT IS THERE.
//
// A foreign Monero node sees which requests come from one IP address. The arrival read used to skip a second
// `get_info` on a witness that had found a transfer, and the primary re-read a payment block by height when the tip
// moved. Those differences told the node where and when the payment was. This check runs the same scripted chain
// twice, once with a payment to the watched address and once with a stranger's transaction in its place, and
// requires the shape of the request list to be equal for every node at every stage. The live check uses real
// public nodes; this one uses a fake daemon so every stage and every failing mutation is deterministic.
//
// Run: node tools/check-arrival-uniform-reads.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { readWithdrawalCheck, verifyArrival } from "../src/xmr-arrival.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { addressFromKeys } from "../engine/monero/address.js";
import {
  amountMaskCommitment,
  bytesToHex,
  derivedOutputKey,
  hashToScalar,
  hexToBytes,
  keyDerivation,
  scalarToBytesLE,
  varint,
  viewTagOf,
} from "../engine/monero/scan.js";

const G = ed25519.Point.BASE;
const VIEW = 11n;
const SPEND = 13n;
const SPEND_PUB = G.multiply(SPEND).toHex();
const VIEW_PUB = G.multiply(VIEW).toHex();
const ADDRESS = addressFromKeys(
  { network: "mainnet", kind: "primary", spendPub: SPEND_PUB, viewPub: VIEW_PUB },
  { keccak256 },
);
const AMOUNT = 1_000_000_000_000n;
const PAY_TXID = "a".repeat(64);
const STRANGER_TXID = "b".repeat(64);
const SPEND_IMAGE = "ab".repeat(32);
const PAYMENT_TX = paymentFixture(AMOUNT);
const STRANGER_TX = {
  version: 2,
  unlock_time: 0,
  extra: [],
  vout: [{ target: { key: "00".repeat(32) } }],
  rct_signatures: { type: 0 },
};
const NODES = [
  { url: "https://a.example", operator: "A" },
  { url: "https://b.example", operator: "B" },
  { url: "https://c.example", operator: "C" },
];

const fails = [];
const realModule = { verifyArrival };
const check = (condition, message) => {
  if (condition) console.log("  ok    " + message);
  else {
    fails.push(message);
    console.log("  FAIL  " + message);
  }
};

function le8(value) {
  const out = new Uint8Array(8);
  let v = BigInt(value);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
function xorBytes(bytes, mask) {
  const out = bytes.slice();
  for (let i = 0; i < out.length && i < mask.length; i += 1) out[i] ^= mask[i];
  return out;
}
function factor(label, scalarLE) {
  const name = new TextEncoder().encode(label);
  const buf = new Uint8Array(name.length + scalarLE.length);
  buf.set(name, 0);
  buf.set(scalarLE, name.length);
  return keccak256(buf);
}
function paymentFixture(amount, index = 0, r = 17n) {
  const txPublicKey = G.multiply(r).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalarLE = scalarToBytesLE(hashToScalar(derivation, varint(0)));
  const amountCipher = xorBytes(le8(amount), factor("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  return {
    version: 2,
    unlock_time: 0,
    extra: [1, ...hexToBytes(txPublicKey)],
    vout: [
      {
        amount: 0,
        target: {
          tagged_key: { key: derivedOutputKey(derivation, index, SPEND_PUB), view_tag: viewTagOf(derivation, index) },
        },
      },
    ],
    rct_signatures: {
      type: 6,
      ecdhInfo: [{ amount: bytesToHex(Uint8Array.from(amountCipher)) }],
      outPk: [amountMaskCommitment(amount, mask)],
    },
  };
}
const hashAt = (height) => (height < 0 ? "00" : height.toString(16).padStart(2, "0")).repeat(32);

function memoryCheckpoint(seed = null) {
  let saved = seed;
  return {
    read: () => (saved === null ? null : structuredClone(saved)),
    save: (value) => {
      saved = structuredClone(value);
    },
    discard: () => {
      saved = null;
    },
    get value() {
      return saved;
    },
  };
}

function normalizedRequest(path, body) {
  if (path === "/json_rpc") {
    if (body.method === "get_info") return "info";
    if (body.method === "get_block") return "block:" + String(body.params.height);
    if (body.method === "get_block_header_by_height") return "header:" + String(body.params.height);
    return "rpc:" + String(body.method);
  }
  if (path === "/get_transaction_pool_hashes") return "pool-hashes";
  if (path === "/get_transactions") return "txs:" + String(Array.isArray(body.txs_hashes) ? body.txs_hashes.length : 0);
  if (path === "/is_key_image_spent")
    return "spent:" + String(Array.isArray(body.key_images) ? body.key_images.length : 0);
  if (path === "/get_blocks_by_height.bin") return "batch";
  return path;
}

function scenarioFetch({
  kind,
  tip,
  block,
  pool,
  newBlock = false,
  poolMovesToBlock = false,
  minedBlock = false,
  spend = false,
}) {
  const txid = kind === "payment" ? PAY_TXID : STRANGER_TXID;
  const baseTxBody = kind === "payment" ? PAYMENT_TX : STRANGER_TX;
  const txBody =
    spend && kind === "payment"
      ? { ...structuredClone(baseTxBody), vin: [{ key: { k_image: SPEND_IMAGE } }] }
      : baseTxBody;
  const blocks = {};
  if (block) blocks[105] = [txid];
  if (poolMovesToBlock || minedBlock) blocks[106] = [txid];
  const poolHashes = pool ? [txid] : [];
  let poolGone = minedBlock;
  const calls = { a: [], b: [], c: [] };
  const infoCalls = { a: 0, b: 0, c: 0 };
  const hostOf = (url) => new URL(url).hostname.split(".")[0];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const path = new URL(url).pathname;
    const host = hostOf(url);
    calls[host].push(normalizedRequest(path, body));
    if (path === "/json_rpc") {
      if (body.method === "get_info") {
        infoCalls[host] += 1;
        const moved = (newBlock || poolMovesToBlock) && host === "a" && infoCalls[host] >= 3;
        if (moved && poolMovesToBlock) poolGone = true;
        const height = moved ? tip + 1 : tip;
        return {
          ok: true,
          json: async () => ({
            result: { status: "OK", height, synchronized: true, nettype: "mainnet" },
          }),
        };
      }
      if (body.method === "get_block") {
        const height = Number(body.params.height);
        if (newBlock === "error" && height === 106) return { ok: false, status: 503 };
        const hashes = blocks[height] || [];
        const parent = newBlock === "reorg" && height === 106 ? hashAt(999) : hashAt(height - 1);
        return {
          ok: true,
          json: async () => ({
            result: {
              status: "OK",
              block_header: {
                height,
                hash: hashAt(height),
                prev_hash: parent,
                num_txes: hashes.length,
              },
              tx_hashes: hashes,
            },
          }),
        };
      }
      if (body.method === "get_block_header_by_height") {
        const height = Number(body.params.height);
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", block_header: { height, hash: hashAt(height) } } }),
        };
      }
    }
    if (path.endsWith("/get_transaction_pool_hashes")) {
      return { ok: true, json: async () => ({ status: "OK", tx_hashes: poolGone ? [] : poolHashes }) };
    }
    if (path.endsWith("/is_key_image_spent")) {
      const images = body.key_images || [];
      return { ok: true, json: async () => ({ status: "OK", spent_status: images.map(() => 0) }) };
    }
    if (path.endsWith("/get_transactions")) {
      const hashes = body.txs_hashes || [];
      return {
        ok: true,
        json: async () => ({
          status: "OK",
          txs: hashes.map((hash) => {
            if (!poolGone && poolHashes.includes(hash))
              return { tx_hash: hash, block_height: null, confirmations: 0, in_pool: true };
            const height = Object.keys(blocks).find((h) => blocks[h].includes(hash));
            return {
              tx_hash: hash,
              block_height: Number(height),
              confirmations: Math.max(0, tip - 1 - Number(height) + 1),
              in_pool: false,
            };
          }),
          txs_as_json: hashes.map((hash) => JSON.stringify(hash === txid ? txBody : STRANGER_TX)),
        }),
      };
    }
    return { ok: false, status: 404 };
  };
  return { fetchImpl, calls };
}

async function verifyProfile(modReal, scenario, kind, extra = {}) {
  const moduleUnderTest = modReal || realModule;
  const { fetchImpl, calls } = scenarioFetch({ ...scenario, kind });
  const checkpoint = extra.checkpoint || null;
  const request = {
    nodes: NODES,
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    expectedAtomic: AMOUNT.toString(),
    minConfirmations: scenario.minConfirmations ?? 1,
    fromHeight: 100,
    blockRead: "single",
    fetch: fetchImpl,
    ...(checkpoint ? { checkpoint } : {}),
    ...(scenario.amountRule ? { amountRule: scenario.amountRule } : {}),
    ...(scenario.keyImages ? { keyImages: scenario.keyImages, spentStatus: false } : {}),
  };
  const verdict = await moduleUnderTest.verifyArrival(request);
  return { verdict, calls };
}

async function runScenario(name, scenario, { mod = null, modReal = null } = {}) {
  const moduleUnderTest = mod || modReal || realModule;
  let strangerCheckpoint = null;
  let paymentCheckpoint = null;
  if (scenario.restart) {
    strangerCheckpoint = memoryCheckpoint();
    await runCheckpointProducing(moduleUnderTest, scenario, "stranger", strangerCheckpoint);
    paymentCheckpoint = memoryCheckpoint();
    await runCheckpointProducing(moduleUnderTest, scenario, "payment", paymentCheckpoint);
  }
  const stranger = await verifyProfile(moduleUnderTest, scenario, "stranger", {
    checkpoint: strangerCheckpoint,
  });
  const payment = await verifyProfile(moduleUnderTest, scenario, "payment", { checkpoint: paymentCheckpoint });
  const same = ["a", "b", "c"].every(
    (host) => JSON.stringify(stranger.calls[host]) === JSON.stringify(payment.calls[host]),
  );
  check(same, `${name}: every node receives the same request shape with a payment and with a stranger's transaction`);
  if (!same) {
    for (const host of ["a", "b", "c"]) {
      if (JSON.stringify(stranger.calls[host]) !== JSON.stringify(payment.calls[host])) {
        console.log("       node " + host + " stranger: " + JSON.stringify(stranger.calls[host]));
        console.log("       node " + host + " payment:  " + JSON.stringify(payment.calls[host]));
      }
    }
  }
  return { stranger, payment, same };
}

async function runCheckpointProducing(mod, scenario, kind, checkpoint) {
  const { fetchImpl } = scenarioFetch({ ...scenario, kind });
  return mod.verifyArrival({
    nodes: NODES,
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    expectedAtomic: AMOUNT.toString(),
    minConfirmations: scenario.minConfirmations ?? 1,
    fromHeight: 100,
    blockRead: "single",
    fetch: fetchImpl,
    checkpoint,
  });
}

const scenarios = [
  { name: "nothing yet", tip: 106, block: false, pool: false },
  { name: "in the pool", tip: 106, block: false, pool: true },
  { name: "first block", tip: 106, block: true, pool: false, minConfirmations: 1 },
  { name: "confirming", tip: 106, block: true, pool: false, minConfirmations: 5 },
  { name: "all confirmations in", tip: 110, block: true, pool: false, minConfirmations: 5 },
  {
    name: "a new block arrives while the primary is read",
    tip: 106,
    block: true,
    pool: false,
    newBlock: true,
    minConfirmations: 1,
  },
  {
    name: "a pool payment is mined when the tip moves",
    tip: 106,
    block: false,
    pool: true,
    newBlock: true,
    poolMovesToBlock: true,
    minConfirmations: 1,
  },
  {
    name: "first check after a restart from the checkpoint",
    tip: 106,
    block: true,
    pool: false,
    minConfirmations: 1,
    restart: true,
  },
];

console.log("=== 1) THE ARRIVAL READ ASKS EVERY NODE THE SAME SHAPE ===");
for (const scenario of scenarios) {
  const out = await runScenario(scenario.name, scenario);
  if (scenario.name === "first block") {
    check(
      out.payment.verdict.seen === true && out.payment.verdict.state !== "unknown",
      "the payment run still reaches an arrived verdict",
    );
    check(
      out.stranger.verdict.seen === false && out.stranger.verdict.absent === true,
      "the stranger run still reaches absence",
    );
  }
  if (scenario.name === "a new block arrives while the primary is read") {
    check(
      out.payment.verdict.seen === true && out.payment.verdict.state === "arrived",
      "a moved primary top keeps the covered payment arrived",
    );
    check(
      out.stranger.verdict.state === "unknown" && out.stranger.verdict.absent === false,
      "a moved tip with no payment stays unknown, never absent",
    );
  }
  if (scenario.name === "a pool payment is mined when the tip moves") {
    check(
      out.payment.verdict.seen === false && out.payment.verdict.state === "pool",
      "a pool payment mined while the tip moves keeps the pool state",
    );
    check(
      out.stranger.verdict.state === "unknown" && out.stranger.verdict.absent === false,
      "a moved tip with a stranger's transaction stays unknown, never absent",
    );
  }
}

console.log("=== 1b) A STRICT EMPTY READ KEEPS THE HEIGHT-MOVED REFUSAL ACROSS A REORG ===");
{
  const reorg = await verifyProfile(realModule, { tip: 106, block: false, pool: false, newBlock: "reorg" }, "stranger");
  check(
    reorg.verdict.state === "unknown" &&
      reorg.verdict.absent === false &&
      Array.isArray(reorg.verdict.failed) &&
      reorg.verdict.failed.some((failure) => failure.why === "height-moved"),
    "a reorg in the new block of an empty strict read stays height-moved",
  );
  const unreadable = await verifyProfile(
    realModule,
    { tip: 106, block: false, pool: false, newBlock: "error" },
    "stranger",
  );
  check(
    unreadable.verdict.state === "unknown" &&
      unreadable.verdict.absent === false &&
      Array.isArray(unreadable.verdict.failed) &&
      unreadable.verdict.failed.some((failure) => failure.why === "height-moved"),
    "an unreadable new block in an empty strict read keeps the height-moved refusal",
  );
}

console.log("=== 1c) A POOL-TO-MINED CHECKPOINT KEEPS THE MINED PAYMENT ===");
{
  const checkpoint = memoryCheckpoint();
  const first = await verifyProfile(
    realModule,
    { tip: 106, block: false, pool: true, newBlock: true, poolMovesToBlock: true },
    "payment",
    { checkpoint },
  );
  check(first.verdict.state === "pool", "the first pool-to-mined read keeps the pool state");
  check(
    Boolean(checkpoint.value) &&
      Array.isArray(checkpoint.value.transfers) &&
      checkpoint.value.transfers.some((transfer) => transfer.txid === PAY_TXID && transfer.pool !== true),
    "the pool-to-mined checkpoint keeps the mined payment copy",
  );
  const resumed = await verifyProfile(
    realModule,
    { tip: 107, block: false, pool: false, minedBlock: true },
    "payment",
    { checkpoint },
  );
  check(
    resumed.verdict.seen === true && resumed.verdict.state === "arrived",
    "a read resumed from the pool-to-mined checkpoint still reaches arrived",
  );
}

console.log("=== 1d) A POOL-TO-MINED SPEND CHECKPOINT KEEPS THE MINED SPEND ===");
{
  const spendKeyImages = [{ keyImage: SPEND_IMAGE, outputKey: PAYMENT_TX.vout[0].target.tagged_key.key }];
  const spendCheckpoint = memoryCheckpoint();
  const first = await verifyProfile(
    realModule,
    {
      tip: 106,
      block: false,
      pool: true,
      newBlock: true,
      poolMovesToBlock: true,
      spend: true,
      keyImages: spendKeyImages,
    },
    "payment",
    { checkpoint: spendCheckpoint },
  );
  check(first.verdict.state === "pool", "the first pool-to-mined spend read keeps the pool state");
  check(
    Boolean(spendCheckpoint.value) &&
      Array.isArray(spendCheckpoint.value.spends) &&
      spendCheckpoint.value.spends.some((spend) => spend.keyImage === SPEND_IMAGE && spend.pool !== true),
    "the pool-to-mined spend checkpoint keeps the mined spend copy",
  );
  const resumed = await verifyProfile(
    realModule,
    { tip: 107, block: false, pool: false, minedBlock: true, spend: true, keyImages: spendKeyImages },
    "payment",
    { checkpoint: spendCheckpoint },
  );
  check(
    resumed.verdict.seen === true && resumed.verdict.state === "arrived",
    "a read resumed from the pool-to-mined spend checkpoint still reaches arrived",
  );
}

console.log("=== 2) CLAIM, REFUND AND WITHDRAWAL READS KEEP THE SAME SHAPE ===");
// A claim gates on the sale rule: the signed amount through the 105% band. Run that shape on the scripted chain and
// require its per-node request lists to match, plus the verdict to stay on the sale rule.
{
  const out = await runScenario("claim read (sale-105)", {
    tip: 106,
    block: true,
    pool: false,
    minConfirmations: 1,
    amountRule: "sale-105",
  });
  check(
    out.payment.verdict.seen === true &&
      out.payment.verdict.state === "arrived" &&
      out.payment.verdict.amountRule === "sale-105",
    "claim read (sale-105): the sale-rule payment still reaches arrived",
  );
  check(
    out.stranger.verdict.seen === false && out.stranger.verdict.absent === true,
    "claim read (sale-105): the stranger still reaches absence",
  );
}

// The refund path's real entry verifies absence with the same arrival read. Drive it with the real verify function
// over the scripted chain so the request shape is checked through the flow, not only through a direct call.
{
  const NOW = 1_800_000_000;
  const expect = {
    edPointLocker: "0x" + "11".repeat(32),
    edPointClaimer: "0x" + "11".repeat(32),
    edViewPointLocker: "0x" + "11".repeat(32),
    commitHalfLocker: "0x" + "11".repeat(32),
    commitHalfClaimer: "0x" + "11".repeat(32),
  };
  const runRefund = async (kind) => {
    const { fetchImpl, calls } = scenarioFetch({ tip: 106, block: true, pool: false, kind });
    let refunds = 0;
    const swaps = createSwaps({});
    const result = await swaps.refundIfXmrMissing(
      {
        nodes: NODES,
        escrow: "0x" + "aa".repeat(20),
        halfLocker: "0x" + "11".repeat(32),
        address: ADDRESS,
        viewSecret: VIEW,
        spendPub: SPEND_PUB,
        expect,
        expectedAtomic: AMOUNT.toString(),
        fromHeight: 100,
        minConfirmations: 1,
        readyBySec: NOW + 250,
        nowSec: NOW,
        leadSec: 300,
      },
      {
        verify: (verifyRequest) => verifyArrival({ ...verifyRequest, blockRead: "single", fetch: fetchImpl }),
        refund: async () => {
          refunds += 1;
          return { hash: "0x" + "bb".repeat(32) };
        },
        now: () => NOW,
        orderRead: async () => ({
          status: { isFunded: true, isClaimed: false, isRefunded: false, balance: 1n },
          ready: false,
          readyBy: NOW + 250,
          t1: NOW + 5000,
          block: { timestamp: NOW },
        }),
      },
    );
    return { result, refunds, calls };
  };
  const stranger = await runRefund("stranger");
  const payment = await runRefund("payment");
  const shapesEqual = ["a", "b", "c"].every(
    (host) => JSON.stringify(stranger.calls[host]) === JSON.stringify(payment.calls[host]),
  );
  check(
    shapesEqual,
    "refund flow (missing-payment path): the real entry asks every node the same shape for a stranger and a payment",
  );
  check(
    stranger.result && stranger.result.refunded === true && stranger.refunds === 1,
    "the refund flow still refunds when the read proves no payment",
  );
  check(
    payment.result && payment.result.refunded === false && payment.refunds === 0,
    "the refund flow still refuses to refund when the payment is found",
  );
}

// The withdrawal check's block-walk fallback is an address read too. With no kept arrival record it must issue the
// same block requests for a paying chain and for a stranger's chain.
{
  const runWithdrawal = async (kind) => {
    const { fetchImpl, calls } = scenarioFetch({ kind, tip: 106, block: true, pool: false });
    const result = await readWithdrawalCheck({
      node: NODES[0],
      address: ADDRESS,
      viewSecret: VIEW,
      spendPub: SPEND_PUB,
      network: "mainnet",
      fromHeight: 100,
      keyImages: [{ keyImage: "ab".repeat(32), outputKey: PAYMENT_TX.vout[0].target.tagged_key.key }],
      blockRead: "single",
      fetch: fetchImpl,
    });
    return { result, calls: calls.a };
  };
  const stranger = await runWithdrawal("stranger");
  const payment = await runWithdrawal("payment");
  check(
    JSON.stringify(stranger.calls) === JSON.stringify(payment.calls),
    "withdrawal block-walk fallback: the selected node receives the same request shape with a payment and a stranger",
  );
  check(
    payment.result.complete === true && payment.result.transfers.length === 1,
    "withdrawal fallback still returns the payment",
  );
}

console.log("=== 3) THE GUARD HAS TEETH ===");
{
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const original = readFileSync(join(root, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
  const dir = mkdtempSync(join(tmpdir(), "sdk-arrival-uniform-mutations-"));
  try {
    const rewrite = (sourceText) =>
      sourceText.replace(/from\s+"(\.[^"]+)"/g, (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`);
    const mutant = original.replace(
      "if (!poolFailure) {\n        try {\n          const after = await getInfo(node, fetchImpl, timeoutMs, { signal, allowBusy: true });",
      "if (!poolFailure && nodeTransfers.length === 0) {\n        try {\n          const after = await getInfo(node, fetchImpl, timeoutMs, { signal, allowBusy: true });",
    );
    if (mutant === original) check(false, "the witness-tip mutation anchor was not found");
    else {
      const file = join(dir, "arrival-witness-tip.mjs");
      writeFileSync(file, rewrite(mutant), "utf8");
      const brokenModule = await import(pathToFileURL(file).href + "?v=uniform-reads");
      const broken = await verifyProfile(brokenModule, { tip: 106, block: false, pool: true }, "payment");
      const baseline = await verifyProfile(brokenModule, { tip: 106, block: false, pool: true }, "stranger");
      const brokenSame = ["a", "b", "c"].every(
        (host) => JSON.stringify(broken.calls[host]) === JSON.stringify(baseline.calls[host]),
      );
      check(!brokenSame, "removing the always-on witness tip read makes the request shapes differ");
    }
    const split = original.replace(
      "if (!through) chainStable = false;\n          else {\n            try {\n              const anchor = await getBlock(node, through.height, fetchImpl, timeoutMs, { signal });\n              if (normalizedHash(anchor.hash) !== normalizedHash(through.hash)) chainStable = false;\n            } catch {\n              chainStable = false;\n            }\n          }",
      "if (!through) chainStable = false;\n          else {\n            try {\n              const anchor = await getBlock(node, through.height, fetchImpl, timeoutMs, { signal });\n              if (normalizedHash(anchor.hash) !== normalizedHash(through.hash)) chainStable = false;\n              for (const transfer of covered) await getBlock(node, transfer.height, fetchImpl, timeoutMs, { signal });\n            } catch {\n              chainStable = false;\n            }\n          }",
    );
    if (split === original) check(false, "the anchor-only mutation anchor was not found");
    else {
      const file = join(dir, "arrival-covered-reread.mjs");
      writeFileSync(file, rewrite(split), "utf8");
      const brokenModule = await import(pathToFileURL(file).href + "?v=uniform-reads-covered");
      const broken = await verifyProfile(
        brokenModule,
        { tip: 106, block: true, pool: false, newBlock: true },
        "payment",
      );
      const baseline = await verifyProfile(
        brokenModule,
        { tip: 106, block: true, pool: false, newBlock: true },
        "stranger",
      );
      const brokenSame = ["a", "b", "c"].every(
        (host) => JSON.stringify(broken.calls[host]) === JSON.stringify(baseline.calls[host]),
      );
      check(!brokenSame, "reading a payment block by height makes the request shapes differ");
    }
    const keepPool = original.replace(
      "await extendTo(observedTip, { keepPool: strictEmptyMove });",
      "await extendTo(observedTip);",
    );
    if (keepPool === original) check(false, "the keepPool mutation anchor was not found");
    else {
      const file = join(dir, "arrival-keep-pool.mjs");
      writeFileSync(file, rewrite(keepPool), "utf8");
      const brokenModule = await import(pathToFileURL(file).href + "?v=uniform-reads-keep-pool");
      const broken = await verifyProfile(
        brokenModule,
        { tip: 106, block: false, pool: true, newBlock: true, poolMovesToBlock: true },
        "payment",
      );
      check(broken.verdict.state !== "pool", "removing keepPool drops the pool state");
    }
    const reorgCatch = original.replace(
      'if (!strictEmptyMove || String(error && error.message) !== "reorg") throw error;',
      "throw error;",
    );
    if (reorgCatch === original) check(false, "the reorg-catch mutation anchor was not found");
    else {
      const file = join(dir, "arrival-reorg-empty.mjs");
      writeFileSync(file, rewrite(reorgCatch), "utf8");
      const brokenModule = await import(pathToFileURL(file).href + "?v=uniform-reads-reorg");
      const broken = await verifyProfile(
        brokenModule,
        { tip: 106, block: false, pool: false, newBlock: "reorg" },
        "stranger",
      );
      const brokenHeightMoved =
        Array.isArray(broken.verdict.failed) && broken.verdict.failed.some((failure) => failure.why === "height-moved");
      check(!brokenHeightMoved, "letting the new-block reorg replay removes the height-moved refusal");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (fails.length) {
  console.log("FAILED: " + fails.length + " uniform-read checks");
  process.exit(1);
}
console.log("arrival uniform reads: all checks passed");
