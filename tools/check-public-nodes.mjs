#!/usr/bin/env node
// PUBLIC MONERO NODE COMPATIBILITY FOR THE SDK. A browser caller reads a node directly, so the node must answer
// the SDK's routes and CORS. This check is deterministic by default (a fake node), and `--live` re-checks the
// default mainnet and stagenet lists at their current tips: a failed default node fails the run, a candidate
// node is reported as a warning. The self-test also has breaking runs for the CORS guard, the live retry, the
// default/candidate policy and an empty pool.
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
// any of them is promoted into DEFAULT_XMR_NODES; a failed candidate is reported as a warning and never fails
// the live run.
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
      const untrusted = parsed.untrusted === true || (r && typeof r === "object" && r.untrusted === true);
      if (untrusted) {
        addIncompatible("untrusted", "/json_rpc", infoRes.status, "get_info marked untrusted");
      } else if (!r || typeof r !== "object") addIncompatible("info", "/json_rpc", infoRes.status, "missing result");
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
        if (decoded.untrusted === true) {
          addIncompatible("untrusted", "/get_blocks_by_height.bin", batchRes.status, "batch marked untrusted");
        } else if (!Array.isArray(decoded.blocks) || decoded.blocks.length !== batchHeights.length) {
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
      else if (body.untrusted === true)
        addIncompatible("untrusted", "/get_transaction_pool_hashes", poolRes.status, "pool marked untrusted");
      else if (body.status === "BUSY")
        addUnreachable("pool", "/get_transaction_pool_hashes", poolRes.status, "node busy");
      else if (body.status !== "OK") {
        addIncompatible(
          "pool",
          "/get_transaction_pool_hashes",
          poolRes.status,
          "status=" + JSON.stringify(body.status ?? "missing"),
        );
      } else if (body.tx_hashes !== undefined && !Array.isArray(body.tx_hashes)) {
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
      } else if (body.untrusted === true) {
        addIncompatible("untrusted", "/get_transactions", txRes.status, "transactions marked untrusted");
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

/** Run the live check over its targets and return the process exit code: a default node failure is red. */
export async function runPublicNodesLive({
  targets,
  fetchImpl = globalThis.fetch,
  attempts = LIVE_ATTEMPTS,
  retryDelayMs = LIVE_RETRY_DELAY_MS,
  timeoutMs = TIMEOUT_MS,
  log = (line) => console.log(line),
  error = (line) => console.error(line),
} = {}) {
  const list = Array.isArray(targets) ? targets : [];
  if (!list.length) {
    error("public nodes: no public nodes to check");
    return 1;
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
  let failedDefault = 0;
  let warningCandidates = 0;
  const failedNames = [];
  for (const { source, network, node } of list) {
    const r = await checkPublicNode(node, { network, fetchImpl, timeoutMs, attempts, retryDelayMs });
    const problems = [];
    if (r.failures.length) {
      problems.push("incompatible=[" + describe(r.diagnostics.filter((item) => item.kind === "incompatible")) + "]");
    }
    if (r.unreachable.length) problems.push("unavailable=[" + describe(r.unreachable) + "]");
    const level = r.status === "ok" ? "ok" : source === "default" ? "fail" : "warn";
    const prefix = level === "ok" ? "  ok    " : level === "fail" ? "  FAIL  " : "  WARN  ";
    log(
      prefix +
        (source === "candidate" ? "candidate " : "") +
        network +
        " " +
        r.url +
        (r.height ? " height=" + r.height : "") +
        (r.attempts > 1 ? " attempts=" + r.attempts : "") +
        (problems.length ? " " + problems.join(" ") : ""),
    );
    if (level === "fail") {
      failedDefault += 1;
      failedNames.push(r.url);
    } else if (level === "warn") warningCandidates += 1;
  }
  if (failedDefault) {
    error("public nodes: " + failedDefault + " default node(s) failed: " + failedNames.join(", "));
    return 1;
  }
  if (warningCandidates) {
    log("public nodes: " + warningCandidates + " candidate node(s) reported warnings");
  }
  log("public nodes: " + (list.length - failedDefault - warningCandidates) + " node(s) compatible");
  return 0;
}

const untrustedBatchResponse = () =>
  Uint8Array.from([
    0x01,
    0x11,
    0x01,
    0x01,
    0x01,
    0x01,
    0x02,
    0x01,
    0x01,
    0x08, // two fields: status and untrusted
    6,
    ...Buffer.from("status"),
    10,
    0x08,
    0x4f,
    0x4b,
    9,
    ...Buffer.from("untrusted"),
    11,
    1,
  ]);

const fakeNode =
  ({
    cors = true,
    networkError = false,
    allStatus = null,
    batchStatus = 200,
    batchUntrusted = false,
    info = true,
    infoStatus = 200,
    infoUntrusted = false,
    infoTopUntrusted = false,
    nettype = "stagenet",
    poolStatus = 200,
    poolInvalid = false,
    poolEmpty = false,
    poolUntrusted = false,
    transactionsStatus = 200,
    transactionsInvalid = false,
    transactionsUntrusted = false,
    status = "OK",
    height = 2271620,
  } = {}) =>
  async (url, init) => {
    if (networkError) throw new TypeError("fetch failed");
    const path = new URL(url).pathname;
    const headers = new Headers(cors ? { "access-control-allow-origin": "*" } : {});
    if (allStatus !== null) return { ok: false, status: allStatus, headers };
    if (path === "/get_blocks_by_height.bin") {
      if (batchStatus !== 200) return { ok: false, status: batchStatus, headers };
      const bytes = batchUntrusted ? untrustedBatchResponse() : FIXTURE;
      return {
        ok: true,
        status: 200,
        headers,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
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
          json: async () => ({
            ...(infoTopUntrusted ? { untrusted: true } : {}),
            result: { status, height, synchronized: info, nettype, ...(infoUntrusted ? { untrusted: true } : {}) },
          }),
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
      if (poolEmpty) {
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => ({ credits: 0, status, top_hash: "", untrusted: false }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers,
        json: async () => ({ status, tx_hashes: [], ...(poolUntrusted ? { untrusted: true } : {}) }),
      };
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
      return {
        ok: true,
        status: 200,
        headers,
        json: async () => ({
          status,
          txs: [],
          txs_as_json: [],
          ...(transactionsUntrusted ? { untrusted: true } : {}),
        }),
      };
    }
    return { ok: false, status: 404, headers };
  };

async function selfTest({ mutate = true } = {}) {
  const cases = [
    ["a good node passes", {}, (r) => r.status === "ok" && r.height === 2271620],
    [
      "an empty pool answer is normal",
      { poolEmpty: true },
      (r) => r.status === "ok" && r.failures.length === 0 && r.unreachable.length === 0,
    ],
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
    [
      "an untrusted get_info result is incompatible",
      { infoUntrusted: true },
      (r) =>
        r.status === "incompatible" &&
        r.failures.includes("untrusted") &&
        r.diagnostics.some((item) => item.code === "untrusted" && item.path === "/json_rpc"),
    ],
    [
      "a top-level untrusted get_info answer is incompatible",
      { infoTopUntrusted: true },
      (r) =>
        r.status === "incompatible" &&
        r.failures.includes("untrusted") &&
        r.diagnostics.some((item) => item.code === "untrusted" && item.path === "/json_rpc"),
    ],
    [
      "an untrusted pool answer is incompatible",
      { poolUntrusted: true },
      (r) =>
        r.status === "incompatible" &&
        r.failures.includes("untrusted") &&
        r.diagnostics.some((item) => item.code === "untrusted" && item.path === "/get_transaction_pool_hashes"),
    ],
    [
      "an untrusted transactions answer is incompatible",
      { transactionsUntrusted: true },
      (r) =>
        r.status === "incompatible" &&
        r.failures.includes("untrusted") &&
        r.diagnostics.some((item) => item.code === "untrusted" && item.path === "/get_transactions"),
    ],
    [
      "an untrusted batch answer is incompatible",
      { batchUntrusted: true },
      (r) =>
        r.status === "incompatible" &&
        r.failures.includes("untrusted") &&
        r.diagnostics.some((item) => item.code === "untrusted" && item.path === "/get_blocks_by_height.bin"),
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
  const defaultNodesOk =
    JSON.stringify(DEFAULT_XMR_NODES.mainnet.map((node) => [node.url, node.operator])) ===
      JSON.stringify([
        ["https://xmr-node.cakewallet.com:18081", "Cake Wallet"],
        ["https://xmr.cryptostorm.is", "cryptostorm"],
        ["https://xmr.triplebit.org", "Triplebit"],
      ]) &&
    JSON.stringify(DEFAULT_XMR_NODES.stagenet.map((node) => [node.url, node.operator])) ===
      JSON.stringify([
        ["https://xmr-stagenet.ninsei.finance", "Ninsei"],
        ["https://stagenet.xmr.kernal.eu:38089", "kernal.eu"],
      ]);
  console.log(
    (defaultNodesOk ? "  ok    " : "  FAIL  ") +
      "the default mainnet nodes name the three known operators and stagenet is unchanged" +
      (defaultNodesOk ? "" : " " + JSON.stringify(DEFAULT_XMR_NODES)),
  );
  count += 1;
  if (!defaultNodesOk) failed += 1;
  const liveCapture = async (fetchImpl, targets, options = {}) => {
    const out = [];
    const err = [];
    const code = await runPublicNodesLive({
      targets,
      fetchImpl,
      attempts: options.attempts ?? 2,
      retryDelayMs: 0,
      log: (line) => out.push(String(line)),
      error: (line) => err.push(String(line)),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const oneTarget = (source, url = "https://node.example") => [
    { source, network: "stagenet", node: { url, operator: "test" } },
  ];
  let flakyLiveCalls = 0;
  const flakyLive = async (url, init) => {
    if (new URL(url).pathname === "/json_rpc") flakyLiveCalls += 1;
    return fakeNode(flakyLiveCalls === 1 ? { poolStatus: 502 } : {})(url, init);
  };
  const liveCases = [
    [
      "a default node that answers 502 fails the live run and is named",
      () => liveCapture(fakeNode({ allStatus: 502 }), oneTarget("default", "https://dead.example")),
      (r) =>
        r.code !== 0 &&
        r.out.includes("FAIL  stagenet https://dead.example") &&
        r.out.includes("HTTP 502") &&
        r.err.includes("1 default node(s) failed") &&
        r.err.includes("https://dead.example"),
    ],
    [
      "a candidate node that answers 502 only warns and leaves the run green",
      () => liveCapture(fakeNode({ allStatus: 502 }), oneTarget("candidate", "https://candidate.example")),
      (r) =>
        r.code === 0 &&
        r.out.includes("WARN  candidate stagenet https://candidate.example") &&
        r.out.includes("HTTP 502") &&
        !r.out.includes("FAIL") &&
        r.err === "" &&
        r.out.includes("1 candidate node(s) reported warnings"),
    ],
    [
      "an incompatible answer on a default node fails the live run",
      () => liveCapture(fakeNode({ infoStatus: 404 }), oneTarget("default")),
      (r) =>
        r.code !== 0 &&
        r.out.includes("FAIL  stagenet") &&
        r.out.includes("incompatible=[info /json_rpc HTTP 404]") &&
        r.err.includes("1 default node(s) failed"),
    ],
    [
      "an incompatible answer on a candidate only warns",
      () => liveCapture(fakeNode({ infoStatus: 404 }), oneTarget("candidate", "https://candidate.example")),
      (r) =>
        r.code === 0 &&
        r.out.includes("WARN  candidate stagenet") &&
        r.out.includes("incompatible=[info /json_rpc HTTP 404]") &&
        !r.out.includes("FAIL") &&
        r.err === "",
    ],
    [
      "a default node with an empty pool passes the live run",
      () => liveCapture(fakeNode({ poolEmpty: true }), oneTarget("default")),
      (r) => r.code === 0 && r.out.includes("  ok    stagenet https://node.example") && r.err === "",
    ],
    [
      "a default node that recovers on the retry passes the live run",
      () => liveCapture(flakyLive, oneTarget("default")),
      (r) => r.code === 0 && r.out.includes("attempts=2") && r.err === "",
    ],
  ];
  for (const [name, probe, want] of liveCases) {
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

      const breakingRuns = [
        {
          name: "treating an empty pool as incompatible",
          anchor: "body.tx_hashes !== undefined && !Array.isArray(body.tx_hashes)",
          replacement: "!Array.isArray(body.tx_hashes)",
          caseName: "an empty pool answer is normal",
        },
        {
          name: "treating a failed default node as a warning",
          anchor: 'source === "default" ? "fail" : "warn"',
          replacement: '"warn"',
          caseName: "a default node that answers 502 fails the live run and is named",
        },
        {
          name: "treating a failed candidate node as a failure",
          anchor: 'source === "default" ? "fail" : "warn"',
          replacement: '"fail"',
          caseName: "a candidate node that answers 502 only warns and leaves the run green",
        },
        {
          name: "accepting an untrusted get_info answer",
          anchor:
            'const untrusted = parsed.untrusted === true || (r && typeof r === "object" && r.untrusted === true);',
          replacement: "const untrusted = false;",
          caseName: "an untrusted get_info result is incompatible",
        },
        {
          name: "removing the batch split",
          anchor: "if (error && error.batchLimit === true && batchHeights.length > 1) {",
          replacement: "if (false) {",
          caseName: "an oversized batch answer is retried in smaller contiguous parts",
        },
      ];
      for (const item of breakingRuns) {
        const changed = source.replace(item.anchor, item.replacement);
        if (changed === source) throw new Error("the " + item.name + " guard anchor was not found");
        writeFileSync(file, copyOf(changed), "utf8");
        const mutationRun = spawnSync(process.execPath, [file, "--self-test"], { encoding: "utf8" });
        if (mutationRun.status === 0 || !mutationRun.stdout.includes(item.caseName)) {
          throw new Error("mutation " + item.name + " did not redden the check");
        }
        console.log("  ok    breaking run: " + item.name + " reddens the self-test");
        count += 1;
      }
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
    const code = await runPublicNodesLive({ targets });
    if (code) process.exit(code);
  }
} catch (error) {
  console.error("public nodes: " + ((error && error.message) || error));
  process.exit(1);
}
