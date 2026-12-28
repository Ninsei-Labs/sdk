#!/usr/bin/env node
// A RECOVERY READ MUST NOT DEPEND ON THE QUOTED AMOUNT.
//
// The seller can send less than the quote (an exchange fee), more, or several transfers. `verifyArrival` still
// applies the quote's amount to the ready gate; this separate read returns every transfer with its verified outputs
// so recovery can sweep what is actually there. A pool transfer is returned with `pool: true` and `confirmed: false`.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { ED25519_TORSION_SUBGROUP } from "@noble/curves/ed25519.js";
import {
  readRecovery,
  readWithdrawalCheck,
  verifyArrival,
  verifyArrivalLegacy,
  verifyRecovery,
} from "../src/xmr-arrival.mjs";
import { actionDecision } from "../src/action-decision.mjs";
import { createSweep } from "../src/sweep.mjs";
import { keyImageFromSpendKey } from "../engine/monero/keyImage.js";
import {
  amountMaskCommitment,
  bytesToHex,
  derivedOutputKey,
  ED_ORDER,
  hashToScalar,
  hexToBytes,
  keyDerivation,
  scalarToBytesLE,
  varint,
  viewTagOf,
} from "../engine/monero/scan.js";
import { addressFromKeys } from "../engine/monero/address.js";

const G = ed25519.Point.BASE;
const VIEW = 11n;
const SPEND = 13n;
const R = 17n;
const SPEND_PUB = G.multiply(SPEND).toHex();
const VIEW_PUB = G.multiply(VIEW).toHex();
const ADDRESS = addressFromKeys(
  { network: "stagenet", kind: "primary", spendPub: SPEND_PUB, viewPub: VIEW_PUB },
  { keccak256 },
);
const MAINNET_ADDRESS = addressFromKeys(
  { network: "mainnet", kind: "primary", spendPub: SPEND_PUB, viewPub: VIEW_PUB },
  { keccak256 },
);
const le32 = (value) => BigInt(value).toString(16).padStart(64, "0").match(/../g).reverse().join("");
// The check takes the arrival verdict that found the payment, not an arbitrary checkpoint. Keep the helper close to
// the fixtures so the tests exercise the same shape a client stores.
const arrivalRecordOf = (read, signed) => ({
  state: "arrived",
  seen: true,
  signedAtomic: signed.toString(),
  transfers: (read.transfers || []).map((transfer) => ({ ...transfer, agreed: true })),
  address: ADDRESS,
  network: "stagenet",
  fromHeight: read.fromHeight,
  toHeight: read.toHeight ?? null,
});

const fails = [];
const ok = (message) => {
  console.log("  ok    " + message);
};
const bad = (message) => {
  fails.push(message);
  console.log("  FAIL  " + message);
};
const okIf = (condition, message) => {
  if (condition) ok(message);
  else bad(message);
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
function fixture(amount, index = 0, r = R) {
  const txPublicKey = G.multiply(r).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalarLE = scalarToBytesLE(hashToScalar(derivation, varint(0)));
  const amountCipher = xorBytes(le8(amount), factor("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  const outPk = amountMaskCommitment(amount, mask);
  const key = derivedOutputKey(derivation, index, SPEND_PUB);
  return {
    version: 2,
    unlock_time: 0,
    extra: [1, ...hexToBytes(txPublicKey)],
    vout: [{ amount: 0, target: { tagged_key: { key, view_tag: viewTagOf(derivation, index) } } }],
    rct_signatures: { type: 6, ecdhInfo: [{ amount: bytesToHex(amountCipher) }], outPk: [outPk] },
  };
}
// The other shape in #627: several outputs paid to the watched address by ONE transaction. Each output has its own
// derivation scalar and amount cipher, so this cannot be assembled by repeating a one-output fixture.
function fixtureOutputs(amounts, r = R) {
  const txPublicKey = G.multiply(r).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const vout = [];
  const ecdhInfo = [];
  const outPk = [];
  amounts.forEach((amount, index) => {
    const scalarLE = scalarToBytesLE(hashToScalar(derivation, varint(index)));
    const amountCipher = xorBytes(le8(amount), factor("amount", scalarLE));
    const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
    vout.push({
      amount: 0,
      target: {
        tagged_key: {
          key: derivedOutputKey(derivation, index, SPEND_PUB),
          view_tag: viewTagOf(derivation, index),
        },
      },
    });
    ecdhInfo.push({ amount: bytesToHex(amountCipher) });
    outPk.push(amountMaskCommitment(amount, mask));
  });
  return {
    version: 2,
    unlock_time: 0,
    extra: [1, ...hexToBytes(txPublicKey)],
    vout,
    rct_signatures: { type: 6, ecdhInfo, outPk },
  };
}

const ATOMIC_SHORT = 150_000_000_000n; // 0.15 XMR
const ATOMIC_QUOTE = 300_000_000_000n; // 0.3 XMR
const ATOMIC_OVER = 450_000_000_000n; // 0.45 XMR
const ATOMIC_ACCEPT = 50_000_000_000n; // 0.05 XMR, the accepted arrival amount
const T1 = "a".repeat(64);
const T2 = "b".repeat(64);
const T3 = "c".repeat(64);
const T4 = "d".repeat(64);
const T5 = "e".repeat(64);
const T6 = "f".repeat(64);

function rpc({
  blockTxids = [],
  blocks = {},
  poolHashes = [],
  poolFails = false,
  txs = {},
  poolTxs = {},
  failAt = null,
  network = "stagenet",
  txConfirmations = 16,
  blockHeight = 105,
  infoHeight = 121,
  spent = {},
  miner = {},
} = {}) {
  const blockHashes = new Set([...blockTxids, ...Object.values(blocks).flat()]);
  const blockHeights = new Map(blockTxids.map((hash) => [hash, blockHeight]));
  for (const [height, hashes] of Object.entries(blocks))
    for (const hash of hashes) blockHeights.set(hash, Number(height));
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return {
        ok: true,
        json: async () => ({ result: { status: "OK", height: infoHeight, synchronized: true, nettype: network } }),
      };
    if (body.method === "get_block") {
      const height = Number(body.params.height);
      if (height === failAt) return { ok: false, status: 503 };
      const hashes = blocks[height] || (height === blockHeight ? blockTxids : []);
      const blockHash = (value) => {
        if (value < 0) return "00";
        const hex = Math.max(0, value).toString(16).padStart(2, "0");
        return hex.repeat(32).slice(0, 64);
      };
      const minerTx = miner[height] || null;
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: {
              height,
              hash: blockHash(height),
              prev_hash: blockHash(height - 1),
              num_txes: hashes.length,
            },
            tx_hashes: hashes,
            ...(minerTx
              ? { json: JSON.stringify({ tx_hashes: hashes, miner_tx: minerTx.tx, miner_tx_hash: minerTx.hash }) }
              : {}),
          },
        }),
      };
    }
    if (url.endsWith("/get_transaction_pool_hashes")) {
      if (poolFails) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ status: "OK", tx_hashes: poolHashes }) };
    }
    if (url.endsWith("/is_key_image_spent")) {
      const images = body.key_images || [];
      return { ok: true, json: async () => ({ status: "OK", spent_status: images.map((image) => spent[image] ?? 0) }) };
    }
    const hashes = body.txs_hashes || [];
    const inPool = !hashes.some((hash) => blockHashes.has(hash));
    const source = inPool ? (Object.keys(poolTxs).length ? poolTxs : txs) : txs;
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: hashes.map((hash) => ({
          tx_hash: hash,
          block_height: inPool ? null : (blockHeights.get(hash) ?? blockHeight),
          confirmations: inPool ? 0 : txConfirmations,
        })),
        txs_as_json: hashes.map((hash) =>
          JSON.stringify(source[hash] || { extra: [], vout: [{ target: { key: "00".repeat(32) } }] }),
        ),
      }),
    };
  };
}

const request = (
  fetch,
  nodes = [
    { url: "https://a.example", operator: "A" },
    { url: "https://b.example", operator: "B" },
  ],
  extra = {},
) => ({
  nodes,
  address: ADDRESS,
  viewSecret: VIEW,
  spendPub: SPEND_PUB,
  fromHeight: 100,
  minConfirmations: 1,
  blockRead: "single",
  fetch,
  ...extra,
});

export const arrivalRecoveryCheck = async () => {
  console.log("=== 0) THE START HEIGHT IS REQUIRED, NOT SILENTLY GENESIS ===");
  {
    let caught = null;
    try {
      await verifyRecovery({ ...request(rpc()), fromHeight: undefined });
    } catch (error) {
      caught = error;
    }
    if (caught && caught.code === "bad-input" && caught.params && caught.params.field === "fromHeight") {
      ok("a missing fromHeight is refused");
    } else bad("missing fromHeight: " + JSON.stringify(caught && { code: caught.code, params: caught.params }));
  }

  console.log("=== 1) SHORT, OVER AND QUOTE AMOUNTS ARE ALL RETURNED ===");
  {
    const txs = {
      [T1]: fixture(ATOMIC_SHORT, 0, R),
      [T2]: fixture(ATOMIC_QUOTE, 0, R + 1n),
      [T3]: fixture(ATOMIC_OVER, 0, R + 2n),
    };
    const verdict = await verifyRecovery(request(rpc({ blockTxids: [T1, T2, T3], txs })));
    const amounts = (verdict.transfers || []).map((transfer) => transfer.amountAtomic).sort();
    if (
      verdict.state === "ready" &&
      verdict.complete === true &&
      amounts.length === 3 &&
      amounts.includes(ATOMIC_SHORT.toString()) &&
      amounts.includes(ATOMIC_QUOTE.toString()) &&
      amounts.includes(ATOMIC_OVER.toString())
    ) {
      ok("all three transfers are returned with their verified amounts");
    } else {
      bad("recovery amounts: " + JSON.stringify(verdict));
    }
    if (verdict.transfers.every((transfer) => transfer.agreed && transfer.confirmed)) {
      ok("both operators agree and the block transfers are confirmed");
    } else bad("agreement/confirmation: " + JSON.stringify(verdict.transfers));
  }

  console.log("=== 1b) A SPLIT PAYMENT IS TWO TRANSFERS, NOT ONE REFUSAL ===");
  {
    const first = 100_000_000_000n;
    const second = 200_000_000_000n;
    const txs = { [T5]: fixture(first, 0, R), [T6]: fixture(second, 0, R + 1n) };
    const verdict = await verifyRecovery(request(rpc({ blockTxids: [T5, T6], txs })));
    const amounts = (verdict.transfers || []).map((transfer) => transfer.amountAtomic).sort();
    const sum = (verdict.transfers || []).reduce((total, transfer) => total + BigInt(transfer.amountAtomic), 0n);
    if (verdict.state === "ready" && amounts.length === 2 && sum === ATOMIC_QUOTE) {
      ok("two transfers that sum to the quote are both returned");
    } else bad("split recovery: " + JSON.stringify(verdict));
  }

  console.log("=== 1e) A SPLIT SALE LISTS EVERY TRANSFER AND BOTH TOTALS ===");
  {
    const first = 40_000_000_000n;
    const second = 10_000_000_000n;
    const txs = { [T5]: fixture(first, 0, R), [T6]: fixture(second, 0, R + 1n) };
    const exact = { amountRule: "exact", expectedAtomic: 50_000_000_000n, minConfirmations: 10 };

    const confirming = await verifyArrival({
      ...request(rpc({ blockTxids: [T5], blocks: { 119: [T6] }, txs }), undefined, exact),
    });
    const confirmingList = confirming.transfers || [];
    const confirmingFirst = confirmingList.find((transfer) => transfer.txid === T5);
    const confirmingSecond = confirmingList.find((transfer) => transfer.txid === T6);
    okIf(
      confirmingList.length === 2 &&
        confirmingFirst &&
        confirmingFirst.confirmed === true &&
        confirmingFirst.agreed === true &&
        confirmingSecond &&
        confirmingSecond.confirmed === false &&
        confirmingSecond.agreed === true &&
        confirmingSecond.confirmations === 2 &&
        confirming.countedAtomic === first.toString() &&
        confirming.seenAtomic === "50000000000" &&
        confirming.amountAtomic === first.toString() &&
        confirming.amountComparison === "short" &&
        confirming.state === "confirming",
      "a split sale with the second transfer confirming lists both and keeps counted/short separate from seen",
    );
    const decision = actionDecision({
      side: "sale",
      arrival: confirming,
      deviceTimeSec: 1_001,
      escrow: {
        status: { isFunded: true, isClaimed: false, isRefunded: false },
        ready: false,
        readyBy: 1_000,
        t1: 2_000,
        block: { number: 1, hash: "0x" + "11".repeat(32), timestamp: 1_001 },
      },
    });
    okIf(
      decision.action === "later" && decision.reason === "confirmations",
      "the split sale reaches the decision as waiting for confirmations",
    );

    const pool = await verifyArrival({
      ...request(
        rpc({
          blockTxids: [T5],
          poolHashes: [T6],
          txs: { [T5]: fixture(first, 0, R) },
          poolTxs: { [T6]: fixture(second, 0, R + 1n) },
        }),
        undefined,
        exact,
      ),
    });
    const poolList = pool.transfers || [];
    okIf(
      poolList.length === 2 &&
        poolList.some((transfer) => transfer.txid === T6 && transfer.pool === true) &&
        pool.countedAtomic === first.toString() &&
        pool.seenAtomic === "50000000000" &&
        pool.state === "pool",
      "a split sale with the second transfer in the pool lists both",
    );

    const arrivedVerdict = await verifyArrival({
      ...request(rpc({ blockTxids: [T5, T6], txs }), undefined, exact),
    });
    okIf(
      (arrivedVerdict.transfers || []).length === 2 &&
        arrivedVerdict.countedAtomic === "50000000000" &&
        arrivedVerdict.seenAtomic === "50000000000" &&
        arrivedVerdict.state === "arrived" &&
        arrivedVerdict.keep === false &&
        arrivedVerdict.amountComparison === "exact",
      "two confirmed transfers make the exact sale arrived, without an early keep marker",
    );

    const early = await verifyArrival({
      ...request(rpc({ blockTxids: [], blocks: { 114: [T5], 119: [T6] }, txs }), undefined, exact),
    });
    okIf(
      (early.transfers || []).length === 2 &&
        early.countedAtomic === "0" &&
        early.seenAtomic === "50000000000" &&
        early.state === "confirming" &&
        early.amountComparison === "exact",
      "a split sale before either transfer reaches the confirmation count still sees the full amount",
    );

    const basePool = rpc({
      blocks: { 114: [T5] },
      poolHashes: [],
      txs: { [T5]: fixture(first, 0, R), [T6]: fixture(second, 0, R + 1n) },
    });
    const primaryPoolOnly = async (url, init) => {
      if (new URL(url).hostname === "a.example" && url.endsWith("/get_transaction_pool_hashes")) {
        return { ok: true, json: async () => ({ status: "OK", tx_hashes: [T6] }) };
      }
      return basePool(url, init);
    };
    const oneOperatorPool = await verifyArrival({
      ...request(primaryPoolOnly, undefined, exact),
    });
    const oneOperatorPoolList = oneOperatorPool.transfers || [];
    okIf(
      oneOperatorPoolList.length === 2 &&
        oneOperatorPoolList.some(
          (transfer) => transfer.txid === T6 && transfer.pool === true && transfer.agreed === false,
        ) &&
        oneOperatorPool.countedAtomic === "0" &&
        oneOperatorPool.seenAtomic === "50000000000" &&
        oneOperatorPool.state === "pool",
      "a pool part seen by one operator is listed and keeps the pool answer",
    );

    const incomplete = await verifyArrival({
      ...request(
        rpc({ blockTxids: [T5], poolHashes: [T6], poolFails: true, txs: { [T5]: fixture(first) } }),
        undefined,
        exact,
      ),
    });
    okIf(
      incomplete.state === "unknown" && incomplete.countedAtomic === null && incomplete.seenAtomic === null,
      "an incomplete split-sale read leaves both totals unknown",
    );
  }

  console.log("=== 1d) A REFUSED DERIVATION POINT IS UNKNOWN, NOT ABSENT ===");
  {
    const torsion = ED25519_TORSION_SUBGROUP[1];
    const mixed = G.add(ed25519.Point.fromHex(torsion)).toHex();
    const forged = fixture(ATOMIC_QUOTE);
    forged.extra = [1, ...hexToBytes(mixed)];
    const verdict = await verifyRecovery(request(rpc({ blockTxids: [T2], txs: { [T2]: forged } })));
    if (
      verdict.complete === false &&
      verdict.absent !== true &&
      verdict.transfers.length === 0 &&
      (verdict.failed || []).some(
        (failure) => failure.code === "xmr-point-invalid" || failure.why === "not-prime-order",
      )
    ) {
      ok("a refused derivation point leaves the recovery read unknown");
    } else bad("refused derivation point recovery: " + JSON.stringify(verdict));
    const arrival = await verifyArrival({
      ...request(rpc({ blockTxids: [T2], txs: { [T2]: forged } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      arrival.absent === false &&
        arrival.state === "unknown" &&
        arrival.countedAtomic === null &&
        arrival.seenAtomic === null,
      "a refused derivation point does not become absence in the arrival answer",
    );
    const refusedRow = (arrival.operatorAnswers || []).find((row) => row.operator === "A");
    okIf(
      refusedRow &&
        refusedRow.outcome === "failed" &&
        refusedRow.code === "xmr-point-invalid" &&
        refusedRow.namedTxid === T2,
      "an operator that could not decode the range names the unresolved refusal, not saw-nothing",
    );
  }

  console.log("=== 1d2) A MALFORMED OUTPUT KEY IN AN UNRELATED TRANSACTION DOES NOT HIDE A VALID PAYMENT ===");
  {
    const torsion = ED25519_TORSION_SUBGROUP[1];
    const mixed = G.add(ed25519.Point.fromHex(torsion)).toHex();
    // AN OUTPUT KEY IS NOT A DERIVATION KEY. A malformed output key in another transaction cannot be ours, so it
    // must not block the complete payment. It also needs no point refusal of its own: the scanner compares the
    // derived key text first and only strict-decodes an output that pays the watched address.
    const unrelatedOutput = fixture(ATOMIC_QUOTE);
    unrelatedOutput.vout[0].target.tagged_key.key = mixed;
    const outputVerdict = await verifyRecovery(
      request(rpc({ blockTxids: [T2, T3], txs: { [T2]: fixture(ATOMIC_QUOTE), [T3]: unrelatedOutput } })),
    );
    if (
      outputVerdict.complete === true &&
      outputVerdict.state === "ready" &&
      outputVerdict.transfers.length === 1 &&
      outputVerdict.transfers[0].txid === T2 &&
      !(outputVerdict.pointRefusals || []).length
    ) {
      ok("an unrelated malformed output is ignored and leaves the valid payment complete");
    } else bad("unrelated refused output: " + JSON.stringify(outputVerdict));
    const outputArrival = await verifyArrival({
      ...request(
        rpc({ blockTxids: [T2, T3], txs: { [T2]: fixture(ATOMIC_QUOTE), [T3]: unrelatedOutput } }),
        undefined,
        { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      outputArrival.state === "arrived" &&
        outputArrival.seen === true &&
        outputArrival.absent === false &&
        (outputArrival.transfers || []).length === 1,
      "an unrelated refused output does not hide the arrival payment",
    );

    const unrelated = fixture(ATOMIC_QUOTE);
    // The transaction key, not an output key: a node can relay this extra field without consensus checking it.
    unrelated.extra = [1, ...hexToBytes(mixed)];
    const verdict = await verifyRecovery(
      request(rpc({ blockTxids: [T2, T3], txs: { [T2]: fixture(ATOMIC_QUOTE), [T3]: unrelated } })),
    );
    if (
      verdict.complete === true &&
      verdict.state === "ready" &&
      verdict.transfers.length === 1 &&
      verdict.transfers[0].txid === T2 &&
      (verdict.pointRefusals || []).some((refusal) => refusal.code === "xmr-point-invalid")
    ) {
      ok("an unrelated malformed transaction key is named but leaves the valid payment complete");
    } else bad("unrelated refused transaction key: " + JSON.stringify(verdict));
    const arrival = await verifyArrival({
      ...request(rpc({ blockTxids: [T2, T3], txs: { [T2]: fixture(ATOMIC_QUOTE), [T3]: unrelated } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      arrival.state === "arrived" &&
        arrival.seen === true &&
        arrival.absent === false &&
        (arrival.transfers || []).length === 1,
      "an unrelated refused transaction key does not hide the arrival payment",
    );
  }

  console.log("=== 1d3) A SECOND OPERATOR COVERS A DERIVATION REFUSAL ===");
  {
    const torsion = ED25519_TORSION_SUBGROUP[1];
    const mixed = G.add(ed25519.Point.fromHex(torsion)).toHex();
    const forged = fixture(ATOMIC_QUOTE);
    forged.extra = [1, ...hexToBytes(mixed)];
    const base = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } });
    const primaryRefuses = async (url, init) => {
      const body = JSON.parse(init.body);
      if (new URL(url).hostname === "a.example" && Array.isArray(body.txs_hashes)) {
        return {
          ok: true,
          json: async () => ({
            status: "OK",
            txs: (body.txs_hashes || []).map((hash) => ({ tx_hash: hash, block_height: 105, confirmations: 16 })),
            txs_as_json: (body.txs_hashes || []).map(() => JSON.stringify(forged)),
          }),
        };
      }
      return base(url, init);
    };
    const verdict = await verifyRecovery(request(primaryRefuses));
    if (
      verdict.complete === true &&
      verdict.absent !== true &&
      verdict.transfers.length === 1 &&
      verdict.transfers[0].txid === T2 &&
      (verdict.pointRefusals || []).length === 1
    ) {
      ok("a second operator that finds the payment covers the primary's derivation refusal");
    } else bad("cross-operator derivation refusal: " + JSON.stringify(verdict));
  }

  console.log("=== 1d4) AN UNRELATED DERIVATION REFUSAL DOES NOT NULL AN ARRIVED PAYMENT ===");
  {
    const torsion = ED25519_TORSION_SUBGROUP[1];
    const mixed = G.add(ed25519.Point.fromHex(torsion)).toHex();
    const forged = fixture(ATOMIC_QUOTE);
    forged.extra = [1, ...hexToBytes(mixed)];
    const valid = fixture(ATOMIC_QUOTE);
    const base = rpc({ blockTxids: [T2], txs: { [T2]: valid } });
    const primaryExtra = async (url, init) => {
      const body = JSON.parse(init.body);
      if (new URL(url).hostname !== "a.example") return base(url, init);
      if (body.method === "get_block") {
        const height = Number(body.params.height);
        const hashes = height === 105 ? [T2, T3] : [];
        return {
          ok: true,
          json: async () => ({
            result: {
              status: "OK",
              block_header: {
                height,
                hash: (height < 0 ? "00" : height.toString(16).padStart(2, "0")).repeat(32),
                prev_hash: (height <= 0 ? "00" : (height - 1).toString(16).padStart(2, "0")).repeat(32),
                num_txes: hashes.length,
              },
              tx_hashes: hashes,
            },
          }),
        };
      }
      if (Array.isArray(body.txs_hashes)) {
        return {
          ok: true,
          json: async () => ({
            status: "OK",
            txs: body.txs_hashes.map((hash) => ({ tx_hash: hash, block_height: 105, confirmations: 16 })),
            txs_as_json: body.txs_hashes.map((hash) => JSON.stringify(hash === T3 ? forged : valid)),
          }),
        };
      }
      return base(url, init);
    };
    const verdict = await verifyArrival({
      ...request(primaryExtra, undefined, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
    });
    okIf(
      verdict.state === "arrived" &&
        verdict.seen === true &&
        verdict.amountAtomic === ATOMIC_QUOTE.toString() &&
        verdict.countedAtomic === ATOMIC_QUOTE.toString() &&
        verdict.seenAtomic === ATOMIC_QUOTE.toString() &&
        (verdict.pointRefusals || []).length === 1,
      "an arrived payment keeps its figures when another transaction has a derivation refusal",
    );
  }

  console.log("=== 1c) A WITNESS BELOW THE PRIMARY TOP MAKES THE READ INCOMPLETE ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const baseFetch = rpc({ blockTxids: [T2], txs });
    const mixedFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "b.example") {
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height: 104, synchronized: true, nettype: "stagenet" } }),
        };
      }
      return baseFetch(url, init);
    };
    const verdict = await verifyRecovery(request(mixedFetch));
    if (
      verdict.complete === false &&
      verdict.state === "one-node" &&
      verdict.transfers.length === 1 &&
      verdict.failed.some((failure) => failure.why === "witness-behind")
    ) {
      ok("a witness below the primary top is incomplete, not silently complete");
    } else bad("lower-tip recovery: " + JSON.stringify(verdict));
  }

  console.log("=== 1c2) ABSENCE NEEDS EVERY CONFIGURED OPERATOR, AND A WITNESS AHEAD OF THE PRIMARY IS UNKNOWN ===");
  {
    const three = [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
      { url: "https://c.example", operator: "C" },
    ];
    const base = rpc();
    const thirdDown = async (url, init) => {
      if (new URL(url).hostname === "c.example" && JSON.parse(init.body).method === "get_info") {
        return { ok: false, status: 503 };
      }
      return base(url, init);
    };
    const missing = await verifyArrival({
      ...request(thirdDown, three, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
    });
    okIf(
      missing.absent === false && missing.state === "unknown",
      "a failing third operator did not turn an empty read into absence",
    );

    const ahead = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info") {
        const host = new URL(url).hostname;
        const height = host === "b.example" ? 106 : 102;
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height, synchronized: true, nettype: "stagenet" } }),
        };
      }
      return base(url, init);
    };
    const behind = await verifyRecovery(request(ahead));
    okIf(
      behind.complete === false && behind.failed.some((failure) => failure.why === "witness-ahead"),
      "a witness ahead of the primary left the recovery read incomplete",
    );
    const behindArrival = await verifyArrival({
      ...request(ahead, undefined, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
    });
    okIf(
      behindArrival.absent === false && behindArrival.state === "unknown",
      "a primary behind its witness did not claim absence",
    );
  }

  console.log("=== 1c3) ONE URL IS ONE OPERATOR, NOT A TWO-OPERATOR QUORUM ===");
  {
    const duplicate = [
      { url: "https://a.example", operator: "A" },
      { url: "https://a.example", operator: "B" },
    ];
    let verdict = null;
    let error = null;
    try {
      verdict = await verifyArrival({
        ...request(rpc(), duplicate, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
      });
    } catch (caught) {
      error = caught;
    }
    const refused = error && error.code === "bad-input" && error.params && error.params.why === "duplicate-url";
    if (refused) {
      ok("one URL under two labels is refused, never as absence");
    } else {
      bad(
        "duplicate URL quorum: " +
          JSON.stringify({
            code: error && error.code,
            params: error && error.params,
            absent: verdict && verdict.absent,
            operators: verdict && verdict.completedOperators,
          }),
      );
    }
    const spelled = [
      { url: "https://A.Example:443", operator: "A" },
      { url: "https://a.example", operator: "B" },
    ];
    let spelledError = null;
    try {
      await verifyArrival({
        ...request(rpc(), spelled, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
      });
    } catch (caught) {
      spelledError = caught;
    }
    okIf(
      spelledError &&
        spelledError.code === "bad-input" &&
        spelledError.params &&
        spelledError.params.why === "duplicate-url",
      "one endpoint in two spellings is refused before the two-operator quorum: " +
        JSON.stringify(spelledError && (spelledError.params || spelledError.code)),
    );

    const distinct = await verifyArrival({
      ...request(
        rpc(),
        [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
        ],
        { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(distinct.absent === true, "two distinct empty operators still reach absence");
  }

  console.log("=== 1d) A DOWN PRIMARY IS NOT REPLACED BY A WITNESS ===");
  {
    const baseFetch = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } });
    let witnessBlocks = 0;
    const primaryDown = async (url, init) => {
      const body = JSON.parse(init.body);
      const host = new URL(url).hostname;
      if (host === "a.example" && body.method === "get_info") {
        return { ok: false, status: 503 };
      }
      if (host === "b.example" && body.method === "get_block") witnessBlocks += 1;
      return baseFetch(url, init);
    };
    const verdict = await verifyRecovery(request(primaryDown));
    if (
      verdict.complete === false &&
      verdict.state === "none" &&
      verdict.transfers.length === 0 &&
      verdict.availableSource === null &&
      verdict.failed.some((failure) => failure.why !== "witness-behind") &&
      witnessBlocks === 0
    ) {
      ok("a down primary leaves the read incomplete; no witness is promoted");
    } else bad("primary-down recovery: " + JSON.stringify({ verdict, witnessBlocks }));
  }

  console.log("=== 1b) THE RECOVERY OUTPUT CARRIES A DERIVATION AND FEEDS keyImages ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const verdict = await verifyRecovery(request(rpc({ blockTxids: [T2], txs })));
    const transfer = verdict.transfers && verdict.transfers[0];
    const output = transfer && transfer.outputs && transfer.outputs[0];
    const keys = { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS };
    const expected =
      output &&
      keyImageFromSpendKey({
        outputKey: output.key,
        privateSpendKey: le32((hashToScalar(hexToBytes(output.derivation), varint(output.index)) + SPEND) % ED_ORDER),
      });
    const images = transfer ? await createSweep().keyImages({ keys, arrival: transfer }) : [];
    if (output && output.derivation && images.length === 1 && images[0].keyImage === expected) {
      ok("a recovery transfer derives the same image as its known spend scalar");
    } else bad("recovery key image: " + JSON.stringify({ output, images, expected }));
  }

  console.log("=== 1c) A SPENT FUNDING OUTPUT IS EXCLUDED FROM THE AVAILABLE REMAINDER ===");
  {
    const funded = fixture(ATOMIC_SHORT);
    const outputKey = funded.vout[0].target.tagged_key.key;
    const spendImage = "ab".repeat(32);
    const verdict = await verifyRecovery({
      ...request(
        rpc({
          blockTxids: [T1],
          txs: { [T1]: { ...funded, vin: [{ key: { k_image: spendImage } }] } },
          spent: { [spendImage]: 1 },
        }),
      ),
      keyImages: [{ keyImage: spendImage, outputKey }],
    });
    if (
      verdict.complete === true &&
      verdict.spends.length === 1 &&
      verdict.spends[0].keyImage === spendImage &&
      verdict.availableAtomic === "0" &&
      verdict.receivedAtomic === ATOMIC_SHORT.toString() &&
      verdict.spentAtomic === ATOMIC_SHORT.toString() &&
      verdict.unspentAtomic === "0" &&
      verdict.withdrawalState === "withdrawn"
    ) {
      ok("a spend is reported and removed from the available remainder");
    } else
      bad(
        "spend/available recovery: " +
          JSON.stringify({ spends: verdict.spends, availableAtomic: verdict.availableAtomic }),
      );
  }

  console.log("=== 1c2) A LIVE STATUS 0 OVERRIDES A BLOCK SPEND ===");
  {
    const funded = fixture(ATOMIC_SHORT);
    const outputKey = funded.vout[0].target.tagged_key.key;
    const spendImage = "ab".repeat(32);
    const verdict = await verifyRecovery({
      ...request(rpc({ blockTxids: [T1], txs: { [T1]: { ...funded, vin: [{ key: { k_image: spendImage } }] } } })),
      keyImages: [{ keyImage: spendImage, outputKey }],
    });
    okIf(
      verdict.complete === false &&
        verdict.withdrawalState === "unknown" &&
        verdict.spends.length === 0 &&
        verdict.spentAtomic === null &&
        verdict.unspentAtomic === null &&
        verdict.failed.some((failure) => failure.why === "spent-status-unspent"),
      "a live unspent answer drops a block spend and makes the read unknown",
    );
  }
  console.log("=== 1c3) A LIVE STATUS 2 IS PENDING, NOT WITHDRAWN ===");
  {
    const funded = fixture(ATOMIC_SHORT);
    const outputKey = funded.vout[0].target.tagged_key.key;
    const spendImage = "ab".repeat(32);
    const verdict = await verifyRecovery({
      ...request(
        rpc({
          blockTxids: [T1],
          txs: { [T1]: { ...funded, vin: [{ key: { k_image: spendImage } }] } },
          spent: { [spendImage]: 2 },
        }),
      ),
      keyImages: [{ keyImage: spendImage, outputKey }],
    });
    okIf(
      verdict.complete === true &&
        verdict.withdrawalState === "pending" &&
        verdict.spends.length === 1 &&
        verdict.spends[0].pool === true,
      "a live pool answer turns a block spend into pending",
    );
  }
  console.log("=== 1c4) THE LIVE-STATUS GUARD HAS MUTATIONS ===");
  {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const original = readFileSync(join(root, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
    const dir = mkdtempSync(join(tmpdir(), "sdk-spent-status-mutations-"));
    try {
      const rewrite = (source) =>
        source.replace(/from\s+"(\.[^"]+)"/g, (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`);
      const mutant = original.replace(
        'if (previous.source !== "spent-status" && previous.pool !== true) conflicts.push(answer.keyImage);',
        "if (false) conflicts.push(answer.keyImage);",
      );
      if (mutant === original) bad("the live-status conflict anchor was not found");
      const file = join(dir, "arrival-spent-status.mjs");
      writeFileSync(file, rewrite(mutant), "utf8");
      const changed = await (
        await import(pathToFileURL(file).href + "?v=mutations")
      ).verifyRecovery({
        ...request(
          rpc({
            blockTxids: [T1],
            txs: { [T1]: { ...fixture(ATOMIC_SHORT), vin: [{ key: { k_image: "ab".repeat(32) } }] } },
          }),
        ),
        keyImages: [{ keyImage: "ab".repeat(32), outputKey: fixture(ATOMIC_SHORT).vout[0].target.tagged_key.key }],
      });
      okIf(
        changed.withdrawalState !== "unknown",
        "removing the live-status conflict guard reddens the zero-status case",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  console.log("=== 1d) A CLOSED WINDOW USES THE PRIMARY TIP FOR CONFIRMATIONS AND SKIPS THE WITNESS POOL ===");
  {
    const txs = { [T1]: fixture(ATOMIC_QUOTE) };
    const verdict = await verifyRecovery(request(rpc({ blockTxids: [T1], txs }), undefined, { toHeight: 105 }));
    const transfer = verdict.transfers && verdict.transfers[0];
    if (
      verdict.complete === true &&
      verdict.state === "ready" &&
      transfer &&
      transfer.agreed &&
      transfer.confirmations === 16
    ) {
      ok("a closed window keeps the primary tip for confirmations");
    } else bad("closed-window confirmations: " + JSON.stringify({ state: verdict.state, transfer }));
  }
  {
    const txs = { [T4]: fixture(ATOMIC_SHORT) };
    const verdict = await verifyRecovery(request(rpc({ poolHashes: [T4], txs }), undefined, { toHeight: 105 }));
    if (verdict.complete === true && verdict.transfers.length === 0) {
      ok("a closed window does not read a witness pool");
    } else bad("closed-window witness pool: " + JSON.stringify(verdict.transfers));
  }

  console.log("=== 1f) A CLOSED WINDOW DROPS A LATE WITNESS TRANSFER BUT STILL READS THE GRID ===");
  {
    const txs = { [T1]: fixture(100_000_000_000n), [T2]: fixture(200_000_000_000n) };
    const base = rpc({ blocks: { 105: [T1], 115: [T2] }, txs, infoHeight: 141 });
    const witnessHeights = [];
    const fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (new URL(url).hostname === "b.example" && body.method === "get_block") {
        witnessHeights.push(Number(body.params.height));
      }
      return base(url, init);
    };
    const closed = {
      ...request(fetch),
      fromHeight: 101,
      toHeight: 112,
      expectedAtomic: ATOMIC_QUOTE,
      minConfirmations: 1,
    };
    for (const amountRule of ["exact", "sale-105", "at-least"]) {
      const verdict = await verifyArrival({ ...closed, amountRule });
      const late = (verdict.transfers || []).some((transfer) => transfer.height === 115);
      okIf(
        verdict.state === "short" && verdict.shortfallAtomic === "200000000000" && !late,
        `${amountRule} ignores the transfer after the closed window`,
      );
    }
    const keyImages = [
      { keyImage: "ab".repeat(32), outputKey: fixture(100_000_000_000n).vout[0].target.tagged_key.key },
    ];
    const recovery = await verifyRecovery({ ...request(fetch), fromHeight: 101, toHeight: 112, keyImages });
    okIf(
      recovery.receivedAtomic === "100000000000" &&
        recovery.withdrawalState === "unspent" &&
        !(recovery.transfers || []).some((transfer) => transfer.height === 115),
      "verifyRecovery counts only the transfer inside the closed window",
    );
    okIf(
      witnessHeights.includes(100) && witnessHeights.includes(119),
      "the witness still reads every block of its grid window",
    );
  }

  console.log("=== 1g) ONE ONE-TIME KEY IN TWO TRANSACTIONS IS EXCLUDED ===");
  {
    const same = fixture(ATOMIC_SHORT, 0, R);
    const verdict = await readRecovery(
      request(
        rpc({ blockTxids: [], blocks: { 100: [T1, T2] }, txs: { [T1]: same, [T2]: same } }),
        [{ url: "https://a.example", operator: "A" }],
        { fromHeight: 100, toHeight: 100 },
      ),
    );
    const total = (verdict.transfers || []).reduce((sum, transfer) => sum + BigInt(transfer.amountAtomic || 0), 0n);
    if (
      verdict.complete === true &&
      (verdict.transfers || []).length === 0 &&
      total === 0n &&
      (verdict.duplicateOutputKeys || []).length === 1
    ) {
      ok("a reused one-time key is excluded, not counted");
    } else {
      bad(
        "reused one-time key -> " +
          JSON.stringify({
            complete: verdict.complete,
            transfers: (verdict.transfers || []).length,
            total: String(total),
            duplicateOutputKeys: verdict.duplicateOutputKeys,
          }),
      );
    }
  }

  console.log("=== 2) A TRANSFER SEEN BY ONE OPERATOR IS NOT AN AGREED TRANSFER ===");
  {
    const verdict = await verifyRecovery(
      request(rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_QUOTE) } }), [
        { url: "https://a.example", operator: "A" },
      ]),
    );
    if (verdict.state === "one-node" && verdict.transfers.length === 1 && verdict.transfers[0].agreed === false) {
      ok("one operator is returned as one-node, not as agreement");
    } else bad("one-node recovery: " + JSON.stringify(verdict));
  }

  console.log("=== 3) AN UNCONFIRMED POOL TRANSFER IS RETURNED BUT NOT CONFIRMED ===");
  {
    const txs = { [T4]: fixture(ATOMIC_SHORT) };
    const verdict = await verifyRecovery(request(rpc({ poolHashes: [T4], txs })));
    const transfer = verdict.transfers && verdict.transfers[0];
    if (
      verdict.state === "pending" &&
      transfer &&
      transfer.pool === true &&
      transfer.confirmed === false &&
      transfer.amountAtomic === ATOMIC_SHORT.toString() &&
      transfer.agreed === true
    ) {
      ok("the pool transfer is returned with pool: true and confirmations: 0");
    } else bad("pool recovery: " + JSON.stringify(verdict));
  }

  console.log("=== 4) A FAILED POOL READ MAKES THE LIST INCOMPLETE ===");
  {
    const verdict = await verifyRecovery(request(rpc({ poolFails: true })));
    if (
      verdict.complete === false &&
      verdict.failed.some((entry) => entry.why === "pool-read") &&
      verdict.state === "none"
    ) {
      ok("a failed pool read is named and the answer is not complete");
    } else bad("failed pool recovery: " + JSON.stringify(verdict));
  }

  console.log("=== 5) BREAKING RUN: AN AMOUNT FILTER DROPS THE SHORT TRANSFER ===");
  {
    const sourceFile = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "xmr-arrival.mjs");
    const mutantFile = join(dirname(sourceFile), ".recovery-mutant-" + process.pid + ".mjs");
    const source = readFileSync(sourceFile, "utf8").replace(/\r\n/g, "\n");
    const from =
      "        if (!entry.transfers.length) continue;\n        const confirmations =\n          entry.confirmationsRaw === null || entry.confirmationsRaw === undefined\n            ? Math.max(0, tipTop - height + 1)";
    if (!source.includes(from)) {
      bad("the breaking-run mutation did not apply");
    } else {
      const changed = source
        .split(from)
        .join(
          "        if (!entry.transfers.length) continue;\n        if (entry.transfers.every((base) => BigInt(base.amountAtomic) < 300000000000n)) continue;\n        const confirmations =\n          entry.confirmationsRaw === null || entry.confirmationsRaw === undefined\n            ? Math.max(0, tipTop - height + 1)",
        );
      writeFileSync(mutantFile, changed, "utf8");
      try {
        const mutant = await import(pathToFileURL(mutantFile).href + "?v=" + process.pid);
        const verdict = await mutant.readRecovery(
          request(
            rpc({
              blockTxids: [T1],
              txs: { [T1]: fixture(ATOMIC_SHORT) },
            }),
          ),
        );
        if (verdict.transfers.length === 0)
          ok("the amount filter removes the short transfer (the guard is load-bearing)");
        else bad("breaking run kept the short transfer: " + JSON.stringify(verdict.transfers));
      } finally {
        rmSync(mutantFile, { force: true });
      }
    }
  }

  console.log("=== 6) THE AMOUNT RULES OVER THE SAME READ ===");
  {
    const split = { [T5]: fixture(100_000_000_000n, 0, R), [T6]: fixture(200_000_000_000n, 0, R + 1n) };
    const buy = await verifyArrival({
      ...request(rpc({ blockTxids: [T5, T6], txs: split }), undefined, {
        amountRule: "at-least",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      buy.state === "arrived" && buy.amountRule === "at-least" && BigInt(buy.amountAtomic) === ATOMIC_QUOTE,
      "buy at-least accepts two outputs that reach the quote",
    );
    // AN ARRIVED EXACT READ DESCRIBES THE TRANSFERS IT USED. A confirmed 0.30 plus a pool 0.05 is not an `over`
    // payment: the answer keeps the 0.30 txid, amount and confirmations, and its comparison stays exact.
    const arrivedWithPool = await verifyArrival({
      ...request(
        rpc({
          blockTxids: [T2],
          poolHashes: [T4],
          txs: { [T2]: fixture(ATOMIC_QUOTE, 0, R), [T4]: fixture(50_000_000_000n, 0, R + 1n) },
        }),
        undefined,
        { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      arrivedWithPool.state === "arrived" &&
        arrivedWithPool.amountComparison === "exact" &&
        arrivedWithPool.txid === T2 &&
        arrivedWithPool.amountAtomic === ATOMIC_QUOTE.toString() &&
        arrivedWithPool.confirmations === 16,
      "an arrived exact read keeps the pool amount out of its figures: " +
        JSON.stringify({
          state: arrivedWithPool.state,
          comparison: arrivedWithPool.amountComparison,
          txid: arrivedWithPool.txid,
          amount: arrivedWithPool.amountAtomic,
          confirmations: arrivedWithPool.confirmations,
          transfers: arrivedWithPool.transfers.map((transfer) => ({
            txid: transfer.txid,
            pool: transfer.pool,
            agreed: transfer.agreed,
            amount: transfer.amountAtomic,
          })),
        }),
    );
    const over = await verifyArrival({
      ...request(rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_OVER) } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      over.state === "over" &&
        over.seen === false &&
        over.keep === false &&
        over.amountComparison === "over" &&
        over.overageAtomic === (ATOMIC_OVER - ATOMIC_QUOTE).toString(),
      "sale exact names an overpayment, not a kept answer",
    );
    const short = await verifyArrival({
      ...request(rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_SHORT) } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      short.state === "short" &&
        short.absent === false &&
        short.amountComparison === "short" &&
        short.shortfallAtomic === (ATOMIC_QUOTE - ATOMIC_SHORT).toString(),
      "an underpaid sale is short, not absent",
    );
    const confirming = await verifyArrival({
      ...request(rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_QUOTE) } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
        minConfirmations: 20,
      }),
    });
    okIf(
      confirming.state === "confirming" &&
        confirming.txid === T1 &&
        confirming.confirmations === 16 &&
        confirming.amountAtomic === ATOMIC_QUOTE.toString(),
      "a paid transfer still confirming keeps its txid, amount and confirmations",
    );
    const lockedTx = fixture(ATOMIC_QUOTE);
    lockedTx.unlock_time = 5_000_000_000;
    const locked = await verifyArrival({
      ...request(rpc({ blockTxids: [T1], txs: { [T1]: lockedTx } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      locked.state === "locked" && locked.seen === false && locked.unlock && locked.unlock.untilTime === 5_000_000_000,
      "a locked payment is named with its unlock time",
    );
    const failInfoB = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "b.example") return { ok: false, status: 503 };
      return rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } })(url, init);
    };
    const deadWitness = await verifyArrival({
      ...request(failInfoB, undefined, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
    });
    okIf(
      deadWitness.state === "unknown" && deadWitness.seen === false,
      "exact does not settle when a configured witness never answered get_info",
    );
    const failInfoC = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "c.example") return { ok: false, status: 503 };
      return rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } })(url, init);
    };
    const quorum = await verifyArrival({
      ...request(
        failInfoC,
        [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
          { url: "https://c.example", operator: "C" },
        ],
        { amountRule: "at-least", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      quorum.state === "arrived" && quorum.seen === true,
      "at-least settles with two complete operators when the third never answered",
    );
    // WITHOUT THE PRIMARY, TWO COMPLETE WITNESSES CAN STILL SETTLE A BUY. The primary is not promoted and the answer
    // is incomplete for figures and absence, but the payment itself is agreed by the required operators.
    const primaryDown = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "a.example") return { ok: false, status: 503 };
      return rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } })(url, init);
    };
    const witnessOnly = await verifyArrival({
      ...request(
        primaryDown,
        [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
          { url: "https://c.example", operator: "C" },
        ],
        { amountRule: "at-least", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      witnessOnly.state === "arrived" &&
        witnessOnly.seen === true &&
        witnessOnly.failed.some((failure) => String(failure.url).includes("a.example")),
      "at-least settles on two witnesses when the primary is down",
    );
    const witnessOnlyRecovery = await verifyRecovery(
      request(primaryDown, [
        { url: "https://a.example", operator: "A" },
        { url: "https://b.example", operator: "B" },
        { url: "https://c.example", operator: "C" },
      ]),
    );
    okIf(
      witnessOnlyRecovery.state === "pending" && witnessOnlyRecovery.availableSource === null,
      "a witness-only read never reports ready without the primary",
    );
    // AN UNAGREED EXTRA TRANSFER KEEPS `exact` UNKNOWN. The signed 0.30 is agreed by A and B; C also sees a 0.15 that
    // nobody agrees with. Paying the exact amount is not enough to call the sale exact while a second transfer exists.
    const baseAB = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } });
    const baseC = rpc({ blockTxids: [T4], txs: { [T4]: fixture(ATOMIC_SHORT) } });
    const extraOnC = async (url, init) =>
      new URL(url).hostname === "c.example" ? baseC(url, init) : baseAB(url, init);
    const extra = await verifyArrival({
      ...request(
        extraOnC,
        [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
          { url: "https://c.example", operator: "C" },
        ],
        { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      extra.state === "unknown" && extra.seen === false,
      "exact stays unknown when one operator sees an extra transfer",
    );
    // A POOL THAT CANNOT BE READ DOES NOT UNDO A MINED PAYMENT the required operators agree on.
    const poolOnC = async (url, init) =>
      new URL(url).hostname === "c.example"
        ? rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, poolFails: true })(url, init)
        : rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } })(url, init);
    const poolFailed = await verifyArrival({
      ...request(
        poolOnC,
        [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
          { url: "https://c.example", operator: "C" },
        ],
        { amountRule: "at-least", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      poolFailed.state === "arrived" && poolFailed.seen === true,
      "at-least keeps a mined payment when one operator's pool fails",
    );
    const oneExact = await verifyArrival({
      ...request(
        rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } }),
        [{ url: "https://a.example", operator: "A" }],
        { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(oneExact.state === "unknown" && oneExact.seen === false, "exact keeps a one-node match unknown");
    const oneAtLeast = await verifyArrival({
      ...request(
        rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } }),
        [{ url: "https://a.example", operator: "A" }],
        { amountRule: "at-least", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      oneAtLeast.state === "one-node" && oneAtLeast.seen === false,
      "at-least names a one-node match without settling it",
    );
    const defaultOneRead = await verifyArrival({
      ...request(rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } }), undefined, {
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      defaultOneRead.state === "arrived" && defaultOneRead.seen === true,
      "the default arrival uses the one read with the exact rule",
    );
    const exact = await verifyArrival({
      ...request(rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(exact.state === "arrived" && exact.seen === true, "sale exact accepts the signed amount");
    const { spendPub: _spendPub, ...withoutSpend } = request(
      rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } }),
    );
    const viewOnly = await verifyArrival({ ...withoutSpend, amountRule: "at-least", expectedAtomic: ATOMIC_QUOTE });
    okIf(viewOnly.state === "arrived", "arrival with the address and view key only reaches the same answer");
    const legacyViewOnly = await verifyArrival({ ...withoutSpend, expectedAtomic: ATOMIC_QUOTE });
    okIf(legacyViewOnly.state === "arrived", "the default arrival path also works without a supplied spend key");
    let noStart = null;
    try {
      await verifyArrival({
        ...request(rpc()),
        fromHeight: undefined,
        amountRule: "at-least",
        expectedAtomic: ATOMIC_QUOTE,
      });
    } catch (error) {
      noStart = error;
    }
    okIf(
      noStart && noStart.code === "bad-input" && noStart.params.field === "fromHeight",
      "an omitted fromHeight is refused; genesis must be explicit",
    );
    const unread = await verifyArrival({
      ...request(rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, failAt: 110 }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      unread.state === "unknown" && unread.seen === false && unread.failed.some((failure) => failure.height === 110),
      "sale exact keeps a read with a later unread part unknown, not arrived",
    );
    const restored = await verifyArrival({
      ...request(rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      restored.state === "arrived" && restored.seen === true,
      "a complete exact read is the only one that offers the sale arrival",
    );
  }

  console.log("=== 6a) THE SALE 105% BAND, INCLUDING ITS UPPER EDGE ===");
  {
    const signed = 50_000_000_000n;
    const allowance = 2_500_000_000n;
    const escrow = {
      status: { isFunded: true, isClaimed: false, isRefunded: false },
      ready: false,
      readyBy: 2_000,
      t1: 4_000,
      block: { number: 1, hash: "0x" + "11".repeat(32), timestamp: 2_001 },
    };
    const read = async (amounts, expected = signed, rule = "sale-105") => {
      const txids = [T1, T2, T3, T4].slice(0, amounts.length);
      const txs = Object.fromEntries(txids.map((txid, index) => [txid, fixture(amounts[index], 0, R + BigInt(index))]));
      return verifyArrival({
        ...request(rpc({ blockTxids: txids, txs }), undefined, {
          amountRule: rule,
          expectedAtomic: expected,
          minConfirmations: 1,
        }),
      });
    };
    const decide = (arrival) => actionDecision({ side: "sale", arrival, deviceTimeSec: 2_001, escrow });
    const rows = [
      ["short by one", [signed - 1n], "short", null, "none", "claim-not-proven"],
      ["exact", [signed], "arrived", 0n, "claim", "claim-proof"],
      ["one piconero over", [signed + 1n], "arrived", 1n, "claim", "claim-proof"],
      ["split", [40_000_000_000n, 11_000_000_000n], "arrived", 1_000_000_000n, "claim", "claim-proof"],
      ["upper edge", [signed + allowance], "arrived", allowance, "claim", "claim-proof"],
      ["one piconero above the edge", [signed + allowance + 1n], "over", allowance + 1n, "none", "claim-not-proven"],
    ];
    for (const [label, amounts, state, excess, action, reason] of rows) {
      const verdict = await read(amounts);
      const decision = decide(verdict);
      okIf(
        verdict.state === state &&
          verdict.seen === (state === "arrived") &&
          verdict.amountRule === "sale-105" &&
          verdict.overageAtomic === (excess === null ? null : excess.toString()) &&
          decision.action === action &&
          decision.reason === reason,
        "sale 105% " +
          label +
          ": " +
          JSON.stringify({
            state: verdict.state,
            seen: verdict.seen,
            overage: verdict.overageAtomic,
            action: decision.action,
            reason: decision.reason,
          }),
      );
    }
    // A FRACTIONAL ALLOWANCE NEVER ROUNDS UP. 19 piconero signed gives 0.95 piconero of allowance, so only 19 is added.
    const fractional = 50_000_000_019n;
    const fractionEdge = 52_500_000_019n;
    const fractionOver = await read([fractionEdge + 1n], fractional);
    okIf(
      fractionOver.state === "over" && fractionOver.seen === false && decide(fractionOver).action === "none",
      "a fractional 5% allowance is floored: one piconero above it is over",
    );
    const fractionOk = await read([fractionEdge], fractional);
    okIf(
      fractionOk.state === "arrived" &&
        fractionOk.overageAtomic === allowance.toString() &&
        decide(fractionOk).action === "claim",
      "a fractional 5% allowance accepts its floor",
    );
    // A SALE IN THE BAND WHOSE SECOND PART IS STILL CONFIRMING WAITS, EXACTLY LIKE THE OLD EXACT RULE.
    const splitConfirming = await verifyArrival({
      ...request(
        rpc({
          blockTxids: [T5],
          blocks: { 119: [T6] },
          txs: { [T5]: fixture(40_000_000_000n, 0, R), [T6]: fixture(11_000_000_000n, 0, R + 1n) },
        }),
        undefined,
        { amountRule: "sale-105", expectedAtomic: signed, minConfirmations: 10 },
      ),
    });
    const splitDecision = decide(splitConfirming);
    okIf(
      splitConfirming.state === "confirming" &&
        splitConfirming.seen === false &&
        splitConfirming.countedAtomic === "40000000000" &&
        splitConfirming.seenAtomic === "51000000000" &&
        splitDecision.action === "later" &&
        splitDecision.reason === "confirmations",
      "a split sale in the 105% band waits for the confirming part",
    );
    // A HAND-BUILT OVERPAYMENT WITHOUT ITS EXCESS CANNOT WIDEN THE BAND. The read always fills `overageAtomic` for
    // `over`; a truncated verdict must not treat the whole amount as the signed figure.
    for (const overage of [null, "0"]) {
      const fabricated = {
        state: "arrived",
        seen: true,
        amountRule: "sale-105",
        amountComparison: "over",
        amountAtomic: "100000000000000",
        overageAtomic: overage,
      };
      const decision = decide(fabricated);
      okIf(
        decision.action === "none" && decision.reason === "claim-not-proven",
        "an overpayment verdict without a positive excess opens no claim (" + String(overage) + ")",
      );
    }
    // THE OLD EXACT RULE KEEPS ITS OWN BAND AFTER AN UPGRADE. The same one-piconero excess is not a claim.
    const oldExact = await read([signed + 1n], signed, "exact");
    okIf(
      oldExact.state === "over" && oldExact.seen === false && decide(oldExact).action === "none",
      "a sale signed under the old exact rule still refuses one piconero over",
    );
    // A SALE'S OVERPAYMENT DOES NOT CHANGE THE BUY'S AT-LEAST RULE.
    const buy = await read([signed + allowance + 1n], signed, "at-least");
    okIf(buy.state === "arrived" && buy.seen === true, "the buy at-least rule still accepts a payment above 105%");
  }

  console.log("=== 6b) A FURTHER SALE PAYMENT MINED DURING THE PRIMARY POOL READ ===");
  {
    const signed = 50_000_000_000n;
    const further = 2_500_000_001n;
    const escrow = {
      status: { isFunded: true, isClaimed: false, isRefunded: false },
      ready: false,
      readyBy: 2_000,
      t1: 4_000,
      block: { number: 1, hash: "0x" + "11".repeat(32), timestamp: 2_100 },
    };
    const read = async (withFurther) => {
      const blocks = { 101: [T1] };
      const txs = { [T1]: fixture(signed, 0, R) };
      if (withFurther) {
        blocks[120] = [T2];
        txs[T2] = fixture(further, 0, R + 1n);
      }
      const base = rpc({ blocks, txs, infoHeight: 120, txConfirmations: 10 });
      let primaryPoolAsked = false;
      const fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        const host = new URL(url).hostname;
        if (body.method === "get_info" && host === "a.example") {
          return {
            ok: true,
            json: async () => ({
              result: { status: "OK", height: primaryPoolAsked ? 121 : 120, synchronized: true, nettype: "stagenet" },
            }),
          };
        }
        if (String(url).endsWith("/get_transaction_pool_hashes") && host === "a.example") primaryPoolAsked = true;
        return base(url, init);
      };
      return verifyArrival({
        ...request(fetch, undefined, { amountRule: "sale-105", expectedAtomic: signed, minConfirmations: 10 }),
      });
    };
    const withFurther = await read(true);
    const withFurtherDecision = actionDecision({ side: "sale", arrival: withFurther, deviceTimeSec: 2_100, escrow });
    okIf(
      withFurther.state !== "arrived" &&
        withFurther.seen === false &&
        (withFurther.transfers || []).some((transfer) => transfer.height === 120) &&
        withFurtherDecision.action !== "claim",
      "a further sale payment mined during the primary pool read keeps the claim closed: " +
        JSON.stringify({
          state: withFurther.state,
          seen: withFurther.seen,
          transfers: (withFurther.transfers || []).map((transfer) => ({
            height: transfer.height,
            amount: transfer.amountAtomic,
            agreed: transfer.agreed,
          })),
          action: withFurtherDecision.action,
          reason: withFurtherDecision.reason,
        }),
    );

    const empty = await read(false);
    const emptyDecision = actionDecision({ side: "sale", arrival: empty, deviceTimeSec: 2_100, escrow });
    okIf(
      empty.state === "arrived" &&
        empty.seen === true &&
        emptyDecision.action === "claim" &&
        emptyDecision.reason === "claim-proof",
      "an empty block mined during the primary pool read leaves the sale claim as today: " +
        JSON.stringify({
          state: empty.state,
          seen: empty.seen,
          action: emptyDecision.action,
          reason: emptyDecision.reason,
        }),
    );

    // THE POOL COPY IS REPLACED BY THE MINED COPY. A payment in the primary's pool and then in the new block must
    // not appear twice; `recoveryTotals` would count its output twice.
    {
      const poolBase = rpc({
        blocks: { 101: [T1], 120: [T2] },
        txs: { [T1]: fixture(signed, 0, R), [T2]: fixture(further, 0, R + 1n) },
        poolHashes: [T2],
        infoHeight: 120,
        txConfirmations: 9,
      });
      let poolAsked = false;
      const poolFetch = async (url, init) => {
        const body = JSON.parse(init.body);
        const host = new URL(url).hostname;
        if (body.method === "get_info" && host === "a.example") {
          return {
            ok: true,
            json: async () => ({
              result: { status: "OK", height: poolAsked ? 121 : 120, synchronized: true, nettype: "stagenet" },
            }),
          };
        }
        if (String(url).endsWith("/get_transaction_pool_hashes") && host === "a.example") poolAsked = true;
        return poolBase(url, init);
      };
      const primary = await readRecovery({
        ...request(poolFetch),
        node: { url: "https://a.example", operator: "A" },
        fromHeight: 100,
        minConfirmations: 1,
      });
      const copies = (primary.transfers || []).filter((transfer) => transfer.txid === T2);
      okIf(
        copies.length === 1 && copies[0].height === 120 && copies[0].pool === false,
        "a pool payment mined into the new block is returned once, at its block: " +
          JSON.stringify(copies.map((transfer) => ({ height: transfer.height, pool: transfer.pool }))),
      );
    }
  }

  console.log("=== 6c) MAINNET READY NEEDS THREE OPERATORS, NOT TWO ===");
  {
    const nodes4 = [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
      { url: "https://c.example", operator: "C" },
      { url: "https://d.example", operator: "D" },
    ];
    const paying = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, network: "mainnet" });
    const empty = rpc({ network: "mainnet" });
    const mixed = async (url, init) =>
      ["a.example", "b.example"].includes(new URL(url).hostname) ? paying(url, init) : empty(url, init);
    const mixed3 = async (url, init) =>
      ["a.example", "b.example", "c.example"].includes(new URL(url).hostname) ? paying(url, init) : empty(url, init);
    const amountRule = "at-least";
    const verdict = await verifyArrival({
      ...request(mixed, nodes4, {
        address: MAINNET_ADDRESS,
        network: "mainnet",
        amountRule,
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      verdict.seen === false && verdict.state !== "arrived",
      "a mainnet payment seen by two of the required three operators did not arrive",
    );
    const recovery = await verifyRecovery(request(mixed, nodes4, { address: MAINNET_ADDRESS, network: "mainnet" }));
    okIf(recovery.state !== "ready", "a mainnet recovery read called two agreeing operators ready");

    // #572: TWO EMPTY MAINNET OPERATORS ARE NOT AN ABSENCE. Mainnet needs three operators, so a caller must not get a
    // refund from a read that only half the quorum answered.
    const twoEmpty = await verifyArrival({
      ...request(empty, nodes4.slice(0, 2), {
        address: MAINNET_ADDRESS,
        network: "mainnet",
        amountRule,
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(twoEmpty.absent === false, "two empty mainnet operators claimed absence without the required three");

    // THE POSITIVE CONTROL: three of four operators is the mainnet quorum, and it must settle.
    const quorate = await verifyArrival({
      ...request(mixed3, nodes4, {
        address: MAINNET_ADDRESS,
        network: "mainnet",
        amountRule,
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      quorate.seen === true && quorate.state === "arrived",
      "a mainnet payment seen by three of four required operators did not arrive",
    );
    const quorateRecovery = await verifyRecovery(
      request(mixed3, nodes4, { address: MAINNET_ADDRESS, network: "mainnet" }),
    );
    okIf(quorateRecovery.state === "ready", "a mainnet recovery read with three agreeing operators was not ready");

    // A CALLER'S NETWORK CLAIM IS CHECKED AGAINST THE ADDRESS BEFORE ANY NODE.
    let mismatch = null;
    try {
      await verifyRecovery(request(mixed, nodes4, { address: MAINNET_ADDRESS, network: "stagenet" }));
    } catch (error) {
      mismatch = error;
    }
    okIf(
      mismatch &&
        mismatch.code === "bad-input" &&
        mismatch.params &&
        mismatch.params.why === "address-network-mismatch",
      "a network claim that disagrees with the address was not a named refusal",
    );
  }

  console.log("=== 6c) AN UNKNOWN READ KEEPS THE MONEY FIGURES UNKNOWN ===");
  {
    const unread = await verifyArrival({
      ...request(rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, failAt: 110 }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      unread.state === "unknown" &&
        unread.amountAtomic === null &&
        unread.shortfallAtomic === null &&
        unread.confirmations === null,
      "an unread block left a numeric amount, shortfall or confirmation count",
    );
  }

  console.log("=== 6c2) AN UNKNOWN READ KEEPS THE AGREED TOTAL FOR A DECISION ===");
  {
    const perNode = (handlers) => async (url, init) => {
      const host = new URL(url).hostname;
      if (!handlers[host]) throw new Error("unreachable");
      return handlers[host](url, init);
    };
    const full = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } });
    const failedC = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, failAt: 110 });
    const read = await verifyArrival({
      ...request(
        perNode({ "a.example": full, "b.example": full, "c.example": failedC }),
        [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
          { url: "https://c.example", operator: "C" },
        ],
        { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    okIf(
      read.state === "unknown" &&
        read.amountAtomic === null &&
        read.signedAtomic === ATOMIC_QUOTE.toString() &&
        read.agreedAtomic === ATOMIC_QUOTE.toString(),
      "an incomplete read kept its display figures null but named the agreed total",
    );
  }

  console.log("=== 6d) CANCELLATION ENDS THE READ AND DOES NOT MOVE TO THE NEXT NODE ===");
  {
    const controller = new AbortController();
    controller.abort();
    let error = null;
    try {
      await verifyRecovery({
        ...request(rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) } })),
        signal: controller.signal,
      });
    } catch (caught) {
      error = caught;
    }
    okIf(
      error && error.code === "xmr-no-nodes" && error.params && error.params.why === "cancelled",
      "a cancelled recovery read was swallowed or turned into a node failure",
    );
  }

  console.log("=== 7) SPENT STATUS GOES ONLY TO THE TRUSTED PRIMARY AND CAN BE TURNED OFF ===");
  {
    const images = ["ab".repeat(32)];
    const statusCalls = [];
    const base = rpc();
    const trackedFetch = async (url, init) => {
      if (String(url).endsWith("/is_key_image_spent")) statusCalls.push(new URL(url).hostname);
      return base(url, init);
    };
    await verifyArrival({
      ...request(trackedFetch, undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
        keyImages: images,
        spentStatus: false,
      }),
    });
    okIf(statusCalls.length === 0, "spentStatus: false sent no key images to any node");
    await verifyArrival({
      ...request(trackedFetch, undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
        keyImages: images,
        spentStatus: true,
      }),
    });
    okIf(
      statusCalls.length === 1 && statusCalls[0] === "a.example",
      "spentStatus: true asked only the primary for key images",
    );
  }

  console.log("=== 8) EACH OPERATOR'S OWN ANSWER IS LISTED, NOT INFERRED FROM `checked` ===");
  {
    const perNode = (handlers) => async (url, init) => {
      const host = new URL(url).hostname;
      if (!handlers[host]) throw new Error("unreachable");
      return handlers[host](url, init);
    };
    const answerOf = (verdict, operator) => (verdict.operatorAnswers || []).find((row) => row.operator === operator);
    const seenA = rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_QUOTE) } });
    const emptyB = rpc();
    const differingB = rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_QUOTE + 1n) } });
    const failedA = rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_QUOTE) }, failAt: 106 });

    for (const amountRule of ["at-least", "exact"]) {
      const one = await verifyArrival({
        ...request(perNode({ "a.example": seenA, "b.example": emptyB }), undefined, {
          amountRule,
          expectedAtomic: ATOMIC_QUOTE,
        }),
      });
      const a = answerOf(one, "A");
      const b = answerOf(one, "B");
      okIf(
        a &&
          a.outcome === "saw" &&
          a.txid === T1 &&
          a.amountAtomic === ATOMIC_QUOTE.toString() &&
          a.confirmations > 0 &&
          b &&
          b.outcome === "saw-nothing" &&
          b.txid === null,
        `${amountRule}: A saw its own transfer and B saw nothing`,
      );
    }

    const both = await verifyArrival({
      ...request(rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_QUOTE) } }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    const bothA = answerOf(both, "A");
    const bothB = answerOf(both, "B");
    okIf(
      bothA &&
        bothA.outcome === "saw" &&
        bothB &&
        bothB.outcome === "saw" &&
        bothA.confirmations === bothB.confirmations,
      "two operators that saw the same transfer are both `saw`, each with its own confirmations",
    );

    const differing = await verifyArrival({
      ...request(perNode({ "a.example": seenA, "b.example": differingB }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    const differingA = answerOf(differing, "A");
    const differingBAnswer = answerOf(differing, "B");
    okIf(
      differingA &&
        differingA.outcome === "saw" &&
        differingA.amountAtomic === ATOMIC_QUOTE.toString() &&
        differingBAnswer &&
        differingBAnswer.outcome === "saw-differently" &&
        differingBAnswer.txid === T1 &&
        differingBAnswer.amountAtomic === (ATOMIC_QUOTE + 1n).toString(),
      "a different amount on the same address is `saw-differently` with that node's own figures",
    );

    const failed = await verifyArrival({
      ...request(perNode({ "a.example": failedA, "b.example": emptyB }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    const failedAnswer = answerOf(failed, "A");
    okIf(
      failedAnswer && failedAnswer.outcome === "failed" && failedAnswer.code && failedAnswer.namedTxid === T1,
      "a node that named a txid and then failed keeps the code and the named txid",
    );

    const down = await verifyArrival({
      ...request(
        perNode({ "b.example": seenA, "c.example": emptyB }),
        [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
          { url: "https://c.example", operator: "C" },
        ],
        { amountRule: "at-least", expectedAtomic: ATOMIC_QUOTE },
      ),
    });
    const downA = answerOf(down, "A");
    const downB = answerOf(down, "B");
    const downC = answerOf(down, "C");
    okIf(
      downA &&
        downA.outcome === "failed" &&
        downA.code &&
        downB &&
        downB.outcome === "saw" &&
        downC &&
        downC.outcome === "saw-nothing",
      "an unreachable A is failed; B and C keep their own answers",
    );

    const poolFailed = await verifyArrival({
      ...request(perNode({ "a.example": seenA, "b.example": rpc({ poolFails: true }) }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    const poolB = answerOf(poolFailed, "B");
    okIf(
      poolB && poolB.outcome === "failed" && poolB.code === "pool-read",
      "a witness whose pool read failed is failed, not saw-nothing",
    );

    // THE BREAKING RUN FOR THE NEW ROW. Without the saw-nothing branch the same fixture would claim a completed
    // empty answer; the mutant must not produce `saw-nothing`.
    {
      const root = join(dirname(fileURLToPath(import.meta.url)), "..");
      const sourcePath = join(root, "src", "xmr-arrival.mjs");
      const original = readFileSync(sourcePath, "utf8").replace(/\r\n/g, "\n");
      const mutated = original.replace('answer.outcome = "saw-nothing";', 'answer.outcome = "unknown";');
      const dir = mkdtempSync(join(tmpdir(), "sdk-operator-answers-mutations-"));
      try {
        const rewritten = mutated.replace(
          /from\s+"(\.{1,2}\/[^"]+)"/g,
          (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`,
        );
        const file = join(dir, "arrival-no-saw-nothing.mjs");
        writeFileSync(file, rewritten, "utf8");
        const mutant = await import(pathToFileURL(file).href + "?v=mutations");
        const verdict = await mutant.verifyArrival({
          ...request(perNode({ "a.example": seenA, "b.example": emptyB }), undefined, {
            amountRule: "exact",
            expectedAtomic: ATOMIC_QUOTE,
          }),
        });
        const answer = answerOf(verdict, "B");
        okIf(
          answer && answer.outcome !== "saw-nothing",
          "removing saw-nothing reddens the per-operator answer (the guard is load-bearing)",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }

    // THE BREAKING RUN FOR THE DECODE-REFUSAL BRANCH. If the branch no longer names the refusal, the same
    // malformed key again becomes a false `saw-nothing`; the new row assertion must redden.
    {
      const root = join(dirname(fileURLToPath(import.meta.url)), "..");
      const sourcePath = join(root, "src", "xmr-arrival.mjs");
      const original = readFileSync(sourcePath, "utf8").replace(/\r\n/g, "\n");
      const mutated = original.replace("if (refusal) {", "if (false && refusal) {");
      const torsion = ED25519_TORSION_SUBGROUP[1];
      const mixed = G.add(ed25519.Point.fromHex(torsion)).toHex();
      const forged = fixture(ATOMIC_QUOTE);
      forged.extra = [1, ...hexToBytes(mixed)];
      const dir = mkdtempSync(join(tmpdir(), "sdk-operator-refusal-mutations-"));
      try {
        const rewritten = mutated.replace(
          /from\s+"(\.{1,2}\/[^"]+)"/g,
          (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`,
        );
        const file = join(dir, "arrival-no-decode-refusal.mjs");
        writeFileSync(file, rewritten, "utf8");
        const mutant = await import(pathToFileURL(file).href + "?v=mutations");
        const verdict = await mutant.verifyArrival({
          ...request(
            perNode({ "a.example": rpc({ blockTxids: [T2], txs: { [T2]: forged } }), "b.example": emptyB }),
            undefined,
            { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE },
          ),
        });
        const answer = answerOf(verdict, "A");
        okIf(
          !(answer && answer.outcome === "failed" && answer.code === "xmr-point-invalid"),
          "removing the derivation-refusal branch makes the new row assertion fail (the guard is load-bearing)",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }

  console.log("=== 9) A ONE- OR TWO-BLOCK TOP DIFFERENCE IS PROPAGATION, NOT A FAILED NODE ===");
  {
    const heightsFetch =
      (base, heights, network = "stagenet") =>
      async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === "get_info") {
          const height = heights[new URL(url).hostname];
          if (height !== undefined) {
            return {
              ok: true,
              json: async () => ({ result: { status: "OK", height, synchronized: true, nettype: network } }),
            };
          }
        }
        return base(url, init);
      };
    const payment = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, txConfirmations: null });
    const noPayment = rpc({ txConfirmations: null });

    const ahead = await verifyRecovery(request(heightsFetch(payment, { "a.example": 121, "b.example": 123 })));
    okIf(
      ahead.complete === true &&
        ahead.failed.length === 0 &&
        ahead.transfers.length === 1 &&
        ahead.transfers[0].confirmations === 16,
      "a witness two blocks above the primary counts and keeps the primary's confirmations",
    );
    {
      const rows = Object.fromEntries(
        (ahead.transfers[0].agreedBy || []).map((row) => [row.operator, row.confirmations]),
      );
      const answers = Object.fromEntries((ahead.operatorReads || []).map((row) => [row.operator, row.confirmations]));
      okIf(
        rows.A === 16 && rows.B === 18 && answers.A === 16 && answers.B === 18,
        "an ahead witness reports its own confirmations in both per-operator lists: " +
          JSON.stringify({ rows, answers }),
      );
    }
    {
      const reversed = await verifyRecovery(
        request(heightsFetch(payment, { "a.example": 121, "b.example": 123 }), [
          { url: "https://b.example", operator: "B" },
          { url: "https://a.example", operator: "A" },
        ]),
      );
      const rows = Object.fromEntries(
        (reversed.transfers[0]?.agreedBy || []).map((row) => [row.operator, row.confirmations]),
      );
      okIf(
        reversed.complete === true && reversed.transfers[0]?.confirmations === 16 && rows.A === 16 && rows.B === 18,
        "the per-operator counts do not depend on which node is configured first",
      );
    }

    const aheadOne = await verifyRecovery(request(heightsFetch(payment, { "a.example": 121, "b.example": 122 })));
    okIf(
      aheadOne.complete === true && aheadOne.failed.length === 0 && aheadOne.transfers.length === 1,
      "a witness one block above the primary counts",
    );

    // THE ACCEPTANCE FOR EACH OPERATOR'S OWN CONFIRMATIONS. Block 995, a 0.05 XMR transfer, and two effective tops:
    // 1000/1001 and 1000/999. The test harness's `get_info` height is one above the effective top, so 1001/1002 and
    // 1001/1000 give those pairs. Both per-operator lists and the combined minimum are checked.
    {
      const acceptPayment = rpc({
        blockTxids: [T1],
        txs: { [T1]: fixture(ATOMIC_ACCEPT) },
        blockHeight: 995,
        txConfirmations: null,
      });
      const orders = {
        "A first": [
          { url: "https://a.example", operator: "A" },
          { url: "https://b.example", operator: "B" },
        ],
        "B first": [
          { url: "https://b.example", operator: "B" },
          { url: "https://a.example", operator: "A" },
        ],
      };
      const topCases = [
        {
          name: "tops 1000 and 1000",
          heights: { "a.example": 1001, "b.example": 1001 },
          rows: { A: 6, B: 6 },
          combined: 6,
        },
        {
          name: "tops 1000 and 1001",
          heights: { "a.example": 1001, "b.example": 1002 },
          rows: { A: 6, B: 7 },
          combined: 6,
        },
        {
          name: "tops 1000 and 999",
          heights: { "a.example": 1001, "b.example": 1000 },
          rows: { A: 6, B: 5 },
          combined: 5,
        },
      ];
      for (const rule of ["at-least", "exact"]) {
        for (const [order, nodes] of Object.entries(orders)) {
          for (const topCase of topCases) {
            const verdict = await verifyArrival({
              ...request(heightsFetch(acceptPayment, topCase.heights), nodes, {
                amountRule: rule,
                expectedAtomic: ATOMIC_ACCEPT,
              }),
            });
            const agreed = Object.fromEntries((verdict.agreedBy || []).map((row) => [row.operator, row.confirmations]));
            const answers = Object.fromEntries(
              (verdict.operatorAnswers || []).map((row) => [row.operator, row.confirmations]),
            );
            okIf(
              verdict.state === "arrived" &&
                verdict.seen === true &&
                verdict.confirmations === topCase.combined &&
                verdict.transfers.length === 1 &&
                verdict.transfers[0].confirmations === topCase.combined &&
                agreed.A === topCase.rows.A &&
                agreed.B === topCase.rows.B &&
                answers.A === topCase.rows.A &&
                answers.B === topCase.rows.B,
              `${rule}, ${order}, ${topCase.name}: each operator keeps its own confirmations and the combined count stays ${topCase.combined}: ` +
                JSON.stringify({
                  state: verdict.state,
                  combined: verdict.confirmations,
                  agreed,
                  answers,
                  failed: verdict.failed,
                  checked: verdict.checked,
                }),
            );
          }
        }
      }
    }

    const behind = await verifyRecovery(request(heightsFetch(payment, { "a.example": 121, "b.example": 119 })));
    okIf(
      behind.complete === true &&
        behind.failed.length === 0 &&
        behind.transfers.length === 1 &&
        behind.transfers[0].confirmations === 14,
      "a witness two blocks below the primary counts with its own lower confirmation count",
    );
    {
      const rows = Object.fromEntries(
        (behind.transfers[0].agreedBy || []).map((row) => [row.operator, row.confirmations]),
      );
      const answers = Object.fromEntries((behind.operatorReads || []).map((row) => [row.operator, row.confirmations]));
      okIf(
        rows.A === 16 && rows.B === 14 && answers.A === 16 && answers.B === 14,
        "a behind witness reports its own lower confirmations in both per-operator lists: " +
          JSON.stringify({ rows, answers }),
      );
    }

    const behindOne = await verifyRecovery(request(heightsFetch(payment, { "a.example": 121, "b.example": 120 })));
    okIf(
      behindOne.complete === true &&
        behindOne.failed.length === 0 &&
        behindOne.transfers.length === 1 &&
        behindOne.transfers[0].confirmations === 15,
      "a witness one block below the primary counts with its own lower confirmation count",
    );

    const behindThree = await verifyRecovery(request(heightsFetch(payment, { "a.example": 121, "b.example": 118 })));
    okIf(
      behindThree.complete === false &&
        behindThree.failed.some((failure) => failure.why === "witness-behind") &&
        behindThree.transfers.every((transfer) => !(transfer.operators || []).includes("B")),
      "a witness three blocks below the primary is still failed and not read",
    );

    const aheadThree = await verifyRecovery(request(heightsFetch(payment, { "a.example": 121, "b.example": 124 })));
    okIf(
      aheadThree.complete === false &&
        aheadThree.failed.some((failure) => failure.why === "witness-ahead") &&
        aheadThree.transfers.every((transfer) => !(transfer.operators || []).includes("B")),
      "a witness three blocks above the primary still leaves the read incomplete",
    );

    const shortSale = await verifyArrival({
      ...request(heightsFetch(payment, { "a.example": 121, "b.example": 119 }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
        minConfirmations: 16,
      }),
    });
    okIf(
      shortSale.state === "confirming" && shortSale.seen === false && shortSale.confirmations === 14,
      "a sale one block below the primary uses the lower confirmations and does not arrive early",
    );

    const emptyAhead = await verifyArrival({
      ...request(heightsFetch(noPayment, { "a.example": 121, "b.example": 123 }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(
      emptyAhead.absent === false && emptyAhead.state === "unknown",
      "an empty read with different tops is unknown, never absent",
    );

    const emptyEqual = await verifyArrival({
      ...request(heightsFetch(noPayment, { "a.example": 121, "b.example": 121 }), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
      }),
    });
    okIf(emptyEqual.absent === true, "an empty read with equal tops still reports absence");

    const four = [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
      { url: "https://c.example", operator: "C" },
      { url: "https://d.example", operator: "D" },
    ];
    const mainnet = await verifyRecovery(
      request(
        heightsFetch(
          payment,
          {
            "a.example": 121,
            "b.example": 122,
            "c.example": 119,
            "d.example": 121,
          },
          "mainnet",
        ),
        four,
        { address: MAINNET_ADDRESS, network: "mainnet" },
      ),
    );
    okIf(
      mainnet.complete === true &&
        mainnet.failed.length === 0 &&
        mainnet.transfers.length === 1 &&
        mainnet.transfers[0].operators.length === 4 &&
        mainnet.transfers[0].confirmations === 14,
      "four mainnet nodes within two blocks all count and keep the lowest confirmation count",
    );

    let witnessInfoCalls = 0;
    const moving = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "b.example") {
        witnessInfoCalls += 1;
        const height = witnessInfoCalls === 1 ? 121 : 122;
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height, synchronized: true, nettype: "stagenet" } }),
        };
      }
      return payment(url, init);
    };
    const moved = await verifyRecovery(request(moving));
    okIf(
      moved.complete === true &&
        moved.failed.length === 0 &&
        moved.transfers.length === 1 &&
        moved.topMoved === false &&
        witnessInfoCalls === 3,
      "a witness that moves one block during the read still counts",
    );

    // #554: THE PRIMARY'S TOP CAN MOVE DURING THE READ. A payment the chain covers stays arrived at the later
    // top; a movement beyond the tolerance or an empty range still leaves the answer unknown.
    const movingPrimary = (base, afterHeight) => {
      let calls = 0;
      return async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === "get_info" && new URL(url).hostname === "a.example") {
          calls += 1;
          const height = calls >= 3 ? afterHeight : 121;
          return {
            ok: true,
            json: async () => ({ result: { status: "OK", height, synchronized: true, nettype: "stagenet" } }),
          };
        }
        return base(url, init);
      };
    };
    const movedPrimary = await verifyArrival({
      ...request(movingPrimary(payment, 122), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
        minConfirmations: 16,
      }),
    });
    const movedPrimaryRow = (movedPrimary.agreedBy || []).find((row) => row.operator === "A");
    okIf(
      movedPrimary.state === "arrived" &&
        movedPrimary.confirmations === 16 &&
        movedPrimary.seen === true &&
        movedPrimaryRow &&
        movedPrimaryRow.confirmations === 17,
      "a primary that moves one block during the read keeps the covered sale arrived at the later top: " +
        JSON.stringify({
          state: movedPrimary.state,
          confirmations: movedPrimary.confirmations,
          seen: movedPrimary.seen,
          row: movedPrimaryRow,
          failed: movedPrimary.failed,
        }),
    );

    const movedPrimaryNoPayment = await verifyArrival({
      ...request(movingPrimary(noPayment, 122), undefined, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
    });
    okIf(
      movedPrimaryNoPayment.absent === false && movedPrimaryNoPayment.state === "unknown",
      "an empty read whose primary moves one block is unknown, never absent",
    );

    // #572: THE WITNESS POOL IS THE OTHER RACE. The block walk ends, the pool answer is empty, and a block is mined
    // before the witness can report it. A second height read makes that read unknown; it must never become absence.
    let witnessPoolInfo = 0;
    const movingWitnessPool = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "b.example") {
        witnessPoolInfo += 1;
        const height = witnessPoolInfo === 1 ? 121 : 122;
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height, synchronized: true, nettype: "stagenet" } }),
        };
      }
      return noPayment(url, init);
    };
    const movedWitnessNoPayment = await verifyArrival({
      ...request(movingWitnessPool, undefined, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE }),
    });
    okIf(
      movedWitnessNoPayment.absent === false &&
        movedWitnessNoPayment.state === "unknown" &&
        movedWitnessNoPayment.topMoved === true,
      "an empty witness read whose pool is followed by a new block is unknown, never absent: " +
        JSON.stringify({
          state: movedWitnessNoPayment.state,
          absent: movedWitnessNoPayment.absent,
          topMoved: movedWitnessNoPayment.topMoved,
          failed: movedWitnessNoPayment.failed,
        }),
    );

    const movedPrimaryTooFar = await verifyArrival({
      ...request(movingPrimary(payment, 124), undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
        minConfirmations: 16,
      }),
    });
    okIf(
      movedPrimaryTooFar.state !== "arrived",
      "a primary that moves three blocks during the read does not produce an arrived sale",
    );

    let witnessCalls = 0;
    const movingWitness = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "b.example") {
        witnessCalls += 1;
        const height = witnessCalls >= 2 ? 122 : 121;
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height, synchronized: true, nettype: "stagenet" } }),
        };
      }
      return payment(url, init);
    };
    const movedWitnessArrival = await verifyArrival({
      ...request(movingWitness, undefined, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE, minConfirmations: 16 }),
    });
    const movedWitnessRow = (movedWitnessArrival.agreedBy || []).find((row) => row.operator === "B");
    const movedWitnessAnswers = Object.fromEntries(
      (movedWitnessArrival.operatorAnswers || []).map((row) => [row.operator, row.confirmations]),
    );
    okIf(
      movedWitnessArrival.state === "arrived" &&
        movedWitnessArrival.confirmations === 16 &&
        movedWitnessRow &&
        movedWitnessRow.confirmations === 17 &&
        movedWitnessAnswers.A === 16 &&
        movedWitnessAnswers.B === 17,
      "a witness that moves one block contributes its own confirmation count and the lower combined count",
    );

    let primaryBoth = 0;
    let witnessBoth = 0;
    const movingBoth = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info") {
        const host = new URL(url).hostname;
        const height =
          host === "a.example" ? ((primaryBoth += 1) >= 3 ? 122 : 121) : (witnessBoth += 1) >= 2 ? 122 : 121;
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height, synchronized: true, nettype: "stagenet" } }),
        };
      }
      return payment(url, init);
    };
    const movedBoth = await verifyArrival({
      ...request(movingBoth, undefined, { amountRule: "exact", expectedAtomic: ATOMIC_QUOTE, minConfirmations: 16 }),
    });
    okIf(
      movedBoth.state === "arrived" && movedBoth.confirmations === 17,
      "both operators moving one block keep the covered sale arrived with the later common count",
    );

    // THE TWO NEW GUARDS MUST REDDEN WHEN REMOVED. The first restores the old height-moved refusal; the second
    // gives the witness the primary's top instead of its own.
    {
      const root = join(dirname(fileURLToPath(import.meta.url)), "..");
      const original = readFileSync(join(root, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
      const dir = mkdtempSync(join(tmpdir(), "sdk-arrival-top-mutations-"));
      try {
        const rewrite = (sourceText) =>
          sourceText.replace(
            /from\s+"(\.[^"]+)"/g,
            (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`,
          );
        const movedMutant = original.replace(
          "if (strictTop ? moved <= TOP_TOLERANCE && chainStable : chainStable) {",
          "if (false) {",
        );
        if (movedMutant === original) bad("the primary-movement anchor was not found");
        const first = join(dir, "arrival-height-moved.mjs");
        writeFileSync(first, rewrite(movedMutant), "utf8");
        const mutant = await import(pathToFileURL(first).href + "?v=mutations");
        const broken = await mutant.verifyArrival({
          ...request(movingPrimary(payment, 122), undefined, {
            amountRule: "exact",
            expectedAtomic: ATOMIC_QUOTE,
            minConfirmations: 16,
          }),
        });
        okIf(broken.state !== "arrived", "the old height-moved refusal reddens on the primary-movement case");

        const ownMutant = original.replace(
          "const observedTip = top;",
          "const observedTip = tipHeightRaw === null ? top : tipHeightRaw;",
        );
        if (ownMutant === original) bad("the per-operator confirmation anchor was not found");
        const second = join(dir, "arrival-row-top.mjs");
        writeFileSync(second, rewrite(ownMutant), "utf8");
        const oldRow = await import(pathToFileURL(second).href + "?v=mutations");
        const oldAhead = await oldRow.verifyRecovery(
          request(heightsFetch(payment, { "a.example": 121, "b.example": 123 })),
        );
        const oldRowB = (oldAhead.transfers[0]?.agreedBy || []).find((row) => row.operator === "B");
        okIf(
          oldRowB && oldRowB.confirmations === 16,
          "the old primary-top row assignment reddens on the ahead-witness case",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }

    const polls = [
      [121, 121],
      [121, 122],
      [122, 122],
      [123, 122],
      [123, 123],
    ];
    const expected = [16, 16, 17, 17, 18];
    let stable = true;
    for (let i = 0; i < polls.length; i += 1) {
      const verdict = await verifyRecovery(
        request(
          heightsFetch(payment, {
            "a.example": polls[i][0],
            "b.example": polls[i][1],
          }),
        ),
      );
      if (!(
        verdict.complete === true &&
        verdict.failed.length === 0 &&
        verdict.transfers.length === 1 &&
        verdict.transfers[0].operators.length === 2 &&
        verdict.transfers[0].confirmations === expected[i]
      )) {
        stable = false;
        bad(
          `poll ${i + 1} changed the state or confirmations: ${JSON.stringify({
            failed: verdict.failed,
            transfers: verdict.transfers.map((transfer) => ({
              operators: transfer.operators,
              confirmations: transfer.confirmations,
            })),
          })}`,
        );
      }
    }
    if (stable) ok("five polls around a fixed transfer keep both operators and raise confirmations with the tops");
  }

  console.log("=== 9b) THE MINER TRANSACTION IS READ WHEN IT PAYS THE ADDRESS ===");
  {
    const minerHash = "9".repeat(64);
    const minerTx = { ...fixture(ATOMIC_QUOTE), tx_hash: minerHash };
    const source = rpc({ blocks: { 105: [] }, miner: { 105: { tx: minerTx, hash: minerHash } } });
    const discovery = await readRecovery(
      request(source, undefined, { fromHeight: 105, toHeight: 105, spentStatus: false }),
    );
    const keys = { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS };
    const images =
      discovery.transfers && discovery.transfers[0]
        ? await createSweep().keyImages({ keys, arrival: discovery.transfers[0] })
        : [];
    const found = await readRecovery(
      request(source, undefined, { fromHeight: 105, toHeight: 105, spentStatus: false, keyImages: images }),
    );
    const transfer = found.transfers && found.transfers[0];
    okIf(
      found.complete === true &&
        transfer &&
        transfer.txid === minerHash &&
        found.receivedAtomic === ATOMIC_QUOTE.toString(),
      "a miner payment is read and counted once: " +
        JSON.stringify({ complete: found.complete, txid: transfer && transfer.txid, received: found.receivedAtomic }),
    );
    const legacy = await verifyArrivalLegacy({ ...request(source), expectedAtomic: ATOMIC_QUOTE });
    okIf(
      legacy.state === "arrived" && legacy.seen === true,
      "the legacy arrival path finds a miner payment: " + JSON.stringify({ state: legacy.state, seen: legacy.seen }),
    );
  }

  console.log("=== 10) THE PRE-WITHDRAWAL CHECK STAYS ON THE ARRIVAL RECORD ===");
  {
    const keys = { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS };
    const source = rpc({ blockTxids: [T1], txs: { [T1]: fixture(ATOMIC_QUOTE) } });
    const discovery = await verifyRecovery(request(source, undefined, { toHeight: 105 }));
    const transfer = discovery.transfers && discovery.transfers[0];
    const images = transfer ? await createSweep().keyImages({ keys, arrival: transfer }) : [];
    const arrived = await readRecovery({ ...request(source), toHeight: 105, keyImages: images, spentStatus: false });
    let seenImages = [];
    let statusCalls = 0;
    const status =
      (values, confirmations = 10, extra = {}, options = {}) =>
      async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/json_rpc"))
          return {
            ok: true,
            json: async () => ({ result: { status: "OK", height: 106, synchronized: options.synchronized !== false } }),
          };
        if (url.endsWith("/get_transactions")) {
          const hashes = body.txs_hashes || [];
          return {
            ok: true,
            json: async () => ({
              status: "OK",
              txs: hashes.map((txid) => ({ tx_hash: txid, block_height: 105, confirmations, in_pool: false })),
            }),
          };
        }
        if (url.endsWith("/is_key_image_spent")) {
          statusCalls += 1;
          seenImages = body.key_images || [];
          return { ok: true, json: async () => ({ status: "OK", ...extra, spent_status: values }) };
        }
        throw new Error("block request in the no-walk check: " + url);
      };
    const check = (values) =>
      readWithdrawalCheck({
        node: { url: "https://a.example", operator: "A" },
        arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
        keyImages: images,
        address: ADDRESS,
        network: "stagenet",
        minConfirmations: 10,
        fetch: status(values),
      });
    const unspent = await check([0]);
    okIf(
      unspent.complete === true &&
        unspent.withdrawalState === "unspent" &&
        unspent.transfers.length === 1 &&
        unspent.transfers[0].confirmations === 10 &&
        unspent.receivedAtomic === ATOMIC_QUOTE.toString(),
      "the arrival record answers unspent with no block request: " + JSON.stringify(unspent.failed),
    );
    const verdict = await verifyArrival({
      ...request(source),
      expectedAtomic: ATOMIC_QUOTE,
      amountRule: "exact",
      toHeight: 105,
    });
    okIf(
      verdict.state === "arrived" &&
        verdict.address === ADDRESS &&
        verdict.network === "stagenet" &&
        verdict.fromHeight === 100 &&
        verdict.toHeight === 105,
      "the arrival verdict carries the address, network and closed range it was read for: " +
        JSON.stringify({
          address: verdict.address,
          network: verdict.network,
          fromHeight: verdict.fromHeight,
          toHeight: verdict.toHeight,
        }),
    );
    const beforeUnsynced = statusCalls;
    const unsynced = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: status([0], 10, {}, { synchronized: false }),
    });
    okIf(
      unsynced.complete === false &&
        unsynced.withdrawalState === "unknown" &&
        unsynced.blocked === true &&
        unsynced.failed.some((failure) => failure.why === "not-synchronized") &&
        statusCalls === beforeUnsynced,
      "an unsynchronized node is unknown and receives no key images: " + JSON.stringify(unsynced.failed),
    );
    const beforeOff = statusCalls;
    const off = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      spentStatus: false,
      fetch: status([0]),
    });
    okIf(
      off.complete === false &&
        off.withdrawalState === "unknown" &&
        off.availableAtomic === null &&
        statusCalls === beforeOff,
      "spentStatus:false keeps the arrival check unknown and sends no key images: " + JSON.stringify(off.failed),
    );
    const wrongHeight = await readWithdrawalCheck({
      ...request(source),
      node: { url: "https://a.example", operator: "A" },
      arrival: { ...arrivalRecordOf(arrived, ATOMIC_QUOTE), toHeight: 106 },
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      fromHeight: 100,
      toHeight: 105,
      minConfirmations: 10,
      fetch: source,
    });
    okIf(
      wrongHeight.fromArrival === false && wrongHeight.complete === true,
      "an arrival record with another range is not used: " +
        JSON.stringify({
          fromArrival: wrongHeight.fromArrival,
          complete: wrongHeight.complete,
          failed: wrongHeight.failed,
        }),
    );

    // A STORED RECORD CAN REUSE ONE OUTPUT KEY IN TWO TRANSACTIONS. One key image cannot fund two outputs; the
    // selection must count the key once, not once per amount.
    {
      const reusedKey = "aa".repeat(32);
      const reusedImage = { keyImage: "bb".repeat(32), outputKey: reusedKey };
      const duplicateArrival = {
        state: "arrived",
        seen: true,
        signedAtomic: null,
        transfers: [
          { txid: T1, agreed: true, outputs: [{ key: reusedKey, amountAtomic: "100", amountVerified: true }] },
          { txid: T2, agreed: true, outputs: [{ key: reusedKey, amountAtomic: "200", amountVerified: true }] },
        ],
        address: ADDRESS,
        network: "stagenet",
        fromHeight: 105,
        toHeight: 106,
      };
      const duplicateFetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith("/json_rpc"))
          return { ok: true, json: async () => ({ result: { status: "OK", height: 107, synchronized: true } }) };
        if (url.endsWith("/get_transactions")) {
          const hashes = body.txs_hashes || [];
          return {
            ok: true,
            json: async () => ({
              status: "OK",
              txs: hashes.map((txid) => ({
                tx_hash: txid,
                block_height: txid === T1 ? 105 : 106,
                confirmations: 10,
                in_pool: false,
              })),
            }),
          };
        }
        if (url.endsWith("/is_key_image_spent")) {
          return { ok: true, json: async () => ({ status: "OK", spent_status: (body.key_images || []).map(() => 0) }) };
        }
        throw new Error("unexpected duplicate-key request: " + url);
      };
      const duplicate = await readWithdrawalCheck({
        node: { url: "https://a.example", operator: "A" },
        arrival: duplicateArrival,
        keyImages: [reusedImage],
        address: ADDRESS,
        network: "stagenet",
        minConfirmations: 10,
        fetch: duplicateFetch,
      });
      okIf(
        duplicate.fromArrival === true &&
          duplicate.receivedAtomic === "100" &&
          duplicate.unspentAtomic === "100" &&
          duplicate.availableAtomic === "100",
        "a reused output key is counted once in the arrival record: " +
          JSON.stringify({
            received: duplicate.receivedAtomic,
            unspent: duplicate.unspentAtomic,
            available: duplicate.availableAtomic,
          }),
      );
    }
    const extra = { keyImage: "de".repeat(32), outputKey: "be".repeat(32) };
    const extraRead = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: [...images, extra],
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: status([0]),
    });
    okIf(
      extraRead.complete === true && seenImages.length === 1 && seenImages[0] === images[0].keyImage,
      "an extra caller key image is not sent to the node: " + JSON.stringify(seenImages),
    );
    const low = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: status([0], 9),
    });
    okIf(
      low.complete === true &&
        low.withdrawalState === "unspent" &&
        low.availableAtomic === "0" &&
        low.unspentAtomic === ATOMIC_QUOTE.toString() &&
        low.transfers[0].confirmed === false,
      "a nine-confirmation output is unspent but not confirmed or available at ten",
    );
    const ambiguous = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/json_rpc"))
        return { ok: true, json: async () => ({ result: { status: "OK", height: 106, synchronized: true } }) };
      if (url.endsWith("/get_transactions")) {
        const hashes = body.txs_hashes || [];
        return {
          ok: true,
          json: async () => ({
            status: "OK",
            txs: hashes.map((txid) => ({ tx_hash: txid, block_height: 0, confirmations: 10, in_pool: false })),
          }),
        };
      }
      if (url.endsWith("/is_key_image_spent"))
        return { ok: true, json: async () => ({ status: "OK", spent_status: [0] }) };
      throw new Error("unexpected request " + url);
    };
    const ambiguousRead = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: ambiguous,
    });
    okIf(
      ambiguousRead.complete === false && ambiguousRead.withdrawalState === "unknown",
      "a zero-height transaction without an explicit pool marker is unknown",
    );
    const missing = async (url, init) => {
      JSON.parse(init.body);
      if (url.endsWith("/json_rpc"))
        return { ok: true, json: async () => ({ result: { status: "OK", height: 106, synchronized: true } }) };
      if (url.endsWith("/get_transactions")) return { ok: true, json: async () => ({ status: "OK", txs: [] }) };
      if (url.endsWith("/is_key_image_spent"))
        return { ok: true, json: async () => ({ status: "OK", spent_status: [0] }) };
      throw new Error("unexpected request " + url);
    };
    const missingRead = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: missing,
    });
    okIf(
      missingRead.complete === false && missingRead.withdrawalState === "unknown",
      "a missing arrival transaction is unknown",
    );
    const withdrawn = await check([1]);
    okIf(
      withdrawn.complete === true &&
        withdrawn.withdrawalState === "withdrawn" &&
        withdrawn.spentAtomic === ATOMIC_QUOTE.toString(),
      "a live 1 answers withdrawn from the arrival record",
    );
    const pending = await check([2]);
    okIf(
      pending.complete === true && pending.withdrawalState === "pending" && pending.transfers[0].pool === false,
      "a live 2 answers pending from the arrival record",
    );
    let infoCalls = 0;
    const moving = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/json_rpc")) {
        infoCalls += 1;
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height: infoCalls === 1 ? 106 : 107, synchronized: true } }),
        };
      }
      if (url.endsWith("/get_transactions")) {
        const hashes = body.txs_hashes || [];
        return {
          ok: true,
          json: async () => ({
            status: "OK",
            txs: hashes.map((txid) => ({ tx_hash: txid, block_height: 105, confirmations: 10, in_pool: false })),
          }),
        };
      }
      if (url.endsWith("/is_key_image_spent"))
        return { ok: true, json: async () => ({ status: "OK", spent_status: [0] }) };
      throw new Error("unexpected request " + url);
    };
    const movingRead = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: moving,
    });
    okIf(
      movingRead.complete === false &&
        movingRead.withdrawalState === "unknown" &&
        movingRead.availableAtomic === null &&
        infoCalls === 2 &&
        movingRead.failed.some((failure) => failure.why === "tip-moved"),
      "a tip that moves during spent status is unknown, not unspent: " + JSON.stringify(movingRead.failed),
    );
    const untrustedRead = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: status([1], 10, { untrusted: true }),
    });
    okIf(
      untrustedRead.complete === false &&
        untrustedRead.withdrawalState === "unknown" &&
        untrustedRead.availableAtomic === null &&
        Array.isArray(untrustedRead.spends) &&
        untrustedRead.spends.length === 0,
      "an untrusted spent-status answer is unknown, not withdrawn",
    );
    const longStatus = await check([0, 1]);
    okIf(
      longStatus.complete === false && longStatus.withdrawalState === "unknown",
      "a long spent-status list is unknown",
    );
    okIf(
      missingRead.availableAtomic === null && Array.isArray(missingRead.spends) && missingRead.spends.length === 0,
      "a failed no-walk answer keeps availableAtomic:null and an empty spends array",
    );
    const noRange = await readWithdrawalCheck({
      node: { url: "https://a.example", operator: "A" },
      keyImages: images,
      address: ADDRESS,
      network: "stagenet",
      minConfirmations: 10,
      fetch: status([0]),
    });
    okIf(
      noRange.availableAtomic === null && Array.isArray(noRange.spends) && noRange.spends.length === 0,
      "the no-range fallback keeps the same verdict shape",
    );
    const fallback = await readWithdrawalCheck({
      ...request(source),
      node: { url: "https://a.example", operator: "A" },
      arrival: { ...arrivalRecordOf(arrived, ATOMIC_QUOTE), state: "unknown", seen: false },
      keyImages: images,
      fromHeight: 100,
      toHeight: 105,
      address: ADDRESS,
      network: "stagenet",
      fetch: source,
    });
    okIf(
      fallback.fromArrival === false && fallback.complete === true && fallback.transfers.length === 1,
      "an incomplete arrival record falls back to the full read",
    );
    const noRecord = await readWithdrawalCheck({
      ...request(source),
      node: { url: "https://a.example", operator: "A" },
      arrival: null,
      keyImages: images,
      fromHeight: 100,
      toHeight: 105,
      address: ADDRESS,
      network: "stagenet",
      fetch: source,
    });
    okIf(
      noRecord.fromArrival === false && noRecord.complete === true && noRecord.transfers.length === 1,
      "a missing arrival record falls back to the full read",
    );
    // A trusted spend saved by one visit is replaced by the live 0 on the next: the resumed answer is unspent, not
    // withdrawn, and matches a read with nothing kept.
    const trustedSource = rpc({
      blockTxids: [T1],
      txs: { [T1]: fixture(ATOMIC_QUOTE) },
      spent: { [images[0].keyImage]: 1 },
    });
    const trusted = await readRecovery({
      ...request(trustedSource),
      toHeight: 105,
      keyImages: images,
      spentStatus: true,
    });
    const next = await readRecovery({
      ...request(source),
      toHeight: 105,
      keyImages: images,
      spentStatus: true,
      checkpoint: { read: () => trusted.checkpoint, save: () => {}, discard: () => {} },
    });
    okIf(
      trusted.complete === true &&
        trusted.withdrawalState === "withdrawn" &&
        next.complete === true &&
        next.withdrawalState === "unspent" &&
        next.spentAtomic === "0",
      "a kept trusted spend is replaced by the live spent status on the next read",
    );
    {
      const root = join(dirname(fileURLToPath(import.meta.url)), "..");
      const original = readFileSync(join(root, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
      const dir = mkdtempSync(join(tmpdir(), "sdk-withdrawal-height-mutations-"));
      try {
        const rewrite = (sourceText) =>
          sourceText.replace(
            /from\s+"(\.[^"]+)"/g,
            (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`,
          );
        const mutant = original.replace("|| height <= 0) {", "|| height < 0) {");
        if (mutant === original) bad("the height guard anchor was not found");
        const file = join(dir, "arrival-withdrawal-height.mjs");
        writeFileSync(file, rewrite(mutant), "utf8");
        const broken = await (
          await import(pathToFileURL(file).href + "?v=mutations")
        ).readWithdrawalCheck({
          node: { url: "https://a.example", operator: "A" },
          arrival: arrivalRecordOf(arrived, ATOMIC_QUOTE),
          keyImages: images,
          address: ADDRESS,
          network: "stagenet",
          minConfirmations: 10,
          fetch: ambiguous,
        });
        okIf(
          broken.withdrawalState !== "unknown",
          "removing the zero-height guard reddens the ambiguous transaction case",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }
  console.log("=== 11) MULTI-TRANSACTION PRE-WITHDRAWAL CHECK ===");
  {
    const keys = { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS };
    const t1 = fixture(3n, 0, R);
    const t2 = fixture(7n, 0, R + 1n);
    const source = rpc({ blocks: { 105: [T1], 106: [T2] }, txs: { [T1]: t1, [T2]: t2 } });
    const discovery = await readRecovery({ ...request(source), toHeight: 106 });
    const outputs = discovery.transfers.flatMap((transfer) => transfer.outputs);
    const images = await createSweep().keyImages({ keys, arrival: { outputs } });
    const arrived = await readRecovery({ ...request(source), toHeight: 106, keyImages: images, spentStatus: false });
    const check = (spentStatuses, { mode = "normal", confirmations = 10 } = {}) => {
      let requests = 0;
      const fetch = async (url, init) => {
        requests += 1;
        const body = JSON.parse(init.body);
        if (url.endsWith("/json_rpc"))
          return { ok: true, json: async () => ({ result: { status: "OK", height: 107, synchronized: true } }) };
        if (url.endsWith("/get_transactions")) {
          if (mode === "untrusted") return { ok: true, json: async () => ({ status: "OK", untrusted: true }) };
          if (mode === "busy") return { ok: true, json: async () => ({ status: "BUSY" }) };
          const hashes = body.txs_hashes || [];
          const rows = hashes.map((txid) => ({
            tx_hash: txid,
            block_height: mode === "remined" && txid === T2 ? 200 : txid === T1 ? 105 : 106,
            confirmations: mode === "remined" && txid === T2 ? 9 : confirmations,
            in_pool: mode === "pool" && txid === T2,
          }));
          return { ok: true, json: async () => ({ status: "OK", txs: mode === "missing" ? rows.slice(0, -1) : rows }) };
        }
        if (url.endsWith("/is_key_image_spent")) {
          return { ok: true, json: async () => ({ status: "OK", spent_status: spentStatuses }) };
        }
        throw new Error("unexpected request " + url);
      };
      return readWithdrawalCheck({
        node: { url: "https://a.example", operator: "A" },
        arrival: arrivalRecordOf(arrived, 10n),
        keyImages: images,
        address: ADDRESS,
        network: "stagenet",
        minConfirmations: 10,
        fetch,
      }).then((result) => ({ ...result, requests }));
    };
    const base = await check([0, 0]);
    okIf(
      base.complete === true &&
        base.withdrawalState === "unspent" &&
        base.receivedAtomic === "10" &&
        base.availableAtomic === "10" &&
        base.transfers.length === 2 &&
        base.requests <= 8 &&
        base.spends.length === 0,
      "two arrival transactions answer together with no block walk and at most eight requests: " +
        JSON.stringify(base.failed),
    );
    const partly = await check([1, 0]);
    okIf(
      partly.complete === true &&
        partly.withdrawalState === "partly-withdrawn" &&
        partly.spentAtomic === "3" &&
        partly.unspentAtomic === "7" &&
        partly.spends.length === 1,
      "one of two outputs spent answers partly-withdrawn",
    );
    const pool = await check([0, 0], { mode: "pool" });
    okIf(
      pool.complete === true && pool.withdrawalState === "pending" && pool.availableAtomic === "3",
      "a transfer back in the pool is pending, not unspent",
    );
    const remined = await check([0, 0], { mode: "remined" });
    okIf(
      remined.complete === true && remined.availableAtomic === "3" && remined.unspentAtomic === "10",
      "a transfer mined again at nine confirmations is not available at ten",
    );
    for (const [name, result] of [
      ["missing", await check([0, 0], { mode: "missing" })],
      ["untrusted", await check([0, 0], { mode: "untrusted" })],
      ["busy", await check([0, 0], { mode: "busy" })],
      ["short", await check([1])],
      ["long", await check([1, 0, 0])],
      ["value", await check([1, 3])],
    ]) {
      okIf(
        result.complete === false && result.withdrawalState === "unknown",
        `${name} transaction/status answer is unknown`,
      );
    }
  }
  console.log("=== 12) A REPLACED BLOCK CANNOT LEAVE A SPENT WITHDRAWAL ===");
  {
    const node = { url: "https://a.example", operator: "A" };
    const amount = 100_000_000_000n;
    const funding = fixture(amount);
    const discovery = await readRecovery({
      ...request(rpc({ blocks: { 6: [T1] }, txs: { [T1]: funding } }), [node]),
      fromHeight: 6,
      toHeight: 6,
    });
    const images = await createSweep().keyImages({
      keys: { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS },
      arrival: discovery.transfers[0],
    });
    const image = images[0].keyImage;
    const spendHash = "cd".repeat(32);
    const spendTx = {
      version: 2,
      unlock_time: 0,
      extra: [],
      vin: [{ key: { k_image: image } }],
      vout: [{ target: { key: "00".repeat(32) } }],
    };
    const store = () => {
      let record = null;
      return {
        get record() {
          return record;
        },
        read() {
          return record;
        },
        save(next) {
          record = next;
        },
        discard() {
          record = null;
        },
      };
    };
    const source = ({ status = 0, replaceAt = "pool", short = false } = {}) => {
      const blocks = { 6: [T1], 7: replaceAt === "before" ? [] : [spendHash] };
      const base = rpc({ blocks, txs: { [T1]: funding, [spendHash]: spendTx }, spent: { [image]: status } });
      return async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === "get_info")
          return {
            ok: true,
            json: async () => ({
              result: { status: "OK", height: 8, synchronized: true, nettype: "stagenet" },
            }),
          };
        if (url.endsWith("/get_transaction_pool_hashes") && replaceAt === "pool") blocks[7] = [];
        if (url.endsWith("/is_key_image_spent")) {
          if (replaceAt === "status") blocks[7] = [];
          if (short) return { ok: true, json: async () => ({ status: "OK", spent_status: [] }) };
        }
        return base(url, init);
      };
    };
    const read = (sourceImpl, checkpoint = undefined, toHeight = 7, spentStatus = true) =>
      readRecovery({
        node,
        address: ADDRESS,
        viewSecret: VIEW,
        spendPub: SPEND_PUB,
        fromHeight: 6,
        toHeight,
        blockRead: "single",
        keyImages: images,
        checkpoint,
        spentStatus,
        fetch: sourceImpl,
      });
    const goneAtPool = store();
    const gonePool = await read(source({ replaceAt: "pool" }), goneAtPool);
    okIf(
      gonePool.complete === false &&
        gonePool.withdrawalState === "unknown" &&
        gonePool.spends.every((spend) => spend.keyImage !== image) &&
        gonePool.checkpoint &&
        gonePool.checkpoint.spends.every((spend) => spend.keyImage !== image) &&
        goneAtPool.record &&
        goneAtPool.record.spends.every((spend) => spend.keyImage !== image),
      "a block replaced at the pool request leaves the withdrawal unknown and both checkpoints clean",
    );
    const goneAtStatus = store();
    const goneStatus = await read(source({ replaceAt: "status" }), goneAtStatus);
    okIf(
      goneStatus.complete === false &&
        goneStatus.withdrawalState === "unknown" &&
        goneStatus.spends.every((spend) => spend.keyImage !== image) &&
        goneStatus.checkpoint &&
        goneStatus.checkpoint.spends.every((spend) => spend.keyImage !== image) &&
        goneAtStatus.record &&
        goneAtStatus.record.spends.every((spend) => spend.keyImage !== image),
      "a block replaced at the spent-status request leaves the withdrawal unknown and both checkpoints clean",
    );
    const after = await read(source({ replaceAt: "pool" }), goneAtPool);
    okIf(
      after.complete === true &&
        after.withdrawalState === "unspent" &&
        after.spentAtomic === "0" &&
        after.unspentAtomic === amount.toString(),
      "the next read with the clean checkpoint is unspent",
    );
    const bare = await read(source({ replaceAt: "before" }));
    okIf(
      bare.complete === true &&
        bare.withdrawalState === "unspent" &&
        bare.spentAtomic === "0" &&
        bare.unspentAtomic === amount.toString(),
      "a read with nothing kept agrees with the resumed read",
    );
    const pending = await read(source({ status: 2 }));
    okIf(
      pending.complete === true &&
        pending.withdrawalState === "pending" &&
        pending.spends.length === 1 &&
        pending.spends[0].pool === true,
      "a replaced block whose spend is back in the pool is pending",
    );
    const visit = store();
    const first = await read(source({ status: 1 }), visit, 6);
    okIf(
      first.complete === true &&
        first.withdrawalState === "withdrawn" &&
        first.checkpoint &&
        first.checkpoint.spends.some((spend) => spend.keyImage === image),
      "a confirmed spend is kept at the closing block",
    );
    const resumed = await read(source({ replaceAt: "before" }), visit);
    okIf(
      resumed.complete === true &&
        resumed.withdrawalState === "unspent" &&
        resumed.spentAtomic === "0" &&
        resumed.unspentAtomic === amount.toString(),
      "a resumed read drops a spend the replaced block no longer has",
    );
    const confirmed = await read(source({ status: 1 }));
    okIf(
      confirmed.complete === true &&
        confirmed.withdrawalState === "withdrawn" &&
        confirmed.spentAtomic === amount.toString() &&
        confirmed.unspentAtomic === "0",
      "an unreplaced block still answers withdrawn",
    );
    let statusRequests = 0;
    const offSource = source({ status: 1 });
    const off = await read(
      async (url, init) => {
        if (url.endsWith("/is_key_image_spent")) statusRequests += 1;
        return offSource(url, init);
      },
      undefined,
      7,
      false,
    );
    okIf(
      off.complete === true &&
        off.withdrawalState === "withdrawn" &&
        off.spentAtomic === amount.toString() &&
        statusRequests === 0,
      "a block-derived read with spent status off sends no key image and still answers withdrawn",
    );
    const short = await read(source({ short: true }));
    okIf(short.complete === false && short.withdrawalState === "unknown", "a short status list is a failed read");
    const secondFunding = fixture(amount, 0, R + 1n);
    const twoDiscovery = await readRecovery({
      ...request(rpc({ blocks: { 5: [T1], 6: [T2] }, txs: { [T1]: funding, [T2]: secondFunding } }), [node]),
      fromHeight: 5,
      toHeight: 6,
    });
    const twoImages = await createSweep().keyImages({
      keys: { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS },
      arrival: { outputs: twoDiscovery.transfers.flatMap((transfer) => transfer.outputs) },
    });
    const twoSpendImage = twoImages[0].keyImage;
    const twoSpendTx = {
      version: 2,
      unlock_time: 0,
      extra: [],
      vin: [{ key: { k_image: twoSpendImage } }],
      vout: [{ target: { key: "00".repeat(32) } }],
    };
    const two = await readRecovery({
      node,
      address: ADDRESS,
      viewSecret: VIEW,
      spendPub: SPEND_PUB,
      blockRead: "single",
      fromHeight: 5,
      toHeight: 7,
      keyImages: twoImages,
      fetch: rpc({
        blocks: { 5: [T1], 6: [T2], 7: [spendHash] },
        txs: { [T1]: funding, [T2]: secondFunding, [spendHash]: twoSpendTx },
        spent: { [twoSpendImage]: 1 },
      }),
    });
    okIf(
      two.complete === true &&
        two.withdrawalState === "partly-withdrawn" &&
        two.spentAtomic === amount.toString() &&
        two.unspentAtomic === amount.toString() &&
        two.spends.length === 1,
      "one of two outputs spent, the other status 0, answers partly-withdrawn",
    );
  }
  console.log("=== 13) PRE-WITHDRAWAL CHECK ACCEPTANCE ===");
  {
    const keys = { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS };
    const amountA = 3n;
    const amountB = 7n;
    const txA = fixture(amountA, 0, R);
    const txB = fixture(amountB, 0, R + 1n);
    const source = rpc({ blocks: { 995: [T1], 996: [T2] }, txs: { [T1]: txA, [T2]: txB }, infoHeight: 1001 });
    const discovery = await readRecovery({ ...request(source), fromHeight: 995, toHeight: 996 });
    const outputs = discovery.transfers.flatMap((transfer) => transfer.outputs);
    const images = await createSweep().keyImages({ keys, arrival: { outputs } });
    const arrived = await readRecovery({
      ...request(source),
      fromHeight: 995,
      toHeight: 996,
      keyImages: images,
      spentStatus: false,
    });
    const arrival = arrivalRecordOf(arrived, 10n);
    const laterTx = fixture(5n, 0, R + 2n);
    const fullSource = rpc({
      blocks: { 995: [T1], 996: [T2], 997: [T3] },
      txs: { [T1]: txA, [T2]: txB, [T3]: laterTx },
      infoHeight: 1002,
    });
    const allDiscovery = await readRecovery({ ...request(fullSource), fromHeight: 995, toHeight: 997 });
    const allOutputs = allDiscovery.transfers.flatMap((transfer) => transfer.outputs);
    const allImages = await createSweep().keyImages({ keys, arrival: { outputs: allOutputs } });
    const threeArrived = await readRecovery({
      ...request(fullSource),
      fromHeight: 995,
      toHeight: 997,
      keyImages: allImages,
      spentStatus: false,
    });
    const threeArrival = arrivalRecordOf(threeArrived, 10n);
    const openArrived = await readRecovery({
      ...request(source),
      fromHeight: 995,
      keyImages: images,
      spentStatus: false,
    });
    const openArrival = arrivalRecordOf(openArrived, 10n);
    const node = { url: "https://a.example", operator: "Ninsei" };
    okIf(
      discovery.complete === true && outputs.length === 2 && arrived.complete === true,
      "the two-output arrival record is available for the pre-withdrawal check",
    );

    const check = async ({
      statuses = [0, 0],
      txMode = "ok",
      spentMode = "ok",
      infoMode = "ok",
      confirmations = {},
      heights = {},
      pool = new Set(),
      keyImages = images,
      arrivalRecord = arrival,
    } = {}) => {
      const requests = [];
      const fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        requests.push({ path: new URL(url).pathname, method: body.method || null, keyImages: body.key_images || null });
        if (url.endsWith("/json_rpc"))
          return {
            ok: true,
            json: async () => ({
              result: {
                status: "OK",
                height: 1003,
                synchronized: true,
                ...(infoMode === "untrusted" ? { untrusted: true } : {}),
              },
            }),
          };
        if (url.endsWith("/get_transactions")) {
          if (txMode === "fail") return { ok: false, status: 503 };
          if (txMode === "status") return { ok: true, json: async () => ({ status: "Failed" }) };
          if (txMode === "untrusted")
            return { ok: true, json: async () => ({ status: "OK", untrusted: true, txs: [] }) };
          const hashes = body.txs_hashes || [];
          let rows = hashes.map((txid) => {
            const inPool = pool.has(txid);
            return {
              tx_hash: txid,
              block_height: inPool ? null : (heights[txid] ?? (txid === T1 ? 995 : 996)),
              confirmations: inPool ? 0 : (confirmations[txid] ?? 10),
              in_pool: inPool,
            };
          });
          if (txMode === "missing") rows = rows.slice(0, -1);
          if (txMode === "other")
            rows = rows.map((row, index) => (index === 0 ? { ...row, tx_hash: "ee".repeat(32) } : row));
          return { ok: true, json: async () => ({ status: "OK", txs: rows }) };
        }
        if (url.endsWith("/is_key_image_spent")) {
          if (spentMode === "fail") return { ok: false, status: 503 };
          if (spentMode === "status") return { ok: true, json: async () => ({ status: "BUSY" }) };
          if (spentMode === "untrusted")
            return { ok: true, json: async () => ({ status: "OK", untrusted: true, spent_status: statuses }) };
          let values = statuses;
          if (spentMode === "short") values = values.slice(0, -1);
          if (spentMode === "long") values = [...values, 0];
          if (spentMode === "value") values = [3, ...values.slice(1)];
          return { ok: true, json: async () => ({ status: "OK", spent_status: values }) };
        }
        throw new Error("block request in the pre-withdrawal check: " + url);
      };
      const verdict = await readWithdrawalCheck({
        node,
        arrival: arrivalRecord,
        keyImages,
        address: ADDRESS,
        network: "stagenet",
        minConfirmations: 10,
        fetch,
      });
      return { verdict, requests };
    };
    const hasBlock = (requests) =>
      requests.some(
        (req) => req.path.endsWith("/get_block") || (req.path.endsWith("/json_rpc") && req.method === "get_block"),
      );
    const shape = (verdict) =>
      verdict.fromArrival === true &&
      verdict.through === null &&
      [
        "complete",
        "failed",
        "transfers",
        "spends",
        "withdrawalState",
        "spentAtomic",
        "unspentAtomic",
        "availableAtomic",
      ].every((field) => Object.hasOwn(verdict, field)) &&
      Array.isArray(verdict.failed) &&
      Array.isArray(verdict.spends) &&
      verdict.transfers.every(
        (transfer) =>
          ["confirmations", "pool", "locked", "unlock"].every((field) => Object.hasOwn(transfer, field)) &&
          Array.isArray(transfer.outputs) &&
          transfer.outputs.every(
            (output) =>
              typeof output.key === "string" &&
              typeof output.derivation === "string" &&
              typeof output.amountAtomic === "string" &&
              typeof output.amountVerified === "boolean",
          ),
      );

    const openWindow = await check({ arrivalRecord: openArrival });
    // THE FIRST ARRIVED ANSWER, not the later read that saw the further payment. The later 5 is in the chain but not
    // in this record; the check must still answer 10, as it did when #600 closed.
    const firstThree = {
      ...threeArrival,
      transfers: threeArrival.transfers.filter((transfer) => transfer.txid !== T3),
    };
    const closedWindow = await check({
      statuses: [0, 0],
      keyImages: allImages,
      arrivalRecord: firstThree,
      heights: { [T3]: 997 },
    });
    okIf(
      openWindow.verdict.complete === true &&
        closedWindow.verdict.complete === true &&
        closedWindow.verdict.receivedAtomic === "10" &&
        !hasBlock(openWindow.requests) &&
        !hasBlock(closedWindow.requests) &&
        openWindow.requests.length <= 8 &&
        closedWindow.requests.length <= 8 &&
        openWindow.verdict.receivedAtomic === "10" &&
        openWindow.verdict.spentAtomic === "0" &&
        openWindow.verdict.unspentAtomic === "10" &&
        openWindow.verdict.availableAtomic === "10" &&
        shape(openWindow.verdict) &&
        shape(closedWindow.verdict),
      "an open two-transaction record and a closed first-answer record both read no blocks and send at most eight requests",
    );
    const partly = await check({ statuses: [1, 0] });
    okIf(
      partly.verdict.complete === true &&
        partly.verdict.withdrawalState === "partly-withdrawn" &&
        partly.verdict.spentAtomic === "3" &&
        partly.verdict.unspentAtomic === "7" &&
        partly.verdict.availableAtomic === "7" &&
        shape(partly.verdict),
      "the 3 spent in a block gives partly-withdrawn 3/7/7",
    );
    const before = await check({ statuses: [1, 0], arrivalRecord: openArrival });
    const after = await check({ statuses: [1, 0], arrivalRecord: arrival });
    okIf(
      before.verdict.withdrawalState === "partly-withdrawn" &&
        after.verdict.withdrawalState === "partly-withdrawn" &&
        shape(before.verdict) &&
        shape(after.verdict),
      "a block spend answers partly-withdrawn for an open and a closed arrival record",
    );
    const poolSpend = await check({ statuses: [2, 0] });
    okIf(
      poolSpend.verdict.withdrawalState === "pending" &&
        poolSpend.verdict.spentAtomic === "3" &&
        poolSpend.verdict.unspentAtomic === "7" &&
        poolSpend.verdict.availableAtomic === "7" &&
        shape(poolSpend.verdict),
      "a pool spend gives pending 3/7/7",
    );
    const allSpent = await check({ statuses: [1, 1] });
    okIf(
      allSpent.verdict.withdrawalState === "withdrawn" &&
        allSpent.verdict.spentAtomic === "10" &&
        allSpent.verdict.unspentAtomic === "0" &&
        allSpent.verdict.availableAtomic === "0" &&
        shape(allSpent.verdict),
      "both outputs spent gives withdrawn 10/0/0",
    );
    const later = await check({ arrivalRecord: { ...threeArrival, state: "over", seen: false }, keyImages: allImages });
    okIf(
      later.verdict.receivedAtomic === "10" &&
        shape(later.verdict) &&
        !later.verdict.transfers.some((transfer) => transfer.txid === T3),
      "a payment that arrived after the arrival read is not part of this check",
    );
    const firstCheck = await check();
    const secondCheck = await check({ statuses: [2, 0] });
    okIf(
      firstCheck.verdict.withdrawalState === "unspent" &&
        secondCheck.verdict.withdrawalState === "pending" &&
        shape(firstCheck.verdict) &&
        shape(secondCheck.verdict),
      "the same kept record answers pending after another client's pool spend",
    );

    const full = await readRecovery({
      ...request(fullSource),
      fromHeight: 995,
      toHeight: 997,
      keyImages: allImages,
      spentStatus: true,
      minConfirmations: 10,
    });
    const transfersView = (verdict) =>
      JSON.stringify(
        verdict.transfers.map((transfer) => ({
          txid: transfer.txid,
          height: transfer.height,
          blockHash: transfer.blockHash,
          confirmations: transfer.confirmations,
          pool: transfer.pool,
          locked: transfer.locked,
          unlock: transfer.unlock,
          outputs: (transfer.outputs || []).map((output) => ({
            key: output.key,
            index: output.index,
            amountAtomic: output.amountAtomic,
            amountVerified: output.amountVerified,
          })),
        })),
      );
    const fallbackRecords = [
      ["nothing kept", null],
      ["an empty record", { state: "unknown", seen: false }],
      ["an incomplete record", { ...arrival, state: "unknown", seen: false }],
      ["another swap's record", { ...arrival, address: MAINNET_ADDRESS }],
    ];
    for (const [name, record] of fallbackRecords) {
      const fallback = await readWithdrawalCheck({
        ...request(fullSource),
        node,
        arrival: record,
        keyImages: allImages,
        address: ADDRESS,
        network: "stagenet",
        fromHeight: 995,
        toHeight: 997,
        spentStatus: true,
        minConfirmations: 10,
      });
      okIf(
        fallback.fromArrival === false &&
          fallback.complete === full.complete &&
          fallback.receivedAtomic === full.receivedAtomic &&
          fallback.spentAtomic === full.spentAtomic &&
          fallback.unspentAtomic === full.unspentAtomic &&
          fallback.availableAtomic === full.availableAtomic &&
          fallback.withdrawalState === full.withdrawalState &&
          transfersView(fallback) === transfersView(full),
        `${name} falls back to the full read over the same range and transfers`,
      );
    }
    const disabledFallback = await readWithdrawalCheck({
      ...request(fullSource),
      node,
      arrival: null,
      keyImages: allImages,
      address: ADDRESS,
      network: "stagenet",
      fromHeight: 995,
      toHeight: 997,
      spentStatus: false,
      minConfirmations: 10,
    });
    okIf(
      disabledFallback.complete === false &&
        disabledFallback.withdrawalState === "unknown" &&
        disabledFallback.fromArrival === false &&
        disabledFallback.failed.some((failure) => failure.why === "spent-status-disabled"),
      "spentStatus:false keeps the block fallback unknown: " + JSON.stringify(disabledFallback.failed),
    );
    // AN OUTPUT ONLY ONE OPERATOR REPORTED IS NOT ON THE FAST PATH. The 7 is unagreed here; counting it would make the
    // check answer 10 from the arrival verdict instead of reading the chain, which sees the real 15.
    const unagreedRecord = {
      ...arrival,
      transfers: arrival.transfers.map((transfer, index) => ({
        ...transfer,
        agreed: index === 0,
      })),
    };
    const unagreedCheck = await readWithdrawalCheck({
      ...request(fullSource),
      node,
      arrival: unagreedRecord,
      keyImages: allImages,
      address: ADDRESS,
      network: "stagenet",
      fromHeight: 995,
      toHeight: 997,
      spentStatus: true,
      minConfirmations: 10,
    });
    okIf(
      unagreedCheck.fromArrival === false && unagreedCheck.receivedAtomic === full.receivedAtomic,
      `an unagreed arrival output fell through to the full read: ${JSON.stringify({
        fromArrival: unagreedCheck.fromArrival,
        received: unagreedCheck.receivedAtomic,
      })}`,
    );

    const nine = await check({ confirmations: { [T2]: 9 } });
    const ten = await check({ confirmations: { [T2]: 10 } });
    const gone = await check({ txMode: "missing" });
    const backPool = await check({ pool: new Set([T2]) });
    const remined = await check({ heights: { [T2]: 200 }, confirmations: { [T2]: 9 } });
    const reminedRow = remined.verdict.transfers.find((transfer) => transfer.txid === T2);
    okIf(
      nine.verdict.spentAtomic === "0" &&
        nine.verdict.unspentAtomic === "10" &&
        nine.verdict.availableAtomic === "3" &&
        ten.verdict.spentAtomic === "0" &&
        ten.verdict.unspentAtomic === "10" &&
        ten.verdict.availableAtomic === "10" &&
        gone.verdict.complete === false &&
        gone.verdict.withdrawalState === "unknown" &&
        backPool.verdict.spentAtomic === "0" &&
        backPool.verdict.unspentAtomic === "10" &&
        backPool.verdict.availableAtomic === "3" &&
        backPool.verdict.transfers.some((transfer) => transfer.txid === T2 && transfer.pool === true) &&
        remined.verdict.spentAtomic === "0" &&
        remined.verdict.unspentAtomic === "10" &&
        remined.verdict.availableAtomic === "3" &&
        reminedRow &&
        reminedRow.height === 200 &&
        reminedRow.confirmations === 9,
      "the chain now decides availability: 9 confirms 0/10/3, 10 confirms 0/10/10, gone unknown, pool 0/10/3, remined 0/10/3 at height 200",
    );

    for (const [name, options] of [
      ["info failure", { infoMode: "untrusted" }],
      ["transaction failure", { txMode: "fail" }],
      ["transaction status", { txMode: "status" }],
      ["untrusted transaction", { txMode: "untrusted" }],
      ["a transaction left out", { txMode: "missing" }],
      ["another transaction", { txMode: "other" }],
      ["spent failure", { spentMode: "fail" }],
      ["spent busy", { spentMode: "status" }],
      ["untrusted spent", { spentMode: "untrusted" }],
      ["a short spent list", { spentMode: "short" }],
      ["a long spent list", { spentMode: "long" }],
      ["a status outside 0..2", { spentMode: "value" }],
    ]) {
      const broken = await check(options);
      okIf(
        broken.verdict.complete === false &&
          broken.verdict.withdrawalState === "unknown" &&
          broken.verdict.availableAtomic === null &&
          broken.verdict.spends.length === 0,
        `${name} makes the whole check unknown`,
      );
    }

    const spend = await check({ statuses: [1, 0] });
    const spendRow = spend.verdict.spends[0];
    okIf(
      shape(spend.verdict) &&
        spendRow &&
        spendRow.source === "spent-status" &&
        spendRow.txid === null &&
        spendRow.height === null &&
        spendRow.blockHash === null &&
        typeof spendRow.keyImage === "string" &&
        typeof spendRow.outputKey === "string",
      "the answer keeps the declared shape and a trusted spend names only its key image",
    );
    const onlyNode = spend.requests.filter((req) => req.path.endsWith("/is_key_image_spent"));
    const downSpent = await check({ spentMode: "fail" });
    okIf(
      onlyNode.length === 1 &&
        onlyNode[0].keyImages.length === 2 &&
        !hasBlock(spend.requests) &&
        downSpent.verdict.complete === false &&
        downSpent.requests.every(
          (req) =>
            req.path.endsWith("/is_key_image_spent") ||
            req.path.endsWith("/get_transactions") ||
            (req.path.endsWith("/json_rpc") && req.method === "get_info"),
        ),
      "the selected node receives the two key images once, and a non-answering node receives no second-node request",
    );
    // The check takes exactly one node: the caller's selected trusted node. The site's "only other nodes" choice is a
    // client selection rule, not a second list inside this API; the request log above proves no other node is called.
  }
  console.log("=== 14) EVERY OUTPUT ACCEPTED BY THE ARRIVAL ANSWER IS COUNTED ===");
  {
    const keys = { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS };
    const amountA = ATOMIC_QUOTE;
    const amountB = 10_000_000_000n; // 0.01 XMR, accepted after the output that reaches the signed 0.30
    const txA = fixture(amountA, 0, R);
    const txB = fixture(amountB, 0, R + 1n);
    const source = rpc({ blocks: { 995: [T1], 996: [T2] }, txs: { [T1]: txA, [T2]: txB }, infoHeight: 1001 });
    const discovery = await readRecovery({ ...request(source), fromHeight: 995, toHeight: 996 });
    const outputs = discovery.transfers.flatMap((transfer) => transfer.outputs);
    const images = await createSweep().keyImages({ keys, arrival: { outputs } });
    const arrived = await readRecovery({
      ...request(source),
      fromHeight: 995,
      toHeight: 996,
      keyImages: images,
      spentStatus: false,
    });
    const fetchFor = (statuses, requests) => async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ path: new URL(url).pathname, method: body.method || null });
      if (url.endsWith("/json_rpc")) {
        return { ok: true, json: async () => ({ result: { status: "OK", height: 1003, synchronized: true } }) };
      }
      if (url.endsWith("/get_transactions")) {
        const hashes = body.txs_hashes || [];
        return {
          ok: true,
          json: async () => ({
            status: "OK",
            txs: hashes.map((txid) => ({
              tx_hash: txid,
              block_height: txid === T1 || txid === T4 ? 995 : 996,
              confirmations: 10,
              in_pool: false,
            })),
          }),
        };
      }
      if (url.endsWith("/is_key_image_spent")) {
        const values = (body.key_images || []).map((_, index) => statuses[index] ?? 0);
        return { ok: true, json: async () => ({ status: "OK", spent_status: values }) };
      }
      throw new Error("block request in the accepted-output check: " + url);
    };
    const check = async (amountRule, statuses, arrivalRecord = arrived, keyImages = images) => {
      const requests = [];
      const verdict = await readWithdrawalCheck({
        node: { url: "https://a.example", operator: "A" },
        arrival: { ...arrivalRecordOf(arrivalRecord, amountA), amountRule, amountComparison: "over" },
        keyImages,
        address: ADDRESS,
        network: "stagenet",
        minConfirmations: 10,
        fetch: fetchFor(statuses, requests),
      });
      return { verdict, requests };
    };
    const expected = (amountA + amountB).toString();
    for (const amountRule of ["sale-105", "at-least"]) {
      const before = await check(amountRule, [0, 0]);
      const after = await check(amountRule, [1, 0]);
      const hasBlock = before.requests.some(
        (req) => req.path.endsWith("/get_block") || (req.path.endsWith("/json_rpc") && req.method === "get_block"),
      );
      okIf(
        before.verdict.complete === true &&
          before.verdict.receivedAtomic === expected &&
          before.verdict.availableAtomic === expected &&
          before.verdict.unspentAtomic === expected &&
          after.verdict.complete === true &&
          after.verdict.withdrawalState === "partly-withdrawn" &&
          after.verdict.receivedAtomic === expected &&
          after.verdict.spentAtomic === amountA.toString() &&
          after.verdict.unspentAtomic === amountB.toString() &&
          after.verdict.availableAtomic === amountB.toString() &&
          !hasBlock &&
          before.requests.length <= 6 &&
          after.requests.length <= 6,
        `${amountRule}: the output after the signed amount is counted, available and partly withdrawn when spent`,
      );
    }
    // THE SAME SHAPE IN ONE TRANSACTION: two outputs to the watched address, 0.30 and 0.01. This exercises the inner
    // output loop and the single-tx request budget, not only the outer transfer loop.
    {
      const oneTx = fixtureOutputs([amountA, amountB], R + 2n);
      const oneSource = rpc({ blocks: { 995: [T4] }, txs: { [T4]: oneTx }, infoHeight: 1001 });
      const oneDiscovery = await readRecovery({ ...request(oneSource), fromHeight: 995, toHeight: 995 });
      const oneOutputs = oneDiscovery.transfers.flatMap((transfer) => transfer.outputs);
      const oneImages = await createSweep().keyImages({ keys, arrival: { outputs: oneOutputs } });
      const oneArrived = await readRecovery({
        ...request(oneSource),
        fromHeight: 995,
        toHeight: 995,
        keyImages: oneImages,
        spentStatus: false,
      });
      okIf(
        oneDiscovery.transfers.length === 1 && oneDiscovery.transfers[0].outputs.length === 2,
        "one transaction carries two accepted outputs to the watched address",
      );
      for (const amountRule of ["sale-105", "at-least"]) {
        const before = await check(amountRule, [0, 0], oneArrived, oneImages);
        const after = await check(amountRule, [1, 0], oneArrived, oneImages);
        const hasBlock = before.requests.some(
          (req) => req.path.endsWith("/get_block") || (req.path.endsWith("/json_rpc") && req.method === "get_block"),
        );
        okIf(
          before.verdict.complete === true &&
            before.verdict.receivedAtomic === expected &&
            before.verdict.availableAtomic === expected &&
            before.verdict.unspentAtomic === expected &&
            after.verdict.complete === true &&
            after.verdict.withdrawalState === "partly-withdrawn" &&
            after.verdict.receivedAtomic === expected &&
            after.verdict.spentAtomic === amountA.toString() &&
            after.verdict.unspentAtomic === amountB.toString() &&
            after.verdict.availableAtomic === amountB.toString() &&
            !hasBlock &&
            before.requests.length <= 6 &&
            after.requests.length <= 6,
          `${amountRule}: both outputs of one transaction are counted, available and partly withdrawn when the first is spent`,
        );
      }
    }
    // A BREAKING RUN: force the later-answer cutoff onto the first arrived answer and require the accepted output to
    // disappear. The mutation runs on a copy; the source under test is untouched.
    {
      const root = join(dirname(fileURLToPath(import.meta.url)), "..");
      const original = readFileSync(join(root, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
      const dir = mkdtempSync(join(tmpdir(), "sdk-withdrawal-accepted-outputs-mutations-"));
      try {
        const mutant = original.replace(
          'const laterAnswer = arrivalOuter.state === "over";',
          "const laterAnswer = true;",
        );
        if (mutant === original) bad("the accepted-output cutoff anchor was not found");
        else {
          const rewrite = (sourceText) =>
            sourceText.replace(
              /from\s+"(\.[^"]+)"/g,
              (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`,
            );
          const file = join(dir, "arrival-withdrawal-accepted-outputs.mjs");
          writeFileSync(file, rewrite(mutant), "utf8");
          const broken = await (
            await import(pathToFileURL(file).href + "?v=mutations")
          ).readWithdrawalCheck({
            node: { url: "https://a.example", operator: "A" },
            arrival: { ...arrivalRecordOf(arrived, amountA), amountRule: "sale-105", amountComparison: "over" },
            keyImages: images,
            address: ADDRESS,
            network: "stagenet",
            minConfirmations: 10,
            fetch: fetchFor([0, 0], []),
          });
          okIf(
            broken.receivedAtomic === amountA.toString() && broken.availableAtomic === amountA.toString(),
            "breaking run REDDENS: forcing the later-answer cutoff drops the accepted output: " +
              JSON.stringify({
                received: broken.receivedAtomic,
                available: broken.availableAtomic,
                complete: broken.complete,
                failed: broken.failed,
              }),
          );
        }
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }
  // A NODE THAT ONLY GROWS FINISHES THE OPEN READ. A withdrawal recovered on another device sees the payment and the
  // spend in the blocks mined while the walk was running; a replaced block still leaves the answer incomplete.
  {
    const paymentTx = fixture(ATOMIC_QUOTE, 0, R + 9n);
    const paymentKey = paymentTx.vout[0].target.tagged_key.key;
    const unspentImage = "78".repeat(32);
    const spendImage = "79".repeat(32);
    const spendHash = "7a".repeat(32);
    const spendTx = {
      version: 2,
      unlock_time: 0,
      extra: [],
      vin: [{ key: { k_image: spendImage } }],
      vout: [{ target: { key: "00".repeat(32) } }],
    };
    const grown = (base) => {
      let calls = 0;
      return async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === "get_info") {
          calls += 1;
          return {
            ok: true,
            json: async () => ({
              result: {
                status: "OK",
                height: calls === 1 ? 1156 : 1159,
                synchronized: true,
                nettype: "stagenet",
              },
            }),
          };
        }
        return base(url, init);
      };
    };
    const base = rpc({ blocks: { 1150: [T2] }, txs: { [T2]: paymentTx }, infoHeight: 1156 });
    const paymentRead = await readRecovery(request(grown(base), undefined, { fromHeight: 1149 }));
    okIf(
      paymentRead.complete === true &&
        paymentRead.tip === 1159 &&
        paymentRead.through &&
        paymentRead.through.height === 1158 &&
        paymentRead.transfers.length === 1 &&
        paymentRead.transfers[0].txid === T2,
      "an open read follows a node that grew from 1156 to 1159 and returns the payment through 1158: " +
        JSON.stringify({
          complete: paymentRead.complete,
          tip: paymentRead.tip,
          through: paymentRead.through,
          transfers: paymentRead.transfers.map((transfer) => transfer.txid),
          failed: paymentRead.failed,
        }),
    );

    const unspentRead = await readRecovery(
      request(grown(rpc({ blocks: { 1150: [T2] }, txs: { [T2]: paymentTx }, infoHeight: 1156 })), undefined, {
        fromHeight: 1149,
        keyImages: [{ keyImage: unspentImage, outputKey: paymentKey }],
      }),
    );
    okIf(
      unspentRead.complete === true &&
        unspentRead.withdrawalState === "unspent" &&
        unspentRead.unspentAtomic === ATOMIC_QUOTE.toString(),
      "the grown read with key images reports the full amount unspent: " +
        JSON.stringify({
          complete: unspentRead.complete,
          state: unspentRead.withdrawalState,
          unspent: unspentRead.unspentAtomic,
          failed: unspentRead.failed,
        }),
    );

    const spendBase = rpc({
      blocks: { 1150: [T2], 1158: [spendHash] },
      txs: { [T2]: paymentTx, [spendHash]: spendTx },
      spent: { [spendImage]: 1 },
      infoHeight: 1156,
    });
    const withdrawnRead = await readRecovery(
      request(grown(spendBase), undefined, {
        fromHeight: 1149,
        keyImages: [{ keyImage: spendImage, outputKey: paymentKey }],
      }),
    );
    okIf(
      withdrawnRead.complete === true &&
        withdrawnRead.withdrawalState === "withdrawn" &&
        withdrawnRead.spentAtomic === ATOMIC_QUOTE.toString(),
      "a spend mined in block 1158 is withdrawn on the grown read: " +
        JSON.stringify({
          complete: withdrawnRead.complete,
          state: withdrawnRead.withdrawalState,
          spent: withdrawnRead.spentAtomic,
          failed: withdrawnRead.failed,
        }),
    );

    const replacedBase = rpc({ blocks: { 1150: [T2] }, txs: { [T2]: paymentTx }, infoHeight: 1156 });
    let replacedCalls = 0;
    const replaced = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info") {
        replacedCalls += 1;
        return {
          ok: true,
          json: async () => ({
            result: {
              status: "OK",
              height: replacedCalls === 1 ? 1156 : 1159,
              synchronized: true,
              nettype: "stagenet",
            },
          }),
        };
      }
      const response = await replacedBase(url, init);
      if (body.method === "get_block" && Number(body.params.height) === 1155 && replacedCalls >= 2) {
        const answer = await response.json();
        return {
          ...response,
          json: async () => ({
            ...answer,
            result: { ...answer.result, block_header: { ...answer.result.block_header, hash: "7b".repeat(32) } },
          }),
        };
      }
      return response;
    };
    const replacedRead = await readRecovery(request(replaced, undefined, { fromHeight: 1149 }));
    okIf(
      replacedRead.complete === false,
      "a block replaced during the grown read leaves the answer incomplete: " +
        JSON.stringify({ complete: replacedRead.complete, failed: replacedRead.failed }),
    );

    // THE THROUGH ANCHOR, WITHOUT A COVERED PAYMENT. A pool-only window has no payment block to re-read, so the
    // replaced block at `through` is the only reorg evidence; accepting it would make the grown read complete.
    const poolBase = rpc({ poolHashes: [T2], poolTxs: { [T2]: paymentTx }, infoHeight: 1156 });
    let poolCalls = 0;
    const poolReplaced = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info") {
        poolCalls += 1;
        return {
          ok: true,
          json: async () => ({
            result: {
              status: "OK",
              height: poolCalls === 1 ? 1156 : 1159,
              synchronized: true,
              nettype: "stagenet",
            },
          }),
        };
      }
      const response = await poolBase(url, init);
      if (body.method === "get_block" && Number(body.params.height) === 1155 && poolCalls >= 2) {
        const answer = await response.json();
        return {
          ...response,
          json: async () => ({
            ...answer,
            result: { ...answer.result, block_header: { ...answer.result.block_header, hash: "7c".repeat(32) } },
          }),
        };
      }
      return response;
    };
    const poolRead = await readRecovery(request(poolReplaced, undefined, { fromHeight: 1149 }));
    okIf(
      poolRead.complete === false,
      "a replaced through block leaves a pool-only grown read incomplete: " +
        JSON.stringify({ complete: poolRead.complete, failed: poolRead.failed }),
    );
  }

  console.log("=== 15) AN EARLY ARRIVAL ANSWER IS KEPT WHOLE AND THE CHECK USES IT ===");
  {
    const keys = { privateSpendKey: le32(SPEND), privateViewKey: le32(VIEW), address: ADDRESS };
    const amountA = 3n;
    const amountB = 7n;
    const txA = fixture(amountA, 0, R);
    const txB = fixture(amountB, 0, R + 1n);
    const earlyRequest = (fetch) => ({
      ...request(fetch),
      fromHeight: 995,
      expectedAtomic: 10n,
      amountRule: "at-least",
      minConfirmations: 10,
    });
    const imagesFor = (record) => createSweep().keyImages({ keys, arrival: { outputs: record.outputs } });
    const node = { url: "https://a.example", operator: "A" };

    const poolRecord = await verifyArrival(
      earlyRequest(
        rpc({
          poolHashes: [T1, T2],
          poolTxs: { [T1]: txA, [T2]: txB },
          infoHeight: 1001,
        }),
      ),
    );
    okIf(
      poolRecord.keep === true &&
        poolRecord.state === "pool" &&
        poolRecord.outputs.length === 2 &&
        poolRecord.seenAtomic === "10",
      "both transactions in the pool mark the answer keep with both outputs: " +
        JSON.stringify({ state: poolRecord.state, keep: poolRecord.keep, outputs: poolRecord.outputs.length }),
    );

    const confirmingRecord = await verifyArrival(
      earlyRequest(
        rpc({
          blocks: { 995: [T1], 996: [T2] },
          txs: { [T1]: txA, [T2]: txB },
          infoHeight: 1000,
        }),
      ),
    );
    okIf(
      confirmingRecord.keep === true &&
        confirmingRecord.state === "confirming" &&
        confirmingRecord.outputs.length === 2,
      "both transactions below ten confirmations mark the answer keep with both outputs: " +
        JSON.stringify({ state: confirmingRecord.state, keep: confirmingRecord.keep }),
    );

    const mixedRecord = await verifyArrival(
      earlyRequest(
        rpc({
          blocks: { 995: [T1] },
          poolHashes: [T2],
          txs: { [T1]: txA },
          poolTxs: { [T2]: txB },
          infoHeight: 1004,
        }),
      ),
    );
    okIf(
      mixedRecord.keep === true && mixedRecord.state === "pool" && mixedRecord.outputs.length === 2,
      "one confirmed and one pool transaction keep the whole payment: " +
        JSON.stringify({ state: mixedRecord.state, keep: mixedRecord.keep, outputs: mixedRecord.outputs.length }),
    );

    const onlyThree = await verifyArrival(
      earlyRequest(
        rpc({
          poolHashes: [T1],
          poolTxs: { [T1]: txA },
          infoHeight: 1001,
        }),
      ),
    );
    const oneOperator = await verifyArrival({
      ...earlyRequest(
        rpc({
          poolHashes: [T1, T2],
          poolTxs: { [T1]: txA, [T2]: txB },
          infoHeight: 1001,
        }),
      ),
      nodes: [{ url: "https://a.example", operator: "A" }],
    });
    okIf(
      onlyThree.keep === false && oneOperator.keep === false,
      "a short sighting and a one-operator sighting are not keep: " +
        JSON.stringify({ short: onlyThree.keep, oneOperator: oneOperator.keep }),
    );

    const statusFetch = ({
      confirmations = 10,
      t1Confirmations = 10,
      poolT2 = false,
      missedT2 = false,
      statuses = [0, 0],
    } = {}) => {
      const calls = [];
      const fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ path: new URL(url).pathname, method: body.method || null });
        if (url.endsWith("/json_rpc")) {
          return { ok: true, json: async () => ({ result: { status: "OK", height: 2000, synchronized: true } }) };
        }
        if (url.endsWith("/get_transactions")) {
          if (missedT2 && (body.txs_hashes || []).includes(T2)) {
            return {
              ok: true,
              json: async () => ({
                status: "OK",
                txs: [{ tx_hash: T1, block_height: 995, confirmations: 10, in_pool: false }],
                missed_tx: [T2],
              }),
            };
          }
          return {
            ok: true,
            json: async () => ({
              status: "OK",
              txs: (body.txs_hashes || []).map((txid) => {
                if (txid === T2 && poolT2)
                  return { tx_hash: txid, block_height: null, confirmations: 0, in_pool: true };
                return {
                  tx_hash: txid,
                  block_height: txid === T1 ? 995 : 996,
                  in_pool: false,
                  confirmations: txid === T2 ? confirmations : t1Confirmations,
                };
              }),
            }),
          };
        }
        if (url.endsWith("/is_key_image_spent")) {
          return { ok: true, json: async () => ({ status: "OK", spent_status: statuses }) };
        }
        throw new Error("block request in the kept-answer check: " + url);
      };
      return { fetch, calls };
    };
    const check = async (record, options = {}) => {
      const { fetch, calls } = statusFetch(options);
      const verdict = await readWithdrawalCheck({
        node,
        arrival: record,
        keyImages: await imagesFor(record),
        address: ADDRESS,
        network: "stagenet",
        fromHeight: 995,
        minConfirmations: 10,
        fetch,
      });
      return { verdict, calls };
    };
    const noBlock = (calls) =>
      !calls.some(
        (call) => call.path.endsWith("/get_block") || (call.path.endsWith("/json_rpc") && call.method === "get_block"),
      );

    const afterMined = await check(poolRecord, { confirmations: 720 });
    okIf(
      afterMined.verdict.fromArrival === true &&
        afterMined.verdict.complete === true &&
        afterMined.verdict.unspentAtomic === "10" &&
        afterMined.verdict.availableAtomic === "10" &&
        afterMined.verdict.spentAtomic === "0" &&
        noBlock(afterMined.calls),
      "the kept pool answer reads 0/10/10 at 720 confirmations with no block walk: " +
        JSON.stringify({
          fromArrival: afterMined.verdict.fromArrival,
          available: afterMined.verdict.availableAtomic,
          requests: afterMined.calls.length,
        }),
    );

    const five = await check(confirmingRecord, { confirmations: 5, t1Confirmations: 5 });
    okIf(
      five.verdict.fromArrival === true &&
        five.verdict.unspentAtomic === "10" &&
        five.verdict.availableAtomic === "0" &&
        noBlock(five.calls),
      "the kept confirming answer reads 0/10/0 at five confirmations with no block walk: " +
        JSON.stringify({ available: five.verdict.availableAtomic }),
    );

    const mixedPool = await check(mixedRecord, { confirmations: 10, poolT2: true });
    const mixedMined = await check(mixedRecord, { confirmations: 720 });
    okIf(
      mixedPool.verdict.availableAtomic === "3" &&
        mixedMined.verdict.availableAtomic === "10" &&
        mixedPool.verdict.receivedAtomic === "10" &&
        mixedMined.verdict.receivedAtomic === "10" &&
        noBlock(mixedPool.calls) &&
        noBlock(mixedMined.calls),
      "the confirmed-plus-pool answer reads 0/10/3 then 0/10/10 with no block walk: " +
        JSON.stringify({ pool: mixedPool.verdict.availableAtomic, mined: mixedMined.verdict.availableAtomic }),
    );

    // A NAMED MISS IS A REASON TO READ BLOCKS, NOT AN UNKNOWN. The fallback answer equals the same check with nothing kept.
    const base = rpc({ blocks: { 995: [T1] }, txs: { [T1]: txA }, infoHeight: 1001 });
    const missedFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/get_transactions") && (body.txs_hashes || []).includes(T2)) {
        return {
          ok: true,
          json: async () => ({
            status: "OK",
            txs: [{ tx_hash: T1, block_height: 995, confirmations: 10, in_pool: false }],
            missed_tx: [T2],
          }),
        };
      }
      return base(url, init);
    };
    const keptImages = await imagesFor(poolRecord);
    const missedCheck = await readWithdrawalCheck({
      node,
      arrival: poolRecord,
      keyImages: keptImages,
      viewSecret: VIEW,
      spendPub: SPEND_PUB,
      address: ADDRESS,
      network: "stagenet",
      fromHeight: 995,
      minConfirmations: 10,
      fetch: missedFetch,
    });
    const nothingCheck = await readWithdrawalCheck({
      node,
      arrival: null,
      keyImages: keptImages,
      viewSecret: VIEW,
      spendPub: SPEND_PUB,
      address: ADDRESS,
      network: "stagenet",
      fromHeight: 995,
      minConfirmations: 10,
      fetch: base,
    });
    okIf(
      missedCheck.fromArrival === false &&
        missedCheck.complete === nothingCheck.complete &&
        missedCheck.receivedAtomic === nothingCheck.receivedAtomic &&
        missedCheck.unspentAtomic === nothingCheck.unspentAtomic &&
        missedCheck.availableAtomic === nothingCheck.availableAtomic &&
        !missedCheck.failed.some(
          (failure) => failure.why === "transaction-missing" || failure.why === "partial-answer",
        ),
      "a node that names the kept transaction missed falls back to the same block read as nothing kept: " +
        JSON.stringify({
          fromArrival: missedCheck.fromArrival,
          complete: missedCheck.complete,
          received: missedCheck.receivedAtomic,
          nothing: nothingCheck.receivedAtomic,
          failed: missedCheck.failed,
        }),
    );

    let noTxsFirst = true;
    const noTxsFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (
        noTxsFirst &&
        url.endsWith("/get_transactions") &&
        (body.txs_hashes || []).some((txid) => txid === T1 || txid === T2)
      ) {
        noTxsFirst = false;
        return { ok: true, json: async () => ({ status: "OK", missed_tx: [T1, T2] }) };
      }
      return base(url, init);
    };
    const noTxsCheck = await readWithdrawalCheck({
      node,
      arrival: poolRecord,
      keyImages: keptImages,
      viewSecret: VIEW,
      spendPub: SPEND_PUB,
      address: ADDRESS,
      network: "stagenet",
      fromHeight: 995,
      minConfirmations: 10,
      fetch: noTxsFetch,
    });
    okIf(
      noTxsCheck.fromArrival === false &&
        noTxsCheck.complete === nothingCheck.complete &&
        noTxsCheck.receivedAtomic === nothingCheck.receivedAtomic &&
        !noTxsCheck.failed.some((failure) => failure.why === "transaction-missing" || failure.why === "partial-answer"),
      "a restricted node that omits txs and names both kept hashes missed falls back to blocks, not partial-answer: " +
        JSON.stringify({ fromArrival: noTxsCheck.fromArrival, failed: noTxsCheck.failed }),
    );

    // BREAKING RUN: no early answer may be marked keep once the marker is disabled. The copy is under tmpdir, never in
    // the repository; the rewrite keeps every relative import pointing at the real source tree.
    {
      const root = join(dirname(fileURLToPath(import.meta.url)), "..");
      const original = readFileSync(join(root, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
      const dir = mkdtempSync(join(tmpdir(), "sdk-arrival-kept-mutations-"));
      try {
        const mutant = original.replace(
          /const keep =\s*!refusalUnknown/,
          "const keep = false; const ignoredKeep = !refusalUnknown",
        );
        if (mutant === original) bad("the keep anchor was not found");
        else {
          const rewrite = (source) =>
            source.replace(
              /from\s+"(\.[^"]+)"/g,
              (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`,
            );
          const file = join(dir, "arrival-kept.mjs");
          writeFileSync(file, rewrite(mutant), "utf8");
          const brokenModule = await import(pathToFileURL(file).href + "?v=kept-mutation");
          const broken = await brokenModule.verifyArrival(
            earlyRequest(
              rpc({
                poolHashes: [T1, T2],
                poolTxs: { [T1]: txA, [T2]: txB },
                infoHeight: 1001,
              }),
            ),
          );
          okIf(broken.keep === false, "breaking run REDDENS: disabling the keep marker drops the early answer");
        }
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }

  return {
    note: "recovery reads every transfer without the quoted amount",
    problems: fails,
    notes: fails.length ? [] : ["short, over, split and pool transfers are returned"],
  };
};

if (import.meta.main) {
  const result = await arrivalRecoveryCheck();
  for (const problem of result.problems) console.log("  FAIL  " + problem);
  console.log(result.problems.length ? "FAILED" : "recovery read: " + result.note);
  if (result.problems.length) process.exit(1);
}
