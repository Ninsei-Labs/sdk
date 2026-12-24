// THE REAL WORKER SOURCE, EXERCISED THROUGH NODE'S WORKER THREAD.
//
// A browser fixture is replayed by a local daemon. The parent supplies the page side of the fetch bridge; the
// worker imports src/sdk-recovery-worker.js itself, so a broken worker body cannot leave this check green.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { readRecovery } from "../src/xmr-arrival.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(gunzipSync(readFileSync(join(ROOT, "tools/fixtures/recovery-scan-151.json.gz"))));
const byHeight = new Map(fixture.blocks.map((block) => [Number(block.height), block]));
const byHash = new Map();
for (const block of fixture.blocks)
  for (const tx of block.txs || []) byHash.set(String(tx.tx_hash || "").toLowerCase(), { block, tx });
let slowInfo = false;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  // ONE SLOW, HEALTHY ANSWER. The body keeps arriving, so the SDK's idle bound must reset on each chunk; the
  // worker bridge must carry the stream instead of buffering it. The 1 s timeout is below this 2 s response.
  const sendSlow = async (body) => {
    res.writeHead(200, { "content-type": "application/json" });
    const text = JSON.stringify(body),
      step = Math.ceil(text.length / 8);
    for (let at = 0; at < text.length; at += step) {
      res.write(text.slice(at, at + step));
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    res.end();
  };
  if (url.pathname === "/json_rpc") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body || "{}");
    if (call.method === "get_info") {
      const answer = {
        result: {
          status: "OK",
          height: Number(fixture.toHeight) + 1,
          synchronized: true,
          nettype: fixture.network,
        },
      };
      if (slowInfo) {
        slowInfo = false;
        return sendSlow(answer);
      }
      return send(200, answer);
    }
    if (call.method === "get_block") {
      const height = Number(call.params && call.params.height);
      const block = byHeight.get(height);
      if (!block) return send(404, {});
      return send(200, {
        result: {
          status: "OK",
          block_header: { height, hash: block.hash, prev_hash: block.prev_hash, num_txes: block.num_txes },
          tx_hashes: block.tx_hashes,
        },
      });
    }
  }
  if (url.pathname.endsWith("/get_transactions")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body || "{}");
    const txs = [],
      txsAsJson = [];
    for (const hash of (call.txs_hashes || []).map((value) => String(value).toLowerCase())) {
      const entry = byHash.get(hash);
      if (!entry) continue;
      txs.push({ tx_hash: hash, block_height: entry.block.height, confirmations: 1 });
      txsAsJson.push(JSON.stringify(entry.tx));
    }
    return send(200, { status: "OK", txs, txs_as_json: txsAsJson });
  }
  if (url.pathname.endsWith("/get_transaction_pool_hashes")) return send(200, { status: "OK", tx_hashes: [] });
  if (url.pathname.endsWith("/is_key_image_spent")) return send(200, { status: "OK", spent_status: [] });
  return send(404, {});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let worker;
const controllers = new Map();
let progress = 0;

try {
  slowInfo = true;
  const direct = await readRecovery({
    node: { url: origin, operator: "recorded" },
    address: fixture.address,
    viewSecret: fixture.viewSecret,
    spendPub: fixture.spendPub,
    fromHeight: Number(fixture.fromHeight),
    toHeight: Number(fixture.toHeight),
    timeoutMs: 1000,
    blockRead: "single",
  });
  assert.equal(direct.complete, true);
  assert.equal(direct.transfers.length, 0);
  slowInfo = true;
  worker = new Worker(new URL("./recovery-worker-thread.mjs", import.meta.url), { type: "module" });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker thread timed out")), 30000);
    const stop = (error, value) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    worker.on("message", async (message) => {
      if (message.type === "ready") {
        worker.postMessage({
          type: "read",
          requestId: "thread-check",
          request: {
            node: { url: origin, operator: "recorded" },
            address: fixture.address,
            viewSecret: fixture.viewSecret,
            spendPub: fixture.spendPub,
            fromHeight: Number(fixture.fromHeight),
            toHeight: Number(fixture.toHeight),
            timeoutMs: 1000,
            blockRead: "single",
          },
          usePageFetch: true,
          hasProgress: true,
          hasCheckpoint: false,
          checkpoint: null,
          hasSignal: false,
          signalAborted: false,
        });
        return;
      }
      if (message.type === "progress") {
        progress += 1;
        return;
      }
      if (message.type === "fetch") {
        const controller = new AbortController();
        controllers.set(message.fetchId, controller);
        try {
          const response = await fetch(message.url, { ...message.init, signal: controller.signal });
          const sendResult = (body, transfer = []) =>
            worker.postMessage(
              {
                type: "fetch-result",
                requestId: message.requestId,
                fetchId: message.fetchId,
                ok: response.ok,
                status: response.status,
                statusText: response.statusText,
                headers: [...response.headers.entries()],
                body,
              },
              transfer,
            );
          if (response.body && typeof response.body.getReader === "function") {
            try {
              sendResult(response.body, [response.body]);
              return;
            } catch {
              /* fall back to a buffer when a stream cannot cross */
            }
          }
          const body = await response.arrayBuffer();
          sendResult(body, [body]);
        } catch (error) {
          worker.postMessage({
            type: "fetch-error",
            requestId: message.requestId,
            fetchId: message.fetchId,
            name: String((error && error.name) || "Error"),
            message: String((error && error.message) || error),
          });
        } finally {
          controllers.delete(message.fetchId);
        }
        return;
      }
      if (message.type === "fetch-abort") {
        controllers.get(message.fetchId)?.abort();
        return;
      }
      if (message.type === "result") stop(null, message.result);
      if (message.type === "error") stop(new Error(`worker error: ${message.error.code || message.error.message}`));
    });
    worker.on("error", (error) => stop(error));
  });
  assert.equal(result.complete, true);
  assert.equal(result.transfers.length, 0);
  assert.ok(progress > 0);
  console.log(
    `  ok    recovery worker thread: the real source completed ${progress} progress steps and the recorded answer`,
  );
} finally {
  worker.terminate();
  server.close();
}
