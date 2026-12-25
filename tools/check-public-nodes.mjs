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

// ADDITIONAL PUBLIC MAINNET NODES. They are checked beside the SDK defaults to spot compatible candidates before
// any of them is promoted into DEFAULT_XMR_NODES; an unreachable candidate is reported, not a compatibility failure.
export const EXTRA_PUBLIC_NODE_CHECKS = Object.freeze({
  mainnet: [
    { url: "https://monero.econanon.com", operator: "econanon.com" },
    { url: "https://xmr.support:18089", operator: "xmr.support" },
    { url: "https://xmr.thinhhv.com", operator: "thinhhv.com" },
  ],
});

const corsHeader = (res) => {
  try {
    return res && res.headers && typeof res.headers.get === "function"
      ? res.headers.get("access-control-allow-origin")
      : null;
  } catch {
    return null;
  }
};

const INCOMPATIBLE_HTTP = new Set([400, 404, 405, 406, 410, 422]);

const errorDetail = (error) => {
  const name = error && error.name ? String(error.name) : "Error";
  const message = error && error.message ? String(error.message) : "";
  if (name === "TimeoutError" || /timeout|aborted/i.test(message)) return "timeout";
  return (message ? name + ": " + message : name).slice(0, 160);
};

/** Probe one node once for browser compatibility: CORS, get_info, the 20-block batch, pool and get_transactions. */
async function probePublicNode(
  node,
  { network, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, decodeBlocks = decodeBlocksResponse } = {},
) {
  const url = String((node && node.url) || "").replace(/\/+$/, "");
  const failures = [];
  const unreachable = [];
  const diagnostics = [];
  const addIncompatible = (code, path, status, detail) => {
    if (!failures.includes(code)) failures.push(code);
    diagnostics.push({
      kind: "incompatible",
      code,
      path: path || null,
      status: status ?? null,
      detail: detail || null,
    });
  };
  const addUnreachable = (code, path, status, detail) => {
    unreachable.push({ kind: "unreachable", code, path: path || null, status: status ?? null, detail: detail || null });
    diagnostics.push(unreachable[unreachable.length - 1]);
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
    } catch (error) {
      addUnreachable(code, path, null, errorDetail(error));
      return null;
    }
    if (!res || res.ok !== true) {
      const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : null;
      const detail = status === null ? "no response" : null;
      if (status !== null && INCOMPATIBLE_HTTP.has(status)) addIncompatible(code, path, status, detail);
      else addUnreachable(code, path, status, detail);
      return null;
    }
    if (!corsHeader(res)) addIncompatible("cors", path, res.status, "missing access-control-allow-origin");
    return res;
  };
  if (!url) {
    addIncompatible("url", null, null, "empty url");
    return {
      url,
      operator: (node && node.operator) || null,
      ok: false,
      status: "incompatible",
      compatible: false,
      failures,
      unreachable,
      diagnostics,
    };
  }

  let info = null;
  const infoRes = await post("/json_rpc", JSON.stringify({ jsonrpc: "2.0", id: "info", method: "get_info" }), "info");
  if (infoRes) {
    let parsed = null;
    try {
      parsed = await infoRes.json();
    } catch (error) {
      addIncompatible("info", "/json_rpc", infoRes.status, "invalid JSON: " + errorDetail(error));
    }
    const r = parsed && parsed.result;
    if (parsed) {
      if (!r || typeof r !== "object") addIncompatible("info", "/json_rpc", infoRes.status, "missing result");
      else if (r.status === "BUSY" || r.busy === true || r.busy_syncing === true) {
        addUnreachable("info", "/json_rpc", infoRes.status, "node busy");
      } else if (r.status !== "OK") {
        addIncompatible("info", "/json_rpc", infoRes.status, "status=" + JSON.stringify(r.status ?? "missing"));
      } else {
        const height = Number(r.height);
        if (!Number.isSafeInteger(height) || height <= 20) {
          addIncompatible("info", "/json_rpc", infoRes.status, "height=" + String(r.height));
        } else if (r.synchronized !== true) {
          addUnreachable("info", "/json_rpc", infoRes.status, "not synchronized");
        } else if (network && r.nettype !== network) {
          addIncompatible("info", "/json_rpc", infoRes.status, "nettype=" + JSON.stringify(r.nettype ?? null));
        } else info = { height, nettype: r.nettype || null };
      }
    }
  }

  if (info) {
    const heights = Array.from({ length: 20 }, (_, i) => info.height - 20 + i);
    const checkBatch = async (batchHeights) => {
      const batchRes = await post("/get_blocks_by_height.bin", encodeBlocksByHeightRequest(batchHeights), "batch");
      if (!batchRes) return false;
      try {
        const bytes = new Uint8Array(await batchRes.arrayBuffer());
        const decoded = decodeBlocks(bytes, { includeMinerHashes: true });
        if (!Array.isArray(decoded.blocks) || decoded.blocks.length !== batchHeights.length) {
          addIncompatible(
            "batch",
            "/get_blocks_by_height.bin",
            batchRes.status,
            "blocks=" + String(decoded.blocks && decoded.blocks.length),
          );
          return false;
        }
        return true;
      } catch (error) {
        if (error && error.batchLimit === true && batchHeights.length > 1) {
          const mid = Math.ceil(batchHeights.length / 2);
          if (!(await checkBatch(batchHeights.slice(0, mid)))) return false;
          return checkBatch(batchHeights.slice(mid));
        }
        addIncompatible("batch", "/get_blocks_by_height.bin", batchRes.status, "decode: " + errorDetail(error));
        return false;
      }
    };
    await checkBatch(heights);
  }

  const poolRes = await post("/get_transaction_pool_hashes", "{}", "pool");
  if (poolRes) {
    let body = null;
    try {
      body = await poolRes.json();
    } catch (error) {
      addIncompatible("pool", "/get_transaction_pool_hashes", poolRes.status, "invalid JSON: " + errorDetail(error));
    }
    if (body !== null) {
      if (!body || typeof body !== "object")
        addIncompatible("pool", "/get_transaction_pool_hashes", poolRes.status, "not an object");
      else if (body.status === "BUSY")
        addUnreachable("pool", "/get_transaction_pool_hashes", poolRes.status, "node busy");
      else if (body.status !== "OK") {
        addIncompatible(
          "pool",
          "/get_transaction_pool_hashes",
          poolRes.status,
          "status=" + JSON.stringify(body.status ?? "missing"),
        );
      } else if (!Array.isArray(body.tx_hashes)) {
        addIncompatible("pool", "/get_transaction_pool_hashes", poolRes.status, "tx_hashes is not an array");
      }
    }
  }
  const txRes = await post(
    "/get_transactions",
    JSON.stringify({ txs_hashes: [], decode_as_json: true }),
    "transactions",
  );
  if (txRes) {
    let body = null;
    try {
      body = await txRes.json();
    } catch (error) {
      addIncompatible("transactions", "/get_transactions", txRes.status, "invalid JSON: " + errorDetail(error));
    }
    if (body !== null) {
      if (!body || typeof body !== "object") {
        addIncompatible("transactions", "/get_transactions", txRes.status, "not an object");
      } else if (body.status === "BUSY") {
        addUnreachable("transactions", "/get_transactions", txRes.status, "node busy");
      } else if (body.status !== "OK") {
        addIncompatible(
          "transactions",
          "/get_transactions",
          txRes.status,
          "status=" + JSON.stringify(body.status ?? "missing"),
        );
      }
    }
  }

  const status = failures.length ? "incompatible" : unreachable.length ? "unreachable" : "ok";
  return {
    url,
    operator: node.operator || null,
    ok: status === "ok",
    status,
    compatible: failures.length === 0,
    failures,
    unreachable,
    diagnostics,
    ...(info || {}),
  };
}

/** Check one node, retrying a failed probe up to `attempts` times after `retryDelayMs`. */
export async function checkPublicNode(
  node,
  {
    network,
    fetchImpl = globalThis.fetch,
    timeoutMs = TIMEOUT_MS,
    attempts = 1,
    retryDelayMs = 0,
    decodeBlocks = decodeBlocksResponse,
  } = {},
) {
  const limit = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
  const delay = Number.isFinite(retryDelayMs) && retryDelayMs > 0 ? Number(retryDelayMs) : 0;
  let result = null;
  for (let attempt = 1; attempt <= limit; attempt += 1) {
    result = await probePublicNode(node, { network, fetchImpl, timeoutMs, decodeBlocks });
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
    batchStatus = 200,
    info = true,
    infoStatus = 200,
    nettype = "stagenet",
    poolStatus = 200,
    poolInvalid = false,
    transactionsStatus = 200,
    transactionsInvalid = false,
    status = "OK",
    height = 2271620,
  } = {}) =>
  async (url, init) => {
    if (networkError) throw new TypeError("fetch failed");
    const path = new URL(url).pathname;
    const headers = new Headers(cors ? { "access-control-allow-origin": "*" } : {});
    if (path === "/get_blocks_by_height.bin") {
      if (batchStatus !== 200) return { ok: false, status: batchStatus, headers };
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
          json: async () => ({ result: { status, height, synchronized: info, nettype } }),
        };
      }
      return { ok: false, status: 404, headers };
    }
    if (path === "/get_transaction_pool_hashes") {
      if (poolStatus !== 200) return { ok: false, status: poolStatus, headers };
      if (poolInvalid) {
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => {
            throw new SyntaxError("invalid json");
          },
        };
      }
      return { ok: true, status: 200, headers, json: async () => ({ status, tx_hashes: [] }) };
    }
    if (path === "/get_transactions") {
      if (transactionsStatus !== 200) return { ok: false, status: transactionsStatus, headers };
      if (transactionsInvalid) {
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => {
            throw new SyntaxError("invalid json");
          },
        };
      }
      return { ok: true, status: 200, headers, json: async () => ({ status, txs: [], txs_as_json: [] }) };
    }
    return { ok: false, status: 404, headers };
  };

async function selfTest({ mutate = true } = {}) {
  const cases = [
    ["a good node passes", {}, (r) => r.status === "ok" && r.height === 2271620],
    [
      "a missing CORS header is incompatible",
      { cors: false },
      (r) => r.status === "incompatible" && r.failures.includes("cors"),
    ],
    [
      "a network failure is unreachable, not incompatible",
      { networkError: true },
      (r) =>
        r.status === "unreachable" &&
        r.compatible === true &&
        r.unreachable.some((item) => item.code === "info" && String(item.detail).includes("fetch failed")),
    ],
    [
      "an unsynchronized node is unreachable, not incompatible",
      { info: false },
      (r) => r.status === "unreachable" && r.compatible === true && r.unreachable.some((item) => item.code === "info"),
    ],
    [
      "a busy node is unreachable, not incompatible",
      { status: "BUSY" },
      (r) => r.status === "unreachable" && r.compatible === true && r.unreachable.some((item) => item.code === "info"),
    ],
    [
      "a missing get_info route is incompatible",
      { infoStatus: 404 },
      (r) =>
        r.status === "incompatible" &&
        r.failures.includes("info") &&
        r.diagnostics.some((item) => item.status === 404 && item.kind === "incompatible"),
    ],
    [
      "a wrong nettype is incompatible",
      { nettype: "mainnet" },
      (r) => r.status === "incompatible" && r.failures.includes("info"),
    ],
    [
      "a failing batch route is unreachable",
      { batchStatus: 500 },
      (r) =>
        r.status === "unreachable" &&
        r.compatible === true &&
        r.unreachable.some((item) => item.code === "batch" && item.status === 500),
    ],
    [
      "a missing batch route is incompatible",
      { batchStatus: 404 },
      (r) => r.status === "incompatible" && r.failures.includes("batch"),
    ],
    [
      "a failing pool route is unreachable",
      { poolStatus: 502 },
      (r) =>
        r.status === "unreachable" &&
        r.compatible === true &&
        r.unreachable.some((item) => item.code === "pool" && item.status === 502),
    ],
    [
      "a malformed pool answer is incompatible",
      { poolInvalid: true },
      (r) => r.status === "incompatible" && r.failures.includes("pool"),
    ],
    [
      "a failing transactions route is unreachable",
      { transactionsStatus: 503 },
      (r) =>
        r.status === "unreachable" &&
        r.compatible === true &&
        r.unreachable.some((item) => item.code === "transactions" && item.status === 503),
    ],
    [
      "a malformed transactions answer is incompatible",
      { transactionsInvalid: true },
      (r) => r.status === "incompatible" && r.failures.includes("transactions"),
    ],
  ];
  let failed = 0;
  let count = 0;
  for (const [name, options, want] of cases) {
    const r = await checkPublicNode(
      { url: "https://node.example", operator: "test" },
      { network: "stagenet", fetchImpl: fakeNode(options) },
    );
    const ok = want(r);
    console.log((ok ? "  ok    " : "  FAIL  ") + name + (ok ? "" : " " + JSON.stringify(r)));
    count += 1;
    if (!ok) failed += 1;
  }
  let probes = 0;
  const flaky = async (url, init) => {
    if (new URL(url).pathname === "/json_rpc") probes += 1;
    return fakeNode(probes === 1 ? { poolStatus: 500 } : {})(url, init);
  };
  const splitCalls = [];
  const batchSplitFetch = async (url, init) => {
    if (new URL(url).pathname === "/get_blocks_by_height.bin") {
      const batchCount = (init.body.length - 20) / 8;
      splitCalls.push(batchCount);
      const headers = new Headers({ "access-control-allow-origin": "*" });
      return {
        ok: true,
        status: 200,
        headers,
        arrayBuffer: async () => Uint8Array.of(batchCount).buffer,
      };
    }
    return fakeNode({})(url, init);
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
      "a node that fails every attempt is still unreachable",
      () =>
        checkPublicNode(
          { url: "https://node.example", operator: "test" },
          { network: "stagenet", fetchImpl: fakeNode({ poolStatus: 500 }), attempts: 2, retryDelayMs: 0 },
        ),
      (r) =>
        r.status === "unreachable" &&
        r.attempts === 2 &&
        r.unreachable.some((item) => item.code === "pool" && item.status === 500),
    ],
    [
      "an oversized batch answer is retried in smaller contiguous parts",
      () =>
        checkPublicNode(
          { url: "https://node.example", operator: "test" },
          {
            network: "stagenet",
            fetchImpl: batchSplitFetch,
            decodeBlocks: (bytes) => {
              const batchCount = bytes[0];
              if (batchCount > 10) {
                const error = new Error("total extra bytes exceed 2000000");
                error.code = "limits";
                error.batchLimit = true;
                throw error;
              }
              return { blocks: Array.from({ length: batchCount }, () => ({})) };
            },
          },
        ),
      (r) => r.ok === true && JSON.stringify(splitCalls) === JSON.stringify([20, 10, 10]),
    ],
  ];
  for (const [name, probe, want] of retryCases) {
    const r = await probe();
    const ok = want(r);
    console.log((ok ? "  ok    " : "  FAIL  ") + name + (ok ? "" : " " + JSON.stringify(r)));
    count += 1;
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
      const corsAnchor =
        'if (!corsHeader(res)) addIncompatible("cors", path, res.status, "missing access-control-allow-origin");';
      const corsChanged = source.replace(
        corsAnchor,
        'if (false) addIncompatible("cors", path, res.status, "missing access-control-allow-origin");',
      );
      if (corsChanged === source) throw new Error("the CORS guard anchor was not found");
      writeFileSync(file, copyOf(corsChanged), "utf8");
      const run = spawnSync(process.execPath, [file, "--self-test"], { encoding: "utf8" });
      if (run.status === 0 || !run.stdout.includes("a missing CORS header is incompatible")) {
        throw new Error("removing the CORS guard did not redden the check");
      }
      console.log("  ok    breaking run: removing the CORS guard reddens the self-test");
      count += 1;

      const retryAnchor = "if (result.ok || attempt === limit) return result;";
      const retryChanged = source.replace(retryAnchor, "if (true) return result;");
      if (retryChanged === source) throw new Error("the retry guard anchor was not found");
      writeFileSync(file, copyOf(retryChanged), "utf8");
      const retryRun = spawnSync(process.execPath, [file, "--self-test"], { encoding: "utf8" });
      if (retryRun.status === 0 || !retryRun.stdout.includes("a node that fails once passes on the retry")) {
        throw new Error("removing the live retry did not redden the check");
      }
      console.log("  ok    breaking run: removing the live retry reddens the self-test");
      count += 1;

      const splitAnchor = "if (error && error.batchLimit === true && batchHeights.length > 1) {";
      const splitChanged = source.replace(splitAnchor, "if (false) {");
      if (splitChanged === source) throw new Error("the batch split anchor was not found");
      writeFileSync(file, copyOf(splitChanged), "utf8");
      const splitRun = spawnSync(process.execPath, [file, "--self-test"], { encoding: "utf8" });
      if (
        splitRun.status === 0 ||
        !splitRun.stdout.includes("an oversized batch answer is retried in smaller contiguous parts")
      ) {
        throw new Error("removing the batch split did not redden the check");
      }
      console.log("  ok    breaking run: removing the batch split reddens the self-test");
      count += 1;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return count;
}

const live = process.argv.includes("--live") || process.env.PUBLIC_NODES_LIVE === "1";
try {
  if (process.argv.includes("--self-test")) {
    const count = await selfTest({ mutate: false });
    console.log("public nodes: " + count + " checks passed (self-test only)");
  } else if (!live) {
    const count = await selfTest();
    console.log("public nodes: " + count + " checks passed (use --live to check the public nodes)");
  } else {
    const targets = [];
    const seen = new Set();
    const addTargets = (source, map) => {
      for (const [network, nodes] of Object.entries(map)) {
        for (const node of nodes) {
          const key = network + ":" + node.url;
          if (seen.has(key)) continue;
          seen.add(key);
          targets.push({ source, network, node });
        }
      }
    };
    addTargets("default", DEFAULT_XMR_NODES);
    addTargets("candidate", EXTRA_PUBLIC_NODE_CHECKS);
    if (!targets.length) {
      console.error("public nodes: no public nodes to check");
      process.exit(1);
    }
    const describe = (items) =>
      items
        .map((item) => {
          const path = item.path ? " " + item.path : "";
          const status = item.status === null || item.status === undefined ? "" : " HTTP " + item.status;
          const detail = item.detail ? " (" + item.detail + ")" : "";
          return item.code + path + status + detail;
        })
        .join("; ");
    let incompatible = 0;
    let unreachable = 0;
    for (const { source, network, node } of targets) {
      const r = await checkPublicNode(node, {
        network,
        attempts: LIVE_ATTEMPTS,
        retryDelayMs: LIVE_RETRY_DELAY_MS,
      });
      const problems = [];
      if (r.failures.length) {
        problems.push("incompatible=[" + describe(r.diagnostics.filter((item) => item.kind === "incompatible")) + "]");
      }
      if (r.unreachable.length) problems.push("unavailable=[" + describe(r.unreachable) + "]");
      const prefix = r.status === "ok" ? "  ok    " : r.status === "incompatible" ? "  FAIL  " : "  WARN  ";
      console.log(
        prefix +
          (source === "candidate" ? "candidate " : "") +
          network +
          " " +
          r.url +
          (r.height ? " height=" + r.height : "") +
          (r.attempts > 1 ? " attempts=" + r.attempts : "") +
          (problems.length ? " " + problems.join(" ") : ""),
      );
      if (r.status === "incompatible") incompatible += 1;
      else if (r.status === "unreachable") unreachable += 1;
    }
    if (incompatible) {
      console.error("public nodes: " + incompatible + " node(s) incompatible with the SDK");
      process.exit(1);
    }
    if (unreachable) {
      console.log("public nodes: " + unreachable + " node(s) unreachable; not compatibility failures");
    }
    console.log("public nodes: " + (targets.length - unreachable) + " node(s) compatible");
  }
} catch (error) {
  console.error("public nodes: " + ((error && error.message) || error));
  process.exit(1);
}
