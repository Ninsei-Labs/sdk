// A REAL BROWSER ACCEPTANCE HARNESS FOR THE RECOVERY WORKER.
//
// It bundles the SDK's recovery reads, serves the recorded 151-block fixture as a local Monero RPC, and runs the
// direct read and the worker read through the same page. The page queues a task every 100 ms and records its
// lateness and long tasks; both reads use the same inputs. A second pair streams the first `get_info` body in
// chunks for 2 s with a 1 s idle bound, so the worker must forward the stream instead of buffering it.
//
// It uses only Node built-ins and a locally installed Chrome/Chromium through Chrome DevTools Protocol (CDP); there
// is no Playwright or browser package dependency. Run it with CHROME_BIN set or Chrome installed in a usual path:
//
//   CHROME_BIN=/path/to/chrome node tools/check-recovery-worker-browser.mjs
//
// A missing browser prints an error and exits non-zero, so a CI job cannot silently skip the acceptance.
/* global WebSocket */
import { spawn } from "node:child_process";
import { build } from "esbuild";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(gunzipSync(readFileSync(join(ROOT, "tools/fixtures/recovery-scan-151.json.gz"))));
const profile = process.env.PROFILE === "1";
const byHeight = new Map(fixture.blocks.map((block) => [Number(block.height), block]));
const byHash = new Map();
for (const block of fixture.blocks)
  for (const tx of block.txs || []) byHash.set(String(tx.tx_hash || "").toLowerCase(), { block, tx });
const work = mkdtempSync(join(tmpdir(), "ninsei-worker-browser-"));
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
  console.error("recovery worker browser: Chrome/Chromium not found; set CHROME_BIN or install a browser");
  rmSync(work, { recursive: true, force: true });
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launchChrome() {
  const userData = mkdtempSync(join(tmpdir(), "ninsei-worker-chrome-"));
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
  const waiters = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)));
      else resolve(message.result);
      return;
    }
    if (!message.method) return;
    const key = String(message.sessionId || "") + ":" + message.method;
    const list = waiters.get(key);
    if (!list || !list.length) return;
    waiters.delete(key);
    for (const resolve of list) resolve(message.params || {});
  };
  const send = (method, params = {}, sessionId = null) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  const once = (method, sessionId, timeoutMs = 120000) =>
    new Promise((resolve, reject) => {
      const key = String(sessionId || "") + ":" + method;
      const list = waiters.get(key) || [];
      const timer = setTimeout(() => reject(new Error(`CDP event timeout: ${method}`)), timeoutMs);
      list.push((params) => {
        clearTimeout(timer);
        resolve(params);
      });
      waiters.set(key, list);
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
  return { send, once, close };
}

async function openPage(cdp, url, { cpu = 6 } = {}) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params = {}) => cdp.send(method, params, sessionId);
  await send("Page.enable");
  await send("Runtime.enable");
  if (cpu) await send("Emulation.setCPUThrottlingRate", { rate: cpu });
  await send("Page.navigate", { url });
  for (let i = 0; i < 400; i += 1) {
    try {
      const result = await send("Runtime.evaluate", { expression: "globalThis.ready === true", returnByValue: true });
      if (result && result.result && result.result.value === true) break;
    } catch {
      /* navigation still loading */
    }
    if (i === 399) throw new Error(`page did not become ready: ${url}`);
    await sleep(50);
  }
  const evaluate = async (expression, awaitPromise = false) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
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
  return { send, evaluate, close, sessionId, targetId };
}

await build({
  entryPoints: [join(ROOT, "tools", "recovery-worker-browser-entry.mjs")],
  outfile: join(work, "sdk-test-bundle.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  logLevel: "silent",
});

const html = `<!doctype html><meta charset="utf-8"><script type="module">
import { prepareRecoveryWorker, readRecovery, readRecoveryWithWorker } from "/sdk-test-bundle.js";

globalThis.run = async (mode) => {
  const slow = mode.endsWith("-slow");
  const prewarm = mode.includes("prewarm");
  if (prewarm) await prepareRecoveryWorker();
  await fetch("/stats/reset");
  const origin = location.origin;
  const longTasks = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) longTasks.push({ start: entry.startTime, duration: entry.duration });
  });
  observer.observe({ type: "longtask" });
  let queueMax = 0, queueMaxAt = 0, ticks = 0, expected = performance.now() + 100;
  const timer = setInterval(() => {
    ticks += 1;
    const now = performance.now();
    if (now - expected > queueMax) { queueMax = now - expected; queueMaxAt = now - started; }
    expected = now + 100;
  }, 100);
  const started = performance.now();
  const parallel = mode.startsWith("concurrent-") ? Number(mode.slice("concurrent-".length)) : 1;
  let result;
  try {
    const request = { node: { url: origin + (slow ? "/slow" : ""), operator: "recorded" }, address: ${JSON.stringify(fixture.address)},
      viewSecret: ${JSON.stringify(fixture.viewSecret)}, spendPub: ${JSON.stringify(fixture.spendPub)},
      fromHeight: ${Number(fixture.fromHeight)}, toHeight: ${Number(fixture.toHeight)}, timeoutMs: slow ? 1000 : 20000,
      blockRead: "single" };
    if (parallel > 1) {
      const answers = await Promise.all(Array.from({ length: parallel }, (_, index) =>
        readRecoveryWithWorker({ ...request, timeoutMs: request.timeoutMs + index })));
      result = { complete: answers.every((answer) => answer.complete === true),
        transfers: answers.reduce((sum, answer) => sum + answer.transfers.length, 0),
        failed: answers.flatMap((answer) => answer.failed || []) };
    } else {
      result = mode.startsWith("worker")
        ? await readRecoveryWithWorker(request)
        : await readRecovery(request);
    }
  } finally {
    // LET THE FIRST QUEUED TICK OBSERVE A BLOCKED READ. Clearing at once would hide the direct path's 70 s gap.
    await new Promise((resolve) => setTimeout(resolve, 50));
    clearInterval(timer);
    observer.disconnect();
  }
  const elapsed = performance.now() - started;
  const stats = await (await fetch("/stats")).json();
  return { mode, elapsed, queueMax, queueMaxAt, ticks, requests: stats.requests, longTasks,
    complete: result.complete, transfers: result.transfers.length, failed: result.failed || [] };
};
globalThis.ready = true;
</script>`;

let requests = 0,
  slowUsed = false;
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
const sendSlow = async (res, body) => {
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  const text = JSON.stringify(body),
    step = Math.ceil(text.length / 8);
  for (let at = 0; at < text.length; at += step) {
    res.write(text.slice(at, at + step));
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  res.end();
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/stats/reset") {
    requests = 0;
    slowUsed = false;
    send(res, 200, { ok: true });
    return;
  }
  if (url.pathname === "/stats") {
    send(res, 200, { requests });
    return;
  }
  if (url.pathname === "/sdk-test-bundle.js") {
    res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
    res.end(readFileSync(join(work, "sdk-test-bundle.js")));
    return;
  }
  if (url.pathname === "/sdk-recovery-worker.js") {
    res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
    res.end(readFileSync(join(ROOT, "assets", "vendors", "sdk", "sdk-recovery-worker.js")));
    return;
  }
  const slow = url.pathname === "/slow" || url.pathname.startsWith("/slow/");
  const path = slow ? url.pathname.slice(5) : url.pathname;
  if (
    path === "/json_rpc" ||
    path === "/get_transactions" ||
    path === "/get_transaction_pool_hashes" ||
    path === "/is_key_image_spent"
  ) {
    requests += 1;
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = body ? JSON.parse(body) : {};
    if (path === "/json_rpc" && call.method === "get_info") {
      const value = {
        result: { status: "OK", height: Number(fixture.toHeight) + 1, synchronized: true, nettype: fixture.network },
      };
      if (slow && !slowUsed) {
        slowUsed = true;
        await sendSlow(res, value);
        return;
      }
      send(res, 200, value);
      return;
    }
    if (path === "/json_rpc" && call.method === "get_block") {
      const height = Number(call.params && call.params.height),
        block = byHeight.get(height);
      if (!block) {
        send(res, 404, {});
        return;
      }
      send(res, 200, {
        result: {
          status: "OK",
          block_header: { height, hash: block.hash, prev_hash: block.prev_hash, num_txes: block.num_txes },
          tx_hashes: block.tx_hashes,
        },
      });
      return;
    }
    if (path === "/get_transactions") {
      const hashes = (call.txs_hashes || []).map((hash) => String(hash).toLowerCase());
      const txs = [],
        txsAsJson = [];
      for (const hash of hashes) {
        const entry = byHash.get(hash);
        if (!entry) continue;
        txs.push({ tx_hash: hash, block_height: entry.block.height, confirmations: 1 });
        txsAsJson.push(JSON.stringify(entry.tx));
      }
      send(res, 200, { status: "OK", txs, txs_as_json: txsAsJson });
      return;
    }
    if (path === "/get_transaction_pool_hashes") {
      send(res, 200, { status: "OK", tx_hashes: [] });
      return;
    }
    if (path === "/is_key_image_spent") {
      send(res, 200, { status: "OK", spent_status: [] });
      return;
    }
  }
  res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
  res.end(html);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let cdp;
try {
  cdp = await launchChrome();
  const runs = [];
  const modes = profile
    ? ["worker"]
    : [
        "direct",
        "worker",
        "worker-prewarm",
        "concurrent-2",
        "concurrent-3",
        "concurrent-4",
        "direct-slow",
        "worker-slow",
        "worker-prewarm-slow",
      ];
  for (const mode of modes) {
    // A FRESH PAGE PER PASS. A direct read leaves the page's heap and timer history behind; the worker pass must not
    // inherit either when the acceptance compares the two paths.
    const page = await openPage(cdp, origin + "/", { cpu: 6 });
    runs.push(await page.evaluate(`globalThis.run(${JSON.stringify(mode)})`, true));
    await page.close();
  }
  const trimmed = runs.map((run) => ({
    mode: run.mode,
    elapsed: Math.round(run.elapsed * 10) / 10,
    queueMax: Math.round(run.queueMax * 10) / 10,
    queueMaxAt: Math.round(run.queueMaxAt * 10) / 10,
    ticks: run.ticks,
    requests: run.requests,
    complete: run.complete,
    transfers: run.transfers,
    longTasks: run.longTasks.length,
    longest: Math.round(Math.max(0, ...run.longTasks.map((x) => x.duration)) * 10) / 10,
    over200: run.longTasks.filter((x) => x.duration > 200).length,
    failed: run.failed,
  }));
  console.log(JSON.stringify(trimmed, null, 2));
  if (!profile) {
    const direct = runs.find((run) => run.mode === "direct"),
      worker = runs.find((run) => run.mode === "worker");
    const prewarm = runs.find((run) => run.mode === "worker-prewarm");
    const directSlow = runs.find((run) => run.mode === "direct-slow"),
      workerSlow = runs.find((run) => run.mode === "worker-slow");
    if (
      !direct?.complete ||
      !worker?.complete ||
      !prewarm?.complete ||
      direct.transfers !== worker.transfers ||
      direct.requests !== worker.requests ||
      direct.requests !== prewarm.requests
    ) {
      throw new Error(
        `direct/worker/prewarm answers differ: ${JSON.stringify({ direct: direct && { complete: direct.complete, transfers: direct.transfers, requests: direct.requests }, worker: worker && { complete: worker.complete, transfers: worker.transfers, requests: worker.requests }, prewarm: prewarm && { complete: prewarm.complete, transfers: prewarm.transfers, requests: prewarm.requests } })}`,
      );
    }
    for (const count of [2, 3, 4]) {
      const concurrent = runs.find((run) => run.mode === `concurrent-${count}`);
      if (!concurrent?.complete || concurrent.requests !== direct.requests * count) {
        throw new Error(
          `concurrent-${count} did not complete its ${count} reads: ${JSON.stringify(concurrent && { complete: concurrent.complete, requests: concurrent.requests })}`,
        );
      }
    }
    if (!directSlow?.complete || !workerSlow?.complete) {
      throw new Error("the slow stream did not complete on both paths");
    }
    console.log("ok: both paths completed the recorded answer and the slow stream under 6x CPU");
  }
} finally {
  await cdp?.close();
  server.close();
  rmSync(work, { recursive: true, force: true });
}
