#!/usr/bin/env node
// A RECORDED XMR RECOVERY READ, WITHOUT A NODE OR A BROWSER.
//
// The CPU budget in the recovery-scan issue is about the work the scanner does, not the time a phone spends waiting
// for a network. This script replays 151 recorded blocks through `readRecovery` with a fake daemon, so the result is
// the same work on every host and the numbers can be compared between two versions of the SDK.
//
// The fixture is a compact capture of mainnet blocks 2,000,000-2,000,150: every transaction keeps the points and
// RingCT fields the scanner reads, and nothing else. The address is a throwaway primary address; no output belongs
// to it, so every transaction takes the "foreign output" path that 0.65.0 made expensive.
//
// Usage:
//   node tools/bench-recovery-scan.mjs                 one warm-up and three measured reads
//   node tools/bench-recovery-scan.mjs --json          machine-readable report
//   node tools/bench-recovery-scan.mjs --iterations=5
//   node tools/bench-recovery-scan.mjs --fixture=path
//
// To compare releases, run this same file from a worktree of the old release against the same fixture and compare
// `medianCpuMs`; the fixture carries no network and no clock-dependent work.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRecovery } from "../src/xmr-arrival.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = new Map(
  process.argv.slice(2).map((arg) => {
    const [key, value = "true"] = arg.replace(/^--/, "").split("=", 2);
    return [key, value];
  }),
);
const fixturePath = resolve(args.get("fixture") || join(ROOT, "tools", "fixtures", "recovery-scan-151.json.gz"));
const iterations = Math.max(1, Number(args.get("iterations") || 3));
const warmups = Math.max(0, Number(args.get("warmups") || 1));
const fixture = JSON.parse(gunzipSync(readFileSync(fixturePath)));
const byHeight = new Map(fixture.blocks.map((block) => [Number(block.height), block]));
const byHash = new Map();
for (const block of fixture.blocks) {
  for (const tx of block.txs || []) byHash.set(String(tx.tx_hash || "").toLowerCase(), { block, tx });
}
const fromHeight = Number(fixture.fromHeight);
const toHeight = Number(fixture.toHeight);
const node = { url: "https://recorded.invalid", operator: "recorded" };

const response = (body) => ({
  ok: true,
  status: 200,
  json: async () => body,
  clone: () => ({ arrayBuffer: async () => Buffer.from(JSON.stringify(body)) }),
});

function fakeDaemon() {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const path = new URL(url).pathname;
    calls.push({ path, method: body.method || null, height: body.params && body.params.height });
    if (body.method === "get_info") {
      return response({ result: { status: "OK", height: toHeight + 1, synchronized: true, nettype: fixture.network } });
    }
    if (body.method === "get_block") {
      const height = Number(body.params && body.params.height);
      const block = byHeight.get(height);
      if (!block) return { ok: false, status: 404, json: async () => ({}) };
      return response({
        result: {
          status: "OK",
          block_header: {
            height,
            hash: block.hash,
            prev_hash: block.prev_hash,
            num_txes: block.num_txes,
          },
          tx_hashes: block.tx_hashes,
        },
      });
    }
    if (path.endsWith("/get_transactions")) {
      const hashes = (body.txs_hashes || []).map((hash) => String(hash).toLowerCase());
      const txs = [];
      const txJson = [];
      for (const hash of hashes) {
        const entry = byHash.get(hash);
        if (!entry) continue;
        txs.push({ tx_hash: hash, block_height: entry.block.height, confirmations: 1 });
        txJson.push(JSON.stringify(entry.tx));
      }
      return response({ status: "OK", txs, txs_as_json: txJson });
    }
    if (path.endsWith("/get_transaction_pool_hashes")) return response({ status: "OK", tx_hashes: [] });
    if (path.endsWith("/is_key_image_spent")) return response({ status: "OK", spent_status: [] });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetch, calls };
}

async function run() {
  const daemon = fakeDaemon();
  const started = performance.now();
  const before = process.cpuUsage();
  const result = await readRecovery({
    node,
    address: fixture.address,
    viewSecret: fixture.viewSecret,
    spendPub: fixture.spendPub,
    fromHeight,
    toHeight,
    fetch: daemon.fetch,
    blockRead: "single",
  });
  const cpu = process.cpuUsage(before);
  const wallMs = performance.now() - started;
  return {
    cpuMs: (cpu.user + cpu.system) / 1000,
    wallMs,
    calls: daemon.calls,
    result,
  };
}

if (!fixture.blocks || fixture.blocks.length !== 151) {
  throw new Error(`the fixture must carry 151 blocks, got ${fixture.blocks ? fixture.blocks.length : 0}`);
}
for (let i = 0; i < warmups; i += 1) await run();
const runs = [];
for (let i = 0; i < iterations; i += 1) runs.push(await run());
const first = runs[0];
if (!first.result.complete) {
  throw new Error(`the recorded read was incomplete: ${JSON.stringify(first.result.failed || [])}`);
}
if (first.result.pointRefusals && first.result.pointRefusals.length) {
  throw new Error(`the recorded read had point refusals: ${JSON.stringify(first.result.pointRefusals)}`);
}
const sorted = runs.map((measurement) => measurement.cpuMs).sort((a, b) => a - b);
const medianCpuMs = sorted[Math.floor(sorted.length / 2)];
const report = {
  fixture: fixturePath,
  network: fixture.network,
  fromHeight,
  toHeight,
  blocks: fixture.blocks.length,
  transactions: fixture.blocks.reduce((n, block) => n + (block.txs || []).length, 0),
  runs: runs.map((measurement) => ({
    cpuMs: measurement.cpuMs,
    wallMs: measurement.wallMs,
    requests: measurement.calls.length,
  })),
  medianCpuMs,
  medianWallMs: runs.map((measurement) => measurement.wallMs).sort((a, b) => a - b)[Math.floor(runs.length / 2)],
  transfers: first.result.transfers.length,
  complete: first.result.complete,
};
if (args.has("json")) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`recorded recovery scan: ${report.blocks} blocks, ${report.transactions} transactions`);
  for (const [i, measurement] of report.runs.entries()) {
    console.log(
      `  run ${i + 1}: cpu ${measurement.cpuMs.toFixed(1)} ms, wall ${measurement.wallMs.toFixed(1)} ms, ${measurement.requests} requests`,
    );
  }
  console.log(`  median cpu ${report.medianCpuMs.toFixed(1)} ms; median wall ${report.medianWallMs.toFixed(1)} ms`);
}
