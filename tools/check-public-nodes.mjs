#!/usr/bin/env node
// PUBLIC MONERO NODE COMPATIBILITY FOR THE SDK. A browser caller reads a node directly, so the node must answer
// the SDK's routes and CORS. This check is deterministic by default (a fake node), and `--live` re-checks the
// default mainnet and stagenet lists at their current tips. The self-test also has a breaking run: removing the
// CORS guard from a copy of this file must redden the check.
// Run: node tools/check-public-nodes.mjs [--live]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { DEFAULT_XMR_NODES } from "../src/config.mjs";
import { encodeBlocksByHeightRequest, decodeBlocksResponse } from "../engine/monero/blocks-parser/index.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = new Uint8Array(readFileSync(join(ROOT, "tools/fixtures/monero-blocks-parser/stagenet-20.bin")));
const TIMEOUT_MS = 15000;
const LIVE_ATTEMPTS = 2;
const LIVE_RETRY_DELAY_MS = 1500;

const corsHeader = (res) => {
  try {
    return res && res.headers && typeof res.headers.get === "function"
      ? res.headers.get("access-control-allow-origin")
      : null;
  } catch {
    return null;
  }
};

/** Probe one node once for browser compatibility: CORS, get_info, the 20-block batch, pool and get_transactions. */
async function probePublicNode(node, { network, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const url = String((node && node.url) || "").replace(/\/+$/, "");
  const failures = [];
  const add = (code) => {
    if (!failures.includes(code)) failures.push(code);
  };
  const post = async (path, body, code) => {
    let res;
    try {
      res = await fetchImpl(url + path, {
        method: "POST",
        headers: { "Content-Type": "text/plain", Origin: "https://ninsei.finance" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      add("network");
      return null;
    }
    if (!res || res.ok !== true) {
      add(code);
      return null;
    }
    if (!corsHeader(res)) add("cors");
    return res;
  };
  if (!url) return { url, operator: (node && node.operator) || null, ok: false, failures: ["url"] };

  let info = null;
  const infoRes = await post("/json_rpc", JSON.stringify({ jsonrpc: "2.0", id: "info", method: "get_info" }), "info");
  if (infoRes) {
    try {
      const r = (await infoRes.json()).result || {};
      const height = Number(r.height);
      if (
        !Number.isSafeInteger(height) ||
        height <= 20 ||
        r.synchronized !== true ||
        (network && r.nettype !== network)
      )
        add("info");
      else info = { height, nettype: r.nettype || null };
    } catch {
      add("info");
    }
  }

  if (info) {
    const heights = Array.from({ length: 20 }, (_, i) => info.height - 20 + i);
    const batchRes = await post("/get_blocks_by_height.bin", encodeBlocksByHeightRequest(heights), "batch");
    if (batchRes) {
      try {
        const bytes = new Uint8Array(await batchRes.arrayBuffer());
        const decoded = decodeBlocksResponse(bytes, { includeMinerHashes: true });
        if (!Array.isArray(decoded.blocks) || decoded.blocks.length !== 20) add("batch");
      } catch {
        add("batch");
      }
    }
  }

  const poolRes = await post("/get_transaction_pool_hashes", "{}", "pool");
  if (poolRes) {
    try {
      const body = await poolRes.json();
      if (!body || typeof body !== "object") add("pool");
    } catch {
      add("pool");
    }
  }
  const txRes = await post(
    "/get_transactions",
    JSON.stringify({ txs_hashes: [], decode_as_json: true }),
    "transactions",
  );
  if (txRes) {
    try {
      await txRes.json();
    } catch {
      add("transactions");
    }
  }

  return { url, operator: node.operator || null, ok: failures.length === 0, failures, ...(info || {}) };
}

/** Check one node, retrying a failed probe up to `attempts` times after `retryDelayMs`. */
export async function checkPublicNode(
  node,
  { network, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, attempts = 1, retryDelayMs = 0 } = {},
) {
  const limit = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
  const delay = Number.isFinite(retryDelayMs) && retryDelayMs > 0 ? Number(retryDelayMs) : 0;
  let result = null;
  for (let attempt = 1; attempt <= limit; attempt += 1) {
    result = await probePublicNode(node, { network, fetchImpl, timeoutMs });
    result.attempts = attempt;
    if (result.ok || attempt === limit) return result;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return result;
}

const fakeNode =
  ({
    cors = true,
    networkError = false,
    batch = true,
    info = true,
    infoStatus = 200,
    nettype = "stagenet",
    pool = true,
    transactions = true,
    height = 2271620,
  } = {}) =>
  async (url, init) => {
    if (networkError) throw new TypeError("fetch failed");
    const path = new URL(url).pathname;
    const headers = new Headers(cors ? { "access-control-allow-origin": "*" } : {});
    if (path === "/get_blocks_by_height.bin") {
      if (!batch) return { ok: false, status: 500, headers };
      return {
        ok: true,
        status: 200,
        headers,
        arrayBuffer: async () => FIXTURE.buffer.slice(FIXTURE.byteOffset, FIXTURE.byteOffset + FIXTURE.byteLength),
      };
    }
    if (path === "/json_rpc") {
      const body = JSON.parse(init.body);
      if (body.method === "get_info") {
        if (infoStatus !== 200) return { ok: false, status: infoStatus, headers };
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => ({ result: { height, synchronized: info, nettype } }),
        };
      }
      return { ok: false, status: 404, headers };
    }
    if (path === "/get_transaction_pool_hashes") {
      if (!pool) return { ok: false, status: 500, headers };
      return { ok: true, status: 200, headers, json: async () => ({ tx_hashes: [] }) };
    }
    if (path === "/get_transactions") {
      if (!transactions) return { ok: false, status: 500, headers };
      return { ok: true, status: 200, headers, json: async () => ({ txs: [], txs_as_json: [] }) };
    }
    return { ok: false, status: 404, headers };
  };

async function selfTest({ mutate = true } = {}) {
  const cases = [
    ["a good node passes", {}, (r) => r.ok === true && r.height === 2271620],
    ["a missing CORS header fails", { cors: false }, (r) => r.ok === false && r.failures.includes("cors")],
    ["a network failure fails", { networkError: true }, (r) => r.ok === false && r.failures.includes("network")],
    ["an unsynchronized node fails", { info: false }, (r) => r.ok === false && r.failures.includes("info")],
    ["a missing get_info route fails", { infoStatus: 404 }, (r) => r.ok === false && r.failures.includes("info")],
    ["a wrong nettype fails", { nettype: "mainnet" }, (r) => r.ok === false && r.failures.includes("info")],
    ["a missing batch route fails", { batch: false }, (r) => r.ok === false && r.failures.includes("batch")],
    ["a failing pool route fails", { pool: false }, (r) => r.ok === false && r.failures.includes("pool")],
    [
      "a failing transactions route fails",
      { transactions: false },
      (r) => r.ok === false && r.failures.includes("transactions"),
    ],
  ];
  let failed = 0;
  for (const [name, options, want] of cases) {
    const r = await checkPublicNode(
      { url: "https://node.example", operator: "test" },
      { network: "stagenet", fetchImpl: fakeNode(options) },
    );
    const ok = want(r);
    console.log((ok ? "  ok    " : "  FAIL  ") + name + (ok ? "" : " " + JSON.stringify(r)));
    if (!ok) failed += 1;
  }
  let probes = 0;
  const flaky = async (url, init) => {
    if (new URL(url).pathname === "/json_rpc") probes += 1;
    return fakeNode(probes === 1 ? { pool: false } : {})(url, init);
  };
  const retryCases = [
    [
      "a node that fails once passes on the retry",
      () =>
        checkPublicNode(
          { url: "https://node.example", operator: "test" },
          { network: "stagenet", fetchImpl: flaky, attempts: 2, retryDelayMs: 0 },
        ),
      (r) => r.ok === true && r.attempts === 2,
    ],
    [
      "a node that fails every attempt still fails",
      () =>
        checkPublicNode(
          { url: "https://node.example", operator: "test" },
          { network: "stagenet", fetchImpl: fakeNode({ pool: false }), attempts: 2, retryDelayMs: 0 },
        ),
      (r) => r.ok === false && r.attempts === 2 && r.failures.includes("pool"),
    ],
  ];
  for (const [name, probe, want] of retryCases) {
    const r = await probe();
    const ok = want(r);
    console.log((ok ? "  ok    " : "  FAIL  ") + name + (ok ? "" : " " + JSON.stringify(r)));
    if (!ok) failed += 1;
  }
  if (failed) throw new Error("public nodes self-test failed");

  if (mutate) {
    const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
    const copyOf = (text) =>
      text
        .replace(
          'const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");',
          `const ROOT = ${JSON.stringify(ROOT)};`,
        )
        .replace('from "../src/config.mjs"', `from "${pathToFileURL(join(ROOT, "src/config.mjs")).href}"`)
        .replace(
          'from "../engine/monero/blocks-parser/index.mjs"',
          `from "${pathToFileURL(join(ROOT, "engine/monero/blocks-parser/index.mjs")).href}"`,
        );
    const dir = mkdtempSync(join(tmpdir(), "check-public-nodes-"));
    try {
      const file = join(dir, "check-public-nodes.mjs");
      const corsAnchor = 'if (!corsHeader(res)) add("cors");';
      const corsChanged = source.replace(corsAnchor, 'if (false) add("cors");');
      if (corsChanged === source) throw new Error("the CORS guard anchor was not found");
      writeFileSync(file, copyOf(corsChanged), "utf8");
      const run = spawnSync(process.execPath, [file, "--self-test"], { encoding: "utf8" });
      if (run.status === 0 || !run.stdout.includes("a missing CORS header fails")) {
        throw new Error("removing the CORS guard did not redden the check");
      }
      console.log("  ok    breaking run: removing the CORS guard reddens the self-test");

      const retryAnchor = "if (result.ok || attempt === limit) return result;";
      const retryChanged = source.replace(retryAnchor, "if (true) return result;");
      if (retryChanged === source) throw new Error("the retry guard anchor was not found");
      writeFileSync(file, copyOf(retryChanged), "utf8");
      const retryRun = spawnSync(process.execPath, [file, "--self-test"], { encoding: "utf8" });
      if (retryRun.status === 0 || !retryRun.stdout.includes("a node that fails once passes on the retry")) {
        throw new Error("removing the live retry did not redden the check");
      }
      console.log("  ok    breaking run: removing the live retry reddens the self-test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const live = process.argv.includes("--live") || process.env.PUBLIC_NODES_LIVE === "1";
try {
  if (process.argv.includes("--self-test")) {
    await selfTest({ mutate: false });
    console.log("public nodes: " + 11 + " checks passed (self-test only)");
  } else if (!live) {
    await selfTest();
    console.log("public nodes: " + 12 + " checks passed (use --live to check the default nodes)");
  } else {
    let failed = 0;
    let checked = 0;
    for (const [network, nodes] of Object.entries(DEFAULT_XMR_NODES)) {
      for (const node of nodes) {
        checked += 1;
        const r = await checkPublicNode(node, {
          network,
          attempts: LIVE_ATTEMPTS,
          retryDelayMs: LIVE_RETRY_DELAY_MS,
        });
        console.log(
          (r.ok ? "  ok    " : "  FAIL  ") +
            network +
            " " +
            r.url +
            (r.height ? " height=" + r.height : "") +
            (r.attempts > 1 ? " attempts=" + r.attempts : "") +
            (r.failures.length ? " " + r.failures.join(",") : ""),
        );
        if (!r.ok) failed += 1;
      }
    }
    if (!checked) {
      console.error("public nodes: no default nodes to check");
      process.exit(1);
    }
    if (failed) {
      console.error("public nodes: " + failed + " node(s) failed");
      process.exit(1);
    }
    console.log("public nodes: all default nodes passed");
  }
} catch (error) {
  console.error("public nodes: " + ((error && error.message) || error));
  process.exit(1);
}
