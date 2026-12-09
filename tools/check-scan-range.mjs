#!/usr/bin/env node
// A RANGE THAT COULD NOT BE READ IS NOT A COMPLETE ZERO.
//
// scanRange used to catch every block error, log it, and return a smaller sum with no marker. A BUSY transaction
// answer was worse: it looked like an empty block. The answer now names the missing heights.
import { scanRange } from "../engine/monero/scan.js";

let pass = 0;
const fails = [];
const ok = (m) => { pass += 1; console.log("  ok    " + m); };
const bad = (m) => { fails.push(m); console.log("  FAIL  " + m); };
const reply = (body) => ({ ok: true, json: async () => body });

function rpc({ failAt = null, busy = false, partial = false, undecodedBlock = false, mismatchedTx = false, extraTx = false,
  hashesAt100 = ["aa", "bb"], restricted = false, failRequestAt = null } = {}) {
  let transactionRequests = 0;
  return async (url, init) => {
    const request = JSON.parse(init.body);
    if (url.endsWith("/json_rpc")) {
      const height = Number(request.params && request.params.height);
      if (height === failAt) return { ok: false, json: async () => ({ error: { message: "block busy" } }) };
      if (height === 100 && undecodedBlock) return reply({ result: { status: "BUSY" } });
      return reply({ result: { json: JSON.stringify({ tx_hashes: height === 100 ? hashesAt100 : [] }) } });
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
      if (extraTx) { kept.push("cc"); bodies.push("cc"); }
      return reply({
        txs: kept.map((hash) => ({ tx_hash: hash, block_height: 100 })),
        txs_as_json: bodies.map(() => JSON.stringify({ extra: [], vout: [] })),
      });
    }
    throw new Error("unexpected route " + url);
  };
}

const run = (options) => scanRange({
  daemonUrl: "https://node.example", fromHeight: 99, toHeight: 101, watched: [], fetchImpl: rpc(options),
});
const runWatched = (watched) => scanRange({
  daemonUrl: "https://node.example", fromHeight: 99, toHeight: 101, watched, fetchImpl: rpc({}),
});

console.log("=== 0) AN INVALID WATCHED IDENTITY IS REFUSED, NOT A COMPLETE ZERO ===");
{
  let error = null;
  try {
    await runWatched([{ address: "not-a-monero-address", viewSecret: "00", spendPub: "00" }]);
  } catch (e) { error = e; }
  if (error && (error.code === "bad-input" || error.code === "xmr-address-mismatch")
    && !error.message.includes("complete")) {
    ok("an invalid watched identity is a named refusal");
  } else bad("invalid watched identity -> " + JSON.stringify({ code: error && error.code, message: error && error.message }));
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
  if (result.complete === false && result.missingHeights.includes(101) && result.incompleteReason === "blocks-unreadable") {
    ok("a failed block is missingHeights 101, not a complete zero");
  } else bad("failed block -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights, reason: result.incompleteReason }));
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
  if (result.complete === false && result.missingHeights.includes(100)) ok("a BUSY block without json marks 100 missing");
  else bad("undecoded block -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 5) TWO HASHES WITH ONE BODY ARE NOT COMPLETE ===");
{
  const result = await run({ mismatchedTx: true });
  if (result.complete === false && result.missingHeights.includes(100)) ok("a body count below the wrapper count marks 100 missing");
  else bad("mismatched body -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 6) AN EXTRA TRANSACTION IS REFUSED ===");
{
  const result = await run({ extraTx: true });
  if (result.complete === false && result.missingHeights.includes(100)) ok("a transaction that was not requested marks 100 missing");
  else bad("extra transaction -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 7) A PARTIAL TRANSACTION ANSWER IS NAMED ===");
{
  const result = await run({ partial: true });
  if (result.complete === false && result.missingHeights.includes(100)) ok("a missing transaction marks its block missing");
  else bad("partial -> " + JSON.stringify({ complete: result.complete, missing: result.missingHeights }));
}

console.log("=== 8) A RESTRICTED NODE READS A BLOCK IN 100-HASH BATCHES ===");
{
  const many = (n) => Array.from({ length: n }, (_, i) => String(i).padStart(2, "0"));
  const runLarge = (n, extra = {}) => scanRange({
    daemonUrl: "https://node.example", fromHeight: 99, toHeight: 101, watched: [],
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
  const refused = await runLarge(250, { failRequestAt: 2 });
  if (refused.complete === false && refused.missingHeights.includes(100)
    && refused.incompleteReason === "blocks-unreadable") {
    ok("one refused batch marks the block missing, not a partial complete range");
  } else {
    bad("refused batch -> " + JSON.stringify({ complete: refused.complete, missing: refused.missingHeights,
      reason: refused.incompleteReason }));
  }
}

console.log("");
console.log(fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "scan range: " + pass + " checks passed.");
if (fails.length) process.exit(1);
