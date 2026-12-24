#!/usr/bin/env node
// A RANGE THAT COULD NOT BE READ IS NOT A COMPLETE ZERO.
//
// scanRange used to catch every block error, log it, and return a smaller sum with no marker. A BUSY transaction
// answer was worse: it looked like an empty block. The answer now names the missing heights.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { addressFromKeys } from "../engine/monero/address.js";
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
  scanRange,
} from "../engine/monero/scan.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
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
const reply = (body) => ({ ok: true, json: async () => body });
const FILLER_TX = { extra: [], vout: [{ target: { key: "00".repeat(32) } }] };

function rpc({
  failAt = null,
  busy = false,
  partial = false,
  undecodedBlock = false,
  mismatchedTx = false,
  extraTx = false,
  hashesAt100 = ["aa", "bb"],
  restricted = false,
  failRequestAt = null,
  bodyFor = null,
  minerAt100 = null,
  conflictAcrossBlocks = false,
  wrongTxHeight = null,
} = {}) {
  let transactionRequests = 0;
  return async (url, init) => {
    const request = JSON.parse(init.body);
    if (url.endsWith("/json_rpc")) {
      const height = Number(request.params && request.params.height);
      if (height === failAt) return { ok: false, json: async () => ({ error: { message: "block busy" } }) };
      if (height === 100 && undecodedBlock) return reply({ result: { status: "BUSY" } });
      const body = {
        tx_hashes: conflictAcrossBlocks
          ? height === 100 || height === 101
            ? ["aa"]
            : []
          : height === 100
            ? hashesAt100
            : [],
      };
      if (height === 100 && minerAt100) {
        body.miner_tx = minerAt100.tx;
        body.miner_tx_hash = minerAt100.hash;
      }
      return reply({
        result: { status: "OK", block_header: { height, orphan_status: false }, json: JSON.stringify(body) },
      });
    }
    if (url.endsWith("/get_transactions")) {
      if (busy) return reply({ status: "BUSY", txs: [], txs_as_json: [] });
      const hashes = request.txs_hashes || [];
      transactionRequests += 1;
      if ((restricted && hashes.length > 100) || transactionRequests === failRequestAt) {
        return reply({ status: "Too many transactions requested in restricted mode", txs: [], txs_as_json: [] });
      }
      const kept = partial ? hashes.slice(0, 1) : hashes;
      const bodies = mismatchedTx ? kept.slice(0, 1) : kept;
      if (extraTx) {
        kept.push("cc");
        bodies.push("cc");
      }
      return reply({
        status: "OK",
        txs: kept.map((hash) => ({ tx_hash: hash, block_height: wrongTxHeight === null ? 100 : wrongTxHeight })),
        txs_as_json: bodies.map((hash) => JSON.stringify(bodyFor ? bodyFor(hash) : FILLER_TX)),
      });
    }
    throw new Error("unexpected route " + url);
  };
}

// ONE PAYMENT TO A WATCHED PRIMARY ADDRESS, IN A RINGCT SHAPE THE SCANNER VERIFIES.
function paymentFixture(amountAtomic) {
  const G = ed25519.Point.BASE;
  const VIEW = 17n,
    SPEND = 19n,
    R = 23n;
  const le8 = (value) => {
    const out = new Uint8Array(8);
    let v = BigInt(value);
    for (let i = 0; i < 8; i++) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return out;
  };
  const xor = (bytes, factor) => bytes.map((byte, i) => byte ^ (factor[i] || 0));
  const factor = (label, scalarLE) => {
    const name = new TextEncoder().encode(label);
    const buf = new Uint8Array(name.length + scalarLE.length);
    buf.set(name);
    buf.set(scalarLE, name.length);
    return keccak256(buf);
  };
  const spendPub = G.multiply(SPEND).toHex();
  const viewPub = G.multiply(VIEW).toHex();
  const address = addressFromKeys({ network: "stagenet", spendPub, viewPub }, { keccak256 });
  const txPublicKey = G.multiply(R).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalarLE = scalarToBytesLE(hashToScalar(derivation, varint(0)));
  const amountCipher = xor(Array.from(le8(amountAtomic)), factor("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  const key = derivedOutputKey(derivation, 0, spendPub);
  return {
    address,
    viewSecret: VIEW,
    spendPub,
    tx: {
      version: 2,
      unlock_time: 0,
      extra: [1, ...hexToBytes(txPublicKey)],
      vout: [{ amount: 0, target: { tagged_key: { key, view_tag: viewTagOf(derivation, 0) } } }],
      rct_signatures: {
        type: 6,
        ecdhInfo: [{ amount: bytesToHex(Uint8Array.from(amountCipher)) }],
        outPk: [amountMaskCommitment(amountAtomic, mask)],
      },
    },
  };
}

const run = (options) =>
  scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 99,
    toHeight: 101,
    watched: [],
    fetchImpl: rpc(options),
  });
const runWatched = (watched) =>
  scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 99,
    toHeight: 101,
    watched,
    fetchImpl: rpc({}),
  });

console.log("=== 0) AN INVALID WATCHED IDENTITY IS REFUSED, NOT A COMPLETE ZERO ===");
{
  let error = null;
  try {
    await runWatched([{ address: "not-a-monero-address", viewSecret: "00", spendPub: "00" }]);
  } catch (e) {
    error = e;
  }
  if (
    error &&
    (error.code === "bad-input" || error.code === "xmr-address-mismatch") &&
    !error.message.includes("complete")
  ) {
    ok("an invalid watched identity is a named refusal");
  } else
    bad(
      "invalid watched identity -> " + JSON.stringify({ code: error && error.code, message: error && error.message }),
    );
}

console.log("=== 1) A FULLY READ RANGE IS COMPLETE ===");
{
  const result = await run({});
  if (result.complete === true && result.missingHeights.length === 0) ok("a readable range is complete");
  else bad("readable range -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 2) AN UNREADABLE BLOCK IS NAMED ===");
{
  const result = await run({ failAt: 101 });
  if (
    result.complete === false &&
    result.missingHeights.includes(101) &&
    result.incompleteReason === "blocks-unreadable"
  ) {
    ok("a failed block is missingHeights 101, not a complete zero");
  } else
    bad(
      "failed block -> " +
        JSON.stringify({ complete: result.complete, missing: result.missingHeights, reason: result.incompleteReason }),
    );
}

console.log("=== 3) A BUSY TRANSACTION ANSWER IS NOT AN EMPTY BLOCK ===");
{
  const result = await run({ busy: true });
  if (result.complete === false && result.missingHeights.includes(100)) ok("BUSY marks block 100 missing");
  else bad("BUSY -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 4) A BLOCK WITH NO DECODED BODY IS NOT EMPTY ===");
{
  const result = await run({ undecodedBlock: true });
  if (result.complete === false && result.missingHeights.includes(100))
    ok("a BUSY block without json marks 100 missing");
  else bad("undecoded block -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 5) TWO HASHES WITH ONE BODY ARE NOT COMPLETE ===");
{
  const result = await run({ mismatchedTx: true });
  if (result.complete === false && result.missingHeights.includes(100))
    ok("a body count below the wrapper count marks 100 missing");
  else bad("mismatched body -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 6) AN EXTRA TRANSACTION IS REFUSED ===");
{
  const result = await run({ extraTx: true });
  if (result.complete === false && result.missingHeights.includes(100))
    ok("a transaction that was not requested marks 100 missing");
  else bad("extra transaction -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 7) A PARTIAL TRANSACTION ANSWER IS NAMED ===");
{
  const result = await run({ partial: true });
  if (result.complete === false && result.missingHeights.includes(100))
    ok("a missing transaction marks its block missing");
  else bad("partial -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 8) A RESTRICTED NODE READS A BLOCK IN 100-HASH BATCHES ===");
{
  const many = (n) => Array.from({ length: n }, (_, i) => String(i).padStart(2, "0"));
  const runLarge = (n, extra = {}) =>
    scanRange({
      daemonUrl: "https://node.example",
      fromHeight: 99,
      toHeight: 101,
      watched: [],
      fetchImpl: rpc({ hashesAt100: many(n), restricted: true, ...extra }),
    });
  for (const n of [100, 101, 250]) {
    const result = await runLarge(n);
    if (result.complete === true && result.missingHeights.length === 0) {
      ok(`a restricted node read all ${n} transactions in allowed batches`);
    } else {
      bad(`restricted ${n} -> ` + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
    }
  }
  const payment = paymentFixture(300_000_000_000n);
  const paid = await scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 99,
    toHeight: 101,
    watched: [{ address: payment.address, viewSecret: payment.viewSecret, spendPub: payment.spendPub }],
    fetchImpl: rpc({
      hashesAt100: many(250),
      restricted: true,
      bodyFor: (hash) => (hash === "00" ? payment.tx : FILLER_TX),
    }),
  });
  const paidRow = paid.results[0];
  if (paid.complete === true && paidRow && paidRow.receivedAtomic === 300_000_000_000n) {
    ok("the payment inside a 250-transaction block is counted after batching");
  } else {
    bad(
      "batched payment -> " +
        JSON.stringify({
          complete: paid.complete,
          missing: paid.missingHeights,
          received: paidRow && String(paidRow.receivedAtomic),
          outputs: paidRow && paidRow.outputs,
        }),
    );
  }
  const duplicate = await scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 99,
    toHeight: 101,
    watched: [],
    fetchImpl: rpc({ hashesAt100: [...many(100), "00"], restricted: true }),
  });
  if (duplicate.complete === false && duplicate.ambiguousHeights && duplicate.ambiguousHeights.includes(100)) {
    ok("a duplicate hash is ambiguous, not a larger unique request");
  } else {
    bad(
      "duplicate hash -> " +
        JSON.stringify({
          complete: duplicate.complete,
          missing: duplicate.missingHeights,
          ambiguous: duplicate.ambiguousHeights,
        }),
    );
  }
  const refused = await runLarge(250, { failRequestAt: 2 });
  if (
    refused.complete === false &&
    refused.missingHeights.includes(100) &&
    refused.incompleteReason === "blocks-unreadable"
  ) {
    ok("one refused batch marks the block missing, not a partial complete range");
  } else {
    bad(
      "refused batch -> " +
        JSON.stringify({
          complete: refused.complete,
          missing: refused.missingHeights,
          reason: refused.incompleteReason,
        }),
    );
  }
}

console.log("=== 9) THE MINER TRANSACTION IS READ WHEN IT PAYS THE WATCHED ADDRESS ===");
{
  const payment = paymentFixture(123_000_000_000n);
  const minerHash = "cc".repeat(32);
  const miner = { ...payment.tx, tx_hash: minerHash };
  const result = await scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 99,
    toHeight: 101,
    watched: [{ address: payment.address, viewSecret: payment.viewSecret, spendPub: payment.spendPub }],
    fetchImpl: rpc({ hashesAt100: [], minerAt100: { tx: miner, hash: minerHash } }),
  });
  const row = result.results[0];
  if (result.complete === true && row && row.receivedAtomic === 123_000_000_000n && row.txids.includes(minerHash)) {
    ok("a miner payment is counted once");
  } else {
    bad(
      "miner payment -> " +
        JSON.stringify({
          complete: result.complete,
          received: row && String(row.receivedAtomic),
          txids: row && row.txids,
        }),
    );
  }
}

console.log("=== 10) A DUPLICATE TRANSACTION HASH IN A BLOCK IS AMBIGUOUS ===");
{
  const result = await run({ hashesAt100: ["aa", "aa"] });
  if (
    result.complete === false &&
    result.missingHeights.includes(100) &&
    result.ambiguousHeights &&
    result.ambiguousHeights.includes(100) &&
    result.incompleteReason === "blocks-ambiguous"
  ) {
    ok("a duplicate hash marks the block ambiguous");
  } else
    bad(
      "duplicate hash -> " +
        JSON.stringify({
          complete: result.complete,
          missing: result.missingHeights,
          ambiguous: result.ambiguousHeights,
          reason: result.incompleteReason,
        }),
    );
}

console.log("=== 11) A MINER TRANSACTION IN TX_HASHES IS AMBIGUOUS ===");
{
  const payment = paymentFixture(1n);
  const minerHash = "dd".repeat(32);
  const result = await scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 99,
    toHeight: 101,
    watched: [],
    fetchImpl: rpc({
      hashesAt100: [minerHash],
      minerAt100: { tx: { ...payment.tx, tx_hash: minerHash }, hash: minerHash },
    }),
  });
  if (result.complete === false && result.ambiguousHeights && result.ambiguousHeights.includes(100)) {
    ok("a miner hash repeated in tx_hashes is ambiguous");
  } else bad("miner duplicate -> " + JSON.stringify({ complete: result.complete, ambiguous: result.ambiguousHeights }));
}

console.log("=== 12) A TRANSACTION UNDER ANOTHER BLOCK IS AMBIGUOUS ===");
{
  const result = await run({ wrongTxHeight: 101 });
  if (result.complete === false && result.ambiguousHeights && result.ambiguousHeights.includes(100)) {
    ok("a transaction with another block height is ambiguous");
  } else bad("wrong height -> " + JSON.stringify({ complete: result.complete, ambiguous: result.ambiguousHeights }));
}

console.log("=== 13) THE SAME TRANSACTION IN TWO BLOCKS IS AMBIGUOUS ===");
{
  const result = await run({ conflictAcrossBlocks: true });
  if (result.complete === false && result.ambiguousHeights && result.ambiguousHeights.length >= 1) {
    ok("one transaction in two blocks is ambiguous");
  } else bad("two blocks -> " + JSON.stringify({ complete: result.complete, ambiguous: result.ambiguousHeights }));
}

console.log("=== 14) ONE ONE-TIME KEY IN TWO TRANSACTIONS IS COUNTED ONCE ===");
{
  const payment = paymentFixture(7_000_000_000n);
  const result = await scanRange({
    daemonUrl: "https://node.example",
    fromHeight: 100,
    toHeight: 100,
    watched: [{ address: payment.address, viewSecret: payment.viewSecret, spendPub: payment.spendPub }],
    fetchImpl: rpc({ hashesAt100: ["aa", "bb"], bodyFor: () => payment.tx }),
  });
  const row = result.results[0];
  if (
    result.complete === true &&
    row &&
    row.receivedAtomic === 0n &&
    row.outputs === 0 &&
    (result.duplicateOutputKeys || []).length === 1
  ) {
    ok("the reused one-time key is excluded, not counted");
  } else {
    bad(
      "reused output key -> " +
        JSON.stringify({
          complete: result.complete,
          received: row && String(row.receivedAtomic),
          outputs: row && row.outputs,
          duplicateOutputKeys: result.duplicateOutputKeys,
        }),
    );
  }
}

console.log("=== 15) BREAKING RUN: REMOVING THE REUSED-KEY FILTER COUNTS TWICE ===");
{
  const source = readFileSync(join(ROOT, "engine/monero/scan.js"), "utf8");
  const anchor = "if (duplicated.has(match.key)) continue;";
  if (!source.includes(anchor)) throw new Error("the reused-key anchor is missing from the scanner");
  const mutated = source
    .replace(anchor, "if (false) continue;")
    .replace('from "@noble/curves/ed25519.js"', 'from "' + import.meta.resolve("@noble/curves/ed25519.js") + '"')
    .replace('from "@noble/hashes/sha3.js"', 'from "' + import.meta.resolve("@noble/hashes/sha3.js") + '"')
    .replace(
      'from "../atomic/ed25519-point.js"',
      'from "' + pathToFileURL(join(ROOT, "engine/atomic/ed25519-point.js")).href + '"',
    )
    .replace('from "./unlock.js"', 'from "' + pathToFileURL(join(ROOT, "engine/monero/unlock.js")).href + '"')
    .replace('from "./arrivalRead.js"', 'from "' + pathToFileURL(join(ROOT, "engine/monero/arrivalRead.js")).href + '"')
    .replace(
      'from "./answerStatus.js"',
      'from "' + pathToFileURL(join(ROOT, "engine/monero/answerStatus.js")).href + '"',
    )
    .replace(
      'from "./blocks-parser/index.mjs"',
      'from "' + pathToFileURL(join(ROOT, "engine/monero/blocks-parser/index.mjs")).href + '"',
    );
  const dir = mkdtempSync(join(tmpdir(), "arrival-reused-key-"));
  try {
    const copy = join(dir, "scan.mjs");
    writeFileSync(copy, mutated, "utf8");
    const mod = await import(pathToFileURL(copy).href + "?run=" + Date.now());
    const payment = paymentFixture(7_000_000_000n);
    const mutatedResult = await mod.scanRange({
      daemonUrl: "https://node.example",
      fromHeight: 100,
      toHeight: 100,
      watched: [{ address: payment.address, viewSecret: payment.viewSecret, spendPub: payment.spendPub }],
      fetchImpl: rpc({ hashesAt100: ["aa", "bb"], bodyFor: () => payment.tx }),
    });
    const row = mutatedResult.results[0];
    if (row && row.receivedAtomic === 14_000_000_000n) ok("the mutated copy counts the reused key twice");
    else bad("the mutated copy still counted once: " + JSON.stringify({ received: row && String(row.receivedAtomic) }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("=== 16) A MALFORMED EXTRA OR A WRONG VIEW TAG IS NOT MONEY ===");
{
  const payment = paymentFixture(3_000_000_000n);
  const watched = [{ address: payment.address, viewSecret: payment.viewSecret, spendPub: payment.spendPub }];
  const scanned = async (tx) =>
    (
      await scanRange({
        daemonUrl: "https://node.example",
        fromHeight: 100,
        toHeight: 100,
        watched,
        fetchImpl: rpc({ hashesAt100: ["aa"], bodyFor: () => tx }),
      })
    ).results[0];
  const normal = await scanned(payment.tx);
  const wrongTag = structuredClone(payment.tx);
  wrongTag.vout[0].target.tagged_key.view_tag = wrongTag.vout[0].target.tagged_key.view_tag === "ff" ? "00" : "ff";
  const padded = { ...payment.tx, extra: [0x00, ...payment.tx.extra] };
  const longNonce = { ...payment.tx, extra: [0x02, ...varint(256), ...new Uint8Array(256), ...payment.tx.extra] };
  const cases = [
    ["normal", normal],
    ["wrong view tag", await scanned(wrongTag)],
    ["key after padding", await scanned(padded)],
    ["long nonce", await scanned(longNonce)],
  ];
  const badCases = cases.filter(([name, row]) => name !== "normal" && row && row.receivedAtomic !== 0n);
  if (normal && normal.receivedAtomic === 3_000_000_000n && badCases.length === 0) {
    ok("a normal payment counts; wrong tag, padding and a long nonce count nothing");
  } else {
    bad(
      "unspendable outputs -> " + JSON.stringify(cases.map(([name, row]) => [name, row && String(row.receivedAtomic)])),
    );
  }
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "scan range: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
