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

const corsHeader = (res) => {
  try {
    return res && res.headers && typeof res.headers.get === "function"
      ? res.headers.get("access-control-allow-origin")
      : null;
  } catch {
    return null;
  }
};

/** Check one node for browser compatibility: CORS, get_info, the 20-block batch, pool and get_transactions. */
export async function checkPublicNode(node, { network, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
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
  if (failed) throw new Error("public nodes self-test failed");

  if (mutate) {
    const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
    const anchor = 'if (!corsHeader(res)) add("cors");';
    const changed = source.replace(anchor, 'if (false) add("cors");');
    if (changed === source) throw new Error("the CORS guard anchor was not found");
    const dir = mkdtempSync(join(tmpdir(), "check-public-nodes-"));
    try {
      const file = join(dir, "check-public-nodes.mjs");
      const rewritten = changed
        .replace(
          'const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");',
          `const ROOT = ${JSON.stringify(ROOT)};`,
        )
        .replace('from "../src/config.mjs"', `from "${pathToFileURL(join(ROOT, "src/config.mjs")).href}"`)
        .replace(
          'from "../engine/monero/blocks-parser/index.mjs"',
          `from "${pathToFileURL(join(ROOT, "engine/monero/blocks-parser/index.mjs")).href}"`,
        );
      writeFileSync(file, rewritten, "utf8");
      const run = spawnSync(process.execPath, [file, "--self-test"], { encoding: "utf8" });
      if (run.status === 0 || !run.stdout.includes("a missing CORS header fails")) {
        throw new Error("removing the CORS guard did not redden the check");
      }
      console.log("  ok    breaking run: removing the CORS guard reddens the self-test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const live = process.argv.includes("--live") || process.env.PUBLIC_NODES_LIVE === "1";
try {
  if (process.argv.includes("--self-test")) {
    await selfTest({ mutate: false });
    console.log("public nodes: " + 9 + " checks passed (self-test only)");
  } else if (!live) {
    await selfTest();
    console.log("public nodes: 10 checks passed (use --live to check the default nodes)");
  } else {
    let failed = 0;
    let checked = 0;
    for (const [network, nodes] of Object.entries(DEFAULT_XMR_NODES)) {
      for (const node of nodes) {
        checked += 1;
        const r = await checkPublicNode(node, { network });
        console.log(
          (r.ok ? "  ok    " : "  FAIL  ") +
            network +
            " " +
            r.url +
            (r.height ? " height=" + r.height : "") +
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
