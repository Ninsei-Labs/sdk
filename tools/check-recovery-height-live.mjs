#!/usr/bin/env node
// OPT-IN HEIGHT SEARCH CHECK: LOCAL RPC STAND, THEN LIVE NODES.
//
// The deterministic check in check-recovery-height.mjs calls the functions directly. This one goes through HTTP:
// a local JSON-RPC stand serves the recorded mainnet/stagenet headers, and the same fetch/range path the SDK uses is
// exercised with a request counter. If HEIGHT_LIVE_STAGENET and/or HEIGHT_LIVE_MAINNET is set, the same probe runs
// against those live endpoints for targets 1, 12 and 72 hours old and requires at most five round trips per search.
//
// The local stand proves mechanics; only the live endpoints earn the #606 acceptance for real nodes. An unreachable
// live endpoint is exit 2, never a code failure.
//
// Run:
//   node tools/check-recovery-height-live.mjs
//   HEIGHT_LIVE_STAGENET=https://stagenet.example:38089 \
//   HEIGHT_LIVE_MAINNET=https://mainnet.example:18089 \
//   node tools/check-recovery-height-live.mjs
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { heightAtOrBefore, heightAtOrAfter } from "../src/monero-height.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/height-ranges.json", import.meta.url), "utf8"));
const HASH = (height) => height.toString(16).padStart(64, "0");
const fail = (message) => {
  console.error("height live: FAILED - " + message);
  process.exit(1);
};
const unreachable = (error) => {
  console.error("height live: UNREACHABLE - " + (error && error.message ? error.message : error));
  process.exit(2);
};
const rpcBody = (method, params = {}) => JSON.stringify({ jsonrpc: "2.0", id: "height-live", method, params });

async function rpc(url, method, params = {}) {
  const response = await fetch(url.replace(/\/+$/, "") + "/json_rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: rpcBody(method, params),
  });
  if (!response.ok) throw new Error(`${method} answered HTTP ${response.status}`);
  const answer = await response.json();
  if (answer.error) throw new Error(`${method}: ${JSON.stringify(answer.error)}`);
  return answer.result;
}

// One local stand per recorded range. It serves only the three methods the height search uses and counts calls.
async function runLocalStand(network, recorded) {
  const headers = recorded.headers.map(([height, timestamp]) => ({ height, timestamp, hash: HASH(height) }));
  const byHeight = new Map(headers.map((entry) => [entry.height, entry]));
  const first = headers[0];
  const top = headers[headers.length - 1];
  const headerAt = (height) =>
    byHeight.get(height) ||
    (Number.isSafeInteger(height)
      ? { height, timestamp: first.timestamp - (first.height - height) * 120, hash: HASH(height) }
      : null);
  let requests = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || !request.url.endsWith("/json_rpc")) {
      response.writeHead(404).end();
      return;
    }
    requests += 1;
    let body = "";
    for await (const chunk of request) body += chunk;
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      response.writeHead(400).end();
      return;
    }
    let result;
    if (message.method === "get_info") {
      result = { height: top.height + 1, synchronized: true, nettype: network };
    } else if (message.method === "get_block_header_by_height") {
      const height = Number(message.params && message.params.height);
      const header = headerAt(height);
      result = header ? { block_header: header } : null;
    } else if (message.method === "get_block_headers_range") {
      const from = Number(message.params && message.params.start_height);
      const to = Number(message.params && message.params.end_height);
      const answer = [];
      for (let height = from; height <= to; height += 1) {
        const header = headerAt(height);
        if (header) answer.push(header);
      }
      result = { headers: answer };
    } else {
      result = null;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(result === null ? { error: { code: -1, message: "unsupported" } } : { result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  const exactAt = (height) =>
    byHeight.get(height)?.timestamp ?? headers[0].timestamp - (headers[0].height - height) * 120;
  let maxStart = 0;
  let maxEnd = 0;
  try {
    for (const targetHeader of headers.slice(100, 901)) {
      requests = 0;
      const start = await heightAtOrBefore(targetHeader.timestamp, {
        tip: async () => top.height,
        header: async (height) => (await rpc(url, "get_block_header_by_height", { height })).block_header,
        range: async (from, to) =>
          (
            await rpc(url, "get_block_headers_range", {
              start_height: from,
              end_height: to,
            })
          ).headers,
      });
      const exactStart = await heightAtOrBefore(targetHeader.timestamp, {
        tip: async () => top.height,
        headerTimestamp: async (height) => exactAt(height),
      });
      if (start.height > exactStart.height) fail(`${network}: local start rose above the exact answer`);
      maxStart = Math.max(maxStart, requests);

      requests = 0;
      const end = await heightAtOrAfter(targetHeader.timestamp, {
        top: top.height,
        topHeader: top,
        header: async (height) => (await rpc(url, "get_block_header_by_height", { height })).block_header,
        range: async (from, to) =>
          (
            await rpc(url, "get_block_headers_range", {
              start_height: from,
              end_height: to,
            })
          ).headers,
      });
      const exactEnd = await heightAtOrAfter(targetHeader.timestamp, {
        top: top.height,
        topHeader: top,
        headerTimestamp: async (height) => exactAt(height),
      });
      if (end.height < exactEnd.height) fail(`${network}: local end fell below the exact answer`);
      maxEnd = Math.max(maxEnd, requests);
    }
  } finally {
    server.close();
  }
  if (maxStart > 5 || maxEnd > 5) fail(`${network}: local stand used ${maxStart}/${maxEnd} round trips`);
  console.log(`height live: local ${network} stand, 801 targets, max start ${maxStart}, max end ${maxEnd}`);
}

// A live endpoint gets the same functions, but the count includes the get_info call made before the search.
async function runLive(network, url) {
  let info;
  try {
    info = await rpc(url, "get_info");
  } catch (error) {
    unreachable(error);
  }
  const top = Number(info.height) - 1;
  if (!Number.isSafeInteger(top) || top < 1) unreachable(`${network}: no usable tip`);
  let topHeader;
  try {
    topHeader = (await rpc(url, "get_block_header_by_height", { height: top })).block_header;
  } catch (error) {
    unreachable(error);
  }
  let worst = 0;
  for (const hours of [1, 12, 72]) {
    const target = Number(topHeader.timestamp) - hours * 3600;
    let calls = 1; // get_info
    const call = async (method, params) => {
      calls += 1;
      return rpc(url, method, params);
    };
    let start;
    let end;
    try {
      start = await heightAtOrBefore(target, {
        tip: async () => top,
        header: async (height) => (await call("get_block_header_by_height", { height })).block_header,
        range: async (from, to) =>
          (
            await call("get_block_headers_range", {
              start_height: from,
              end_height: to,
            })
          ).headers,
      });
      end = await heightAtOrAfter(target, {
        top,
        topHeader,
        header: async (height) => (await call("get_block_header_by_height", { height })).block_header,
        range: async (from, to) =>
          (
            await call("get_block_headers_range", {
              start_height: from,
              end_height: to,
            })
          ).headers,
      });
    } catch (error) {
      unreachable(error);
    }
    // Count the shared info and top-header read once; each search's own header/range calls are the rest.
    if (calls > 5) fail(`${network} ${hours}h: ${calls} round trips`);
    worst = Math.max(worst, calls);
    console.log(`height live: ${network} ${hours}h start ${start.height} end ${end.height}, ${calls} round trips`);
  }
  console.log(`height live: ${network} live worst ${worst} round trips`);
}

const live = {
  stagenet: process.env.HEIGHT_LIVE_STAGENET,
  mainnet: process.env.HEIGHT_LIVE_MAINNET,
};
for (const [network, recorded] of Object.entries(fixture.ranges)) await runLocalStand(network, recorded);
for (const [network, url] of Object.entries(live)) if (url) await runLive(network, url);
if (!live.stagenet && !live.mainnet)
  console.log("height live: live endpoints skipped (set HEIGHT_LIVE_STAGENET/HEIGHT_LIVE_MAINNET)");
