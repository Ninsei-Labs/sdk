#!/usr/bin/env node
// BROWSER ACCEPTANCE SUITE. Records the browser-facing recovery paths on deterministic fixtures and runs every
// scenario twice: a desktop browser profile and a phone profile (CPU 6x, 240 ms RTT, 1.6 Mbit/s, cache disabled).
// Chrome CDP throttles the page target; worker targets do not accept those commands, so worker scenarios route
// their RPC through the page fetch bridge and exercise binary body forwarding under the throttled page network.
// The suite uses Node built-ins plus a local Chrome/Chromium over CDP; there is no Playwright dependency. It checks
// bundle exports, worker readiness, batch/single parity, witness windows, two-operator recovery, withdrawal
// fallback, worker progress/checkpoint, partial-batch failure, and the absence of monero-ts/WASM resources.
/* global WebSocket */
import { spawn } from "node:child_process";
import { build } from "esbuild";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { addressFromKeys } from "../engine/monero/address.js";
import { decodeBlocksResponse, decodePortableStorage } from "../engine/monero/blocks-parser/index.mjs";
import { ed25519, keccak256 } from "../src/primitives.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureFile = (name) => new Uint8Array(readFileSync(join(ROOT, "tools/fixtures/monero-blocks-parser", name)));
const twenty = fixtureFile("stagenet-20.bin");
const genesis = fixtureFile("stagenet-genesis-3.bin");
const req20 = fixtureFile("req20.bin");
const decoded = decodeBlocksResponse(twenty, { includeMinerHashes: true, includeSources: true });
const genesisDecoded = decodeBlocksResponse(genesis, { includeMinerHashes: true });
const BLOCK_HASHES = decoded.block_hashes;
const GENESIS_HASHES = genesisDecoded.block_hashes;
const G = ed25519.Point.BASE;
const VIEW = 11n;
const SPEND = 13n;
const SPEND_PUB = G.multiply(SPEND).toHex();
const VIEW_PUB = G.multiply(VIEW).toHex();
const ADDRESS = addressFromKeys(
  { network: "stagenet", kind: "primary", spendPub: SPEND_PUB, viewPub: VIEW_PUB },
  { keccak256 },
);
const FIXTURES = {
  fixture20: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  fixture20a: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  fixture20b: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  fixture20partial: { decoded: genesisDecoded, binary: genesis, hashes: GENESIS_HASHES, topHeight: 2271620 },
  poolbig: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  poolbiga: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  poolbigb: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  coalescenet: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  coalesceki: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
  coalescetx: { decoded, binary: twenty, hashes: BLOCK_HASHES, topHeight: 2271620 },
};
const BIG_POOL_HASHES = Array.from({ length: 300 }, (_, index) => index.toString(16).padStart(64, "0"));
const varintSize = (n) => {
  if (n < 0x40) return Uint8Array.of((n << 2) & 0xff);
  if (n < 0x4000) return Uint8Array.of(((n << 2) | 1) & 0xff, (n >> 6) & 0xff);
  if (n < 0x40000000) return Uint8Array.of(((n << 2) | 2) & 0xff, (n >> 6) & 0xff, (n >> 14) & 0xff, (n >> 22) & 0xff);
  let v = (BigInt(n) << 2n) | 3n;
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};
const concatBytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const RESPONSE_HEADER = Uint8Array.of(0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01);
const encoder = new TextEncoder();
const epeeField = (name, type, value) => {
  const nameBytes = encoder.encode(name);
  return concatBytes(Uint8Array.of(nameBytes.length), nameBytes, Uint8Array.of(type), value);
};
const epeeString = (bytes) => concatBytes(varintSize(bytes.length), bytes);
const epeeSection = (fields) => concatBytes(varintSize(fields.length), ...fields);
const encodeBlocksResponse = (sources) => {
  const blocks = sources.map((source) =>
    epeeSection([
      epeeField("block", 10, epeeString(source.block)),
      epeeField(
        "txs",
        10 | 0x80,
        concatBytes(varintSize(source.txs.length), ...source.txs.map((tx) => epeeString(tx))),
      ),
    ]),
  );
  const root = epeeSection([
    epeeField("status", 10, epeeString(encoder.encode("OK"))),
    epeeField("untrusted", 11, Uint8Array.of(0)),
    epeeField("blocks", 12 | 0x80, concatBytes(varintSize(blocks.length), ...blocks)),
  ]);
  return concatBytes(RESPONSE_HEADER, root);
};
const binary19 = encodeBlocksResponse(decoded.sources.slice(0, 19));
const decoded19 = decodeBlocksResponse(binary19, { includeMinerHashes: true });
FIXTURES.grow = { decoded: decoded19, binary: binary19, hashes: decoded19.block_hashes, topHeight: 2271619 };
const resetGrowFixture = () => {
  FIXTURES.grow.decoded = decoded19;
  FIXTURES.grow.binary = binary19;
  FIXTURES.grow.hashes = decoded19.block_hashes;
  FIXTURES.grow.topHeight = 2271619;
};
const work = mkdtempSync(join(tmpdir(), "ninsei-browser-suite-"));

const chromeCandidates = [
  process.env.CHROME_BIN,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter(Boolean);
const chromeBin = chromeCandidates.find((candidate) => existsSync(candidate));
if (!chromeBin) {
  console.error("browser suite: Chrome/Chromium not found; set CHROME_BIN or install a browser");
  rmSync(work, { recursive: true, force: true });
  process.exit(2);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const json = (value) => Buffer.from(JSON.stringify(value));
const send = (res, status, value, path) => {
  const body = Buffer.isBuffer(value) ? value : json(value);
  const type =
    path === "/"
      ? "text/html"
      : Buffer.isBuffer(value) && path.endsWith(".bin")
        ? "application/octet-stream"
        : path.endsWith(".js")
          ? "text/javascript"
          : "application/json";
  stats.calls.push({ path, method: "response", bytes: body.length });
  stats.bytes += body.length;
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "access-control-allow-origin": "*" });
  res.end(body);
};
let stats;
let stalledOnceUsed = false;
const resetStats = () => {
  stats = { calls: [], bytes: 0, batchBodies: [] };
  stalledOnceUsed = false;
  resetGrowFixture();
};
resetStats();

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/stats/reset") {
    resetStats();
    return send(res, 200, { ok: true }, "/stats/reset");
  }
  if (url.pathname === "/stats")
    return send(res, 200, { calls: stats.calls, bytes: stats.bytes, batchBodies: stats.batchBodies }, "/stats");
  if (url.pathname === "/__advance-grow") {
    FIXTURES.grow.decoded = decoded;
    FIXTURES.grow.binary = twenty;
    FIXTURES.grow.hashes = BLOCK_HASHES;
    FIXTURES.grow.topHeight = 2271620;
    return send(res, 200, { ok: true }, "/__advance-grow");
  }
  if (url.pathname === "/") return send(res, 200, Buffer.from(html), "/");
  if (url.pathname === "/suite.js") return send(res, 200, readFileSync(join(work, "suite.js")), "/suite.js");
  if (url.pathname === "/sdk-recovery-worker.js")
    return send(
      res,
      200,
      readFileSync(join(ROOT, "assets/vendors/sdk/sdk-recovery-worker.js")),
      "/sdk-recovery-worker.js",
    );
  if (url.pathname === "/assets/vendors/sdk/sdk-browser.js")
    return send(
      res,
      200,
      readFileSync(join(ROOT, "assets/vendors/sdk/sdk-browser.js")),
      "/assets/vendors/sdk/sdk-browser.js",
    );
  if (url.pathname === "/assets/vendors/sdk/sdk-recovery-worker.js")
    return send(
      res,
      200,
      readFileSync(join(ROOT, "assets/vendors/sdk/sdk-recovery-worker.js")),
      "/assets/vendors/sdk/sdk-recovery-worker.js",
    );
  const segments = url.pathname.split("/").filter(Boolean);
  const fixtureName = segments.shift();
  const streamMode = fixtureName === "stalled" || fixtureName === "slowbody" ? fixtureName : null;
  const stalledOnceMode = fixtureName === "stalledonce";
  const record = FIXTURES[fixtureName] || (streamMode || stalledOnceMode ? FIXTURES.fixture20 : null);
  if (record) {
    const path = "/" + segments.join("/");
    const body =
      req.method === "POST"
        ? await new Promise((resolve) => {
            const chunks = [];
            req.on("data", (chunk) => chunks.push(chunk));
            req.on("end", () => resolve(Buffer.concat(chunks)));
          })
        : Buffer.alloc(0);
    stats.bytes += body.length;
    if (path === "/get_blocks_by_height.bin") {
      stats.batchBodies.push({ fixture: fixtureName, hex: body.toString("hex") });
      if (fixtureName === "grow") {
        const heights = decodePortableStorage(new Uint8Array(body)).heights;
        const chosen = heights.map((height) => decoded.sources[height - 2271600]);
        if (chosen.some((source) => !source)) return send(res, 404, {});
        return send(res, 200, Buffer.from(encodeBlocksResponse(chosen)), url.pathname);
      }
      if (streamMode === "stalled" || (stalledOnceMode && !stalledOnceUsed)) {
        if (stalledOnceMode) stalledOnceUsed = true;
        const binary = Buffer.from(record.binary);
        stats.calls.push({ path: url.pathname, method: "stream", bytes: binary.length });
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
        res.write(binary.subarray(0, Math.min(64, binary.length)));
        const timer = setTimeout(() => {
          try {
            res.destroy();
          } catch {
            /* already closed */
          }
        }, 4000);
        res.on("close", () => clearTimeout(timer));
        return undefined;
      }
      if (streamMode === "slowbody") {
        const binary = Buffer.from(record.binary);
        stats.calls.push({ path: url.pathname, method: "stream", bytes: binary.length });
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
        let offset = 0;
        const chunkSize = Math.ceil(binary.length / 8);
        const tick = () => {
          if (res.destroyed) return;
          if (offset >= binary.length) {
            res.end();
            return;
          }
          res.write(binary.subarray(offset, offset + chunkSize));
          offset += chunkSize;
          setTimeout(tick, 80);
        };
        tick();
        return undefined;
      }
      return send(res, 200, Buffer.from(record.binary), url.pathname);
    }
    if (
      path === "/json_rpc" ||
      path === "/get_transactions" ||
      path === "/get_transaction_pool_hashes" ||
      path === "/is_key_image_spent"
    ) {
      const call = body.length ? JSON.parse(body.toString("utf8")) : {};
      stats.calls.push({ path: url.pathname, method: call.method || path, bytes: body.length });
      if (path === "/json_rpc" && call.method === "get_info") {
        return send(
          res,
          200,
          { result: { status: "OK", height: record.topHeight, synchronized: true, nettype: "stagenet" } },
          url.pathname,
        );
      }
      if (path === "/json_rpc" && call.method === "get_block") {
        const height = Number(call.params && call.params.height);
        const index = record.decoded.blocks.findIndex((block) => Number(block.miner_tx.vin[0].gen.height) === height);
        if (index < 0) return send(res, 404, {}, url.pathname);
        const block = record.decoded.blocks[index];
        return send(
          res,
          200,
          {
            result: {
              status: "OK",
              block_header: {
                height,
                hash: record.hashes[index],
                prev_hash: block.prev_id,
                num_txes: block.tx_hashes.length,
                miner_tx_hash: record.decoded.miner_hashes[index],
              },
              tx_hashes: block.tx_hashes,
              json: JSON.stringify(block),
            },
          },
          url.pathname,
        );
      }
      if (path === "/json_rpc" && call.method === "get_block_header_by_height") {
        const height = Number(call.params && call.params.height);
        const index = record.decoded.blocks.findIndex((block) => Number(block.miner_tx.vin[0].gen.height) === height);
        if (index < 0) return send(res, 404, {}, url.pathname);
        return send(
          res,
          200,
          {
            result: {
              status: "OK",
              block_header: { height, hash: record.hashes[index], prev_hash: record.decoded.blocks[index].prev_id },
            },
          },
          url.pathname,
        );
      }
      if (path === "/get_transactions") {
        const hashes = call.txs_hashes || [];
        const txs = [],
          txsAsJson = [];
        for (const hash of hashes) {
          let found = null;
          for (let i = 0; i < record.decoded.blocks.length && !found; i += 1) {
            const j = record.decoded.blocks[i].tx_hashes.findIndex(
              (item) => String(item).toLowerCase() === String(hash).toLowerCase(),
            );
            if (j >= 0)
              found = {
                height: Number(record.decoded.blocks[i].miner_tx.vin[0].gen.height),
                tx: record.decoded.txs[i][j],
              };
          }
          if (!found) continue;
          txs.push({ tx_hash: hash, block_height: found.height, confirmations: 3 });
          txsAsJson.push(JSON.stringify(found.tx));
        }
        return send(res, 200, { status: "OK", txs, txs_as_json: txsAsJson }, url.pathname);
      }
      if (path === "/get_transaction_pool_hashes")
        return send(
          res,
          200,
          { status: "OK", tx_hashes: fixtureName.startsWith("poolbig") ? BIG_POOL_HASHES : [] },
          url.pathname,
        );
      if (path === "/is_key_image_spent") {
        const images = Array.isArray(call.key_images) ? call.key_images : [];
        return send(res, 200, { status: "OK", spent_status: images.map(() => 0) }, url.pathname);
      }
    }
    return send(res, 404, {}, url.pathname);
  }
  return send(res, 404, {}, url.pathname);
});

await build({
  entryPoints: [join(ROOT, "tools", "browser-suite-entry.mjs")],
  outfile: join(work, "suite.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  logLevel: "silent",
});
const html = `<!doctype html><meta charset="utf-8"><script type="module">
import { readRecovery, readRecoveryWitness, readWithdrawalCheck, verifyRecovery, verifyArrival, prepareRecoveryWorker, readRecoveryWithWorker } from "/suite.js";
const ADDRESS = ${JSON.stringify(ADDRESS)};
const SPEND_PUB = ${JSON.stringify(SPEND_PUB)};
const KEY_IMAGES = [{ keyImage: "11".repeat(32), outputKey: "22".repeat(32) }];
const base = (fixture, extra = {}) => ({
  node: { url: location.origin + "/" + fixture, operator: "recorded" },
  address: ADDRESS, viewSecret: ${VIEW}n, spendPub: SPEND_PUB,
  fromHeight: 2271600, toHeight: 2271619, timeoutMs: 15000, spentStatus: false, ...extra,
});
const shape = (result) => ({
  complete: result.complete, through: result.through || null, transfers: result.transfers ? result.transfers.length : 0,
  failed: result.failed || [], fromArrival: result.fromArrival, state: result.state,
  operatorReads: result.operatorReads ? result.operatorReads.length : undefined,
  progress: result.progress, saved: result.saved, firstComplete: result.firstComplete,
  verifiedComplete: result.verifiedComplete, poolIncomplete: result.poolIncomplete,
  first: result.first, sameAnswer: result.sameAnswer, freshAnswer: result.freshAnswer,
  freshComplete: result.freshComplete, otherComplete: result.otherComplete,
  overlapEqual: result.overlapEqual, overlapSecondComplete: result.overlapSecondComplete,
  coalesceFirstOk: result.coalesceFirstOk, coalesceSecondError: result.coalesceSecondError,
  coalesceSecondComplete: result.coalesceSecondComplete, firstThrough: result.firstThrough,
  secondThrough: result.secondThrough,
});
const pageFetch = (...args) => fetch(...args);
globalThis.run = async (name) => {
  const started = performance.now();
  let result;
  if (name === "bundle-smoke") {
    const mod = await import("/assets/vendors/sdk/sdk-browser.js");
    const names = ["createNinsei", "createSwaps", "createQuotes", "createActions", "createRecovery", "evmWallet", "localStorageAdapter", "memoryAdapter", "SdkError", "ERROR_CODES", "STEP_CODES", "CHECK_CODES", "readyLateSec"];
    const missing = names.filter((key) => !(key in mod));
    let workerReady = false, error = null;
    try {
      const swaps = mod.createSwaps({});
      workerReady = await swaps.prepareRecoveryWorker({ workerUrl: "/assets/vendors/sdk/sdk-recovery-worker.js" });
    } catch (cause) { error = String(cause && cause.message || cause); }
    const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
    result = { missing, workerReady, error, resources, exports: Object.keys(mod).length };
    return { ...result, elapsed: performance.now() - started };
  }
  if (name === "batch-direct") result = await readRecovery(base("fixture20"));
  else if (name === "batch-worker") result = await readRecoveryWithWorker(base("fixture20", { fetch: pageFetch }));
  else if (name === "worker-cache-repeated") {
    const first = await readRecoveryWithWorker(base("fixture20", { fetch: pageFetch }));
    const second = await readRecoveryWithWorker(base("fixture20", { fetch: pageFetch }));
    result = { ...second, firstComplete: first.complete === true };
  }
  else if (name === "worker-cache-pool-six") {
    let last = null;
    for (let index = 0; index < 6; index += 1) {
      last = await readRecoveryWithWorker(
        base("poolbig", { fetch: pageFetch, _poolBudget: { used: 0, limit: 1000 } }),
      );
    }
    result = { ...last, poolIncomplete: last.poolIncomplete || null };
  }
  else if (name === "worker-cache-after-verify") {
    const verified = await verifyArrival({
      nodes: [{ url: location.origin + "/poolbiga", operator: "a" }, { url: location.origin + "/poolbigb", operator: "b" }],
      address: ADDRESS, viewSecret: ${VIEW}n, spendPub: SPEND_PUB, fromHeight: 2271600, toHeight: 2271619,
      expectedAtomic: "1", minConfirmations: 1, amountRule: "exact",
      timeoutMs: 15000, spentStatus: false, keyImages: KEY_IMAGES, _poolBudget: { used: 0, limit: 1000 },
    });
    const read = await readRecoveryWithWorker(base("poolbiga", { fetch: pageFetch }));
    const readB = await readRecoveryWithWorker(base("poolbigb", { fetch: pageFetch }));
    result = { ...read, otherComplete: readB.complete === true, verifiedComplete: verified.state !== "unknown" && (verified.failed || []).length === 0 };
  }
  else if (name === "worker-cache-before-verify") {
    const read = await readRecoveryWithWorker(
      base("poolbiga", { fetch: pageFetch, _poolBudget: { used: 0, limit: 1000 } }),
    );
    const verified = await verifyArrival({
      nodes: [{ url: location.origin + "/poolbiga", operator: "a" }, { url: location.origin + "/poolbigb", operator: "b" }],
      address: ADDRESS, viewSecret: ${VIEW}n, spendPub: SPEND_PUB, fromHeight: 2271600, toHeight: 2271619,
      expectedAtomic: "1", minConfirmations: 1, amountRule: "exact",
      timeoutMs: 15000, spentStatus: false, keyImages: KEY_IMAGES, _poolBudget: { used: 0, limit: 1000 },
    });
    result = { ...read, otherComplete: true, verifiedComplete: verified.state !== "unknown" && (verified.failed || []).length === 0 };
  }
  else if (name === "batch-worker-prewarm") {
    const ready = await prepareRecoveryWorker();
    const read = await readRecoveryWithWorker(base("fixture20", { fetch: pageFetch }));
    result = { ...read, ready };
  } else if (name === "batch-single") result = await readRecovery(base("fixture20", { blockRead: "single" }));
  else if (name === "witness") result = await readRecoveryWitness({
    node: { url: location.origin + "/fixture20", operator: "witness" }, address: ADDRESS,
    viewSecret: ${VIEW}n, spendPub: SPEND_PUB, fromHeight: 2271605, tipHeight: 2271619, timeoutMs: 15000,
  });
  else if (name === "two-nodes") result = await verifyRecovery({
    nodes: [{ url: location.origin + "/fixture20a", operator: "a" }, { url: location.origin + "/fixture20b", operator: "b" }],
    address: ADDRESS, viewSecret: ${VIEW}n, spendPub: SPEND_PUB, fromHeight: 2271600, toHeight: 2271619,
    timeoutMs: 15000, spentStatus: false, keyImages: KEY_IMAGES,
  });
  else if (name === "withdrawal") result = await readWithdrawalCheck({
    node: { url: location.origin + "/fixture20", operator: "recorded" }, address: ADDRESS,
    viewSecret: ${VIEW}n, spendPub: SPEND_PUB, fromHeight: 2271600, toHeight: 2271619,
    timeoutMs: 15000, spentStatus: true, keyImages: KEY_IMAGES,
  });
  else if (name === "worker-progress") {
    let progress = 0, saved = 0;
    const checkpoint = { read: () => null, save: () => { saved += 1; }, discard: () => {} };
    const read = await readRecoveryWithWorker(base("fixture20", { fetch: pageFetch, onProgress: () => { progress += 1; }, checkpoint }));
    result = { ...read, progress, saved };
  } else if (name === "worker-stalled-timeout") {
    let failure = null, outcome = null;
    try {
      const read = await readRecoveryWithWorker(base("stalled", { fetch: pageFetch, timeoutMs: 500 }));
      outcome = { complete: read.complete, failed: read.failed || [] };
    } catch (error) { failure = { code: error.code || null, why: error.params && error.params.why || null, name: error.name || null }; }
    const elapsed = performance.now() - started;
    const next = await readRecoveryWithWorker(base("fixture20", { fetch: pageFetch }));
    return { error: failure, outcome, elapsed, nextComplete: next.complete === true, nextThrough: next.through || null, nextTransfers: next.transfers.length };
  } else if (name === "worker-stalled-abort") {
    const controller = new AbortController();
    const abortFetch = async (...args) => {
      const response = await fetch(...args);
      if (String(args[0]).includes("/get_blocks_by_height.bin")) setTimeout(() => controller.abort(), 80);
      return response;
    };
    let failure = null, outcome = null;
    try {
      const read = await readRecoveryWithWorker(base("stalled", { fetch: abortFetch, signal: controller.signal, timeoutMs: 4000 }));
      outcome = { complete: read.complete, failed: read.failed || [] };
    } catch (error) { failure = { code: error.code || null, why: error.params && error.params.why || null, name: error.name || null }; }
    return { error: failure, outcome, elapsed: performance.now() - started };
  } else if (name === "worker-cache-overlap-same") {
    const request = base("poolbig", { fetch: pageFetch, _poolBudget: { used: 0, limit: 1000 } });
    const [first, second] = await Promise.all([readRecoveryWithWorker(request), readRecoveryWithWorker(request)]);
    const answer = (read) => JSON.stringify({
      complete: read.complete === true, through: read.through || null,
      transfers: read.transfers ? read.transfers.length : null, failed: read.failed || [],
    });
    result = { ...first, overlapEqual: answer(first) === answer(second), overlapSecondComplete: second.complete === true };
  } else if (name === "worker-cache-overlap-queue") {
    const firstReq = base("poolbig", { fetch: pageFetch, _poolBudget: { used: 0, limit: 1000 } });
    const secondReq = base("poolbig", { fetch: pageFetch, _poolBudget: { used: 0, limit: 1000 }, minConfirmations: 2 });
    const [first, second] = await Promise.all([readRecoveryWithWorker(firstReq), readRecoveryWithWorker(secondReq)]);
    const answer = (read) => JSON.stringify({
      complete: read.complete === true, through: read.through || null,
      transfers: read.transfers ? read.transfers.length : null, failed: read.failed || [],
    });
    result = { ...first, overlapEqual: answer(first) === answer(second), overlapSecondComplete: second.complete === true };
  } else if (name === "worker-cache-new-block") {
    const first = await readRecoveryWithWorker(base("grow", { fetch: pageFetch, timeoutMs: 5000 }));
    await fetch("/__advance-grow");
    const second = await readRecoveryWithWorker(base("grow", { fetch: pageFetch, timeoutMs: 5000 }));
    result = {
      ...second,
      firstComplete: first.complete === true,
      firstThrough: first.through ? first.through.height : null,
      secondThrough: second.through ? second.through.height : null,
      otherComplete: true,
    };
  } else if (name === "worker-cache-coalesce-network") {
    const [first, second] = await Promise.allSettled([
      readRecoveryWithWorker(base("coalescenet", { fetch: pageFetch })),
      readRecoveryWithWorker(base("coalescenet", { fetch: pageFetch, network: "mainnet" })),
    ]);
    result = {
      ...(first.status === "fulfilled" ? first.value : {}),
      coalesceFirstOk: first.status === "fulfilled" && first.value.complete === true,
      coalesceSecondError:
        second.status === "rejected"
          ? { code: second.reason && second.reason.code, why: second.reason && second.reason.params && second.reason.params.why }
          : null,
      coalesceSecondComplete: second.status === "fulfilled" && second.value.complete === true,
    };
  } else if (name === "worker-cache-coalesce-keyimages") {
    const request = (keyImage) =>
      base("coalesceki", { fetch: pageFetch, spentStatus: false, keyImages: [keyImage] });
    const [first, second] = await Promise.all([
      readRecoveryWithWorker(request("11".repeat(32))),
      readRecoveryWithWorker(request("22".repeat(32))),
    ]);
    result = {
      ...first,
      coalesceFirstOk: first.complete === true,
      coalesceSecondComplete: second.complete === true,
      overlapEqual: true,
    };
  } else if (name === "worker-cache-coalesce-txid") {
    const request = (txid) => base("coalescetx", { fetch: pageFetch, txid });
    const [first, second] = await Promise.all([
      readRecoveryWithWorker(request("aa".repeat(32))),
      readRecoveryWithWorker(request("bb".repeat(32))),
    ]);
    result = {
      ...first,
      coalesceFirstOk: first.complete === true,
      coalesceSecondComplete: second.complete === true,
      overlapEqual: true,
    };
  } else if (name === "worker-cache-timeout-next" || name === "worker-cache-abort-next") {
    let first = null;
    try {
      if (name === "worker-cache-timeout-next") {
        const read = await readRecoveryWithWorker(base("stalledonce", { fetch: pageFetch, timeoutMs: 500 }));
        first = { complete: read.complete === true, failed: read.failed || [] };
      } else {
        const controller = new AbortController();
        const abortFetch = async (...args) => {
          const response = await fetch(...args);
          if (String(args[0]).includes("/get_blocks_by_height.bin")) setTimeout(() => controller.abort(), 80);
          return response;
        };
        const read = await readRecoveryWithWorker(
          base("stalledonce", { fetch: abortFetch, signal: controller.signal, timeoutMs: 4000 }),
        );
        first = { complete: read.complete === true, failed: read.failed || [] };
      }
    } catch (error) {
      first = { code: error.code || null, why: (error.params && error.params.why) || null, name: error.name || null };
    }
    const same = await readRecoveryWithWorker(base("stalledonce", { fetch: pageFetch }));
    const fresh = await readRecoveryWithWorker(base("fixture20", { fetch: pageFetch }));
    const answer = (read) => JSON.stringify({
      complete: read.complete === true,
      through: read.through || null,
      transfers: read.transfers ? read.transfers.length : null,
      failed: read.failed || [],
    });
    result = { ...same, first, sameAnswer: answer(same), freshAnswer: answer(fresh), freshComplete: fresh.complete === true };
  } else if (name === "worker-slow-body") result = await readRecoveryWithWorker(base("slowbody", { fetch: pageFetch, timeoutMs: 700 }));
  else if (name === "partial") result = await readRecovery(base("fixture20partial"));
  else throw new Error("unknown scenario: " + name);
  return { ...shape(result), ready: result.ready, elapsed: performance.now() - started };
};
globalThis.ready = true;
</script>`;
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

async function launchChrome() {
  const userData = mkdtempSync(join(tmpdir(), "ninsei-suite-chrome-"));
  const child = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userData}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome did not report a DevTools URL")), 30000);
    child.stderr.on("data", (data) => {
      stderr += data.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited ${code}: ${stderr.slice(-400)}`));
    });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("Chrome DevTools WebSocket failed"));
  });
  let sequence = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
    else resolve(message.result);
  };
  const cdpSend = (method, params = {}, sessionId = null) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  const close = async () => {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    await sleep(100);
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      /* Windows can hold the profile briefly */
    }
  };
  return { send: cdpSend, close };
}

async function applyProfile(cdp, sessionId, profile) {
  const sendCommand = (method, params = {}) => cdp.send(method, params, sessionId);
  await sendCommand("Network.enable");
  await sendCommand("Network.setCacheDisabled", { cacheDisabled: true });
  if (profile.phone) {
    await sendCommand("Network.emulateNetworkConditions", {
      offline: false,
      latency: 240,
      downloadThroughput: 200000,
      uploadThroughput: 200000,
      connectionType: "cellular3g",
    });
  }
  if (profile.cpu > 1) await sendCommand("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
}

async function openPage(cdp, profile) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const sendCommand = (method, params = {}) => cdp.send(method, params, sessionId);
  await sendCommand("Page.enable");
  await sendCommand("Runtime.enable");
  await applyProfile(cdp, sessionId, profile);
  await sendCommand("Page.navigate", { url: origin + "/" });
  for (let i = 0; i < 600; i += 1) {
    try {
      const result = await sendCommand("Runtime.evaluate", {
        expression: "globalThis.ready === true",
        returnByValue: true,
      });
      if (result && result.result && result.result.value === true) break;
    } catch {
      /* navigation still loading */
    }
    if (i === 599) throw new Error("page did not become ready");
    await sleep(50);
  }
  const evaluate = async (expression) => {
    const result = await sendCommand("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result && result.exceptionDetails) {
      const detail = result.exceptionDetails.exception && result.exceptionDetails.exception.description;
      throw new Error(detail || result.exceptionDetails.text || "page evaluation failed");
    }
    return result && result.result ? result.result.value : undefined;
  };
  const close = async () => {
    try {
      await cdp.send("Target.closeTarget", { targetId });
    } catch {
      /* already closed */
    }
  };
  return { evaluate, close };
}

const check = (condition, message) => {
  if (!condition) {
    console.log("  FAIL  " + message);
    throw new Error("browser suite failed: " + message);
  }
  console.log("  ok    " + message);
};
const getStats = async () => (await fetch(origin + "/stats")).json();
const resetFixtureStats = async () => {
  await fetch(origin + "/stats/reset");
};
const codeBytes = (statsData, path) =>
  statsData.calls.filter((call) => call.path === path).reduce((sum, call) => sum + call.bytes, 0);
const batchCalls = (statsData, fixture) => statsData.batchBodies.filter((entry) => entry.fixture === fixture);
const rpcCalls = (statsData, fixture) => statsData.calls.filter((call) => call.path.startsWith(`/${fixture}/`));
const SCENARIOS = [
  "bundle-smoke",
  "batch-direct",
  "batch-worker",
  "batch-worker-prewarm",
  "worker-cache-repeated",
  "worker-cache-pool-six",
  "worker-cache-after-verify",
  "worker-cache-before-verify",
  "worker-cache-overlap-same",
  "worker-cache-overlap-queue",
  "worker-cache-coalesce-network",
  "worker-cache-coalesce-keyimages",
  "worker-cache-coalesce-txid",
  "worker-cache-new-block",
  "batch-single",
  "witness",
  "two-nodes",
  "withdrawal",
  "worker-progress",
  "worker-stalled-timeout",
  "worker-stalled-abort",
  "worker-cache-timeout-next",
  "worker-cache-abort-next",
  "worker-slow-body",
  "partial",
];
const PROFILES = {
  browser: { cpu: 0, phone: false },
  phone: { cpu: 6, phone: true },
};
const ONLY_SCENARIOS = process.env.BROWSER_SUITE_SCENARIOS
  ? process.env.BROWSER_SUITE_SCENARIOS.split(",")
      .map((value) => value.trim())
      .filter(Boolean)
  : null;
const ONLY_PROFILES = process.env.BROWSER_SUITE_PROFILES
  ? process.env.BROWSER_SUITE_PROFILES.split(",")
      .map((value) => value.trim())
      .filter(Boolean)
  : null;
const REQ20_HEX = Buffer.from(req20).toString("hex");

let cdp;
try {
  cdp = await launchChrome();
  for (const [profileName, profile] of Object.entries(PROFILES)) {
    if (ONLY_PROFILES && !ONLY_PROFILES.includes(profileName)) continue;
    console.log(`profile ${profileName}:`);
    for (const scenario of SCENARIOS) {
      if (ONLY_SCENARIOS && !ONLY_SCENARIOS.includes(scenario)) continue;
      await resetFixtureStats();
      const page = await openPage(cdp, profile);
      let run;
      try {
        run = await page.evaluate(`globalThis.run(${JSON.stringify(scenario)})`);
      } finally {
        await page.close();
      }
      const statsData = await getStats();
      const elapsed = Math.round(Number(run.elapsed || 0));
      console.log(
        `  ${scenario}: elapsed=${elapsed}ms requests=${statsData.calls.length} bytes=${statsData.bytes} codeBytes=${codeBytes(statsData, "/suite.js") + codeBytes(statsData, "/sdk-recovery-worker.js") + codeBytes(statsData, "/assets/vendors/sdk/sdk-browser.js") + codeBytes(statsData, "/assets/vendors/sdk/sdk-recovery-worker.js")}`,
      );
      if (scenario === "bundle-smoke") {
        check(Array.isArray(run.missing) && run.missing.length === 0, `${profileName}: bundle exports are present`);
        check(run.workerReady === true && !run.error, `${profileName}: the worker asset becomes ready`);
        check(
          Array.isArray(run.resources) && !run.resources.some((name) => /monero-ts|\.wasm(?:$|[?#])/i.test(name)),
          `${profileName}: no monero-ts or WASM resource is loaded`,
        );
        check(
          codeBytes(statsData, "/assets/vendors/sdk/sdk-browser.js") > 0 &&
            codeBytes(statsData, "/assets/vendors/sdk/sdk-browser.js") <= 800000,
          `${profileName}: sdk-browser.js stays inside its size budget`,
        );
        check(
          codeBytes(statsData, "/assets/vendors/sdk/sdk-recovery-worker.js") > 0 &&
            codeBytes(statsData, "/assets/vendors/sdk/sdk-recovery-worker.js") <= 150000,
          `${profileName}: sdk-recovery-worker.js stays inside its size budget`,
        );
        continue;
      }
      if (scenario === "worker-stalled-timeout") {
        const why =
          (run.error && run.error.why) ||
          ((run.outcome && run.outcome.failed) || []).find((failure) => failure.why)?.why;
        check(why === "timeout", `${profileName}: a stalled worker body stops with the timeout answer`);
        check(elapsed < 3000, `${profileName}: the timeout answer arrives without waiting for the server to close`);
        check(run.nextComplete === true, `${profileName}: a following read on the same page completes`);
        continue;
      }
      if (scenario === "worker-stalled-abort") {
        const why =
          (run.error && run.error.why) ||
          ((run.outcome && run.outcome.failed) || []).find((failure) => failure.why)?.why;
        check(why === "cancelled", `${profileName}: an aborted worker body stops with the cancelled answer`);
        check(elapsed < 2500, `${profileName}: the abort ends without waiting for the idle bound`);
        continue;
      }
      if (scenario !== "partial") check(run.complete === true, `${profileName}: ${scenario} completes`);
      if (["batch-direct", "batch-worker", "batch-worker-prewarm"].includes(scenario)) {
        check(
          run.through && run.through.hash === BLOCK_HASHES[19],
          `${profileName}: ${scenario} ends at the fixture block hash`,
        );
        check(
          batchCalls(statsData, "fixture20").length === 1,
          `${profileName}: ${scenario} uses one binary batch request`,
        );
        check(
          statsData.batchBodies.some((body) => body.hex === REQ20_HEX),
          `${profileName}: ${scenario} sends the recorded request bytes`,
        );
        check(
          !rpcCalls(statsData, "fixture20").some(
            (call) => call.method === "get_block" || call.path.endsWith("/get_transactions"),
          ),
          `${profileName}: ${scenario} does not call the legacy JSON block paths`,
        );
      }
      if (scenario === "batch-single") {
        check(
          run.through && run.through.hash === BLOCK_HASHES[19],
          `${profileName}: single-block walk ends at the fixture hash`,
        );
        check(
          rpcCalls(statsData, "fixture20").some((call) => call.method === "get_block"),
          `${profileName}: single-block walk uses get_block`,
        );
        check(
          batchCalls(statsData, "fixture20").length === 0,
          `${profileName}: single-block walk never calls the batch route`,
        );
      }
      if (scenario === "worker-cache-repeated") {
        check(run.firstComplete === true && run.complete === true, `${profileName}: repeated worker reads complete`);
        check(
          batchCalls(statsData, "fixture20").length === 1,
          `${profileName}: the second worker read uses the page block cache`,
        );
      }
      if (scenario === "worker-cache-pool-six") {
        const poolCalls = statsData.calls.filter((call) => call.method === "/get_transaction_pool_hashes");
        check(
          run.complete === true && run.poolIncomplete === "budget",
          `${profileName}: six worker reads keep the incomplete-pool answer`,
        );
        check(poolCalls.length === 1, `${profileName}: six worker reads request the over-budget pool once`);
        check(
          batchCalls(statsData, "poolbig").length === 1,
          `${profileName}: six worker reads download the blocks once`,
        );
      }
      if (scenario === "worker-cache-after-verify" || scenario === "worker-cache-before-verify") {
        const poolCalls = (fixture) =>
          statsData.calls.filter(
            (call) =>
              call.path === `/${fixture}/get_transaction_pool_hashes` && call.method === "/get_transaction_pool_hashes",
          ).length;
        check(
          run.verifiedComplete === true && run.complete === true && run.otherComplete === true,
          `${profileName}: ${scenario} completes both reads`,
        );
        check(
          batchCalls(statsData, "poolbiga").length === 1 && batchCalls(statsData, "poolbigb").length === 1,
          `${profileName}: ${scenario} shares the page block cache in both orders`,
        );
        check(
          poolCalls("poolbiga") === 1 && poolCalls("poolbigb") === (scenario === "worker-cache-before-verify" ? 1 : 0),
          `${profileName}: ${scenario} shares the over-budget pool memory for the same node`,
        );
      }
      if (scenario === "worker-cache-overlap-same" || scenario === "worker-cache-overlap-queue") {
        const infoCalls = statsData.calls.filter(
          (call) => call.path === "/poolbig/json_rpc" && call.method === "get_info",
        ).length;
        const poolCalls = statsData.calls.filter(
          (call) =>
            call.path === "/poolbig/get_transaction_pool_hashes" && call.method === "/get_transaction_pool_hashes",
        ).length;
        check(
          run.complete === true && run.overlapSecondComplete === true && run.overlapEqual === true,
          `${profileName}: ${scenario} both overlapping reads complete with the same answer`,
        );
        check(
          batchCalls(statsData, "poolbig").length === 1 && poolCalls === 1,
          `${profileName}: ${scenario} downloads the blocks and the pool once`,
        );
        if (scenario === "worker-cache-overlap-same") {
          check(
            infoCalls <= 2,
            `${profileName}: identical concurrent reads share one worker (${infoCalls} get_info calls)`,
          );
        } else {
          check(
            infoCalls >= 4,
            `${profileName}: different concurrent reads take separate turns on the node (${infoCalls} get_info calls)`,
          );
        }
      }
      if (scenario === "worker-cache-new-block") {
        const batches = statsData.batchBodies
          .filter((entry) => entry.fixture === "grow")
          .map((entry) => decodePortableStorage(Buffer.from(entry.hex, "hex")).heights);
        check(
          run.firstComplete === true &&
            run.complete === true &&
            run.firstThrough === 2271618 &&
            run.secondThrough === 2271619,
          `${profileName}: ${scenario} reaches the new tip after the first read`,
        );
        check(
          batches.length === 2 && batches[0].length === 19 && batches[1].length === 1 && batches[1][0] === 2271619,
          `${profileName}: ${scenario} downloads only the new block on the second read`,
        );
      }
      if (scenario === "worker-cache-coalesce-network") {
        check(
          run.coalesceFirstOk === true &&
            run.coalesceSecondError &&
            run.coalesceSecondError.code === "bad-input" &&
            run.coalesceSecondError.why === "address-network-mismatch",
          `${profileName}: ${scenario} keeps the network refusal on the different request`,
        );
      }
      if (scenario === "worker-cache-coalesce-keyimages" || scenario === "worker-cache-coalesce-txid") {
        const fixture = scenario === "worker-cache-coalesce-keyimages" ? "coalesceki" : "coalescetx";
        const infoCalls = statsData.calls.filter(
          (call) => call.path === `/${fixture}/json_rpc` && call.method === "get_info",
        ).length;
        check(
          run.coalesceFirstOk === true && run.coalesceSecondComplete === true,
          `${profileName}: ${scenario} completes both distinct requests`,
        );
        check(
          infoCalls >= 4,
          `${profileName}: ${scenario} does not coalesce distinct requests (${infoCalls} get_info calls)`,
        );
      }
      if (scenario === "worker-cache-timeout-next" || scenario === "worker-cache-abort-next") {
        check(
          run.first &&
            (run.first.code || run.first.why || run.first.complete === false || (run.first.failed || []).length > 0),
          `${profileName}: ${scenario} first read failed`,
        );
        check(
          run.complete === true && run.freshComplete === true && run.sameAnswer === run.freshAnswer,
          `${profileName}: ${scenario} next same-node read matches a fresh page`,
        );
      }
      if (scenario === "witness") {
        check(batchCalls(statsData, "fixture20").length === 1, `${profileName}: witness uses one batch request`);
        check(
          statsData.batchBodies.some((body) => body.hex === REQ20_HEX),
          `${profileName}: witness requests the whole 20-block grid window`,
        );
      }
      if (scenario === "two-nodes") {
        check(run.operatorReads === 2, `${profileName}: verifyRecovery reads both operators`);
        check(
          batchCalls(statsData, "fixture20a").length === 1 && batchCalls(statsData, "fixture20b").length === 1,
          `${profileName}: both operators use the binary batch route`,
        );
      }
      if (scenario === "withdrawal") {
        check(run.fromArrival === false, `${profileName}: withdrawal check falls back to the block walk`);
        check(
          batchCalls(statsData, "fixture20").length === 1,
          `${profileName}: withdrawal fallback uses one batch request`,
        );
      }
      if (scenario === "worker-progress") {
        check(run.progress > 0, `${profileName}: worker reports progress`);
        check(run.saved > 0, `${profileName}: worker writes the checkpoint`);
      }
      if (scenario === "partial") {
        check(
          run.complete === false &&
            run.through === null &&
            run.failed.some((failure) => failure.why === "partial-answer"),
          `${profileName}: a partial batch is an incomplete read`,
        );
        check(
          !rpcCalls(statsData, "fixture20partial").some((call) => call.method === "get_block"),
          `${profileName}: a partial batch does not fall back to the legacy route`,
        );
      }
    }
  }
  console.log("browser suite: all checks passed");
} finally {
  await cdp?.close();
  server.close();
  rmSync(work, { recursive: true, force: true });
}
