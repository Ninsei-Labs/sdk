// THE XMR ARRIVAL CHECK - IN THE SDK CORE, ON TWO INDEPENDENT NODES.
//
// WHY HERE AND NOT IN OUR SERVICE. `ready` is the point of no return: after it the maker may take the ETH. Today
// the decision "the XMR arrived" is made by our backend (it holds the view key, scans our node, and the interface
// only shows that answer). The user cannot check it: if the answer is wrong - an indexer bug, a failure, a
// compromised server, a swapped node - the user marks ready under XMR that are not there and loses the ETH. So the
// decision moves into the client, which reads the chain itself with its own view key.
//
// TWO NODES OF DIFFERENT OPERATORS. A single node is a single truth that can lie. So `ready` opens only when at
// least two nodes belonging to DIFFERENT operators see THE WHOLE OBSERVATION THE SAME WAY: the same transaction in
// the same block, with the same output keys, the same decoded amounts (each backed by its Pedersen commitment) and
// the same unlock state. A failed or lagging node does not count and blocks nothing; a synced node that does not
// have the transaction, reports another block, or reports another amount is a DISAGREEMENT - the button stays closed
// and the screen says the nodes do not agree. When only one operator has confirmed, the core names that state
// (`one-node`) instead of waiting silently.
//
// WHERE THE RULE LIVES. "Locked by unlock_time is not an arrival" is ONE rule. It lives in the
// SDK's engine (engine/monero/unlock.js) and is read through the engine seam. The block parser lives beside it
// (engine/monero/scan.js) - a second copy would be a second truth about money.
//
// PRIVACY. Public nodes are asked for WHOLE BLOCKS, never for a single transaction: the default 20-block binary
// batch (/get_blocks_by_height.bin) and the legacy per-block get_block plus /get_transactions walk both ask for
// every transaction of every requested block. Both send `text/plain` so a browser does not need a CORS preflight
// (verified on every node in the default list); the daemon parses the body by route, not by its content type.
// THE SHAPE OF THE REQUESTS IS PART OF THE SAME RULE. Every node gets the same methods, the same number of
// requests and the same number of transactions whether or not the watched address has a payment. The walk
// anchors a moving chain at its last read block instead of re-reading a payment block by height, and every
// witness reads its tip again after the pool whether or not it saw a transfer.
//
// WHAT THE MAKER GIVES IS ONLY A REPORTED HINT. The maker's node may name the payout txid; the backend may relay
// it, but it does not narrow the walk and cannot hide another transfer. Every matching transfer is judged; the
// client scans blocks from the swap's birth height (a few dozen blocks).
import { SdkError } from "./errors.mjs";
import * as engine from "./engine.mjs";
import { heightAtOrAfter } from "./monero-height.mjs";
import { statusRefusal } from "../engine/monero/answerStatus.js";
import { SALE_AMOUNT_RULE, saleAcceptanceLimit } from "./saleAmount.mjs";
import { GRID_BLOCKS, gridEnd, gridIndex, gridStart } from "./monero-grid.mjs";

const isStr = (v) => typeof v === "string" && v.length > 0;
const intOf = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};
const txidOf = (v) => (isStr(v) ? v.trim().replace(/^0x/, "").toLowerCase() : null);
const canonicalUrl = (value) => {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new SdkError("bad-input", { field: "nodes.url", unknown: value });
  }
  return parsed.toString().replace(/\/+$/, "");
};
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    throw new SdkError("bad-input", { field: "nodes.url", unknown: url });
  }
};
// A TOP IS A PROPAGATION FACT, NOT A VERSION. A node one or two blocks from the primary is still synchronized; three
// blocks is a lagging node. The distance is measured on the same `get_info.height` the top is derived from.
const TOP_TOLERANCE = 2;
// A node can mint once more between the block walk and the spent-status answer. Two extensions cover a burst
// without turning a continuously moving tip into an unbounded read; a later move stays unknown.
const MAX_STATUS_TIP_RETRIES = 2;
// A POOL IS ADVISORY, NOT A VERDICT. The whole check shares one byte budget across every configured node, including
// the hash lists and the transaction bodies. A node that cannot fit remembers that for a short interval, so a
// repeat check does not spend the budget again. A remembered incomplete pool never proves absence.
const POOL_READ_BUDGET_BYTES = 8 * 1024 * 1024;
const POOL_OVER_BUDGET_MS = 60000;
// PAGE MEMORY BELONGS TO THE NODE, NOT TO THE CALLER'S fetch WRAPPER. A site can wrap fetch for every check;
// the same node in the same page still reuses its verified blocks and its over-budget pool memory.
const poolOverBudgetUntil = new Map();
const makePoolBudget = () => ({ used: 0, limit: POOL_READ_BUDGET_BYTES });
const poolBudgetExhausted = (budget) => budget && budget.used >= budget.limit;
const isPoolBudgetError = (error) => {
  const why = error && error.params && error.params.why;
  return why === "pool-budget";
};
const poolRemembersOverBudget = (node) => {
  const until = poolOverBudgetUntil.get(node.url);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  poolOverBudgetUntil.delete(node.url);
  return false;
};
const rememberPoolOverBudget = (node) => {
  poolOverBudgetUntil.set(node.url, Date.now() + POOL_OVER_BUDGET_MS);
};
// COOPERATIVE YIELDING KEEPS THE PAGE ALIVE. Node checks do not pay timer overhead; a browser page yields after a
// short CPU slice so no task runs long enough to freeze the interface.
let lastYieldAt = 0;
const nowMs = () =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
const maybeYield = async () => {
  if (typeof globalThis.window === "undefined" || typeof globalThis.document === "undefined") return;
  const now = nowMs();
  if (now - lastYieldAt < 20) return;
  lastYieldAt = now;
  if (globalThis.scheduler && typeof globalThis.scheduler.yield === "function") {
    try {
      await globalThis.scheduler.yield();
      lastYieldAt = nowMs();
      return;
    } catch {
      /* fall through to a timer */
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  lastYieldAt = nowMs();
};
// PARSED BLOCKS ARE KEPT AS THEIR RAW BLOBS, NOT AS DECODED JSON. The longest check has hundreds of blocks per
// operator; raw blobs are about ten times smaller. The cache lives in page memory only and is bounded per node.
const BLOCK_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const POOL_SCAN_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const pageBlockCaches = new Map();
const pageBlockCache = (node) => {
  let cache = pageBlockCaches.get(node.url);
  if (!cache) {
    cache = { blocks: new Map(), bytes: 0, poolScans: new Map(), poolBytes: 0 };
    pageBlockCaches.set(node.url, cache);
  }
  return cache;
};
// A remembered scan and a remembered pool record are objects and strings, not raw bytes. Their retained size is
// estimated from their JSON text, and both the block entry's byte count and a separate pool-scan budget are kept
// under a limit so page memory stays bounded after many checks.
const jsonBytesOf = (value) => {
  try {
    const text = JSON.stringify(value);
    return text ? text.length * 2 : 0;
  } catch {
    return 0;
  }
};
const evictPageBlocks = (cache, keepHeight = null) => {
  // EVICT FROM THE TOP. The prefix starting at the range start is what the next check reuses; dropping the lowest
  // heights would make a range over the cap miss from the start and download everything again.
  while (cache.bytes > BLOCK_CACHE_MAX_BYTES && cache.blocks.size > 1) {
    let highest = null;
    for (const key of cache.blocks.keys()) if (key !== keepHeight && (highest === null || key > highest)) highest = key;
    if (highest === null) break;
    const dropped = cache.blocks.get(highest);
    cache.blocks.delete(highest);
    cache.bytes -= dropped.bytes;
  }
};
// A PAGE CHECK REMEMBERS THE SEARCH IT MADE, NOT ONLY THE RAW BLOCK. A verified block already decoded and searched
// for one watched address is not decoded or searched again while it stays in the chain; the result belongs to the
// block entry, so eviction, a replacement block and a reorg drop it with the raw blobs. Pool answers are remembered
// per transaction hash for the same identity while that transaction still waits in the pool.
const scanIdentityKey = ({ watched, tracked }) => {
  const w = watched && typeof watched === "object" ? watched : {};
  const images =
    tracked && tracked.provided && tracked.byImage
      ? [...tracked.byImage.values()]
          .map((entry) => entry.keyImage + ":" + (entry.outputKey || ""))
          .sort()
          .join(",")
      : "";
  return [String(w.address || ""), String(w.viewSecret ?? ""), String(w.spendPub || ""), images].join("|");
};
const rememberBlockScan = (node, scanKey, height, block, scan) => {
  const cache = pageBlockCaches.get(node.url);
  const entry = cache && cache.blocks.get(height);
  const hash = normalizedHash(block.hash);
  if (!entry || entry.hash !== hash) return;
  if (!entry.scans) entry.scans = new Map();
  const record = {
    hash,
    block: {
      hash,
      parent: normalizedHash(block.parent),
      numTxes: block.numTxes,
      txHashes: block.txHashes.slice(),
      minerHash: normalizedHash(block.minerHash),
    },
    scan,
  };
  record.bytes = jsonBytesOf(record);
  const previous = entry.scans.get(scanKey);
  if (previous) {
    entry.bytes -= previous.bytes || 0;
    cache.bytes -= previous.bytes || 0;
  }
  entry.scans.set(scanKey, record);
  entry.bytes += record.bytes;
  cache.bytes += record.bytes;
  evictPageBlocks(cache, height);
};
const rememberPoolScan = (node, scanKey, txid, bodyKey, result) => {
  const cache = pageBlockCache(node);
  let byTxid = cache.poolScans.get(scanKey);
  if (!byTxid) {
    byTxid = new Map();
    cache.poolScans.set(scanKey, byTxid);
  }
  const record = { bodyKey, result };
  record.bytes = jsonBytesOf(record);
  const previous = byTxid.get(txid);
  if (previous) cache.poolBytes -= previous.bytes || 0;
  byTxid.set(txid, record);
  cache.poolBytes += record.bytes;
  while (byTxid.size > 50000) {
    const oldest = byTxid.keys().next().value;
    const dropped = byTxid.get(oldest);
    byTxid.delete(oldest);
    cache.poolBytes -= dropped.bytes || 0;
  }
  while (cache.poolBytes > POOL_SCAN_CACHE_MAX_BYTES) {
    let removed = false;
    for (const map of cache.poolScans.values()) {
      if (!map.size) continue;
      const oldest = map.keys().next().value;
      const dropped = map.get(oldest);
      map.delete(oldest);
      cache.poolBytes -= dropped.bytes || 0;
      removed = true;
      break;
    }
    if (!removed) break;
  }
};
const prunePoolScans = (node, scanKey, txids) => {
  const cache = pageBlockCaches.get(node.url);
  const byTxid = cache && cache.poolScans.get(scanKey);
  if (!byTxid) return;
  for (const key of [...byTxid.keys()]) {
    if (txids.has(key)) continue;
    const dropped = byTxid.get(key);
    byTxid.delete(key);
    cache.poolBytes -= dropped.bytes || 0;
  }
  if (!byTxid.size) cache.poolScans.delete(scanKey);
};
// A TXID PROMISES THE BODY, BUT A STAND-IN OR A FAULTY NODE CAN ANSWER ANOTHER BODY UNDER THE SAME HASH. The
// remembered pool search is keyed by the fields the search reads, so a changed body is searched again like a fresh
// page while the same waiting transaction is not.
const poolTxBodyKey = (tx) => {
  const rct = (tx && tx.rct_signatures) || {};
  const vin = Array.isArray(tx && tx.vin)
    ? tx.vin.map((entry) => (entry && entry.key && entry.key.k_image) || null)
    : null;
  return JSON.stringify([tx && tx.extra, tx && tx.unlock_time, tx && tx.vout, rct.type, rct.ecdhInfo, rct.outPk, vin]);
};
const cachedBlockBytes = (source) => {
  let bytes = source.block ? source.block.byteLength || source.block.length || 0 : 0;
  for (const tx of source.txs || []) bytes += tx.byteLength || tx.length || 0;
  return bytes;
};
const storePageBlock = (node, height, source) => {
  if (!source || !source.block) return;
  const cache = pageBlockCache(node);
  const previous = cache.blocks.get(height);
  if (previous) cache.bytes -= previous.bytes;
  // COPY THE BLOBS. The parser returns views into the whole batch buffer; keeping the view would pin every block
  // of the response and make the byte count much smaller than the retained memory.
  const block = source.block.slice();
  const txs = (source.txs || []).map((tx) => tx.slice());
  const entry = {
    block,
    txs,
    hash: normalizedHash(source.hash),
    bytes: cachedBlockBytes({ block, txs }),
    scans: new Map(),
  };
  cache.blocks.set(height, entry);
  cache.bytes += entry.bytes;
  evictPageBlocks(cache, height);
};
const dropPageBlocksAbove = (node, height) => {
  const cache = pageBlockCaches.get(node.url);
  if (!cache) return;
  for (const key of [...cache.blocks.keys()]) {
    if (key > height) {
      const dropped = cache.blocks.get(key);
      cache.blocks.delete(key);
      cache.bytes -= dropped.bytes;
    }
  }
};
// A CHAIN THAT MOVED BETWEEN TWO BATCHES OF ONE READ can leave blocks of both branches in page memory. The reader
// cannot tell which cached blocks belong to the old branch, so it drops the whole node cache before its one replay.
// The replay then fills the cache from the new branch only; later checks reuse that branch.
const clearPageBlocks = (node) => {
  const cache = pageBlockCaches.get(node.url);
  if (!cache) return;
  cache.blocks.clear();
  cache.bytes = 0;
  cache.poolScans.clear();
  cache.poolBytes = 0;
};

// THE PAGE OWNS THE MEMORY, NOT THE WORKER THREAD. A worker is created for one read and terminated after it, so
// the verified blocks, remembered scans and over-budget pool notes must cross the boundary as data. The flow
// carries the same maps both ways: the page exports before the read and imports the worker's state after it, so a
// `verifyArrival` read on the page and a `readRecovery` read in the worker share one memory in either order.
export function exportRecoveryPageMemory({ url = null } = {}) {
  // Shallow copies of the outer maps keep the exported state intact while the page clears its own maps after a
  // successful transfer; the entries (and their blobs) are shared until postMessage clones/transfers them.
  // A worker read names one node; it gets that node's memory, not every watched identity or other node on the page.
  const blocks = new Map();
  const overBudget = new Map();
  for (const [key, cache] of pageBlockCaches) {
    if (url === null || key === url) blocks.set(key, cache);
  }
  for (const [key, until] of poolOverBudgetUntil) {
    if (url === null || key === url) overBudget.set(key, until);
  }
  return { blocks, poolOverBudget: overBudget };
}

export function recoveryPageMemoryTransferList(memory) {
  const buffers = new Set();
  const add = (value) => {
    if (!value) return;
    if (value instanceof ArrayBuffer) {
      buffers.add(value);
      return;
    }
    if (ArrayBuffer.isView(value)) {
      const buffer = value.buffer;
      if (value.byteOffset === 0 && value.byteLength === buffer.byteLength) buffers.add(buffer);
    }
  };
  for (const cache of memory && memory.blocks && memory.blocks.values ? memory.blocks.values() : []) {
    for (const entry of cache.blocks && cache.blocks.values ? cache.blocks.values() : []) {
      add(entry.block);
      for (const tx of entry.txs || []) add(tx);
    }
  }
  return [...buffers];
}

export function clearRecoveryPageMemory({ url = null } = {}) {
  if (url !== null) {
    // The worker took one node's blobs. Other nodes stay on the page, and the over-budget note keeps its clock;
    // the worker returns the updated note for this node.
    pageBlockCaches.delete(url);
    return;
  }
  pageBlockCaches.clear();
  poolOverBudgetUntil.clear();
}

export function mergeRecoveryPageMemory(memory) {
  if (!memory || typeof memory !== "object") return;
  const blocks = memory.blocks instanceof Map ? memory.blocks : new Map();
  for (const [url, cache] of blocks) {
    if (!cache || typeof cache !== "object") continue;
    const incoming = {
      blocks: cache.blocks instanceof Map ? cache.blocks : new Map(),
      bytes: Number(cache.bytes) || 0,
      poolScans: cache.poolScans instanceof Map ? cache.poolScans : new Map(),
      poolBytes: Number(cache.poolBytes) || 0,
    };
    const existing = pageBlockCaches.get(url);
    if (!existing) {
      pageBlockCaches.set(url, incoming);
      continue;
    }
    // A page read that ran while the worker was in flight owns newer entries for this node. Keep them and add only
    // what the worker has and the page does not.
    for (const [height, entry] of incoming.blocks) {
      if (existing.blocks.has(height)) continue;
      existing.blocks.set(height, entry);
      existing.bytes += entry.bytes || 0;
    }
    for (const [scanKey, byTxid] of incoming.poolScans) {
      let target = existing.poolScans.get(scanKey);
      if (!target) {
        target = new Map();
        existing.poolScans.set(scanKey, target);
      }
      for (const [txid, record] of byTxid) {
        if (target.has(txid)) continue;
        target.set(txid, record);
        existing.poolBytes += (record && record.bytes) || 0;
      }
    }
  }
  const overBudget = memory.poolOverBudget instanceof Map ? memory.poolOverBudget : new Map();
  for (const [url, until] of overBudget) {
    const expiry = Number(until);
    if (!Number.isFinite(expiry)) continue;
    const current = poolOverBudgetUntil.get(url);
    if (!Number.isFinite(current) || expiry > current) poolOverBudgetUntil.set(url, expiry);
  }
}

export function importRecoveryPageMemory(memory) {
  pageBlockCaches.clear();
  poolOverBudgetUntil.clear();
  if (!memory || typeof memory !== "object") return;
  const blocks = memory.blocks instanceof Map ? memory.blocks : new Map();
  for (const [url, cache] of blocks) {
    if (!cache || typeof cache !== "object") continue;
    pageBlockCaches.set(url, {
      blocks: cache.blocks instanceof Map ? cache.blocks : new Map(),
      bytes: Number(cache.bytes) || 0,
      poolScans: cache.poolScans instanceof Map ? cache.poolScans : new Map(),
      poolBytes: Number(cache.poolBytes) || 0,
    });
  }
  const overBudget = memory.poolOverBudget instanceof Map ? memory.poolOverBudget : new Map();
  for (const [url, until] of overBudget) {
    if (Number.isFinite(Number(until))) poolOverBudgetUntil.set(url, Number(until));
  }
}

// ONE FAILED REQUEST, IN THE SHAPE THE CALLER CAN SHOW. A node that did not answer is not evidence about the
// transaction; it is a visible reason: a timeout, a transport failure, an HTTP status or a bad answer. The list
// travels beside `checked`, so a pending or arrived verdict never hides a node that failed.
const failureOf = (error, node) => {
  // A CHAIN THAT MOVED IS NOT A SILENT NODE FAILURE. The replay happens once; a reorganisation during that replay
  // still reaches here, and a client needs the named reason to tell it apart from a timeout or an HTTP refusal.
  if (String((error && error.message) || "") === "reorg") {
    return { url: node.url, operator: node.operator, code: "network", why: "reorg" };
  }
  const params = (error && error.params) || {};
  let code = "network";
  const why = params.why === undefined || params.why === null ? "" : String(params.why);
  // A BROWSER NAMES A TIMEOUT BY THE ERROR'S NAME, NOT ITS MESSAGE. Chromium says "signal timed out" where Node
  // says "The operation was aborted due to timeout"; the name is the one stable word. Check it before rewrapping
  // the answer as a bad one.
  const name = String(params.name || (error && error.name) || "");
  if (params.status !== undefined && params.status !== null) code = "http";
  else if (why === "cancelled") code = "cancelled";
  else if (/^(TimeoutError|AbortError)$/.test(name) || /timeout|abort/i.test(why) || /timeout|abort/i.test(name))
    code = "timeout";
  else if (
    why === "bad-json" ||
    why === "bad-answer" ||
    why === "no-height" ||
    why === "no-block" ||
    why === "busy" ||
    why === "partial-transactions" ||
    why === "partial-answer" ||
    why === "target-mismatch" ||
    why === "spent-status" ||
    why === "rpc-status" ||
    why === "untrusted" ||
    why === "ambiguous-answer" ||
    why === "absence-unproven"
  )
    code = "bad-answer";
  const out = { url: node.url, operator: node.operator, code };
  if (params.status !== undefined && params.status !== null) out.status = params.status;
  if (why) out.why = why;
  if (params.parserCode) out.parserCode = params.parserCode;
  // A PARTIAL BATCH NAMES WHICH REQUEST FAILED. The outer failure list is what a caller sees; dropping the offset
  // here would make a multi-batch block look like one anonymous partial answer.
  for (const key of ["batchStart", "batchEnd", "total"]) {
    if (params[key] !== undefined && params[key] !== null) out[key] = params[key];
  }
  return out;
};

const operatorAnswerKey = (node) => node.url + "\n" + node.operator;
const blankOperatorAnswer = (node) => ({
  url: node.url,
  operator: node.operator,
  outcome: "unknown",
  txid: null,
  amountAtomic: null,
  confirmations: null,
  pool: false,
  locked: false,
});

// A NODE LIST IS A LIST OF {url, operator}. The operator is what makes two nodes two witnesses: two nodes of one
// operator are one opinion. A plain string is accepted and its operator is the host - a user who adds their own
// node is the operator of it.
//
// `protocol` and `operatorKey` belonged to a retired slice protocol, not to a standard daemon. An old configuration is
// refused at parse time so a pinned integrator cannot silently fall back to an ordinary node.
export function normalizeNodes(nodes) {
  if (!Array.isArray(nodes)) throw new SdkError("bad-input", { field: "nodes" });
  const out = [];
  const seen = new Set();
  const add = (node) => {
    // ONE URL IS ONE NODE. Two labels on one endpoint are one operator's opinion, not two witnesses;
    // silently keeping both would let a single empty answer satisfy the two-operator quorum and open
    // a refund. Refuse the configuration instead of guessing which label was intended.
    if (seen.has(node.url)) throw new SdkError("bad-input", { field: "nodes", why: "duplicate-url" });
    seen.add(node.url);
    out.push(node);
  };
  for (const raw of nodes) {
    if (isStr(raw)) {
      const url = canonicalUrl(raw);
      add({ url, operator: hostOf(url) });
    } else if (raw && typeof raw === "object" && isStr(raw.url)) {
      const url = canonicalUrl(raw.url);
      const node = { url, operator: isStr(raw.operator) ? raw.operator : hostOf(url) };
      if (raw.operatorKey !== undefined && raw.operatorKey !== null) {
        throw new SdkError("bad-input", { field: "nodes.operatorKey", why: "retired" });
      }
      if (raw.protocol !== undefined && raw.protocol !== null) {
        throw new SdkError("bad-input", { field: "nodes.protocol", why: "retired" });
      }
      add(node);
    } else {
      throw new SdkError("bad-input", { field: "nodes", why: "each-node-is-url-or-url+operator" });
    }
  }
  if (!out.length) throw new SdkError("bad-input", { field: "nodes", why: "empty-list" });
  return out;
}

// CANCEL THE READER ON ABORT, NOT ONLY THE FETCH. Once headers have arrived, a fetch's abort signal may no longer
// settle a pending `reader.read()` on a transferred or slow body; cancelling the reader closes that wait so the
// caller receives the timeout/cancelled answer it asked for instead of a read that never settles.
const cancelReaderOnAbort = (reader, signal) => {
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  return () => signal.removeEventListener("abort", cancel);
};

// AN UNTRUSTED ANSWER VOIDS THE READ. A node that marks its own answer untrusted has not proved the chain fact,
// so every JSON-RPC and direct read through here refuses it before a caller can turn it into a verdict. The field
// is at the top of a direct answer and inside `result` of a JSON-RPC answer.
const isUntrustedAnswer = (answer) =>
  Boolean(
    answer &&
    typeof answer === "object" &&
    (answer.untrusted === true ||
      (answer.result && typeof answer.result === "object" && answer.result.untrusted === true)),
  );
const refuseUntrusted = (node, answer) => {
  if (isUntrustedAnswer(answer)) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });
  return answer;
};

// THE DAEMON MUST SAY OK ON THE ENVELOPE ITS TRANSPORT USES. JSON-RPC puts the status in `result`; the direct
// routes put it at the top level. A missing, BUSY or foreign status makes the answer unusable, never empty.
const statusEnvelope = (path) => (path === "/json_rpc" ? "result" : "direct");
const refuseBadStatus = (node, answer, path, options = {}) => {
  const refusal = statusRefusal(answer, statusEnvelope(path));
  if (!refusal) return answer;
  const explicitStatus = refusal.status !== null && refusal.status !== undefined && refusal.status !== "";
  const why = options.busyStatus === true && (refusal.why === "busy" || explicitStatus) ? "busy" : "rpc-status";
  throw new SdkError("xmr-no-nodes", { node: node.url, why, status: refusal.status });
};

// ONE REQUEST. `text/plain` on purpose: the public nodes answer it without a preflight (verified on the whole
// default list). The response body is JSON even though the content type is not.
async function call(node, path, body, fetchImpl, timeoutMs, options = {}) {
  // THE IDLE BOUND IS ABOUT BYTES, NOT ABOUT A TOTAL REQUEST. A phone can stream a 100-transaction batch for
  // minutes as long as chunks keep arriving; it fails only when the stream stops. The old AbortSignal.timeout
  // covered the whole request and made every retry die at the same block.
  const controller = new AbortController();
  const external = options.signal;
  let idleTimer = null;
  let timedOut = false;
  const arm = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  const onExternal = () => controller.abort();
  if (external && typeof external.addEventListener === "function") {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternal, { once: true });
  }
  const stop = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (external && typeof external.removeEventListener === "function")
      external.removeEventListener("abort", onExternal);
  };
  const failure = (error) => {
    if (error instanceof SdkError) return error;
    if (external && external.aborted) {
      return new SdkError("xmr-no-nodes", { node: node.url, name: "AbortError", why: "cancelled" });
    }
    if (timedOut) return new SdkError("xmr-no-nodes", { node: node.url, name: "TimeoutError", why: "timeout" });
    if (error && error.name === "SyntaxError")
      return new SdkError("xmr-no-nodes", { node: node.url, name: "SyntaxError", why: "bad-json" });
    return new SdkError("xmr-no-nodes", {
      node: node.url,
      name: String((error && error.name) || ""),
      why: String((error && error.message) || error).slice(0, 120),
    });
  };
  arm();
  let res;
  try {
    res = await fetchImpl(node.url + path, {
      method: "POST",
      headers: { "Content-Type": options.contentType || "text/plain" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    stop();
    throw failure(error);
  }
  if (!res || res.ok !== true) {
    stop();
    throw new SdkError("xmr-no-nodes", { node: node.url, status: res ? res.status : null });
  }
  try {
    // STREAM THE BODY WHEN THE TRANSPORT GIVES ONE. `getReader` is what lets the timer be reset per chunk; a
    // non-streaming test double falls back to `res.json` after counting one whole body.
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const releaseReader = cancelReaderOnAbort(reader, controller.signal);
      const decoder = new TextDecoder();
      let text = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          arm();
          if (value && value.byteLength) {
            if (typeof options.onBytes === "function") options.onBytes(value.byteLength);
            if (options.byteBudget && options.byteBudget.used > options.byteBudget.limit) {
              controller.abort();
              throw new SdkError("xmr-no-nodes", { node: node.url, why: "pool-budget" });
            }
            text += decoder.decode(value, { stream: true });
          }
        }
        if (timedOut || (external && external.aborted)) throw failure(new Error("aborted"));
        text += decoder.decode();
        const parsed = JSON.parse(text);
        return refuseBadStatus(node, refuseUntrusted(node, parsed), path, options);
      } finally {
        releaseReader();
      }
    }
    if (typeof options.onBytes === "function") {
      try {
        options.onBytes((await res.clone().arrayBuffer()).byteLength);
      } catch {
        /* the body is the answer */
      }
    }
    if (options.byteBudget && options.byteBudget.used > options.byteBudget.limit) {
      controller.abort();
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "pool-budget" });
    }
    try {
      const parsed = await res.json();
      return refuseBadStatus(node, refuseUntrusted(node, parsed), path, options);
    } catch (error) {
      if (error instanceof SdkError) throw error;
      if (timedOut || (external && external.aborted)) throw failure(error);
      throw new SdkError("xmr-no-nodes", {
        node: node.url,
        name: String((error && error.name) || ""),
        why: "bad-json",
      });
    }
  } catch (error) {
    throw failure(error);
  } finally {
    stop();
  }
}

async function getInfo(node, fetchImpl, timeoutMs, options = {}) {
  const j = await call(node, "/json_rpc", { jsonrpc: "2.0", id: "info", method: "get_info" }, fetchImpl, timeoutMs, {
    ...options,
    busyStatus: true,
  });
  const r = j && j.result;
  if (!r || !Number.isFinite(Number(r.height)))
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "no-height" });
  // A BUSY NODE HAS NOT FINISHED ITS OWN VIEW. Its height is not evidence that the walk was complete. The arrival
  // read opts in to it: a payment the node shows is still its observation, and its busy flag stays on the answer.
  const busy = r.busy === true || r.busy_syncing === true;
  if (busy && options.allowBusy !== true) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "busy" });
  }
  // A MISSING `synchronized` FIELD IS NOT A SYNCHRONIZED NODE. Only an explicit true lets an empty walk count as
  // evidence of absence.
  return { height: Number(r.height), synced: r.synchronized === true, nettype: r.nettype || null, busy };
}

// A TRANSACTION BODY MUST CARRY ITS OUTPUTS. A body with no `vout` or a RingCT body whose `outPk` count differs
// from its `vout` is truncated or foreign, so the read that received it is unknown with this node named.
const transactionShapeError = (node, tx, height = null) => {
  const refusal = engine.xmrScan.transactionShapeRefusal(tx);
  if (!refusal) return null;
  return new SdkError("xmr-no-nodes", {
    node: node.url,
    why: "tx-shape",
    field: refusal.field,
    reason: refusal.reason,
    ...(height === null || height === undefined ? {} : { height }),
  });
};

// THE WHOLE BLOCK: its hash and ALL of its transaction hashes. This is the only form a public node is asked in.
async function getBlock(node, height, fetchImpl, timeoutMs, options = {}) {
  const j = await call(
    node,
    "/json_rpc",
    { jsonrpc: "2.0", id: "block", method: "get_block", params: { height } },
    fetchImpl,
    timeoutMs,
    options,
  );
  const r = j && j.result;
  if (!r) throw new SdkError("xmr-no-nodes", { node: node.url, why: "no-block" });
  // A BLOCK ANSWER BELONGS TO THE HEIGHT ASKED FOR. A header for another height or an orphaned header is not this
  // block; treating its hash and transactions as the asked block would answer about another part of the chain.
  const header = r.block_header;
  const headerHeight = Number(header && header.height);
  if (
    !header ||
    !Number.isSafeInteger(headerHeight) ||
    headerHeight !== Number(height) ||
    header.orphan_status === true
  ) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height });
  }
  const hash = (r.block_header && r.block_header.hash) || null;
  const parent = (r.block_header && r.block_header.prev_hash) || null;
  const numTxes =
    r.block_header && Number.isFinite(Number(r.block_header.num_txes)) ? Number(r.block_header.num_txes) : null;
  const json = typeof r.json === "string" ? JSON.parse(r.json) : r.json && typeof r.json === "object" ? r.json : null;
  let txHashes = Array.isArray(r.tx_hashes) ? r.tx_hashes : null;
  if (!txHashes) txHashes = (json && json.tx_hashes) || [];
  txHashes = txHashes.map((txid) => String(txid).replace(/^0x/, "").toLowerCase());
  // THE MINER TRANSACTION IS NOT IN `tx_hashes`. It can pay the watched address, so carry its decoded body (or its
  // hash, when the node supplied only the header) with the block.
  const minerBody = json && json.miner_tx && typeof json.miner_tx === "object" ? json.miner_tx : null;
  if (minerBody) {
    const minerShape = transactionShapeError(node, minerBody, height);
    if (minerShape) throw minerShape;
  }
  const minerHash = normalizedHash(
    (json && json.miner_tx_hash) ||
      (r.block_header && r.block_header.miner_tx_hash) ||
      (minerBody && minerBody.tx_hash),
  );
  if (minerBody && !minerHash) throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height });
  if (minerHash && txHashes.includes(minerHash)) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height });
  }
  if (new Set(txHashes).size !== txHashes.length) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height });
  }
  return {
    hash,
    parent,
    numTxes,
    txHashes,
    minerHash: minerHash || null,
    minerTx: minerBody ? { ...minerBody, tx_hash: minerHash, block_height: height } : null,
  };
}

// THE BINARY BATCH REQUEST. The epee body is `{"heights":[...]}`; the response is the daemon's binary portable-storage answer.
async function callBinary(node, path, body, fetchImpl, timeoutMs, options = {}) {
  const controller = new AbortController();
  const external = options.signal;
  let idleTimer = null;
  let timedOut = false;
  const arm = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  const onExternal = () => controller.abort();
  if (external && typeof external.addEventListener === "function") {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternal, { once: true });
  }
  const stop = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (external && typeof external.removeEventListener === "function")
      external.removeEventListener("abort", onExternal);
  };
  const failure = (error) => {
    if (error instanceof SdkError) return error;
    if (external && external.aborted)
      return new SdkError("xmr-no-nodes", { node: node.url, name: "AbortError", why: "cancelled" });
    if (timedOut) return new SdkError("xmr-no-nodes", { node: node.url, name: "TimeoutError", why: "timeout" });
    return new SdkError("xmr-no-nodes", {
      node: node.url,
      name: String((error && error.name) || ""),
      why: String((error && error.message) || error).slice(0, 120),
    });
  };
  arm();
  let res;
  try {
    res = await fetchImpl(node.url + path, {
      method: "POST",
      headers: { "Content-Type": options.contentType || "text/plain" },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    stop();
    throw failure(error);
  }
  if (!res || res.ok !== true) {
    stop();
    throw new SdkError("xmr-no-nodes", { node: node.url, status: res ? res.status : null });
  }
  try {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const releaseReader = cancelReaderOnAbort(reader, controller.signal);
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          arm();
          if (value && value.byteLength) {
            total += value.byteLength;
            if (typeof options.onBytes === "function") options.onBytes(value.byteLength);
            chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
          }
        }
        if (timedOut || (external && external.aborted)) throw failure(new Error("aborted"));
        const out = new Uint8Array(total);
        let at = 0;
        for (const chunk of chunks) {
          out.set(chunk, at);
          at += chunk.byteLength;
        }
        return out;
      } finally {
        releaseReader();
      }
    }
    const buffer = typeof res.arrayBuffer === "function" ? await res.arrayBuffer() : null;
    if (!buffer) throw new SdkError("xmr-no-nodes", { node: node.url, why: "bad-answer" });
    const bytes = new Uint8Array(buffer);
    if (typeof options.onBytes === "function") options.onBytes(bytes.byteLength);
    return bytes;
  } catch (error) {
    throw failure(error);
  } finally {
    stop();
  }
}

// ALL THE BLOCK'S TRANSACTIONS in bounded requests. Public monerod runs restricted and refuses more than 100
// hashes per `/get_transactions`; batching keeps the request shape legal without changing which txids are named.
const RESTRICTED_TRANSACTIONS_COUNT = 100;

async function getBlockTxs(node, hashes, fetchImpl, timeoutMs, options = {}) {
  if (!hashes.length) return [];
  const out = [];
  const expectedHeight = options.height === undefined || options.height === null ? null : Number(options.height);
  for (let start = 0; start < hashes.length; start += RESTRICTED_TRANSACTIONS_COUNT) {
    const batch = hashes.slice(start, start + RESTRICTED_TRANSACTIONS_COUNT);
    const batchOffset = { batchStart: start, batchEnd: start + batch.length, total: hashes.length };
    const j = await call(
      node,
      "/get_transactions",
      { txs_hashes: batch, decode_as_json: true },
      fetchImpl,
      timeoutMs,
      options,
    );
    const wrappers = Array.isArray(j.txs) ? j.txs : [];
    const bodies = Array.isArray(j.txs_as_json) ? j.txs_as_json : [];
    const wanted = new Set(batch.map((hash) => String(hash).replace(/^0x/, "").toLowerCase()));
    const rawMissed = j.missed_tx === undefined || j.missed_tx === null ? [] : j.missed_tx;
    if (!Array.isArray(rawMissed)) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "ambiguous-answer" });
    }
    const missed = new Set(rawMissed.map((hash) => String(hash).replace(/^0x/, "").toLowerCase()));
    const wrapperHashes = new Set(
      wrappers
        .map((wrapper) =>
          String((wrapper && wrapper.tx_hash) || "")
            .replace(/^0x/, "")
            .toLowerCase(),
        )
        .filter(Boolean),
    );
    // A HASH NAMED AS MISSING AND RETURNED WITH A BODY IS NOT PRESENT OR ABSENT. Monerod never sends both for one
    // hash; taking the body would conclude an arrival or a spend the node itself contradicted.
    if ([...missed].some((hash) => wanted.has(hash) || wrapperHashes.has(hash))) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "ambiguous-answer" });
    }
    // A PARTIAL ANSWER IS NOT AN EMPTY BLOCK. If the node returns fewer transactions than the batch named, the walk
    // cannot conclude "no payment": that answer is unknown and must stop the refund path. The batch offset names the
    // exact request, not only the tail's size.
    if (bodies.length !== batch.length || (wrappers.length && wrappers.length !== batch.length)) {
      throw new SdkError("xmr-no-nodes", {
        node: node.url,
        why: "partial-transactions",
        want: batch.length,
        got: bodies.length,
        ...batchOffset,
      });
    }
    const seen = new Set();
    const parsed = bodies
      .map((s, i) => {
        let body;
        try {
          body = typeof s === "string" ? JSON.parse(s) : s;
        } catch {
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "bad-json" });
        }
        const bodyShape = transactionShapeError(node, body, expectedHeight);
        const w = wrappers[i] || {};
        // A TRANSACTION BODY IS NOT ITS WRAPPER LABEL. When the node sends the transaction blob, the body must be
        // that blob's transaction and its hash must be the requested hash; another transaction's body is unknown.
        const asHex = w.as_hex ?? (Array.isArray(j.txs_as_hex) ? j.txs_as_hex[i] : null);
        const wantedHash = String(w.tx_hash || body.tx_hash || "")
          .replace(/^0x/, "")
          .toLowerCase();
        const knownWrapper = !wrappers.length || wanted.has(wantedHash);
        if (knownWrapper && bodyShape) throw bodyShape;
        if (engine.xmrScan.transactionMatchesBlob(wantedHash, asHex, body) === false) {
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "body-mismatch" });
        }
        if (w.as_json !== undefined && w.as_json !== null) {
          let wrapperBody;
          try {
            wrapperBody = typeof w.as_json === "string" ? JSON.parse(w.as_json) : w.as_json;
          } catch {
            throw new SdkError("xmr-no-nodes", { node: node.url, why: "bad-json" });
          }
          const wrapperShape = transactionShapeError(node, wrapperBody, expectedHeight);
          if (knownWrapper && wrapperShape) throw wrapperShape;
          if (engine.xmrScan.transactionMatchesBlob(wantedHash, asHex, wrapperBody) === false) {
            throw new SdkError("xmr-no-nodes", { node: node.url, why: "body-mismatch" });
          }
        }
        body.tx_hash = String(w.tx_hash || body.tx_hash || "")
          .replace(/^0x/, "")
          .toLowerCase();
        if (missed.has(body.tx_hash)) {
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "ambiguous-answer" });
        }
        body.block_height = w.block_height ?? null;
        body.confirmations = w.confirmations ?? null;
        // A BLOCK READ MUST RETURN MINED TRANSACTIONS OF THE ASKED HEIGHT. `in_pool: true` or a missing
        // `block_height` is normal on a pool read but not for a transaction fetched for a block; a different
        // height is another block's body. Pool reads pass no expectedHeight and keep accepting those shapes.
        if (expectedHeight !== null) {
          const txHeight =
            w.block_height === null || w.block_height === undefined || w.block_height === ""
              ? null
              : Number(w.block_height);
          if (
            w.in_pool === true ||
            txHeight === null ||
            !Number.isSafeInteger(txHeight) ||
            txHeight !== expectedHeight
          ) {
            throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height: expectedHeight });
          }
        }
        if (seen.has(body.tx_hash)) {
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height: expectedHeight });
        }
        seen.add(body.tx_hash);
        return body;
      })
      .filter((body) => wanted.has(String(body.tx_hash || "").toLowerCase()));
    if (parsed.length !== batch.length) {
      throw new SdkError("xmr-no-nodes", {
        node: node.url,
        why: "partial-transactions",
        want: batch.length,
        got: parsed.length,
        ...batchOffset,
      });
    }
    out.push(...parsed);
  }
  return out;
}

// ONE BATCH OF 20 BLOCKS FROM /get_blocks_by_height.bin. The binary parser binds every transaction body to the
// block's tx_hashes, computes the block id and returns the miner transaction. This adapter turns that answer into
// the same block+txs shape the single-block reader uses, including the miner transaction and its hash. A batch
// that exceeds the parser's response or total-extra limit is fetched again in smaller contiguous parts; only a
// real invalid answer is reported as a bad answer.
const BLOCK_BATCH_SIZE = 20;
const normalizeBlockRead = (request) => {
  const value = request && request.blockRead;
  if (value === undefined || value === null) return "batch";
  if (value === "batch" || value === "single") return value;
  throw new SdkError("bad-input", { field: "blockRead" });
};
const batchFailure = (node, error) => {
  const code = error && typeof error.code === "string" ? error.code : null;
  if (code === "status-not-ok")
    return new SdkError("xmr-no-nodes", { node: node.url, why: "rpc-status", parserCode: code });
  if (code === "untrusted") return new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted", parserCode: code });
  return new SdkError("xmr-no-nodes", {
    node: node.url,
    why: "bad-answer",
    parserCode: code,
    name: String((error && error.name) || "ParserError"),
    detail: String((error && error.message) || error).slice(0, 120),
  });
};

async function readBatchBlocks(node, heights, fetchImpl, timeoutMs, options = {}) {
  const request = engine.blocksParser.encodeBlocksByHeightRequest(heights);
  const raw = await callBinary(node, "/get_blocks_by_height.bin", request, fetchImpl, timeoutMs, options);
  let decoded;
  try {
    decoded = await engine.blocksParser.decodeBlocksResponseAsync(
      raw,
      {
        includeMinerHashes: true,
        ...(options.withSources === true ? { includeSources: true } : {}),
      },
      () => maybeYield(),
    );
  } catch (error) {
    if (error && error.batchLimit === true && heights.length > 1) {
      const mid = Math.ceil(heights.length / 2);
      const merged = new Map();
      for (const part of [heights.slice(0, mid), heights.slice(mid)]) {
        for (const [height, item] of await readBatchBlocks(node, part, fetchImpl, timeoutMs, options)) {
          merged.set(height, item);
        }
      }
      return merged;
    }
    throw batchFailure(node, error);
  }
  if (decoded.untrusted === true) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });
  const blocks = Array.isArray(decoded.blocks) ? decoded.blocks : null;
  const txsList = Array.isArray(decoded.txs) ? decoded.txs : null;
  const hashes = Array.isArray(decoded.block_hashes) ? decoded.block_hashes : null;
  const minerHashes = Array.isArray(decoded.miner_hashes) ? decoded.miner_hashes : null;
  const sources = options.withSources === true ? (Array.isArray(decoded.sources) ? decoded.sources : null) : null;
  if (
    !blocks ||
    !txsList ||
    !hashes ||
    !minerHashes ||
    (options.withSources === true && (!sources || sources.length !== heights.length)) ||
    blocks.length !== heights.length ||
    txsList.length !== heights.length ||
    hashes.length !== heights.length ||
    minerHashes.length !== heights.length
  ) {
    throw new SdkError("xmr-no-nodes", {
      node: node.url,
      why: "partial-answer",
      want: heights.length,
      got: blocks ? blocks.length : null,
      batchStart: 0,
      batchEnd: heights.length,
      total: heights.length,
    });
  }
  const out = new Map();
  const seenBlockHashes = new Set();
  for (let i = 0; i < heights.length; i++) {
    const height = heights[i];
    const json = blocks[i];
    const txsJson = txsList[i];
    const hash = normalizedHash(hashes[i]);
    const minerHash = normalizedHash(minerHashes[i]);
    const parent = normalizedHash(json && json.prev_id);
    const minerGen =
      json && json.miner_tx && Array.isArray(json.miner_tx.vin) && json.miner_tx.vin[0] && json.miner_tx.vin[0].gen
        ? json.miner_tx.vin[0].gen
        : null;
    const minerHeight = minerGen ? Number(minerGen.height) : null;
    const txHashes =
      json && Array.isArray(json.tx_hashes) ? json.tx_hashes.map((value) => normalizedHash(value)) : null;
    if (
      !hash64(hash) ||
      !hash64(minerHash) ||
      !hash64(parent) ||
      !txHashes ||
      !Array.isArray(txsJson) ||
      txsJson.length !== txHashes.length ||
      txHashes.some((value) => !hash64(value)) ||
      new Set(txHashes).size !== txHashes.length ||
      txHashes.includes(minerHash) ||
      seenBlockHashes.has(hash) ||
      !json.miner_tx ||
      typeof json.miner_tx !== "object" ||
      !Number.isSafeInteger(minerHeight) ||
      minerHeight !== height
    ) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height, got: minerHeight });
    }
    seenBlockHashes.add(hash);
    const minerTx = { ...json.miner_tx, tx_hash: minerHash, block_height: height };
    const txs = txsJson.map((tx, j) => ({
      ...tx,
      tx_hash: txHashes[j],
      block_height: height,
      confirmations: null,
    }));
    for (const tx of [minerTx, ...txs]) {
      const shape = transactionShapeError(node, tx, height);
      if (shape) throw shape;
    }
    const block = { hash, parent, numTxes: txHashes.length, txHashes, minerHash, minerTx };
    const entry = { height, block, txs: [minerTx, ...txs] };
    if (sources) entry.source = { block: sources[i].block, txs: sources[i].txs, hash, minerHash };
    out.set(height, entry);
  }
  return out;
}

function decodeCachedBlockEntry(source, height, node) {
  let decodedBlock;
  let decodedTxs;
  try {
    decodedBlock = engine.blocksParser.decodeBlockBlob(source.block);
    decodedTxs = (source.txs || []).map((blob) => engine.blocksParser.decodeTransactionBlob(blob));
  } catch (error) {
    throw batchFailure(node, error);
  }
  const json = decodedBlock.json;
  const hash = normalizedHash(decodedBlock.hash);
  const minerHash = normalizedHash(decodedBlock.minerHash);
  const parent = normalizedHash(json && json.prev_id);
  const minerGen =
    json && json.miner_tx && Array.isArray(json.miner_tx.vin) && json.miner_tx.vin[0] && json.miner_tx.vin[0].gen
      ? json.miner_tx.vin[0].gen
      : null;
  const minerHeight = minerGen ? Number(minerGen.height) : null;
  const txHashes = json && Array.isArray(json.tx_hashes) ? json.tx_hashes.map((value) => normalizedHash(value)) : null;
  if (
    !hash64(hash) ||
    hash !== normalizedHash(source.hash) ||
    !hash64(minerHash) ||
    !hash64(parent) ||
    !txHashes ||
    decodedTxs.length !== txHashes.length ||
    txHashes.some((value) => !hash64(value)) ||
    new Set(txHashes).size !== txHashes.length ||
    txHashes.includes(minerHash) ||
    !json.miner_tx ||
    typeof json.miner_tx !== "object" ||
    !Number.isSafeInteger(minerHeight) ||
    minerHeight !== height
  ) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height, got: minerHeight });
  }
  for (let j = 0; j < decodedTxs.length; j += 1) {
    if (normalizedHash(decodedTxs[j].hash) !== txHashes[j]) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height });
    }
  }
  const minerTx = { ...json.miner_tx, tx_hash: minerHash, block_height: height };
  const txs = decodedTxs.map((decoded, j) => ({
    ...decoded.json,
    tx_hash: txHashes[j],
    block_height: height,
    confirmations: null,
  }));
  for (const tx of [minerTx, ...txs]) {
    const shape = transactionShapeError(node, tx, height);
    if (shape) throw shape;
  }
  const block = { hash, parent, numTxes: txHashes.length, txHashes, minerHash, minerTx };
  return { height, block, txs: [minerTx, ...txs] };
}

// The block walk reads through this object. `single` keeps today's get_block + /get_transactions sequence; `batch`
// asks /get_blocks_by_height.bin for the next 20 blocks and serves each height from that answer. A verified block
// stays in page memory as raw blobs, and a check reuses it after one header answer proves its chain segment is
// still in the chain. A failed or foreign header request is a miss; a moved chain walks down to the common
// ancestor and drops only the suffix above it.
const makeBlockReader = (mode, node, fetchImpl, timeoutMs, options = {}) => {
  const cache = new Map();
  const rangeStart = Number.isSafeInteger(Number(options.rangeStart)) ? Number(options.rangeStart) : null;
  const rangeEnd = Number.isSafeInteger(Number(options.rangeEnd)) ? Number(options.rangeEnd) : rangeStart;
  const cacheEnabled = mode !== "single" && rangeStart !== null && options.pageCache !== false;
  const scanKey = typeof options.scanKey === "string" ? options.scanKey : null;
  let cachePrepared = false;
  let cacheDisabled = false;
  let prefixThrough = rangeStart === null ? null : rangeStart - 1;
  const prepareCache = async () => {
    if (cachePrepared) return;
    cachePrepared = true;
    if (!cacheEnabled) {
      cacheDisabled = true;
      return;
    }
    const page = pageBlockCache(node);
    if (!page || !page.blocks.size) return;
    let height = rangeStart;
    let highest = null;
    while (height <= rangeEnd && page.blocks.has(height)) {
      highest = height;
      height += 1;
    }
    if (highest === null) return;
    let candidate = highest;
    while (candidate >= rangeStart && page.blocks.has(candidate)) {
      let headerHash = null;
      try {
        headerHash = await getBlockHashAt(node, candidate, fetchImpl, timeoutMs, options);
      } catch {
        cacheDisabled = true;
        return;
      }
      if (!headerHash) {
        cacheDisabled = true;
        return;
      }
      if (headerHash === page.blocks.get(candidate).hash) {
        prefixThrough = candidate;
        dropPageBlocksAbove(node, candidate);
        return;
      }
      candidate -= 1;
    }
    page.blocks.clear();
    page.bytes = 0;
    page.poolScans.clear();
    page.poolBytes = 0;
  };
  const storeSource = (height, item) => {
    if (!item || !item.source) return;
    storePageBlock(node, height, item.source);
  };
  const readBlock = async (height, maxHeight = height) => {
    if (mode === "single") {
      const block = await getBlock(node, height, fetchImpl, timeoutMs, options);
      let txs = [];
      if (block.txHashes.length)
        txs = await getBlockTxs(node, block.txHashes, fetchImpl, timeoutMs, { ...options, height });
      if (block.minerTx) txs.unshift(block.minerTx);
      return { height, block, txs };
    }
    if (cache.has(height)) return cache.get(height);
    await prepareCache();
    if (cacheEnabled && !cacheDisabled && height <= prefixThrough) {
      const page = pageBlockCache(node);
      const raw = page && page.blocks.get(height);
      if (raw) {
        if (scanKey) {
          const remembered = raw.scans && raw.scans.get(scanKey);
          if (remembered && remembered.hash === raw.hash && remembered.block && remembered.scan)
            return { height, block: remembered.block, txs: [], cachedScan: remembered.scan };
        }
        return decodeCachedBlockEntry(raw, height, node);
      }
    }
    const end = Math.min(height + BLOCK_BATCH_SIZE - 1, maxHeight);
    const heights = [];
    for (let h = height; h <= end; h += 1) heights.push(h);
    const entries = await readBatchBlocks(node, heights, fetchImpl, timeoutMs, { ...options, withSources: true });
    cache.clear();
    for (const [h, item] of entries) {
      cache.set(h, item);
      storeSource(h, item);
    }
    return cache.get(height);
  };
  return { readBlock };
};

// The amount of our own outputs in a matched transaction (a swap can be paid in several outputs). An output whose
// amount did not match its Pedersen commitment is NOT money: it contributes zero, and the caller names it.
const sumOutputs = (hit) => hit.outputs.reduce((n, o) => n + (o.amountVerified ? o.amountAtomic || 0n : 0n), 0n);

// A REFUSED POINT IS NOT AN EMPTY ADDRESS. The scanner keeps the named refusals on the result even when no output
// matched; the arrival/recovery readers must turn that into unknown, not into absence or zero.
const pointRefusalOf = (hit) => (Array.isArray(hit && hit.refusals) && hit.refusals.length ? hit.refusals[0] : null);
const pointRefusalsOf = (hit) => (Array.isArray(hit && hit.refusals) ? hit.refusals : []);
// A MALFORMED DERIVATION KEY IS NOT THE SAME AS A MALFORMED OUTPUT KEY. The derivation inputs decide which outputs
// the scanner is able to derive; a bad `txPublicKey`/`additionalPublicKey` can hide our output. An output key that
// cannot be our prime-order key is simply not ours, so it must not hold the whole range unknown.
const DERIVATION_FIELDS = new Set([
  "txPublicKey",
  "txPublicKeys",
  "additionalPublicKey",
  "additionalPublicKeys",
  // A MALFORMED EXTRA HIDES EVERY OUTPUT IN THE TRANSACTION. Treat it like a refused derivation key: a lone node
  // that cannot parse what the wallet rejects must not turn a payment into a complete empty read.
  "extra",
  "nonce",
]);
const isDerivationRefusal = (refusal) => DERIVATION_FIELDS.has(String((refusal && refusal.field) || ""));
const pointFailure = (node, refusal, height = null) => ({
  url: node.url,
  operator: node.operator,
  code: (refusal && refusal.code) || "xmr-point-invalid",
  why: (refusal && refusal.reason) || (refusal && refusal.field) || "point-refused",
  field: (refusal && refusal.field) || null,
  height,
});

// ONE FALLBACK FOR A MISSING CLOCK. The matcher and the unlock state default an absent `nowSec` to the wall clock;
// a cached observation refreshed later must use the same rule or a time lock becomes "unlocked" on the second read.
const nowSecondsOf = (value) => {
  if (value === null || value === undefined) return Math.floor(Date.now() / 1000);
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds : Math.floor(Date.now() / 1000);
};

// `Number(null)` IS 0. A missing confirmation count is not a mined transfer with zero confirmations; it is a
// missing field, so the block position supplies the fallback. This is used by every read that turns a daemon
// wrapper into a transfer.
const confirmationsOf = (tx, height, tipHeight) => {
  const raw = tx && tx.confirmations;
  if (raw === null || raw === undefined || raw === "") return Math.max(0, Number(tipHeight) - Number(height) + 1);
  const value = Number(raw);
  return Number.isFinite(value) ? value : Math.max(0, Number(tipHeight) - Number(height) + 1);
};

// A CALLER BUG IS NOT A NODE FAILURE. A throwing progress or checkpoint callback rejects the read with its own
// field; it must not appear in `failed` as if the daemon answered badly.
const callerFailure = (field, cause) => {
  const error = new SdkError("bad-input", { field, why: "callback-failed" });
  error.caller = true;
  error.cause = cause;
  return error;
};

// THE SAME TIE-BREAK IN THE EXACT AND THE SHADOW WALK. Score and amount decide first; two candidates that are
// equal on both are not interchangeable, because the report names one txid. The earlier block wins, and inside one
// block the lower txid wins - both walks see the same chain order.
const betterCandidate = (candidate, best) => {
  if (!best) return true;
  if (candidate.score !== best.score) return candidate.score > best.score;
  if (candidate.amountAtomic !== best.amountAtomic) return candidate.amountAtomic > best.amountAtomic;
  if (candidate.height !== best.height) return candidate.height < best.height;
  return String(candidate.txid).toLowerCase() < String(best.txid).toLowerCase();
};

/**
 * FIND THE BEST MATCHING TRANSFER. Blocks are walked from the swap's birth height upwards and the whole block is
 * asked for each height, so a public node never learns which transaction is ours. Every matching transfer is
 * judged: a full unlocked payout wins over dust or a locked one. The reported hint is not an input here.
 */
async function locate(
  node,
  { expectedAtomic, address, viewSecret, spendPub, fromHeight, toHeight, nowSec, fetchImpl, timeoutMs },
) {
  const from = Math.max(0, intOf(fromHeight) ?? 0);
  const to = intOf(toHeight);
  if (!Number.isFinite(to) || to < from) throw new SdkError("bad-input", { field: "fromHeight", got: fromHeight });
  let best = null;
  for (let h = from; h <= to; h++) {
    const block = await getBlock(node, h, fetchImpl, timeoutMs);
    // THE MINER TRANSACTION IS PART OF THE BLOCK. A coinbase can pay the watched address; skipping it made a
    // no-txid lookup answer `no-tx` for money that is on the address.
    if (!block.txHashes.length && !block.minerTx) continue;
    // EVERY BLOCK IS WALKED. The reported hint cannot hide a full payout in another block.
    const txs = await getBlockTxs(node, block.txHashes, fetchImpl, timeoutMs, { height: h });
    if (block.minerTx) txs.unshift(block.minerTx);
    for (const tx of txs) {
      const hit = engine.xmrScan.matchTransaction(tx, [{ address, viewSecret, spendPub }], {
        height: h,
        tipHeight: Math.max(0, to),
        nowSec,
      });
      const refused = pointRefusalOf(hit);
      if (refused)
        throw new SdkError("xmr-no-nodes", {
          node: node.url,
          why: "point-refused",
          field: refused.field || null,
          reason: refused.reason || null,
          height: h,
        });
      // LOCATE FINDS AN OUTPUT, NOT AN AMOUNT. The amount can be forged or unbacked; the verification step below
      // refuses it. Requiring a positive verified sum here made two nodes that agreed on a forged amount look like
      // "no transaction at all".
      if (!hit.length) continue;
      const amountAtomic = sumOutputs(hit[0]);
      const amountVerified = hit[0].outputs.every((o) => o.amountVerified === true);
      const locked = hit[0].unlock && hit[0].unlock.locked === true;
      // JUDGE EVERY MATCHING TRANSFER. A dust transfer before the full payout is a real candidate but a worse
      // one; a full unlocked payout wins over a full locked one. The verification step still compares the chosen
      // transaction across operators.
      const score = (amountAtomic >= expectedAtomic ? 4 : 0) + (amountVerified ? 2 : 0) + (locked ? 0 : 1);
      const candidate = { txid: tx.tx_hash, height: h, score, amountAtomic };
      // A perfect score does not end the walk: another perfect candidate can tie on score and amount, and the
      // deterministic tie-break must decide which txid the caller is told about.
      if (betterCandidate(candidate, best)) best = candidate;
    }
  }
  return best;
}

/**
 * A MATCHING TRANSFER CAN BE IN THE POOL BEFORE IT IS IN A BLOCK. The exact walk cannot see it, so the site would
 * say "waiting for the maker's XMR" with no txid for a whole block interval. The pool is read as a WHOLE (all
 * hashes, then the existing batched `/get_transactions`), never by the caller's txid: a node must not learn which
 * transfer is being watched.
 *
 * A pool match is INFORMATION ONLY. It never counts as seen or arrived, and it does not change the two-operator or
 * confirmation rules; one synced node's pool is enough to show the txid while the block arrives.
 */
async function findPoolTransfer(node, { expectedAtomic, watched, tip, nowSec, fetchImpl, timeoutMs }) {
  const body = await call(node, "/get_transaction_pool_hashes", {}, fetchImpl, timeoutMs);
  const hashes = Array.isArray(body.tx_hashes)
    ? body.tx_hashes
        .map((hash) => String(hash).replace(/^0x/, "").toLowerCase())
        .filter((hash) => /^[0-9a-f]{64}$/.test(hash))
    : [];
  if (!hashes.length) return null;
  const txs = await getBlockTxs(node, hashes, fetchImpl, timeoutMs);
  let best = null;
  for (const tx of txs) {
    // `height: null` is right here: the transaction has no block yet. The tip still decides whether its unlock
    // time has matured, exactly as the block walk does.
    const hit = engine.xmrScan.matchTransaction(tx, [watched], { height: null, tipHeight: Math.max(0, tip), nowSec });
    const refused = pointRefusalOf(hit);
    if (refused)
      throw new SdkError("xmr-no-nodes", {
        node: node.url,
        why: "point-refused",
        field: refused.field || null,
        reason: refused.reason || null,
        height: null,
      });
    if (!hit.length) continue;
    // AN UNVERIFIED AMOUNT IS NOT SHOWN AS A POOL PAYMENT. The same Pedersen check that guards `locate` must pass
    // before the report names an amount; otherwise a node could invent one without a key.
    if (!hit[0].outputs.every((o) => o.amountVerified === true)) continue;
    const amountAtomic = sumOutputs(hit[0]);
    const locked = hit[0].unlock && hit[0].unlock.locked === true;
    const score = (amountAtomic >= expectedAtomic ? 4 : 0) + 2 + (locked ? 0 : 1);
    // A POOL HAS NO HEIGHT. The deterministic tie-break still uses the lower txid, so two answers name one transfer.
    const candidate = { txid: tx.tx_hash, height: 0, score, amountAtomic, locked };
    if (betterCandidate(candidate, best)) best = { ...candidate, node, unlock: hit[0].unlock || null };
  }
  return best;
}

/**
 * VERIFY THE ARRIVAL. Returns a verdict, and refuses WITH A CODE where the money cannot be declared an arrival:
 *   xmr-locked          - the outputs are barred by the transaction's unlock_time (until a height or a date);
 *   xmr-underpaid       - the amount is less than expected;
 *   xmr-nodes-disagree  - a synced node has no such transaction in that block or a different block hash there;
 *   xmr-no-nodes        - every node in the list is unreachable.
 * While the money is simply not there yet, or only one operator has confirmed, it returns a WAITING state
 * (`pending` / `one-node`) - never a silent success.
 */
export async function verifyArrival(request) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  // THE DEFAULT ARRIVAL IS THE ONE READ, WITH THE SALE'S EXACT RULE. The old exact walk is kept as
  // `verifyArrivalLegacy` only for the checks that pin its historical answers.
  return verifyArrivalFromRead({ ...request, amountRule: request.amountRule ?? "exact" });
}

export async function verifyArrivalLegacy(request) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  if (request.amountRule !== undefined && request.amountRule !== null) return verifyArrivalFromRead(request);
  const nodes = normalizeNodes(request.nodes);
  if (!isStr(request.address)) throw new SdkError("bad-input", { field: "address" });
  if (request.viewSecret === undefined || request.viewSecret === null)
    throw new SdkError("bad-input", { field: "viewSecret" });
  if (request.spendPub !== undefined && request.spendPub !== null && !isStr(request.spendPub))
    throw new SdkError("bad-input", { field: "spendPub" });
  let expectedAtomic;
  try {
    expectedAtomic = BigInt(request.expectedAtomic);
  } catch {
    throw new SdkError("bad-input", { field: "expectedAtomic" });
  }
  if (expectedAtomic <= 0n) throw new SdkError("bad-input", { field: "expectedAtomic" });
  const minConfirmations = Math.max(1, intOf(request.minConfirmations) ?? 1);
  const fetchImpl = typeof request.fetch === "function" ? request.fetch : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetch" });
  const nowSec = Number.isFinite(Number(request.nowSec)) ? Number(request.nowSec) : Math.floor(Date.now() / 1000);
  const timeoutMs =
    Number.isFinite(Number(request.timeoutMs)) && Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 20000;
  const txidHint = txidOf(request.txid);
  // THE KEY MUST BELONG TO THE ADDRESS, AND THE RULE LIVES IN THE ENGINE. Both facade paths call the same binding;
  // a public `scanRange` cannot accept the other byte-order reading while the facade refuses it.
  const bound = engine.xmrScan.watchedAddressVerdict({
    address: request.address,
    viewSecret: request.viewSecret,
    spendPub: request.spendPub,
  });
  if (!bound.ok) {
    if (bound.code === "bad-input")
      throw new SdkError("bad-input", { field: bound.field || "address", why: bound.why });
    throw new SdkError(bound.code, { field: bound.field || "address", address: request.address });
  }
  const viewSecret = bound.viewSecret;
  const spendPub = bound.spendPub;
  const watched = { address: request.address, viewSecret, spendPub };

  // 1. THE TIP, and with it the first proof that ANY node answers. All nodes down is a named refusal, not silence.
  const live = [];
  const failed = [];
  for (const node of nodes) {
    try {
      const info = await getInfo(node, fetchImpl, timeoutMs);
      live.push({ node, info });
    } catch (error) {
      failed.push(failureOf(error, node)); /* a failed node does not count and blocks nothing */
    }
  }
  if (!live.length) throw new SdkError("xmr-no-nodes", { tried: nodes.map((n) => n.url), nodes: failed });
  const tip = Math.max(...live.map((l) => l.info.height));
  // THE REPORTED HEIGHT IS THE NEXT BLOCK, NOT A REACHABLE ONE. monerod's get_info returns height = "the block that
  // will be mined next", so get_block(height) refuses with "greater than current top block". The backend already
  // knows this (app/watcher.mjs: "take top = height - 1"), and a live run against the contour's own node found the
  // same off-by-one here: walking to `tip` inclusive threw xmr-no-nodes on the very last block instead of returning
  // `pending`. The reachable top is one below.
  const top = Math.max(0, tip - 1);

  // 2. LOCATE: from the birth height, by whole blocks. The first reachable node does the walk.
  let located = null;
  let pointRefused = false;
  const completedOperators = new Set();
  const staleWitnesses = [];
  for (const { node, info } of live) {
    // A WITNESS THAT IS NOT SYNCHRONIZED HAS NOT SEEN THE RANGE. Counting its empty walk as absence would let two
    // nodes that restarted behind the payout height refund a paid swap; the same rule already guards the positive
    // branch below. The stale entry is reported only when it is evidence about absence; an arrived verdict has a
    // synced witness and must not carry a stale one as a failure.
    if (!info.synced) {
      staleWitnesses.push({ url: node.url, operator: node.operator, code: "stale", why: "not-synchronized" });
      continue;
    }
    try {
      located = await locate(node, {
        expectedAtomic,
        address: request.address,
        viewSecret,
        spendPub,
        fromHeight: request.fromHeight,
        toHeight: top,
        nowSec,
        fetchImpl,
        timeoutMs,
      });
      if (!located) completedOperators.add(node.operator);
    } catch (error) {
      failed.push(failureOf(error, node));
      if (error && error.params && error.params.why === "point-refused") pointRefused = true;
      located = null;
    }
    if (located) break;
  }
  if (!located) {
    // A POOL TRANSFER IS NOT AN ARRIVAL, BUT ITS TXID IS REAL INFORMATION. Read the whole pool on every synced
    // node and return the match before the absence path: one node's pool is enough to show the id, while `seen`
    // stays false and the confirmation rule stays untouched.
    let poolHit = null;
    const poolFailed = [];
    const poolChecked = new Set();
    for (const { node, info } of live) {
      if (!info.synced) {
        continue;
      }
      try {
        const hit = await findPoolTransfer(node, {
          expectedAtomic,
          watched,
          tip: top,
          nowSec,
          fetchImpl,
          timeoutMs,
        });
        poolChecked.add(node.operator);
        if (hit) {
          poolHit = hit;
          break;
        }
      } catch (error) {
        poolFailed.push({ ...failureOf(error, node), why: "pool-read" });
        if (error && error.params && error.params.why === "point-refused") pointRefused = true;
      }
    }
    if (poolHit) {
      return {
        seen: false,
        state: "pool",
        absent: false,
        txid: poolHit.txid,
        height: null,
        amountAtomic: poolHit.amountAtomic.toString(),
        amountVerified: true,
        confirmations: 0,
        locked: poolHit.locked,
        unlock: poolHit.unlock,
        tip,
        operators: [poolHit.node.operator],
        poolFrom: { url: poolHit.node.url, operator: poolHit.node.operator },
        checked: live.map((l) => ({
          url: l.node.url,
          operator: l.node.operator,
          height: l.info.height,
          synchronized: l.info.synced,
          state: l.node === poolHit.node ? "pool" : "pool-no-match",
        })),
        failed: [...failed, ...poolFailed],
      };
    }
    failed.push(...poolFailed);
    failed.push(...staleWitnesses);
    // A REFUSED POINT IS UNKNOWN, NOT ABSENT. The malformed output could belong to this address; an absence would
    // let the buyer take the ETH back from a payment the scanner could not read.
    if (pointRefused) {
      return {
        seen: false,
        state: "pending",
        absent: false,
        txid: txidHint,
        tip,
        completedOperators: [],
        checked: live.map((l) => ({
          url: l.node.url,
          operator: l.node.operator,
          height: l.info.height,
          synchronized: l.info.synced,
        })),
        failed,
      };
    }
    // ABSENCE IS A CLAIM ABOUT MONEY, SO IT NEEDS TWO OPERATORS. One node can withhold a transaction and make
    // this walk look empty; a refund signed on that answer would take the depositor's ETH from a maker who paid.
    // ONLY A NODE WHOSE POOL WAS ALSO READ COUNTS. A completed block walk with a failed pool read is unknown
    // about the mempool, and a transfer relayed only there must not become `absent: true`.
    const absenceOperators = [...completedOperators].filter((operator) => poolChecked.has(operator));
    // Only when no node finished the walk is every node unreachable.
    if (!completedOperators.size) {
      // A LIVE BUT UNSYNCHRONIZED NODE IS UNKNOWN, NOT ABSENT. Returning pending keeps the refund closed while
      // naming the stale witness in `failed`; xmr-no-nodes would say the nodes did not answer, which they did.
      if (live.some((entry) => !entry.info.synced)) {
        return {
          seen: false,
          state: "pending",
          absent: false,
          txid: txidHint,
          tip,
          completedOperators: [],
          checked: live.map((l) => ({
            url: l.node.url,
            operator: l.node.operator,
            height: l.info.height,
            synchronized: l.info.synced,
          })),
          failed,
        };
      }
      throw new SdkError("xmr-no-nodes", { tried: nodes.map((n) => n.url), nodes: failed });
    }
    return {
      seen: false,
      state: "pending",
      absent: absenceOperators.length >= 2,
      txid: txidHint,
      tip,
      completedOperators: absenceOperators,
      checked: live.map((l) => ({
        url: l.node.url,
        operator: l.node.operator,
        height: l.info.height,
        synchronized: l.info.synced,
      })),
      failed,
    };
  }

  // 3. VERIFY ON EVERY NODE: the SAME block hash, the SAME transaction inside it, the confirmations and the money.
  const seen = [];
  for (const node of nodes) {
    const record = { url: node.url, operator: node.operator };
    let info;
    try {
      info = await getInfo(node, fetchImpl, timeoutMs);
    } catch (error) {
      record.state = "down";
      record.failure = failureOf(error, node);
      failed.push(record.failure);
      seen.push(record);
      continue;
    }
    // A LAGGING NODE IS NOT A WITNESS and is not a disagreement: it simply cannot see the block yet.
    if (!info.synced || info.height < located.height) {
      record.state = "stale";
      record.height = info.height;
      seen.push(record);
      continue;
    }
    // A WITNESS THAT ANSWERED HAS A HEIGHT, whether it is still confirming or already arrived; the caller can say
    // "answered, height N" without inferring it from the block only when the state is stale.
    record.height = info.height;
    let block;
    try {
      block = await getBlock(node, located.height, fetchImpl, timeoutMs);
    } catch (error) {
      record.state = "down";
      record.failure = failureOf(error, node);
      failed.push(record.failure);
      seen.push(record);
      continue;
    }
    record.blockHash = block.hash;
    // A SYNCED NODE WITHOUT THIS TRANSACTION IN THAT BLOCK IS A DISAGREEMENT (it may hold a different block hash).
    const inBlock = block.txHashes.includes(located.txid) || block.minerHash === located.txid;
    if (!block.hash || !inBlock) {
      record.state = "no-tx";
      seen.push(record);
      continue;
    }
    let body = null;
    try {
      body =
        block.minerHash === located.txid
          ? block.minerTx || null
          : (await getBlockTxs(node, block.txHashes, fetchImpl, timeoutMs, { height: located.height })).find(
              (t) => t.tx_hash === located.txid,
            ) || null;
    } catch (error) {
      record.state = "down";
      record.failure = failureOf(error, node);
      failed.push(record.failure);
      seen.push(record);
      continue;
    }
    if (!body) {
      record.state = "no-tx";
      seen.push(record);
      continue;
    }
    // THE LOCK IS JUDGED AT THE WITNESS'S TIP, NOT AT THE BLOCK THAT MINED THE TRANSFER. `located.height` stays for
    // confirmations; a height lock that has matured is no longer `xmr-locked`.
    const hit = engine.xmrScan.matchTransaction(body, [watched], {
      height: located.height,
      tipHeight: Math.max(0, info.height - 1),
      nowSec,
    });
    const refused = pointRefusalOf(hit);
    if (refused) {
      record.state = "point-refused";
      record.failure = pointFailure(node, refused, located.height);
      failed.push(record.failure);
      seen.push(record);
      continue;
    }
    if (!hit.length) {
      record.state = "no-output";
      seen.push(record);
      continue;
    }
    record.state = "ok";
    record.amountAtomic = sumOutputs(hit[0]);
    record.amountVerified = hit[0].outputs.every((o) => o.amountVerified === true);
    record.outputs = hit[0].outputs.map((o) => ({
      index: o.index,
      key: String(o.key || "")
        .replace(/^0x/, "")
        .toLowerCase(),
      amountAtomic: o.amountVerified ? String(o.amountAtomic ?? null) : null,
      amountVerified: o.amountVerified === true,
      derivation: String(o.derivation || "")
        .replace(/^0x/, "")
        .toLowerCase(),
    }));
    record.unlock = hit[0].unlock;
    // Confirmations of a block: top - height + 1, and top = info.height - 1 (see above), so this is height - located.
    record.confirmations = confirmationsOf(body, located.height, info.height);
    // A NODE THAT CHANGED THE AMOUNT IS A DISAGREEMENT, NOT A WITNESS. The commitment check above is what
    // makes this observable: without it an altered ecdhInfo.amount would still look like a valid output.
    if (!record.amountVerified) {
      record.state = "amount-unverified";
      seen.push(record);
      continue;
    }
    // THE WHOLE OBSERVATION, NOT A BLOCK HASH. Two nodes must agree on the transaction id, the block, every
    // output key and amount, and the unlock state. A block hash alone let one node change the amount and still
    // form its own group; that is exactly the finding this closes.
    record.observation = {
      txid: located.txid,
      blockHash: String(block.hash || "")
        .replace(/^0x/, "")
        .toLowerCase(),
      outputs: record.outputs,
      unlock: record.unlock
        ? {
            locked: record.unlock.locked === true,
            untilHeight: record.unlock.untilHeight ?? null,
            untilTime: record.unlock.untilTime ?? null,
          }
        : null,
    };
    seen.push(record);
  }

  // A DISAGREEMENT CLOSES THE BUTTON - it is named, and the nodes and observations travel in the params.
  const disagreeing = seen.filter(
    (r) => r.state === "no-tx" || r.state === "no-output" || r.state === "amount-unverified",
  );
  if (disagreeing.length) {
    throw new SdkError("xmr-nodes-disagree", {
      txid: located.txid,
      height: located.height,
      nodes: disagreeing.map((r) => ({
        url: r.url,
        operator: r.operator,
        blockHash: r.blockHash || null,
        why: r.state,
        outputs: r.outputs || null,
      })),
      agreed: seen
        .filter((r) => r.state === "ok")
        .map((r) => ({ url: r.url, operator: r.operator, blockHash: r.blockHash })),
      failed,
    });
  }

  const okay = seen.filter((r) => r.state === "ok");
  if (!okay.length)
    return { seen: false, state: "pending", txid: located.txid, height: located.height, checked: seen, failed };

  // THE OBSERVATIONS MUST BE IDENTICAL. Grouping by the whole observation (not just the block hash) means a
  // node that reports a different amount, output key or unlock state does not count as agreeing with anyone.
  const byObservation = new Map();
  for (const r of okay) {
    const key = JSON.stringify(r.observation);
    if (!byObservation.has(key))
      byObservation.set(key, { observation: r.observation, operators: new Set(), nodes: [] });
    const g = byObservation.get(key);
    g.operators.add(r.operator);
    g.nodes.push(r);
  }
  if (byObservation.size > 1) {
    throw new SdkError("xmr-nodes-disagree", {
      txid: located.txid,
      height: located.height,
      nodes: okay.map((r) => ({
        url: r.url,
        operator: r.operator,
        blockHash: r.blockHash || null,
        outputs: r.outputs,
        why: "observation",
      })),
      agreed: [],
      failed,
    });
  }
  const best = [...byObservation.values()][0];
  // A node that is further along is not a liar: the minimum is the figure every witness can support. What
  // matters is that the transaction itself is identical; confirmations only decide when the button opens.
  const confirmations = Math.min(...best.nodes.map((r) => r.confirmations));
  const amountAtomic = best.nodes[0].amountAtomic;
  const agreedBy = best.nodes.map((r) => ({
    url: r.url,
    operator: r.operator,
    blockHash: r.blockHash,
    confirmations: r.confirmations,
  }));

  // LOCKED IS NOT AN ARRIVAL, and the rule for that is the shared one, in the SDK engine.
  const locked = best.nodes.find((r) => r.unlock && r.unlock.locked);
  if (locked) {
    const until = locked.unlock;
    throw new SdkError("xmr-locked", {
      txid: located.txid,
      height: located.height,
      address: request.address,
      untilHeight: until.untilHeight ?? null,
      untilTime: until.untilTime ?? null,
      failed,
    });
  }

  // THE AMOUNT IS NOT LESS THAN EXPECTED. A shortfall is named rather than shown as a completed swap. The figure
  // comes from the agreed observation, never from the largest answer of one node: that maximum was the defect.
  if (amountAtomic < expectedAtomic) {
    throw new SdkError("xmr-underpaid", {
      txid: located.txid,
      height: located.height,
      got: amountAtomic.toString(),
      want: expectedAtomic.toString(),
      failed,
    });
  }

  if (best.operators.size < 2) {
    return {
      seen: false,
      state: "one-node",
      txid: located.txid,
      height: located.height,
      blockHash: best.observation.blockHash,
      amountAtomic: amountAtomic.toString(),
      outputs: best.observation.outputs,
      confirmations,
      operators: [...best.operators],
      agreedBy,
      checked: seen,
      failed,
    };
  }
  if (confirmations < minConfirmations) {
    return {
      seen: false,
      state: "pending",
      why: "confirmations",
      txid: located.txid,
      height: located.height,
      blockHash: best.observation.blockHash,
      amountAtomic: amountAtomic.toString(),
      outputs: best.observation.outputs,
      confirmations,
      needConfirmations: minConfirmations,
      agreedBy,
      checked: seen,
      failed,
    };
  }
  return {
    seen: true,
    state: "arrived",
    txid: located.txid,
    height: located.height,
    blockHash: best.observation.blockHash,
    amountAtomic: amountAtomic.toString(),
    outputs: best.observation.outputs,
    confirmations,
    needConfirmations: minConfirmations,
    operators: [...best.operators],
    agreedBy,
    checked: seen,
    failed,
  };
}

/**
 * RECOVERY READ CANNOT USE THE QUOTE'S AMOUNT. A seller may send less than the quote (an exchange fee), more, or
 * several transfers. The recovery path therefore walks the same whole blocks and returns EVERY matching transfer
 * with its verified outputs, instead of choosing one candidate shaped by `expectedAtomic`.
 */
function observationBase(tx, hit) {
  const outputs = hit[0].outputs.map((o) => ({
    index: o.index,
    key: String(o.key || "")
      .replace(/^0x/, "")
      .toLowerCase(),
    amountAtomic: o.amountVerified ? String(o.amountAtomic ?? null) : null,
    amountVerified: o.amountVerified === true,
    derivation: String(o.derivation || "")
      .replace(/^0x/, "")
      .toLowerCase(),
  }));
  const amountAtomic = sumOutputs(hit[0]);
  return {
    txid: String(tx.tx_hash || "")
      .replace(/^0x/, "")
      .toLowerCase(),
    outputs,
    amountAtomic: amountAtomic.toString(),
    amountVerified: hit[0].outputs.every((o) => o.amountVerified === true),
    locked: !!(hit[0].unlock && hit[0].unlock.locked),
    unlock: hit[0].unlock ? { ...hit[0].unlock } : null,
  };
}

function hydrateObservation(base, node, { height, blockHash, confirmations, pool = false }) {
  return {
    txid: base.txid,
    height,
    blockHash,
    confirmations,
    pool,
    outputs: base.outputs.map((output) => ({ ...output })),
    amountAtomic: base.amountAtomic,
    amountVerified: base.amountVerified,
    locked: base.locked,
    unlock: base.unlock ? { ...base.unlock } : null,
    url: node.url,
    operator: node.operator,
  };
}

// THE TRUSTED NODE'S SPENT ANSWER. Key images are linkable, so only the selected primary node gets them; a witness
// never does. A short, long or non-integer list is unreadable, not "unspent". Status 1 is a confirmed spend,
// status 2 is a spend still in the pool.
async function readSpentStatus(node, tracked, fetchImpl, timeoutMs, options = {}) {
  if (!tracked.provided || tracked.byImage.size === 0) return { spends: [], statuses: [], complete: true, failed: [] };
  const images = [...tracked.byImage.values()].map((record) => record.keyImage);
  try {
    const body = await call(node, "/is_key_image_spent", { key_images: images }, fetchImpl, timeoutMs, {
      ...options,
      contentType: "application/json",
    });
    // THE UNTRUSTED MARKER VOIDS THE WHOLE ANSWER. A status list from an untrusted source is not evidence that
    // an output is unspent or spent; the check must report unknown, never `withdrawn` or `unspent`.
    if (body.untrusted === true) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });
    const statuses = body && Array.isArray(body.spent_status) ? body.spent_status : null;
    if (
      !statuses ||
      statuses.length !== images.length ||
      !statuses.every((value) => Number.isInteger(value) && value >= 0 && value <= 2)
    ) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "spent-status" });
    }
    const spends = [];
    const answers = [];
    statuses.forEach((status, index) => {
      const record = tracked.byImage.get(images[index]);
      answers.push({ keyImage: images[index], status });
      if (status !== 1 && status !== 2) return;
      spends.push({
        keyImage: images[index],
        outputKey: record ? record.outputKey : null,
        txid: null,
        height: null,
        blockHash: null,
        pool: status === 2,
        source: "spent-status",
      });
    });
    return { spends, statuses: answers, complete: true, failed: [] };
  } catch (error) {
    if (options.signal && options.signal.aborted) throw error;
    return { spends: [], statuses: [], complete: false, failed: [{ ...failureOf(error, node), why: "spent-status" }] };
  }
}

const UNKNOWN_TOTALS = { receivedAtomic: null, spentAtomic: null, unspentAtomic: null, withdrawalState: "unknown" };

// ONE ONE-TIME KEY HAS ONE KEY IMAGE. When the same key appears in two transactions, neither output is a reliable
// spendable arrival: remove every copy, not the first one to be read. The result keeps the reused keys so a caller can
// name the refusal, and a transfer that loses all its outputs is dropped.
function dedupeRecoveryOutputs(transfers) {
  const counts = new Map();
  for (const transfer of transfers || []) {
    for (const output of transfer.outputs || []) {
      const key = String(output.key || "")
        .replace(/^0x/i, "")
        .toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const duplicateOutputKeys = [...counts]
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .sort();
  if (!duplicateOutputKeys.length) return { transfers: transfers || [], duplicateOutputKeys };
  const duplicated = new Set(duplicateOutputKeys);
  const unique = [];
  for (const transfer of transfers || []) {
    const outputs = (transfer.outputs || []).filter(
      (output) =>
        !duplicated.has(
          String(output.key || "")
            .replace(/^0x/i, "")
            .toLowerCase(),
        ),
    );
    if (!outputs.length) continue;
    const amount = outputs.every(
      (output) => output.amountVerified === true && output.amountAtomic !== null && output.amountAtomic !== undefined,
    )
      ? outputs.reduce((sum, output) => sum + BigInt(output.amountAtomic), 0n)
      : null;
    unique.push({
      ...transfer,
      outputs,
      amountAtomic: amount === null ? null : amount.toString(),
      amountVerified: amount !== null,
    });
  }
  return { transfers: unique, duplicateOutputKeys };
}

function finalizeRecoveryResult(result, tracked, minConfirmations) {
  const { transfers, duplicateOutputKeys } = dedupeRecoveryOutputs(result.transfers || []);
  const shaped = transfers.map((transfer) => ({
    ...transfer,
    confirmed: transfer.pool !== true && Number(transfer.confirmations) >= minConfirmations,
    agreed: transfer.agreed === true,
    operators: Array.isArray(transfer.operators)
      ? transfer.operators
      : isStr(transfer.operator)
        ? [transfer.operator]
        : [],
    agreedBy: Array.isArray(transfer.agreedBy)
      ? transfer.agreedBy
      : isStr(transfer.operator)
        ? [
            {
              url: String(transfer.url || ""),
              operator: transfer.operator,
              confirmations: Number(transfer.confirmations) || 0,
            },
          ]
        : [],
    disagreements: Array.isArray(transfer.disagreements) ? transfer.disagreements : [],
  }));
  if (!duplicateOutputKeys.length) return { ...result, transfers: shaped };
  const totals = result.complete ? recoveryTotals(shaped, tracked, result.spends || []) : UNKNOWN_TOTALS;
  return {
    ...result,
    transfers: shaped,
    ...totals,
    duplicateOutputKeys,
    ...(result.complete
      ? { availableAtomic: availableAtomicOf(shaped, tracked, result.spends || [], minConfirmations) }
      : {}),
  };
}

// THE WINDOW'S MONEY, IN ONE PLACE. A window whose received amount is known is "empty", "unspent", "withdrawn" or
// "partly-withdrawn"; an output whose amount is unverified makes every total unknown, never a partial sum.
function recoveryTotals(transfers, tracked, spends) {
  if (!tracked.provided)
    return { receivedAtomic: null, spentAtomic: null, unspentAtomic: null, withdrawalState: "unknown" };
  const spent = new Set(spends.map((spend) => spend.keyImage));
  let received = 0n;
  let spentTotal = 0n;
  let complete = true;
  for (const transfer of transfers) {
    for (const output of transfer.outputs || []) {
      if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) {
        complete = false;
        continue;
      }
      const keyImage = tracked.byOutput.get(String(output.key || "").toLowerCase());
      if (!keyImage) {
        complete = false;
        continue;
      }
      received += BigInt(output.amountAtomic);
      if (spent.has(keyImage)) spentTotal += BigInt(output.amountAtomic);
    }
  }
  if (!complete) return { receivedAtomic: null, spentAtomic: null, unspentAtomic: null, withdrawalState: "unknown" };
  const unspent = received - spentTotal;
  const poolSpent = spends.some((spend) => spend.pool === true);
  const poolArrival = transfers.some((transfer) => transfer.pool === true);
  // A POOL ARRIVAL IS NOT SPENDABLE YET. It is pending even when no spend exists: reporting `unspent` beside a
  // zero `availableAtomic` makes the UI offer money the wallet cannot move.
  const withdrawalState =
    received === 0n
      ? "empty"
      : spentTotal === 0n
        ? poolArrival
          ? "pending"
          : "unspent"
        : poolSpent
          ? "pending"
          : spentTotal === received
            ? "withdrawn"
            : "partly-withdrawn";
  return {
    receivedAtomic: received.toString(),
    spentAtomic: spentTotal.toString(),
    unspentAtomic: unspent.toString(),
    withdrawalState,
  };
}

// A TRANSFER'S CONFIRMATIONS AND LOCK ARE FACTS ABOUT THE TIP, NOT ABOUT THE READ THAT FOUND IT. A checkpoint
// stores the observation, but resuming at a later tip must not keep the old counts or the old lock state.
function refreshUnlockState(transfer, { tipHeight, nowSec }) {
  if (!transfer.unlock || typeof transfer.unlock !== "object") return;
  const untilHeight = Number(transfer.unlock.untilHeight);
  const untilTime = Number(transfer.unlock.untilTime);
  const now = nowSecondsOf(nowSec);
  transfer.locked =
    Number.isFinite(untilTime) && untilTime > 0
      ? now < untilTime
      : Number.isFinite(untilHeight) && untilHeight > 0
        ? Number(tipHeight) < untilHeight
        : false;
  // THE NESTED LOCK IS PART OF THE SAME FACT. A consumer that reads `unlock.locked` must not see the stored
  // state after the height or time has passed; the cold and resumed answers have to agree field by field.
  transfer.unlock = {
    ...transfer.unlock,
    locked: transfer.locked,
    code: transfer.locked ? (untilTime > 0 ? "locked_time" : "locked_height") : "unlocked",
  };
}

function refreshTransferState(transfers, { tipHeight, nowSec }) {
  for (const transfer of transfers) {
    if (transfer.pool || !Number.isSafeInteger(Number(transfer.height))) continue;
    transfer.confirmations = Math.max(0, Number(tipHeight) - Number(transfer.height) + 1);
    refreshUnlockState(transfer, { tipHeight, nowSec });
  }
  return transfers;
}

// KEY IMAGES OF THE FUNDING OUTPUTS, SUPPLIED BY THE CALLER. A recovery read carries the view key and the public
// spend key, not the private spend key: it must not derive key images itself. `sweep.keyImages` returns these from
// an arrival; mapping them back to output keys is what makes a spend local instead of a `is_key_image_spent` call.
function normalizeKeyImages(value) {
  const empty = { provided: false, byImage: new Map(), byOutput: new Map() };
  if (value === undefined || value === null) return empty;
  if (!Array.isArray(value)) throw new SdkError("bad-input", { field: "keyImages" });
  const byImage = new Map();
  const byOutput = new Map();
  value.forEach((entry, position) => {
    const raw = typeof entry === "string" ? entry : entry && entry.keyImage;
    const keyImage = typeof raw === "string" ? raw.replace(/^0x/, "").toLowerCase() : "";
    if (!hash64(keyImage)) throw new SdkError("bad-input", { field: "keyImages", why: "key-image", position });
    if (byImage.has(keyImage)) throw new SdkError("bad-input", { field: "keyImages", why: "duplicate", position });
    const outputKey =
      entry && typeof entry === "object" && typeof entry.outputKey === "string"
        ? entry.outputKey.replace(/^0x/, "").toLowerCase()
        : null;
    if (outputKey !== null && !hash64(outputKey))
      throw new SdkError("bad-input", { field: "keyImages", why: "output-key", position });
    const record = { keyImage, outputKey };
    byImage.set(keyImage, record);
    if (outputKey) byOutput.set(outputKey, keyImage);
  });
  return { provided: true, byImage, byOutput };
}

function spendsOfTx(tx, tracked, node, { height, blockHash, pool = false }) {
  if (!tracked.provided) return [];
  const records = [];
  const vin = Array.isArray(tx.vin) ? tx.vin : [];
  for (const entry of vin) {
    const raw = entry && entry.key && entry.key.k_image;
    const keyImage = typeof raw === "string" ? raw.replace(/^0x/, "").toLowerCase() : "";
    if (!hash64(keyImage) || !tracked.byImage.has(keyImage)) continue;
    records.push({
      keyImage,
      outputKey: tracked.byImage.get(keyImage).outputKey,
      txid: String(tx.tx_hash || "")
        .replace(/^0x/, "")
        .toLowerCase(),
      height,
      blockHash,
      pool,
    });
  }
  return records;
}

function addSpends(target, records) {
  for (const spend of records) {
    const previous = target.get(spend.keyImage);
    if (!previous || (previous.pool && !spend.pool)) target.set(spend.keyImage, spend);
  }
}

// THE SEARCH A BLOCK GETS FOR ONE WATCHED IDENTITY. It is the same work the walk used to repeat on every check: for
// each transaction, the tracked spends, the address match and its point refusals. Its result is plain data, kept on
// the page block entry and replayed for the same address until the block leaves the chain. confirmationsRaw keeps
// the wrapper's own count for the single-block reader; the batch reader has null and derives it from the tip.
async function scanBlockTxs({ txs, watched, tracked, node, height, tipHeight, nowSec, boundWatched = undefined }) {
  const entries = [];
  for (const tx of txs) {
    await maybeYield();
    const entry = {
      txid: normalizedHash(tx.tx_hash),
      confirmationsRaw: tx.confirmations === undefined ? null : tx.confirmations,
      transfers: [],
      spends: [],
      refusals: [],
    };
    for (const spend of spendsOfTx(tx, tracked, node, { height, blockHash: null })) {
      entry.spends.push({ keyImage: spend.keyImage, outputKey: spend.outputKey });
    }
    const hit = engine.xmrScan.matchTransaction(tx, [watched], {
      height,
      tipHeight,
      nowSec,
      ...(boundWatched ? { boundWatched } : {}),
    });
    if (!hit.length) {
      for (const refusal of pointRefusalsOf(hit)) entry.refusals.push({ ...refusal });
    } else {
      entry.transfers.push(observationBase(tx, hit));
    }
    entries.push(entry);
  }
  return { txs: entries };
}

async function rememberBlockScanFor(
  node,
  scanKey,
  height,
  block,
  txs,
  watched,
  tracked,
  tipHeight,
  nowSec,
  boundWatched,
) {
  const scan = await scanBlockTxs({ txs, watched, tracked, node, height, tipHeight, nowSec, boundWatched });
  rememberBlockScan(node, scanKey, height, block, scan);
  return scan;
}

// THE LIVE ANSWER WINS OVER A BLOCK OR A KEPT RECORD. A status of 0 beside a block-derived spend (in this walk or
// in a legacy checkpoint) is not "unspent": the block may have been replaced between the two reads. Drop the stale
// spend and make the whole withdrawal unknown. A trust-spend from a previous spent-status answer is different: the
// live answer replaces it, as a read with nothing kept would. A live 2 is a pool spend even when the block walk found
// a confirmed one; a live 1 keeps the block's provenance when it has one.
function applySpentStatus(spendMap, statuses, node, tracked = null) {
  const conflicts = [];
  for (const answer of statuses) {
    const previous = spendMap.get(answer.keyImage);
    const outputKey =
      previous && previous.outputKey
        ? previous.outputKey
        : tracked && tracked.byImage.get(answer.keyImage)
          ? tracked.byImage.get(answer.keyImage).outputKey
          : null;
    if (answer.status === 0) {
      if (previous) {
        spendMap.delete(answer.keyImage);
        // A KEPT TRUSTED SPEND IS REPLACED BY THE LIVE ANSWER: a read with nothing kept would answer the same.
        // A block-derived spend in this walk (or a legacy checkpoint) is different: its block may have moved, so
        // the withdrawal is unknown rather than silently unspent.
        if (previous.source !== "spent-status" && previous.pool !== true) conflicts.push(answer.keyImage);
      }
      continue;
    }
    if (answer.status === 1) {
      if (!previous || previous.pool) {
        spendMap.set(answer.keyImage, {
          ...(previous || {}),
          keyImage: answer.keyImage,
          outputKey,
          txid: previous ? previous.txid : null,
          height: previous ? previous.height : null,
          blockHash: previous ? previous.blockHash : null,
          pool: false,
          source: "spent-status",
        });
      }
      continue;
    }
    // STATUS 2 IS A POOL SPEND EVEN IF THE BLOCK WALK SAW THE SAME KEY IMAGE MINED. The live answer describes the
    // chain now; a pending withdrawal must not be reported as completed.
    spendMap.set(answer.keyImage, {
      keyImage: answer.keyImage,
      outputKey,
      txid: null,
      height: null,
      blockHash: null,
      pool: true,
      source: "spent-status",
    });
  }
  return conflicts;
}

function availableAtomicOf(transfers, tracked, spends, minConfirmations = 1) {
  if (!tracked.provided) return null;
  const spent = new Set(spends.map((spend) => spend.keyImage));
  let total = 0n;
  let complete = true;
  for (const transfer of transfers) {
    if (transfer.pool || transfer.locked || Number(transfer.confirmations) < minConfirmations) continue;
    for (const output of transfer.outputs || []) {
      if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) {
        // AN UNVERIFIED OUTPUT IS NOT ZERO. A total that leaves it out would understate the money just as a total
        // that includes it would overstate it; the remainder is unknown instead.
        complete = false;
        continue;
      }
      const keyImage = tracked.byOutput.get(String(output.key || "").toLowerCase());
      if (!keyImage) {
        complete = false;
        continue;
      }
      if (!spent.has(keyImage)) total += BigInt(output.amountAtomic);
    }
  }
  return complete ? total.toString() : null;
}

async function scanRecoveryPoolState(
  node,
  { watched, tracked, tip, nowSec, fetchImpl, timeoutMs, txid = null, poolBudget = null },
) {
  const incomplete = { transfers: [], spends: [], target: null, refusals: [], poolIncomplete: "budget" };
  if (poolBudget) {
    // A remembered over-budget pool is returned without touching its expiry: repeats do not extend the minute.
    if (poolRemembersOverBudget(node)) return incomplete;
    if (poolBudgetExhausted(poolBudget)) {
      rememberPoolOverBudget(node);
      return incomplete;
    }
  }
  const budgetOptions = poolBudget
    ? {
        byteBudget: poolBudget,
        onBytes: (n) => {
          if (Number.isFinite(n) && n > 0) poolBudget.used += n;
        },
      }
    : {};
  const refusals = [];
  let body;
  try {
    body = await call(node, "/get_transaction_pool_hashes", {}, fetchImpl, timeoutMs, budgetOptions);
  } catch (error) {
    if (poolBudget && isPoolBudgetError(error)) {
      rememberPoolOverBudget(node);
      return incomplete;
    }
    throw error;
  }
  // A BUSY NODE HAS NOT FINISHED ITS OWN VIEW. Its empty list is not evidence that the pool is empty; the same
  // holds for an answer the node marks untrusted. Both make the pool read incomplete, never absent.
  if (body && body.untrusted === true) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });
  const hashes = Array.isArray(body.tx_hashes)
    ? body.tx_hashes
        .map((hash) => String(hash).replace(/^0x/, "").toLowerCase())
        .filter((hash) => /^[0-9a-f]{64}$/.test(hash))
    : [];
  if (!hashes.length) {
    prunePoolScans(node, scanIdentityKey({ watched, tracked }), new Set());
    return { transfers: [], spends: [], target: null };
  }
  let txs;
  try {
    txs = await getBlockTxs(node, hashes, fetchImpl, timeoutMs, budgetOptions);
  } catch (error) {
    if (poolBudget && isPoolBudgetError(error)) {
      rememberPoolOverBudget(node);
      return incomplete;
    }
    throw error;
  }
  const scanKey = scanIdentityKey({ watched, tracked });
  prunePoolScans(node, scanKey, new Set(hashes));
  const transfers = [];
  const spends = [];
  let target = null;
  const poolTip = Math.max(0, tip);
  for (const tx of txs) {
    await maybeYield();
    const txHash = normalizedHash(tx.tx_hash);
    if (txid !== null && target === null && txHash === txid) {
      target = { txid, height: null, blockHash: null, pool: true };
    }
    const cache = pageBlockCache(node);
    const cachedByTxid = cache.poolScans.get(scanKey);
    const bodyKey = poolTxBodyKey(tx);
    const remembered = cachedByTxid ? cachedByTxid.get(txHash) : null;
    let entry = remembered && remembered.bodyKey === bodyKey ? remembered.result : null;
    if (!entry) {
      const scan = await scanBlockTxs({
        txs: [tx],
        watched,
        tracked,
        node,
        height: null,
        tipHeight: poolTip,
        nowSec,
      });
      entry = scan.txs[0];
      rememberPoolScan(node, scanKey, txHash, bodyKey, entry);
    }
    for (const spend of entry.spends) {
      spends.push({
        keyImage: spend.keyImage,
        outputKey: spend.outputKey,
        txid: txHash,
        height: null,
        blockHash: null,
        pool: true,
      });
    }
    for (const refusal of entry.refusals) {
      refusals.push({ ...pointFailure(node, refusal, null), txid: txHash });
    }
    for (const base of entry.transfers) {
      const observation = hydrateObservation(base, node, {
        height: null,
        blockHash: null,
        confirmations: 0,
        pool: true,
      });
      refreshUnlockState(observation, { tipHeight: poolTip, nowSec });
      transfers.push(observation);
    }
  }
  return { transfers, spends, target, refusals };
}

// ---------------------------------------------------------------------------
// THE PRIMARY RECOVERY READ.
//
// One chosen node walks the whole range. The checkpoint is caller-owned storage; the SDK never persists it and never
// silently trusts it. A checkpoint is a claim about a block hash, not a claim about money: an anchor that moved, a
// digest that does not describe its own contents, or a chain that does not connect is a replay from the start.
//
// The walk is deliberately independent of `verifyRecovery`'s two-node decision. This function returns one node's
// complete history and its progress; independent confirmation stays a separate, later step.
const CHECKPOINT_VERSION = 1;
const HASH64 = /^[0-9a-f]{64}$/;
const hash64 = (value) => typeof value === "string" && HASH64.test(value.replace(/^0x/, "").toLowerCase());
const normalizedHash = (value) =>
  String(value || "")
    .replace(/^0x/, "")
    .toLowerCase();

function checkpointDigest(record) {
  const text = JSON.stringify({
    version: record.version,
    network: record.network,
    address: record.address,
    fromHeight: record.fromHeight,
    toHeight: record.toHeight ?? null,
    keyImages: record.keyImages ?? [],
    through: record.through,
    transfers: record.transfers,
    outputs: record.outputs,
    spends: record.spends,
  });
  return engine.xmrScan.bytesToHex(engine.xmrScan.keccak(new TextEncoder().encode(text)));
}

function checkpointRecord({
  network,
  address,
  fromHeight,
  toHeight = null,
  keyImages = [],
  through,
  transfers,
  spends = [],
  kind = null,
}) {
  const record = {
    version: CHECKPOINT_VERSION,
    network,
    address,
    fromHeight,
    toHeight,
    keyImages,
    through,
    transfers,
    outputs: transfers.flatMap((transfer) =>
      transfer.outputs.map((output) => ({
        txid: transfer.txid,
        height: transfer.height,
        blockHash: transfer.blockHash,
        ...output,
      })),
    ),
    spends,
  };
  if (kind) record.kind = kind;
  if (kind === "witness") record.grid = GRID_BLOCKS;
  record.digest = checkpointDigest(record);
  return record;
}

// A SPENT-STATUS READ DOES NOT NEED A SECOND BLOCK WALK. The key images are derived from the outputs pass, and the
// trusted node answers the spent question once; a view-only checkpoint is therefore a valid prefix for that read.
// A read whose spends come from blocks (spentStatus false) still requires the matching key-image set and replays.
function validCheckpoint(record, identity, { allowViewOnlyCheckpoint = false, allowTrustedSpends = true } = {}) {
  if (!record || typeof record !== "object" || record.version !== CHECKPOINT_VERSION) return null;
  if (record.kind && record.kind !== "primary") return null;
  if (
    record.network !== identity.network ||
    record.address !== identity.address ||
    record.fromHeight !== identity.fromHeight
  )
    return null;
  if ((record.toHeight ?? null) !== (identity.toHeight ?? null)) return null;
  const recordImages = record.keyImages ?? [];
  const sameImages = JSON.stringify(recordImages) === JSON.stringify(identity.keyImages ?? []);
  if (!sameImages && !(allowViewOnlyCheckpoint && recordImages.length === 0)) return null;
  // A BLOCK-DERIVED READ MUST NOT INHERIT A TRUSTED SPENT ANSWER. A checkpoint written by the spent-status pass can
  // contain spends with no block provenance; accepting it when the caller explicitly asked to derive spends from
  // blocks would silently skip the walk and return the answer the caller opted out of.
  if (!allowTrustedSpends && (record.spends ?? []).some((spend) => spend.source === "spent-status")) return null;
  if (!Array.isArray(record.transfers) || !Array.isArray(record.outputs) || !Array.isArray(record.spends)) return null;
  if (!record.through || !Number.isSafeInteger(record.through.height) || !hash64(record.through.hash)) return null;
  if (record.through.height < identity.fromHeight) return null;
  if (record.digest !== checkpointDigest(record)) return null;
  return record;
}

function validWitnessCheckpoint(record, identity) {
  if (!record || typeof record !== "object" || record.version !== CHECKPOINT_VERSION) return null;
  if (record.kind !== "witness" || record.grid !== GRID_BLOCKS) return null;
  if (
    record.network !== identity.network ||
    record.address !== identity.address ||
    record.fromHeight !== identity.fromHeight
  )
    return null;
  if ((record.toHeight ?? null) !== (identity.toHeight ?? null)) return null;
  if (JSON.stringify(record.keyImages ?? []) !== JSON.stringify(identity.keyImages ?? [])) return null;
  if (!Array.isArray(record.transfers) || !Array.isArray(record.outputs) || !Array.isArray(record.spends)) return null;
  if (!record.through || !Number.isSafeInteger(record.through.height) || !hash64(record.through.hash)) return null;
  if (record.through.height < identity.fromHeight) return null;
  if (record.digest !== checkpointDigest(record)) return null;
  return record;
}

// THE BLOCK HASH OF A PRESENT HASH IS A SMALL EXTRA READ, NOT A WALK. A trusted node that already answered for the
// transaction usually has the header; a header read that fails leaves the hash null but does not turn a present
// transaction into an absence.
async function getBlockHashAt(node, height, fetchImpl, timeoutMs, options = {}) {
  const body = await call(
    node,
    "/json_rpc",
    {
      jsonrpc: "2.0",
      id: "header",
      method: "get_block_header_by_height",
      params: { height },
    },
    fetchImpl,
    timeoutMs,
    options,
  );
  const result = body && body.result;
  const header = result && result.block_header;
  const rawHeight = Number(header && header.height);
  if (header && (!Number.isSafeInteger(rawHeight) || rawHeight !== Number(height) || header.orphan_status === true)) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height });
  }
  const hash = header && header.hash;
  return hash64(hash) ? normalizedHash(hash) : null;
}

// ONE HASH QUESTION, WITH THE TWO VALID ABSENCE SHAPES. A real restricted monerod omits `txs` and `txs_as_json`
// when it does not know the hash and names it in `missed_tx`; an empty pair with the same name is the same fact.
// A present hash and a missed hash in one answer, a missing or foreign `missed_tx`, an untrusted answer and a
// partial wrapper are all ambiguous and never an absence.
async function readWithdrawalHash({ node, targetTxid, fetchImpl, timeoutMs, signal }) {
  const body = await call(
    node,
    "/get_transactions",
    { txs_hashes: [targetTxid], decode_as_json: true },
    fetchImpl,
    timeoutMs,
    { signal },
  );
  if (body.untrusted === true) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });
  const wrappers = Array.isArray(body.txs) ? body.txs : null;
  const bodies = Array.isArray(body.txs_as_json) ? body.txs_as_json : null;
  const missed =
    body.missed_tx === undefined || body.missed_tx === null
      ? []
      : Array.isArray(body.missed_tx)
        ? body.missed_tx.map(normalizedHash)
        : null;
  if (missed === null) throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
  if (wrappers !== null || bodies !== null) {
    if (wrappers === null || bodies === null) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
    }
    if (wrappers.length > 1 || bodies.length > 1 || wrappers.length !== bodies.length) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
    }
    if (wrappers.length === 1) {
      // THE NODE NAMED BOTH A FOUND HASH AND A MISS. That is not a present or an absent answer; the caller must
      // keep the bytes and retry the read.
      if (missed.length) throw new SdkError("xmr-no-nodes", { node: node.url, why: "ambiguous-answer" });
      const wrapper = wrappers[0] || {};
      if (normalizedHash(wrapper.tx_hash) !== targetTxid) {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "target-mismatch" });
      }
      // THE BODY MUST BE THE TRANSACTION NAMED BY THE REQUESTED HASH, NOT THE ONE BESIDE IT. With the blob present
      // its hash and decoded fields are the tie; a different transaction's body makes the read unknown.
      let txBody;
      try {
        const rawBody = bodies[0];
        txBody = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
      } catch {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "bad-json" });
      }
      const txShape = transactionShapeError(node, txBody);
      if (txShape) throw txShape;
      const blobHex = wrapper.as_hex ?? (Array.isArray(body.txs_as_hex) ? body.txs_as_hex[0] : null);
      if (engine.xmrScan.transactionMatchesBlob(targetTxid, blobHex, txBody) === false) {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "body-mismatch" });
      }
      if (wrapper.as_json !== undefined && wrapper.as_json !== null) {
        let wrapperBody;
        try {
          wrapperBody = typeof wrapper.as_json === "string" ? JSON.parse(wrapper.as_json) : wrapper.as_json;
        } catch {
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "bad-json" });
        }
        const wrapperShape = transactionShapeError(node, wrapperBody);
        if (wrapperShape) throw wrapperShape;
        if (engine.xmrScan.transactionMatchesBlob(targetTxid, blobHex, wrapperBody) === false) {
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "body-mismatch" });
        }
      }
      const rawHeight = wrapper.block_height;
      const height = rawHeight === null || rawHeight === undefined || rawHeight === "" ? null : Number(rawHeight);
      // A POOL TRANSACTION HAS NO BLOCK. `in_pool` is the explicit marker; an absent or zero height is the same
      // fact on daemons that omit it.
      const pool = wrapper.in_pool === true || height === null || height === 0;
      if (!pool && (!Number.isSafeInteger(height) || height < 0)) {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
      }
      const target = { txid: targetTxid, height: pool ? null : height, blockHash: null, pool };
      if (!pool) {
        try {
          target.blockHash = await getBlockHashAt(node, height, fetchImpl, timeoutMs, { signal });
        } catch (error) {
          // AN UNTRUSTED OR NON-OK HEADER IS NOT A MISSING BONUS FIELD. Other header failures may leave the hash
          // unknown for a transaction that is present; an answer the node marks untrusted or refuses with its
          // status makes the whole read unknown.
          const why = error && error.params && error.params.why;
          if (why === "untrusted" || why === "rpc-status" || why === "busy" || why === "block-ambiguous") throw error;
          target.blockHash = null;
        }
      }
      return { target, absent: false };
    }
  }
  // AN ABSENCE MUST BE NAMED BY THE NODE ITSELF. Empty lists alone do not say whether the transaction is missing
  // or whether the node did not answer the question.
  if (missed.length !== 1 || missed[0] !== targetTxid) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "absence-unproven" });
  }
  return { target: null, absent: true };
}

// THE LATER CHECK OF A SIGNED WITHDRAWAL, WITHOUT A BLOCK WALK. The token is gone and the caller still has the
// transaction id and the key images that were verified before signing. A trusted node can answer both facts
// directly: `/get_transactions` says whether this exact hash is in a block or in the pool, and
// `/is_key_image_spent` says whether each input moved. This is deliberately narrower than `readRecovery`: no block
// range is read, so a start height and a chain walk are not part of the answer. Every partial, malformed or
// substituted answer is incomplete, never an absence.
export async function readWithdrawalState(request = {}) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  const node = normalizeNodes([request.node])[0];
  const targetTxid = normalizedHash(request.txid);
  if (!hash64(targetTxid)) throw new SdkError("bad-input", { field: "txid" });
  const tracked = normalizeKeyImages(request.keyImages);
  if (!tracked.provided || tracked.byImage.size === 0) {
    throw new SdkError("bad-input", { field: "keyImages", why: "empty" });
  }
  const fetchImpl = typeof request.fetch === "function" ? request.fetch : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetch" });
  const timeoutMs =
    Number.isFinite(Number(request.timeoutMs)) && Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 20000;
  const signal = request.signal && typeof request.signal.addEventListener === "function" ? request.signal : null;
  const images = [...tracked.byImage.values()].map((record) => record.keyImage);

  // The hash first. One request names exactly one transaction; a node that answers with another hash, more than one
  // transaction or a partial wrapper has not answered this question.
  let first;
  try {
    first = await readWithdrawalHash({ node, targetTxid, fetchImpl, timeoutMs, signal });
  } catch (error) {
    return { target: null, spends: [], complete: false, failed: [failureOf(error, node)] };
  }
  // A PRESENT HASH IS THE WHOLE ANSWER. It never permits a resend, so the inputs do not need to be sent to the
  // node for this verdict.
  if (first.target) return { target: first.target, spends: [], complete: true, failed: [] };

  // The hash is absent. The only way absence may permit a resend is a complete key-image answer: every requested
  // image must come back with a known status. A short, long or non-integer list is unreadable, not "unspent".
  try {
    const body = await call(node, "/is_key_image_spent", { key_images: images }, fetchImpl, timeoutMs, {
      signal,
      contentType: "application/json",
    });
    if (body.untrusted === true) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });
    const statuses = body && Array.isArray(body.spent_status) ? body.spent_status : null;
    if (
      !statuses ||
      statuses.length !== images.length ||
      !statuses.every((value) => Number.isInteger(value) && value >= 0 && value <= 2)
    ) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "spent-status" });
    }
    const spends = [];
    statuses.forEach((status, index) => {
      if (status === 1 || status === 2) spends.push({ keyImage: images[index], pool: status === 2 });
    });
    // THE HASH IS ASKED AGAIN AFTER THE INPUTS. The person's own transaction can land between the two answers;
    // then the second answer is present, and it must not become inputs-spent (or a reason to resend).
    let after;
    try {
      after = await readWithdrawalHash({ node, targetTxid, fetchImpl, timeoutMs, signal });
    } catch (error) {
      return { target: null, spends: [], complete: false, failed: [failureOf(error, node)] };
    }
    if (after.target) return { target: after.target, spends: [], complete: true, failed: [] };
    return { target: null, spends, complete: true, failed: [] };
  } catch (error) {
    return { target: null, spends: [], complete: false, failed: [failureOf(error, node)] };
  }
}

/**
 * THE RECORD THE CHECK MAY USE: THE ARRIVAL ANSWER THAT FOUND XMR ARRIVED. A checkpoint, a partial read, an
 * unknown or one-node verdict is not proof. The arrived answer carries every output it accepted, including an
 * output after the one that reached the signed amount. A later `over` answer is cut at the signed amount, so a
 * payment mined after the arrival answer is not counted.
 */
function withdrawalRecordOfArrival(arrivalOuter, request) {
  // A LATER `exact` OR `sale-105` READ REPORTS `over`, NOT `arrived`. That answer is not the answer that found the
  // arrival, so its extra transfers stop at the signed amount. An `arrived` answer is treated as the first arrived
  // answer: keep every agreed output it carries, including the accepted overage. A later `arrived` answer is outside
  // this check and the caller must not pass it.
  const keptBySdk = Boolean(arrivalOuter && arrivalOuter.keep === true);
  const legacyArrived = arrivalOuter && (arrivalOuter.state === "arrived" || arrivalOuter.state === "over");
  if (!arrivalOuter || (!keptBySdk && !legacyArrived)) return null;
  if (!Array.isArray(arrivalOuter.transfers) || arrivalOuter.transfers.length === 0) return null;
  if (
    keptBySdk &&
    !arrivalOuter.transfers.every(
      (transfer) =>
        transfer &&
        transfer.agreed === true &&
        transfer.locked !== true &&
        !(transfer.unlock && transfer.unlock.locked === true) &&
        Array.isArray(transfer.outputs) &&
        transfer.outputs.length > 0 &&
        transfer.outputs.every(
          (output) =>
            output &&
            output.amountVerified === true &&
            output.amountAtomic !== null &&
            output.amountAtomic !== undefined,
        ),
    )
  )
    return null;
  const laterAnswer = arrivalOuter.state === "over";
  const signed = (() => {
    try {
      if (arrivalOuter.signedAtomic === null || arrivalOuter.signedAtomic === undefined) return null;
      return BigInt(arrivalOuter.signedAtomic);
    } catch {
      return null;
    }
  })();
  if (signed !== null && signed < 0n) return null;
  if (keptBySdk && (signed === null || signed <= 0n)) return null;
  const transfers = [];
  const selectedOutputs = new Set();
  let total = 0n;
  for (const transfer of arrivalOuter.transfers) {
    if (!transfer || transfer.agreed !== true) continue;
    const outputs = [];
    for (const output of transfer.outputs || []) {
      if (
        !output ||
        output.amountVerified !== true ||
        output.amountAtomic === null ||
        output.amountAtomic === undefined
      )
        continue;
      const id = output.key
        ? String(output.key).replace(/^0x/i, "").toLowerCase()
        : String(transfer.txid) + ":" + String(output.index);
      if (selectedOutputs.has(id)) continue;
      if (laterAnswer && signed !== null && signed > 0n && total >= signed) break;
      let amount;
      try {
        amount = BigInt(output.amountAtomic);
      } catch {
        continue;
      }
      if (amount < 0n) continue;
      selectedOutputs.add(id);
      outputs.push(output);
      total += amount;
    }
    if (outputs.length) transfers.push({ ...transfer, outputs });
    if (laterAnswer && signed !== null && signed > 0n && total >= signed) break;
  }
  // A PARTIAL AGREED SUM IS NOT THE ARRIVAL ANSWER. If the agreed outputs do not reach the signed amount, the
  // client's record is not the answer that opened the swap; let the ordinary full read decide.
  if (!transfers.length) return null;
  if (signed !== null && signed > 0n && total < signed) return null;
  const address = arrivalOuter.address ?? request.address;
  const network = arrivalOuter.network ?? request.network;
  const fromHeight = arrivalOuter.fromHeight ?? request.fromHeight;
  const toHeight = arrivalOuter.toHeight !== undefined ? arrivalOuter.toHeight : (request.toHeight ?? null);
  return { transfers, address, network, fromHeight, toHeight };
}

/**
 * THE CHECK BEFORE A WITHDRAWAL, FROM THE KEPT ARRIVAL VERDICT. A returning client has the latest answer marked
 * `keep: true` (a sighting whose operators agreed on the whole verified, unlocked payment) or the first arrived
 * answer; it does not need to walk the swap window again to ask whether those outputs were spent. This read asks
 * the selected trusted node for the exact arrival transactions and their key images, and no block range. A verdict
 * that is not kept or arrived (a checkpoint, a partial, one-node or unrelated read, another address/network or an
 * unreadable one) falls back to the ordinary full read when the caller supplied its range. A later arrived answer
 * is outside this check because the record has no first-arrival marker. The verdict is bound by its address,
 * network and closed range; a differing value is not used. The selected node must be synchronized, and
 * `spentStatus: false` leaves the check unknown because no live spend was read; the block fallback cannot see a
 * spend above its closed range. A kept transaction that the node names in `missed_tx` falls back to the block read
 * as nothing kept; that fallback needs `viewSecret` and `fromHeight` (and `spendPub` when supplied); an unanswered
 * node stays unknown.
 *
 * The live spent answer is authoritative per key image: 1 is a confirmed spend, 2 is pending and 0 beside a
 * spend the record already carried is unknown, never unspent.
 */
export async function readWithdrawalCheck(request = {}) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  const node = normalizeNodes([request.node])[0];
  if (!request.node) throw new SdkError("bad-input", { field: "node" });
  const fetchImpl = typeof request.fetch === "function" ? request.fetch : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetch" });
  const timeoutMs =
    Number.isFinite(Number(request.timeoutMs)) && Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 20000;
  const signal = request.signal && typeof request.signal.addEventListener === "function" ? request.signal : null;
  const tracked = normalizeKeyImages(request.keyImages);
  if (!tracked.provided || tracked.byImage.size === 0) {
    throw new SdkError("bad-input", { field: "keyImages", why: "empty" });
  }
  const spentStatus = request.spentStatus !== false;
  const minConfirmations = Number.isFinite(Number(request.minConfirmations))
    ? Math.max(1, Math.trunc(Number(request.minConfirmations)))
    : 1;
  const arrivalOuter = request.arrival && typeof request.arrival === "object" ? request.arrival : null;
  let usable = withdrawalRecordOfArrival(arrivalOuter, request);
  if (usable) {
    if (request.address !== undefined && String(request.address) !== String(usable.address)) usable = null;
    if (usable && request.network !== undefined && String(request.network) !== String(usable.network)) usable = null;
    if (
      usable &&
      request.fromHeight !== undefined &&
      usable.fromHeight !== null &&
      Number(request.fromHeight) !== Number(usable.fromHeight)
    )
      usable = null;
    if (usable && request.toHeight !== undefined) {
      const recorded = usable.toHeight;
      const sameRange =
        request.toHeight === null
          ? recorded === null || recorded === undefined
          : recorded !== null && recorded !== undefined && Number(request.toHeight) === Number(recorded);
      if (!sameRange) usable = null;
    }
  }
  const unknownAnswer = (failed, fromArrival) => ({
    transfers: [],
    tip: null,
    fromHeight: usable.fromHeight,
    toHeight: usable.toHeight,
    ...UNKNOWN_TOTALS,
    through: null,
    complete: false,
    checkpoint: null,
    blocked: false,
    availableAtomic: null,
    spends: [],
    failed,
    fromArrival,
  });
  const fallback = () => {
    if (!Number.isSafeInteger(Number(request.fromHeight)) || !request.address) {
      return {
        transfers: [],
        tip: null,
        fromHeight: request.fromHeight ?? null,
        toHeight: request.toHeight ?? null,
        ...UNKNOWN_TOTALS,
        through: null,
        complete: false,
        checkpoint: null,
        blocked: false,
        availableAtomic: null,
        spends: [],
        failed: [{ url: node.url, operator: node.operator, code: "stale", why: "arrival-record" }],
        fromArrival: false,
      };
    }
    return readRecovery({
      node: request.node,
      address: request.address,
      viewSecret: request.viewSecret,
      spendPub: request.spendPub,
      network: request.network,
      fromHeight: request.fromHeight,
      toHeight: request.toHeight,
      minConfirmations: request.minConfirmations,
      keyImages: request.keyImages,
      spentStatus: request.spentStatus,
      checkpoint: request.checkpoint,
      fetch: fetchImpl,
      timeoutMs,
      signal,
      blockRead: request.blockRead,
    });
  };
  // A CHECK WITHOUT THE LIVE SPENT ANSWER CANNOT SAY WHAT IS AVAILABLE. Even the block-derived fallback reads only
  // the closed range; a spend above that range is invisible there. The caller asked for no live status, so the
  // answer stays unknown instead of turning the missing spend into "unspent".
  const disabledAnswer = () => ({
    transfers: [],
    tip: null,
    fromHeight: usable ? usable.fromHeight : (request.fromHeight ?? null),
    toHeight: usable ? usable.toHeight : (request.toHeight ?? null),
    ...UNKNOWN_TOTALS,
    through: null,
    complete: false,
    checkpoint: null,
    blocked: false,
    availableAtomic: null,
    spends: [],
    failed: [{ url: node.url, operator: node.operator, code: "stale", why: "spent-status-disabled" }],
    fromArrival: usable !== null,
  });
  if (!spentStatus) return disabledAnswer();
  if (!usable) return { ...(await fallback()), fromArrival: false };

  const transfers = Array.isArray(usable.transfers) ? usable.transfers : [];
  const txids = [...new Set(transfers.map((transfer) => String(transfer.txid || "").toLowerCase()))];
  if (!txids.length || txids.length > 3 || txids.some((txid) => !hash64(txid)))
    return { ...(await fallback()), fromArrival: false };
  for (const transfer of transfers) {
    for (const output of transfer.outputs || []) {
      if (!tracked.byOutput.has(String(output.key || "").toLowerCase()))
        return { ...(await fallback()), fromArrival: false };
    }
  }
  // THE CHECK ASKS ONLY ABOUT THE OUTPUTS THE ARRIVAL RECORD ACTUALLY FOUND. Extra caller images are not sent: a
  // status for an unrelated output would add a spend the arrival read never verified.
  const scopedImages = new Map();
  for (const transfer of transfers) {
    for (const output of transfer.outputs || []) {
      const outputKey = String(output.key || "").toLowerCase();
      const keyImage = tracked.byOutput.get(outputKey);
      if (!keyImage) return { ...(await fallback()), fromArrival: false };
      scopedImages.set(keyImage, { keyImage, outputKey });
    }
  }
  const scopedTracked = normalizeKeyImages([...scopedImages.values()]);
  if (!scopedTracked.byImage.size) return { ...(await fallback()), fromArrival: false };
  let answers;
  try {
    answers = await readArrivalTransactions(node, txids, fetchImpl, timeoutMs, { signal });
  } catch (error) {
    return unknownAnswer([failureOf(error, node)], true);
  }
  if (!answers.complete) {
    // A NAMED MISS IS NOT "UNKNOWN" — IT IS THE CHAIN SAYING THE KEPT PAYMENT IS GONE. Read the blocks again from
    // the request range, so the answer is exactly the one a client with nothing kept would get. A node that did not
    // answer (or left an unnamed hole) remains unknown.
    if (answers.namedMissing === true) return { ...(await fallback()), fromArrival: false };
    return unknownAnswer(answers.failed, true);
  }
  let status;
  try {
    // THE TIP IS READ BEFORE THE SPENT-STATUS CALL. The status is a point-in-time answer; a block mined while it
    // was asked can change what the outputs mean, so the same tip must still stand after it. The same read also
    // carries the node's sync state: an unsynchronized node has not seen the whole chain and cannot answer "unspent".
    let infoBefore;
    try {
      infoBefore = await getInfo(node, fetchImpl, timeoutMs, { signal });
    } catch (error) {
      return unknownAnswer([failureOf(error, node)], true);
    }
    if (!infoBefore.synced) {
      return {
        ...unknownAnswer([{ url: node.url, operator: node.operator, code: "stale", why: "not-synchronized" }], true),
        tip: infoBefore.height,
        blocked: true,
      };
    }
    const tipBefore = Number(infoBefore.height);
    status = await readSpentStatus(node, scopedTracked, fetchImpl, timeoutMs, { signal });
    let tipAfter;
    try {
      tipAfter = Number((await getInfo(node, fetchImpl, timeoutMs, { signal })).height);
    } catch (error) {
      return unknownAnswer([failureOf(error, node)], true);
    }
    if (!Number.isSafeInteger(tipBefore) || !Number.isSafeInteger(tipAfter) || tipBefore !== tipAfter) {
      return unknownAnswer([{ url: node.url, operator: node.operator, code: "stale", why: "tip-moved" }], true);
    }
  } catch (error) {
    return unknownAnswer([failureOf(error, node)], true);
  }
  if (!status.complete) {
    return unknownAnswer(status.failed, true);
  }
  const spends = status.statuses
    .filter((answer) => answer.status === 1 || answer.status === 2)
    .map((answer) => ({
      keyImage: answer.keyImage,
      outputKey: scopedTracked.byImage.get(answer.keyImage)?.outputKey ?? null,
      txid: null,
      height: null,
      blockHash: null,
      pool: answer.status === 2,
      source: "spent-status",
    }));
  const refreshed = [];
  let complete = true;
  const failures = [];
  for (const transfer of transfers) {
    const answer = answers.byTxid.get(String(transfer.txid || "").toLowerCase());
    if (!answer) {
      complete = false;
      failures.push({ url: node.url, operator: node.operator, code: "stale", why: "transaction-missing" });
      continue;
    }
    const next = {
      ...transfer,
      height: answer.pool ? null : answer.height,
      blockHash: null,
      pool: answer.pool,
      confirmations: answer.pool ? 0 : answer.confirmations,
      confirmed: !answer.pool && answer.confirmations >= minConfirmations,
    };
    if (!answer.pool)
      refreshTransferState([next], {
        tipHeight: Math.max(0, answer.height + answer.confirmations - 1),
        nowSec: request.nowSec ?? Math.floor(Date.now() / 1000),
      });
    else {
      // THE NESTED UNLOCK FLAG IS PART OF THE SAME FACT. A pool transfer is not locked, and a consumer reading
      // `unlock.locked` must not see the arrival record's stale value.
      next.locked = false;
      if (next.unlock && typeof next.unlock === "object") next.unlock = { ...next.unlock, locked: false };
    }
    refreshed.push(next);
  }
  const totals = complete ? recoveryTotals(refreshed, scopedTracked, spends) : { ...UNKNOWN_TOTALS };
  const outgoing = {
    transfers: refreshed,
    tip: null,
    fromHeight: usable.fromHeight,
    toHeight: usable.toHeight,
    ...totals,
    through: null,
    complete,
    checkpoint: null,
    spends,
    blocked: false,
    failed: failures,
    fromArrival: true,
    availableAtomic: complete ? availableAtomicOf(refreshed, scopedTracked, spends, minConfirmations) : null,
    availableSource: { url: node.url, operator: node.operator },
  };
  return outgoing;
}

async function readArrivalTransactions(node, txids, fetchImpl, timeoutMs, options = {}) {
  const body = await call(
    node,
    "/get_transactions",
    { txs_hashes: txids, decode_as_json: true },
    fetchImpl,
    timeoutMs,
    options,
  );
  if (body.untrusted === true) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });
  const rawMissed = body.missed_tx === undefined || body.missed_tx === null ? [] : body.missed_tx;
  if (!Array.isArray(rawMissed)) throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
  const missed = rawMissed.map(normalizedHash);
  if (
    missed.some((txid) => !hash64(txid)) ||
    new Set(missed).size !== missed.length ||
    missed.some((txid) => !txids.includes(txid))
  ) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
  }
  const wrappers = Array.isArray(body.txs) ? body.txs : null;
  // A REAL RESTRICTED NODE OMITS `txs` WHEN EVERY HASH IS MISSING AND NAMES THEM IN `missed_tx`. No `txs`, no
  // named miss is still an unreadable answer, not an absence.
  if (!wrappers && missed.length !== txids.length)
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
  const rawBodies = Array.isArray(body.txs_as_json) ? body.txs_as_json : null;
  if (rawBodies && wrappers && rawBodies.length !== wrappers.length) {
    throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
  }
  const byTxid = new Map();
  for (let index = 0; index < (wrappers || []).length; index += 1) {
    const wrapper = wrappers[index];
    const txid = normalizedHash(wrapper && wrapper.tx_hash);
    if (!hash64(txid) || !txids.includes(txid) || byTxid.has(txid) || missed.includes(txid)) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
    }
    // THE BODY MUST BE THE TRANSACTION NAMED BY THE REQUESTED HASH. A blob beside a different decoded body is
    // another transaction's answer, not this kept transfer; the read is unknown rather than unspent. The body
    // shape is checked even when the node omitted the blob: a transaction without its outputs is still unreadable.
    let txBody = null;
    const rawBody = rawBodies && rawBodies[index];
    if (rawBody !== undefined && rawBody !== null) {
      try {
        txBody = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
      } catch {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "bad-json" });
      }
      const txShape = transactionShapeError(node, txBody);
      if (txShape) throw txShape;
    }
    const blobHex = wrapper.as_hex ?? (Array.isArray(body.txs_as_hex) ? body.txs_as_hex[index] : null);
    if (typeof blobHex === "string" && blobHex.trim() !== "") {
      if (txBody === null || engine.xmrScan.transactionMatchesBlob(txid, blobHex, txBody) === false) {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "body-mismatch" });
      }
    }
    if (wrapper.as_json !== undefined && wrapper.as_json !== null) {
      let wrapperBody;
      try {
        wrapperBody = typeof wrapper.as_json === "string" ? JSON.parse(wrapper.as_json) : wrapper.as_json;
      } catch {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "bad-json" });
      }
      const wrapperShape = transactionShapeError(node, wrapperBody);
      if (wrapperShape) throw wrapperShape;
      if (
        typeof blobHex === "string" &&
        blobHex.trim() !== "" &&
        engine.xmrScan.transactionMatchesBlob(txid, blobHex, wrapperBody) === false
      ) {
        throw new SdkError("xmr-no-nodes", { node: node.url, why: "body-mismatch" });
      }
    }
    const rawHeight = wrapper.block_height;
    const height = rawHeight === null || rawHeight === undefined || rawHeight === "" ? null : Number(rawHeight);
    // ONLY AN EXPLICIT `in_pool: true` IS A POOL ANSWER. A reorged-out transaction can be returned with a zero
    // height and no `in_pool` marker; calling that "in the pool" would turn an unknown spend into unspent.
    if (wrapper.in_pool === true) {
      byTxid.set(txid, { txid, height: null, confirmations: 0, pool: true });
      continue;
    }
    if (!Number.isSafeInteger(height) || height <= 0) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
    }
    const confirmations = Number(wrapper.confirmations);
    if (!Number.isSafeInteger(confirmations) || confirmations < 1) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
    }
    byTxid.set(txid, { txid, height, confirmations, pool: false });
  }
  const missing = txids.filter((txid) => !byTxid.has(txid));
  if (missing.length) {
    // A NAMED MISS IS THE NODE'S OWN ANSWER THAT THE KEPT TRANSACTION IS GONE. The caller falls back to the blocks
    // instead of treating the kept record as absent; an unnamed hole is still an unreadable answer.
    if (missing.every((txid) => missed.includes(txid)) && missed.length === missing.length) {
      return { complete: false, byTxid, failed: [], namedMissing: true };
    }
    return {
      complete: false,
      byTxid,
      failed: [{ url: node.url, operator: node.operator, code: "stale", why: "transaction-missing" }],
    };
  }
  if (missed.length) throw new SdkError("xmr-no-nodes", { node: node.url, why: "partial-answer" });
  return { complete: true, byTxid, failed: [] };
}
/**
 * THE FIRST BLOCK PAST `t1`, FROM THE TRUSTED NODE. Monero blocks carry a timestamp, not the order's clock; the
 * margin covers the blocks whose timestamp is behind the wall clock when they are mined. Pass `toHeight` only when
 * `beyondTip` is false; an open window returns `toHeight: null` with `beyondTip: true`, so the read goes to the head
 * and does not mistake the next block for the window's end. A `t1` beyond the node's tip has no closed end yet.
 */
export async function recoveryEndHeight(request = {}) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  const node = normalizeNodes([request.node])[0];
  const t1 = Number(request.t1);
  if (!Number.isSafeInteger(t1) || t1 <= 0 || t1 > 253402300799) {
    throw new SdkError("bad-input", { field: "t1", why: "seconds" });
  }
  const marginSeconds =
    request.marginSeconds === null || request.marginSeconds === undefined ? 7200 : Number(request.marginSeconds);
  if (!Number.isSafeInteger(marginSeconds) || marginSeconds < 0)
    throw new SdkError("bad-input", { field: "marginSeconds" });
  const fetchImpl = typeof request.fetch === "function" ? request.fetch : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetch" });
  const timeoutMs =
    Number.isFinite(Number(request.timeoutMs)) && Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 20000;
  const info = await getInfo(node, fetchImpl, timeoutMs);
  // `get_info.height` IS THE BLOCK COUNT, ONE PAST THE TOP BLOCK. A real monerod refuses a header request at that
  // height ("greater than current top block"), so the reachable tip is the block below it.
  const tip = Math.max(0, Number(info.height) - 1);
  if (!Number.isSafeInteger(tip) || tip < 0) throw new SdkError("xmr-no-nodes", { node: node.url, why: "height" });
  const target = t1 + marginSeconds;
  const header = async (height) => {
    const body = await call(
      node,
      "/json_rpc",
      {
        jsonrpc: "2.0",
        id: "header",
        method: "get_block_header_by_height",
        params: { height },
      },
      fetchImpl,
      timeoutMs,
    );
    const result = body && body.result;
    const raw = result && result.block_header;
    const stamp = Number(raw && raw.timestamp);
    if (
      !raw ||
      !Number.isSafeInteger(Number(raw.height)) ||
      Number(raw.height) !== height ||
      raw.orphan_status === true ||
      !Number.isSafeInteger(stamp) ||
      stamp <= 0
    ) {
      throw new SdkError("xmr-no-nodes", { node: node.url, why: "header", height });
    }
    return { height, timestamp: stamp, hash: hash64(raw.hash) ? normalizedHash(raw.hash) : null };
  };
  const top = await header(tip);
  const range = async (from, to) => {
    const body = await call(
      node,
      "/json_rpc",
      {
        jsonrpc: "2.0",
        id: "headers",
        method: "get_block_headers_range",
        params: { start_height: from, end_height: to },
      },
      fetchImpl,
      timeoutMs,
    );
    const result = body && body.result;
    const headers = result && Array.isArray(result.headers) ? result.headers : null;
    if (!headers) throw new SdkError("xmr-no-nodes", { node: node.url, why: "header-range" });
    for (let i = 0; i < headers.length; i += 1) {
      const raw = headers[i];
      if (
        !raw ||
        !Number.isSafeInteger(Number(raw.height)) ||
        Number(raw.height) !== from + i ||
        raw.orphan_status === true
      ) {
        const error = new SdkError("xmr-no-nodes", { node: node.url, why: "block-ambiguous", height: from + i });
        error.answerInvalid = true;
        throw error;
      }
    }
    return headers.map((raw) => ({
      height: Number(raw && raw.height),
      timestamp: Number(raw && raw.timestamp),
      hash: raw && typeof raw.hash === "string" && hash64(raw.hash) ? normalizedHash(raw.hash) : null,
    }));
  };
  // THE TOP HEADER IS READ ONCE. The range answer then replaces the old binary search when it covers the target;
  // the exact single-header search remains the fallback when the window is outside the estimate.
  const found = await heightAtOrAfter(target, {
    top: tip,
    topHeader: top,
    header,
    range,
    headerTimestamp: async (height) => (await header(height)).timestamp,
  });
  // AN OPEN WINDOW HAS NO CLOSED END. Returning the tip with `beyondTip` made a client that followed the old
  // documentation pass a height that became a closed window after the next block. `toHeight: null` tells the read
  // to go to the head, and the flag still says why the window is open.
  return {
    toHeight: found.beyondTip ? null : found.height,
    tip,
    t1,
    marginSeconds,
    block: found.block,
    beyondTip: found.beyondTip === true,
  };
}

/**
 * READ ONE NODE FROM `fromHeight` TO ITS HEAD.
 *
 * The checkpoint object is `{ read(), save(record), discard() }` or omitted. `onProgress` receives
 * `{ phase, through, blocksVerified, blocksTotal, bytes, operator }`. `signal` cancels the read; `idleTimeoutMs`
 * bounds a request, not the whole walk, so a long range may take as long as it keeps advancing. A failed body,
 * a short transaction list, a moved anchor or a broken parent link makes the answer incomplete, never empty. When
 * the node's chain only grew, the read continues through the new tip; a replaced block or an unreadable new block
 * still leaves it incomplete. A tip that moves during the spent-status read is followed for at most two retries on
 * an open window; `strictTop` keeps the stricter arrival behavior and does not retry.
 */
export async function readRecovery(request) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  const nodes = request.node !== undefined ? normalizeNodes([request.node]) : normalizeNodes(request.nodes);
  const node = nodes[0];
  if (!isStr(request.address)) throw new SdkError("bad-input", { field: "address" });
  if (request.viewSecret === undefined || request.viewSecret === null)
    throw new SdkError("bad-input", { field: "viewSecret" });
  if (request.spendPub !== undefined && request.spendPub !== null && !isStr(request.spendPub)) {
    throw new SdkError("bad-input", { field: "spendPub" });
  }
  const fromHeight = intOf(request.fromHeight);
  if (fromHeight === null || fromHeight < 0) throw new SdkError("bad-input", { field: "fromHeight" });
  const toHeight = request.toHeight === null || request.toHeight === undefined ? null : intOf(request.toHeight);
  if (request.toHeight !== null && request.toHeight !== undefined && (toHeight === null || toHeight < fromHeight)) {
    throw new SdkError("bad-input", { field: "toHeight" });
  }
  const fetchImpl = typeof request.fetch === "function" ? request.fetch : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetch" });
  const nowSec = nowSecondsOf(request.nowSec);
  const idleRaw =
    request.idleTimeoutMs === null || request.idleTimeoutMs === undefined ? null : Number(request.idleTimeoutMs);
  const totalRaw = request.timeoutMs === null || request.timeoutMs === undefined ? null : Number(request.timeoutMs);
  const timeoutMs =
    idleRaw !== null && Number.isFinite(idleRaw) && idleRaw > 0
      ? idleRaw
      : totalRaw !== null && Number.isFinite(totalRaw) && totalRaw > 0
        ? totalRaw
        : 20000;
  const minConfirmationsRaw =
    request.minConfirmations === null || request.minConfirmations === undefined
      ? null
      : Number(request.minConfirmations);
  const minConfirmations =
    minConfirmationsRaw !== null && Number.isFinite(minConfirmationsRaw)
      ? Math.max(1, Math.trunc(minConfirmationsRaw))
      : 1;
  const signal = request.signal && typeof request.signal.addEventListener === "function" ? request.signal : null;
  const checkpoint = request.checkpoint && typeof request.checkpoint === "object" ? request.checkpoint : null;
  const blockRead = normalizeBlockRead(request);
  const onProgress = typeof request.onProgress === "function" ? request.onProgress : () => {};
  const bound = engine.xmrScan.watchedAddressVerdict({
    address: request.address,
    viewSecret: request.viewSecret,
    spendPub: request.spendPub,
  });
  if (!bound.ok) {
    if (bound.code === "bad-input")
      throw new SdkError("bad-input", { field: bound.field || "address", why: bound.why });
    throw new SdkError(bound.code, { field: bound.field || "address", address: request.address });
  }
  const addressNetwork = bound.keys && bound.keys.network ? bound.keys.network : null;
  if (
    request.network !== undefined &&
    request.network !== null &&
    addressNetwork &&
    request.network !== addressNetwork
  ) {
    throw new SdkError("bad-input", { field: "network", why: "address-network-mismatch" });
  }
  const watched = { address: request.address, viewSecret: bound.viewSecret, spendPub: bound.spendPub };
  // BIND ONCE FOR THE WALK. A block can hold thousands of transactions; rebinding the same address for each one
  // repeated the same strict spend-key decode. The public matcher keeps its own binding for a one-off call.
  const boundWatched = engine.xmrScan.bindWatched([watched]);
  const tracked = normalizeKeyImages(request.keyImages);
  const spentStatus = request.spentStatus !== false;
  const poolBudget =
    request._poolBudget && typeof request._poolBudget === "object" ? request._poolBudget : makePoolBudget();
  // An arrival verdict keeps its stricter rule: a primary whose top moves during its read is not promoted to an
  // arrived or absent sale. The public recovery read, by contrast, can finish a chain that only grew.
  const strictTop = request.strictTop === true;
  const allowBusy = request._allowBusy === true;
  const onBusy = typeof request._onBusy === "function" ? request._onBusy : null;
  let busyObserved = false;
  const noteBusy = (info) => {
    if (info && info.busy === true) {
      busyObserved = true;
      if (onBusy) onBusy();
    }
  };
  const targetTxid = request.txid === undefined || request.txid === null ? null : normalizedHash(request.txid);
  if (targetTxid !== null && !hash64(targetTxid)) throw new SdkError("bad-input", { field: "txid" });
  const pointRefusals = [];
  let target = null;
  let info;
  try {
    info = await getInfo(node, fetchImpl, timeoutMs, { signal, allowBusy });
    noteBusy(info);
  } catch (error) {
    if (signal && signal.aborted) {
      throw new SdkError("xmr-no-nodes", { node: node.url, name: "AbortError", why: "cancelled" });
    }
    return {
      transfers: [],
      tip: null,
      fromHeight,
      toHeight,
      minConfirmations,
      ...UNKNOWN_TOTALS,
      target,
      complete: false,
      through: null,
      checkpoint: null,
      blocked: false,
      availableAtomic: null,
      failed: [failureOf(error, node)],
    };
  }
  const network = isStr(request.network) ? request.network : info.nettype;
  if (!isStr(network)) throw new SdkError("bad-input", { field: "network" });
  if (addressNetwork && info.nettype && addressNetwork !== info.nettype) {
    throw new SdkError("bad-input", { field: "node", why: "node-network-mismatch" });
  }
  if (!info.synced) {
    return {
      transfers: [],
      tip: info.height,
      fromHeight,
      toHeight,
      minConfirmations,
      ...UNKNOWN_TOTALS,
      target,
      complete: false,
      through: null,
      checkpoint: null,
      blocked: true,
      availableAtomic: null,
      failed: [{ url: node.url, operator: node.operator, code: "stale", why: "not-synchronized" }],
    };
  }
  const tipTop = Math.max(0, info.height - 1);
  const top = toHeight === null ? tipTop : Math.min(tipTop, toHeight);
  // THE SPENT ANSWER IS A POINT-IN-TIME FACT. Read the tip again after it: a block mined in between can make the
  // status stale, and a stale status is unknown, never a complete unspent answer.
  const rereadTipAfterStatus = async (expected) => {
    let after;
    try {
      after = await getInfo(node, fetchImpl, timeoutMs, { signal, allowBusy });
      noteBusy(after);
    } catch (error) {
      return { ...failureOf(error, node), why: "height-read" };
    }
    if (!Number.isSafeInteger(Number(after.height)) || Number(after.height) !== Number(expected)) {
      return { url: node.url, operator: node.operator, code: "stale", why: "height-moved", height: after.height };
    }
    return null;
  };
  if (top < fromHeight) {
    // A RANGE ABOVE THE TIP HAS NO BLOCKS, BUT THE POOL IS STILL READ. The old early return called an empty
    // block range complete without asking the pool, so a withdrawal already waiting there looked absent.
    let transfers = [];
    let spends = [];
    let poolFailure = null;
    let failures = [];
    let poolIncomplete = null;
    try {
      const pool = await scanRecoveryPoolState(node, {
        watched,
        tracked,
        tip: tipTop,
        nowSec,
        fetchImpl,
        timeoutMs,
        txid: targetTxid,
        poolBudget,
      });
      if (pool.poolIncomplete) poolIncomplete = pool.poolIncomplete;
      if (pool.target) target = pool.target;
      transfers = pool.transfers;
      spends = pool.spends;
    } catch (error) {
      poolFailure = { ...failureOf(error, node), why: "pool-read" };
      failures = [poolFailure];
    }
    if (spentStatus && tracked.provided && tracked.byImage.size) {
      const status = await readSpentStatus(node, tracked, fetchImpl, timeoutMs, { signal });
      if (status.complete) {
        const spendMap = new Map(spends.map((spend) => [spend.keyImage, spend]));
        const conflicts = applySpentStatus(spendMap, status.statuses, node, tracked);
        spends = [...spendMap.values()];
        if (conflicts.length) {
          const failure = { url: node.url, operator: node.operator, code: "stale", why: "spent-status-unspent" };
          failures = [...failures, failure];
          if (!poolFailure) poolFailure = failure;
        }
      }
      if (!status.complete) {
        failures = [...failures, status.failed[0]];
        if (!poolFailure) poolFailure = status.failed[0];
      }
      const afterStatus = await rereadTipAfterStatus(info.height);
      if (afterStatus) {
        failures = [...failures, afterStatus];
        if (!poolFailure) poolFailure = afterStatus;
      }
    }
    const totals = poolFailure
      ? { receivedAtomic: null, spentAtomic: null, unspentAtomic: null, withdrawalState: "unknown" }
      : recoveryTotals(transfers, tracked, spends);
    const result = {
      transfers,
      tip: info.height,
      fromHeight,
      toHeight,
      minConfirmations,
      target,
      complete: poolFailure === null,
      through: null,
      spends,
      ...totals,
      checkpoint: null,
      blocked: false,
      ...(poolIncomplete ? { poolIncomplete } : {}),
      ...(poolFailure
        ? { availableAtomic: null, failed: failures }
        : {
            availableAtomic: availableAtomicOf(transfers, tracked, spends, minConfirmations),
            availableSource: { url: node.url, operator: node.operator },
            failed: [],
          }),
    };
    return finalizeRecoveryResult(result, tracked, minConfirmations);
  }
  const keyImages = [...tracked.byImage.values()]
    .sort((a, b) => a.keyImage.localeCompare(b.keyImage))
    .map((entry) => ({ keyImage: entry.keyImage, outputKey: entry.outputKey }));
  const identity = { network, address: request.address, fromHeight, toHeight, keyImages };
  let bytes = 0;
  const countBytes = (n) => {
    if (Number.isFinite(n) && n > 0) bytes += n;
  };
  let prior = null;
  if (checkpoint && typeof checkpoint.read === "function") {
    try {
      prior = validCheckpoint(checkpoint.read(), identity, {
        allowViewOnlyCheckpoint: spentStatus && keyImages.length > 0,
        allowTrustedSpends: spentStatus,
      });
    } catch (error) {
      throw callerFailure("checkpoint.read", error);
    }
    if (!prior && typeof checkpoint.discard === "function") {
      try {
        await checkpoint.discard();
      } catch (error) {
        throw callerFailure("checkpoint.discard", error);
      }
    }
  }
  let replay = 0;
  const run = async (startRecord) => {
    const scanKey = scanIdentityKey({ watched, tracked });
    const reader = makeBlockReader(blockRead, node, fetchImpl, timeoutMs, {
      signal,
      onBytes: countBytes,
      rangeStart: fromHeight,
      rangeEnd: top,
      scanKey,
    });
    target = null;
    let transfers = [];
    let spends = [];
    const spendMap = new Map();
    // A strict empty read that keeps a pool observation for the verdict still records the mined copy in the
    // checkpoint. Without it a resumed read starts past the block that now carries the payment.
    const checkpointMinedTransfers = [];
    const checkpointMinedSpends = new Map();
    const checkpointTransfers = () => {
      const confirmed = transfers.filter((transfer) => transfer.pool !== true);
      const known = new Set(confirmed.map((transfer) => transfer.txid));
      for (const transfer of checkpointMinedTransfers) {
        if (known.has(transfer.txid)) continue;
        known.add(transfer.txid);
        confirmed.push(transfer);
      }
      return confirmed;
    };
    const checkpointSpends = () => {
      const byImage = new Map();
      for (const spend of spendMap.values()) if (spend.pool !== true) byImage.set(spend.keyImage, spend);
      for (const [keyImage, spend] of checkpointMinedSpends) byImage.set(keyImage, spend);
      return [...byImage.values()];
    };
    let through = null;
    let blocksVerified = 0;
    let previousHash = null;
    let observedTip = Number(info.height);
    let topAdvanced = false;
    let emptyBeforeMove = false;
    if (startRecord) {
      transfers = startRecord.transfers.slice();
      spends = startRecord.spends.slice();
      addSpends(spendMap, spends);
      through = { height: startRecord.through.height, hash: normalizedHash(startRecord.through.hash) };
      blocksVerified = through.height - fromHeight + 1;
      previousHash = through.hash;
      // A stored height is a claim. The block at that height must still carry the same hash, or the chain moved.
      let anchor;
      try {
        anchor = (await reader.readBlock(through.height, top)).block;
      } catch (error) {
        const failure = failureOf(error, node);
        failure.height = through.height;
        refreshTransferState(transfers, { tipHeight: Math.max(0, observedTip - 1), nowSec });
        return {
          transfers,
          tip: info.height,
          fromHeight,
          toHeight,
          minConfirmations,
          ...UNKNOWN_TOTALS,
          complete: false,
          through,
          target,
          spends: [...spendMap.values()],
          availableAtomic: null,
          checkpoint: checkpointRecord({ ...identity, through, transfers, spends: [...spendMap.values()] }),
          blocked: false,
          failed: [failure],
        };
      }
      if (!anchor.hash || normalizedHash(anchor.hash) !== through.hash) throw new Error("reorg");
    }
    const total = top - fromHeight + 1;
    const emit = async () => {
      try {
        await onProgress({
          phase: "blocks",
          through: through ? through.height : null,
          blocksVerified,
          blocksTotal: total,
          bytes,
          operator: node.operator,
        });
      } catch (error) {
        throw callerFailure("onProgress", error);
      }
    };
    await emit();
    // READ THE BLOCKS MINED AFTER THE WALK. This is shared by the post-pool growth and the spent-status retry: both
    // start at the last block already verified and stop at the new tip, so a payment or spend in a newly mined block
    // is folded into the same answer instead of being called absent or stale.
    const extendTo = async (targetTip, { keepPool = false } = {}) => {
      const extraTop = toHeight === null ? targetTip - 1 : Math.min(targetTip - 1, toHeight);
      for (let height = through ? through.height + 1 : top + 1; height <= extraTop; height += 1) {
        let block;
        let txs = [];
        let cachedScan = null;
        try {
          const read = await reader.readBlock(height, extraTop);
          block = read.block;
          txs = read.txs;
          cachedScan = read.cachedScan || null;
          if (!hash64(block.hash)) throw new SdkError("xmr-no-nodes", { node: node.url, why: "no-block", height });
          if (block.numTxes !== null && block.txHashes.length !== block.numTxes)
            throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-incomplete", height });
          if (previousHash && (!block.parent || normalizedHash(block.parent) !== previousHash))
            throw new Error("reorg");
          if (!block.txHashes.every((hash) => hash64(hash)))
            throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-incomplete", height });
        } catch (error) {
          if (String(error && error.message) === "reorg") throw error;
          if (signal && signal.aborted) throw error;
          const failure = { ...failureOf(error, node), why: "height-block-read", height };
          poolFailure = failure;
          failures = [failure];
          return false;
        }
        const tipHeight = Math.max(0, targetTip - 1);
        const scan =
          cachedScan ||
          (await rememberBlockScanFor(
            node,
            scanKey,
            height,
            block,
            txs,
            watched,
            tracked,
            tipHeight,
            nowSec,
            boundWatched,
          ));
        for (const entry of scan.txs) {
          await maybeYield();
          const txid = entry.txid;
          const previous = transfers.find((transfer) => transfer.txid === txid);
          // A PAYMENT THAT WAS IN THE POOL IS REPLACED BY ITS MINED COPY, not appended beside it. The pool read
          // already ran before the new block; keeping both would count the same output twice in `recoveryTotals`.
          // A strict empty read that only extended to keep its requests identical to a payment read keeps the pool
          // observation in the verdict: replacing it would drop `poolHit` and turn the old `pool` state into
          // `unknown`. The mined copy still goes into the checkpoint so a later read does not lose the payment.
          if (previous && previous.pool !== true) continue;
          const confirmations =
            entry.confirmationsRaw === null || entry.confirmationsRaw === undefined
              ? Math.max(0, tipHeight - height + 1)
              : confirmationsOf({ confirmations: entry.confirmationsRaw }, height, tipHeight);
          if (previous && previous.pool === true && keepPool) {
            for (const spend of entry.spends) {
              checkpointMinedSpends.set(spend.keyImage, {
                keyImage: spend.keyImage,
                outputKey: spend.outputKey,
                txid,
                height,
                blockHash: block.hash,
                pool: false,
              });
            }
            for (const base of entry.transfers) {
              checkpointMinedTransfers.push(
                hydrateObservation(base, node, {
                  height,
                  blockHash: block.hash,
                  confirmations,
                }),
              );
            }
            continue;
          }
          if (targetTxid !== null && target === null && txid === targetTxid) {
            target = { txid: targetTxid, height, blockHash: normalizedHash(block.hash), pool: false };
          }
          for (const spend of entry.spends) {
            addSpends(spendMap, [
              {
                keyImage: spend.keyImage,
                outputKey: spend.outputKey,
                txid,
                height,
                blockHash: block.hash,
                pool: false,
              },
            ]);
          }
          for (const refusal of entry.refusals) {
            pointRefusals.push({ ...pointFailure(node, refusal, height), txid });
          }
          if (!entry.transfers.length) continue;
          if (previous) transfers = transfers.filter((transfer) => transfer.txid !== txid);
          for (const base of entry.transfers) {
            transfers.push(
              hydrateObservation(base, node, {
                height,
                blockHash: block.hash,
                confirmations,
              }),
            );
          }
        }
        through = { height, hash: normalizedHash(block.hash) };
        previousHash = through.hash;
        blocksVerified += 1;
        if (checkpoint && typeof checkpoint.save === "function") {
          const checkpointTipHeight = Math.max(0, targetTip - 1);
          refreshTransferState(transfers, { tipHeight: checkpointTipHeight, nowSec });
          refreshTransferState(checkpointMinedTransfers, { tipHeight: checkpointTipHeight, nowSec });
          try {
            await checkpoint.save(
              checkpointRecord({
                ...identity,
                through,
                transfers: checkpointTransfers(),
                spends: checkpointSpends(),
              }),
            );
          } catch (error) {
            throw callerFailure("checkpoint.save", error);
          }
        }
      }
      observedTip = targetTip;
      return true;
    };
    for (let height = through ? through.height + 1 : fromHeight; height <= top; height += 1) {
      if (signal && signal.aborted)
        throw new SdkError("xmr-no-nodes", { node: node.url, name: "AbortError", why: "cancelled" });
      let block;
      let txs = [];
      let cachedScan = null;
      try {
        const read = await reader.readBlock(height, top);
        block = read.block;
        txs = read.txs;
        cachedScan = read.cachedScan || null;
        if (!hash64(block.hash)) throw new SdkError("xmr-no-nodes", { node: node.url, why: "no-block", height });
        if (block.numTxes !== null && block.txHashes.length !== block.numTxes)
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-incomplete", height });
        if (previousHash && (!block.parent || normalizedHash(block.parent) !== previousHash)) throw new Error("reorg");
        if (!block.txHashes.every((hash) => hash64(hash)))
          throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-incomplete", height });
      } catch (error) {
        if (String(error && error.message) === "reorg") throw error;
        if (signal && signal.aborted) throw error;
        const failure = failureOf(error, node);
        failure.height = height;
        refreshTransferState(transfers, { tipHeight: Math.max(0, observedTip - 1), nowSec });
        return {
          transfers,
          tip: info.height,
          fromHeight,
          toHeight,
          minConfirmations,
          ...UNKNOWN_TOTALS,
          complete: false,
          through,
          target,
          spends: [...spendMap.values()],
          availableAtomic: null,
          checkpoint: through
            ? checkpointRecord({ ...identity, through, transfers, spends: [...spendMap.values()] })
            : null,
          blocked: false,
          failed: [failure],
        };
      }
      const scan =
        cachedScan ||
        (await rememberBlockScanFor(node, scanKey, height, block, txs, watched, tracked, tipTop, nowSec, boundWatched));
      for (const entry of scan.txs) {
        await maybeYield();
        const txid = entry.txid;
        if (targetTxid !== null && target === null && txid === targetTxid) {
          target = { txid: targetTxid, height, blockHash: normalizedHash(block.hash), pool: false };
        }
        for (const spend of entry.spends) {
          addSpends(spendMap, [
            {
              keyImage: spend.keyImage,
              outputKey: spend.outputKey,
              txid,
              height,
              blockHash: block.hash,
              pool: false,
            },
          ]);
        }
        // A REFUSED OUTPUT KEY IS NOT OURS; a refused derivation key is different. Only the latter can hide our
        // output, so it is carried to the cross-operator decision instead of stopping this node's whole range.
        for (const refusal of entry.refusals) {
          pointRefusals.push({ ...pointFailure(node, refusal, height), txid });
        }
        if (!entry.transfers.length) continue;
        const confirmations =
          entry.confirmationsRaw === null || entry.confirmationsRaw === undefined
            ? Math.max(0, tipTop - height + 1)
            : confirmationsOf({ confirmations: entry.confirmationsRaw }, height, tipTop);
        for (const base of entry.transfers) {
          transfers.push(
            hydrateObservation(base, node, {
              height,
              blockHash: block.hash,
              confirmations,
            }),
          );
        }
      }
      through = { height, hash: normalizedHash(block.hash) };
      previousHash = through.hash;
      blocksVerified += 1;
      if (checkpoint && typeof checkpoint.save === "function") {
        refreshTransferState(transfers, { tipHeight: Math.max(0, observedTip - 1), nowSec });
        try {
          await checkpoint.save(checkpointRecord({ ...identity, through, transfers, spends: [...spendMap.values()] }));
        } catch (error) {
          throw callerFailure("checkpoint.save", error);
        }
      }
      await emit();
    }
    let poolFailure = null;
    let failures = [];
    let poolIncomplete = null;
    let strictEmptyMove = false;
    // A CLOSED WINDOW DOES NOT READ THE POOL. A pool transaction has no height; after `t1` it may be a late transfer
    // that the swap window excludes. The open window still reads it as before.
    const windowClosed = toHeight !== null && top < tipTop;
    if (!windowClosed) {
      try {
        const pool = await scanRecoveryPoolState(node, {
          watched,
          tracked,
          tip: tipTop,
          nowSec,
          fetchImpl,
          timeoutMs,
          txid: targetTxid,
          poolBudget,
        });
        if (pool.poolIncomplete) poolIncomplete = pool.poolIncomplete;
        else {
          if (target === null && pool.target) target = pool.target;
          const known = new Set(transfers.map((transfer) => transfer.txid));
          for (const transfer of pool.transfers) {
            if (known.has(transfer.txid)) continue;
            known.add(transfer.txid);
            transfers.push(transfer);
          }
          addSpends(spendMap, pool.spends);
          pointRefusals.push(...(pool.refusals || []));
        }
      } catch (error) {
        poolFailure = { ...failureOf(error, node), why: "pool-read" };
        failures = [poolFailure];
      }
    }
    // THE HEIGHT IS READ AFTER THE POOL. A block mined between the block walk and the pool answer can contain a
    // payment that was in the pool at the first answer. The old code called that payment absent because it compared
    // the pool with the pre-pool height. A movement within the two-block tolerance keeps a payment that the chain
    // already covers, and its confirmations are refreshed at the later top; with no mined payment the answer stays
    // unknown, because the new block could carry one.
    if (!windowClosed && poolFailure === null) {
      try {
        const after = await getInfo(node, fetchImpl, timeoutMs, { signal, allowBusy });
        noteBusy(after);
        if (after.height > info.height) {
          const moved = Number(after.height) - Number(info.height);
          const covered = transfers.filter(
            (transfer) => transfer.pool !== true && Number.isSafeInteger(transfer.height),
          );
          let chainStable = true;
          // A CHAIN THAT ONLY GREW IS NOT A REORG. The last block already read is the anchor: a replacement
          // anywhere below it changes its hash, while the block's parent link (checked for every new block above)
          // proves the continuation. Reading each payment block by its height would tell the node where the
          // payment was, and the same anchor proves the whole prefix for every reader.
          if (!through) chainStable = false;
          else {
            try {
              const anchor = await getBlock(node, through.height, fetchImpl, timeoutMs, { signal });
              if (normalizedHash(anchor.hash) !== normalizedHash(through.hash)) chainStable = false;
            } catch {
              chainStable = false;
            }
          }
          if (strictTop ? moved <= TOP_TOLERANCE && chainStable : chainStable) {
            observedTip = Number(after.height);
            if (!strictTop) {
              topAdvanced = true;
              emptyBeforeMove = covered.length === 0;
            } else {
              // KEEP THE OLD REFUSAL FOR A STRICT EMPTY READ, AFTER THE SAME NEW BLOCKS ARE READ. The requests for
              // a stranger's chain and for a payment must stay equal; the verdict alone may differ.
              strictEmptyMove = covered.length === 0;
            }
          } else {
            poolFailure = {
              url: node.url,
              operator: node.operator,
              code: "stale",
              why: "height-moved",
              height: after.height,
            };
            failures = [poolFailure];
          }
        }
      } catch (error) {
        poolFailure = { ...failureOf(error, node), why: "height-read" };
        failures = [poolFailure];
      }
    }
    // A LATER TOP CAN HOLD A FURTHER PAYMENT. The walk ended at the old top; a sale that counted the signed
    // payment would otherwise call the new block settled and open an unmarked claim. Read the new blocks here and
    // add their transfers. A witness that read only the old top keeps them unagreed, so the combined verdict stays
    // unknown; an empty block adds nothing and leaves the sale claim as before.
    if (poolFailure === null && observedTip > Number(info.height)) {
      try {
        await extendTo(observedTip, { keepPool: strictEmptyMove });
      } catch (error) {
        // A strict empty read keeps its old immediate height-moved refusal. The new block has to be requested for
        // the request shape to match a payment read, but a reorg in that block must not turn this into a replay
        // that can complete on the new chain.
        if (!strictEmptyMove || String(error && error.message) !== "reorg") throw error;
      }
    }
    if (strictEmptyMove) {
      // KEEP THE OLD REFUSAL FOR EVERY STRICT EMPTY MOVE, INCLUDING A FAILED NEW-BLOCK READ. The old code refused
      // immediately as height-moved without reading the new block; the extra read is only for request parity, so
      // its transport failure must not turn the named refusal into another code.
      poolFailure = {
        url: node.url,
        operator: node.operator,
        code: "stale",
        why: "height-moved",
        height: Number(observedTip),
      };
      failures = [poolFailure];
    }
    // THE SPENT STATUS IS READ AT THE TIP THE BLOCK WALK REACHED, THEN RECHECKED. A block mined in between can
    // make the status stale; an open window follows it, while a closed window retries the status at the new tip.
    if (spentStatus && tracked.provided && tracked.byImage.size) {
      let status = await readSpentStatus(node, tracked, fetchImpl, timeoutMs, { signal });
      let afterStatus = await rereadTipAfterStatus(observedTip);
      // A CLOSED WINDOW IS STILL COMPLETE WHEN A LATER BLOCK IS MINED. The block walk ended at `toHeight`, but
      // the later block can contain a spend, so the status is read again at the new tip instead of being called
      // stale. One retry is enough: a tip that keeps moving is still unknown rather than an unspent answer.
      if (
        afterStatus &&
        windowClosed &&
        status.complete &&
        Number.isSafeInteger(Number(afterStatus.height)) &&
        Number(afterStatus.height) > observedTip
      ) {
        observedTip = Number(afterStatus.height);
        status = await readSpentStatus(node, tracked, fetchImpl, timeoutMs, { signal });
        afterStatus = await rereadTipAfterStatus(observedTip);
      }
      // AN OPEN WINDOW CAN GROW DURING THE SPENT STATUS TOO. Read the new blocks and ask again; the retry is bounded
      // so a continuously moving tip remains unknown instead of keeping the caller in the read forever. An arrival
      // verdict keeps its strict rule and does not take this path.
      let statusRetries = 0;
      while (
        !strictTop &&
        afterStatus &&
        status.complete &&
        !windowClosed &&
        Number.isSafeInteger(Number(afterStatus.height)) &&
        Number(afterStatus.height) > observedTip &&
        statusRetries < MAX_STATUS_TIP_RETRIES
      ) {
        statusRetries += 1;
        const extended = await extendTo(Number(afterStatus.height));
        if (!extended) break;
        status = await readSpentStatus(node, tracked, fetchImpl, timeoutMs, { signal });
        afterStatus = await rereadTipAfterStatus(observedTip);
      }
      if (status.complete) {
        const conflicts = applySpentStatus(spendMap, status.statuses, node, tracked);
        if (conflicts.length) {
          const failure = { url: node.url, operator: node.operator, code: "stale", why: "spent-status-unspent" };
          failures = [...failures, failure];
          if (!poolFailure) poolFailure = failure;
        }
      }
      if (!status.complete) {
        failures = [...failures, status.failed[0]];
        if (!poolFailure) poolFailure = status.failed[0];
      }
      if (afterStatus) {
        failures = [...failures, afterStatus];
        if (!poolFailure) poolFailure = afterStatus;
      }
    }
    // AN EMPTY RANGE THAT GREW IS STILL AN UNKNOWN ANSWER. The old rule never called an empty read settled when its
    // top moved; a payment found in the new blocks below makes it complete, but nothing found there keeps the
    // conservative empty answer.
    if (topAdvanced && emptyBeforeMove && transfers.length === 0) {
      poolFailure = { url: node.url, operator: node.operator, code: "stale", why: "height-moved", height: observedTip };
      failures = [poolFailure];
    }
    spends = [...spendMap.values()];
    refreshTransferState(transfers, {
      tipHeight: Math.max(0, observedTip - 1),
      nowSec,
    });
    refreshTransferState(checkpointMinedTransfers, {
      tipHeight: Math.max(0, observedTip - 1),
      nowSec,
    });
    const spentBusy = busyObserved && spentStatus && tracked.provided && tracked.byImage.size > 0;
    const totals = spentBusy || poolFailure ? UNKNOWN_TOTALS : recoveryTotals(transfers, tracked, spends);
    const confirmedSpends = checkpointSpends();
    const confirmedTransfers = checkpointTransfers();
    // THE SPENT ANSWER IS PART OF THE PREFIX ONLY AFTER THE BLOCK LOOP. Saving only inside the loop drops the
    // trusted spend from the checkpoint, and a later block-derived read would resume past every block without it.
    if (through && checkpoint && typeof checkpoint.save === "function") {
      try {
        await checkpoint.save(
          checkpointRecord({ ...identity, through, transfers: confirmedTransfers, spends: confirmedSpends }),
        );
      } catch (error) {
        throw callerFailure("checkpoint.save", error);
      }
    }
    if (poolFailure) {
      return {
        transfers,
        tip: info.height,
        fromHeight,
        toHeight,
        minConfirmations,
        ...UNKNOWN_TOTALS,
        complete: false,
        through,
        target,
        spends,
        pointRefusals,
        ...totals,
        availableAtomic: null,
        checkpoint: through
          ? checkpointRecord({ ...identity, through, transfers: confirmedTransfers, spends: confirmedSpends })
          : null,
        blocked: false,
        ...(poolIncomplete ? { poolIncomplete } : {}),
        failed: failures,
      };
    }
    return {
      transfers,
      tip: observedTip,
      fromHeight,
      toHeight,
      minConfirmations,
      complete: true,
      through,
      target,
      spends,
      ...totals,
      pointRefusals,
      availableAtomic: spentBusy ? null : availableAtomicOf(transfers, tracked, spends, minConfirmations),
      availableSource: spentBusy ? null : { url: node.url, operator: node.operator },
      checkpoint: through
        ? checkpointRecord({ ...identity, through, transfers: confirmedTransfers, spends: confirmedSpends })
        : null,
      blocked: false,
      ...(poolIncomplete ? { poolIncomplete } : {}),
      failed: [],
    };
  };
  for (;;) {
    try {
      return finalizeRecoveryResult(await run(prior), tracked, minConfirmations);
    } catch (error) {
      if (signal && signal.aborted) throw error;
      if (error && error.caller) throw error;
      if (String(error && error.message) === "reorg") clearPageBlocks(node);
      if (String(error && error.message) === "reorg" && replay === 0) {
        replay += 1;
        prior = null;
        if (checkpoint && typeof checkpoint.discard === "function") {
          try {
            await checkpoint.discard();
          } catch (discardError) {
            throw callerFailure("checkpoint.discard", discardError);
          }
        }
        continue;
      }
      const failure = failureOf(error, node);
      return {
        transfers: [],
        tip: info.height,
        fromHeight,
        toHeight,
        minConfirmations,
        ...UNKNOWN_TOTALS,
        complete: false,
        through: null,
        target,
        checkpoint: null,
        blocked: false,
        availableAtomic: null,
        failed: [failure],
      };
    }
  }
}

/**
 * THE WITNESS READ ON A PLAIN MONEROD.
 *
 * The witness is asked for whole fixed windows of the zero-aligned grid, never for the order's exact start, a payout
 * height, a single transaction or a key image. Every height of a window is read, then every transaction hash in those
 * blocks; a matching transfer never stops the walk. The residual leak is the grid bucket that contains the start.
 *
 * `tipHeight` is the top the primary read reached. When it is above this witness, the witness is behind and the
 * answer is incomplete; when it is omitted, the witness's own top is the target. A checkpoint re-reads the whole
 * window that contains it, so a cold and a resumed read of the same window issue the same requests.
 */
export async function readRecoveryWitness(request) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  const nodes = request.node !== undefined ? normalizeNodes([request.node]) : normalizeNodes(request.nodes);
  const node = nodes[0];
  if (!isStr(request.address)) throw new SdkError("bad-input", { field: "address" });
  if (request.viewSecret === undefined || request.viewSecret === null)
    throw new SdkError("bad-input", { field: "viewSecret" });
  if (request.spendPub !== undefined && request.spendPub !== null && !isStr(request.spendPub)) {
    throw new SdkError("bad-input", { field: "spendPub" });
  }
  const fromHeight = request.fromHeight === null || request.fromHeight === undefined ? null : intOf(request.fromHeight);
  if (fromHeight === null || fromHeight < 0) throw new SdkError("bad-input", { field: "fromHeight" });
  const toHeight = request.toHeight === null || request.toHeight === undefined ? null : intOf(request.toHeight);
  if (request.toHeight !== null && request.toHeight !== undefined && (toHeight === null || toHeight < fromHeight)) {
    throw new SdkError("bad-input", { field: "toHeight" });
  }
  // KEY IMAGES ARE LINKABLE. The witness is a third party and never receives them; spent status belongs to the
  // selected trusted primary node.
  if (request.keyImages !== undefined && request.keyImages !== null) {
    throw new SdkError("bad-input", { field: "keyImages", why: "witness-key-images" });
  }
  const tipHeightRaw = request.tipHeight === null || request.tipHeight === undefined ? null : intOf(request.tipHeight);
  if (request.tipHeight !== null && request.tipHeight !== undefined && (tipHeightRaw === null || tipHeightRaw < 0)) {
    throw new SdkError("bad-input", { field: "tipHeight" });
  }
  const minConfirmationsRaw =
    request.minConfirmations === null || request.minConfirmations === undefined
      ? null
      : Number(request.minConfirmations);
  const minConfirmations =
    minConfirmationsRaw !== null && Number.isFinite(minConfirmationsRaw)
      ? Math.max(1, Math.trunc(minConfirmationsRaw))
      : 1;
  const fetchImpl = typeof request.fetch === "function" ? request.fetch : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetch" });
  const idleRaw =
    request.idleTimeoutMs === null || request.idleTimeoutMs === undefined ? null : Number(request.idleTimeoutMs);
  const totalRaw = request.timeoutMs === null || request.timeoutMs === undefined ? null : Number(request.timeoutMs);
  const timeoutMs =
    idleRaw !== null && Number.isFinite(idleRaw) && idleRaw > 0
      ? idleRaw
      : totalRaw !== null && Number.isFinite(totalRaw) && totalRaw > 0
        ? totalRaw
        : 20000;
  const signal = request.signal && typeof request.signal.addEventListener === "function" ? request.signal : null;
  const checkpoint = request.checkpoint && typeof request.checkpoint === "object" ? request.checkpoint : null;
  const blockRead = normalizeBlockRead(request);
  const onProgress = typeof request.onProgress === "function" ? request.onProgress : () => {};
  const bound = engine.xmrScan.watchedAddressVerdict({
    address: request.address,
    viewSecret: request.viewSecret,
    spendPub: request.spendPub,
  });
  if (!bound.ok) {
    if (bound.code === "bad-input")
      throw new SdkError("bad-input", { field: bound.field || "address", why: bound.why });
    throw new SdkError(bound.code, { field: bound.field || "address", address: request.address });
  }
  const addressNetwork = bound.keys && bound.keys.network ? bound.keys.network : null;
  if (
    request.network !== undefined &&
    request.network !== null &&
    addressNetwork &&
    request.network !== addressNetwork
  ) {
    throw new SdkError("bad-input", { field: "network", why: "address-network-mismatch" });
  }
  const watched = { address: request.address, viewSecret: bound.viewSecret, spendPub: bound.spendPub };
  // BIND ONCE FOR THE WALK. A block can hold thousands of transactions; rebinding the same address for each one
  // repeated the same strict spend-key decode. The public matcher keeps its own binding for a one-off call.
  const boundWatched = engine.xmrScan.bindWatched([watched]);
  const tracked = normalizeKeyImages(request.keyImages);
  const allowBusy = request._allowBusy === true;
  const onBusy = typeof request._onBusy === "function" ? request._onBusy : null;
  const noteBusy = (info) => {
    if (info && info.busy === true && onBusy) onBusy();
  };
  let info;
  try {
    info = await getInfo(node, fetchImpl, timeoutMs, { signal, allowBusy });
    noteBusy(info);
  } catch (error) {
    return {
      transfers: [],
      tip: null,
      fromHeight,
      toHeight,
      ...UNKNOWN_TOTALS,
      through: null,
      complete: false,
      checkpoint: null,
      blocked: false,
      availableAtomic: null,
      failed: [failureOf(error, node)],
    };
  }
  const network = isStr(request.network) ? request.network : info.nettype;
  if (!isStr(network)) throw new SdkError("bad-input", { field: "network" });
  if (addressNetwork && info.nettype && addressNetwork !== info.nettype) {
    throw new SdkError("bad-input", { field: "node", why: "node-network-mismatch" });
  }
  if (!info.synced) {
    return {
      transfers: [],
      tip: info.height,
      fromHeight,
      toHeight,
      ...UNKNOWN_TOTALS,
      through: null,
      complete: false,
      checkpoint: null,
      blocked: true,
      availableAtomic: null,
      failed: [{ url: node.url, operator: node.operator, code: "stale", why: "not-synchronized" }],
    };
  }
  const top = Math.max(0, info.height - 1);
  const wantedTop =
    toHeight === null ? tipHeightRaw : tipHeightRaw === null ? toHeight : Math.min(tipHeightRaw, toHeight);
  if (wantedTop !== null && wantedTop > top) {
    return {
      transfers: [],
      tip: info.height,
      fromHeight,
      toHeight,
      ...UNKNOWN_TOTALS,
      through: null,
      complete: false,
      checkpoint: null,
      blocked: false,
      availableAtomic: null,
      failed: [
        {
          url: node.url,
          operator: node.operator,
          code: "stale",
          why: "witness-behind",
          height: top,
          wanted: wantedTop,
        },
      ],
    };
  }
  const targetTop = wantedTop === null ? top : Math.min(wantedTop, top);
  // EACH OPERATOR'S CONFIRMATIONS COME FROM ITS OWN CHAIN. The common target only bounds which blocks are read;
  // it must not lend the primary's top to a witness one or two blocks ahead or behind.
  const observedTip = top;
  if (targetTop < fromHeight) {
    return {
      transfers: [],
      tip: info.height,
      fromHeight,
      toHeight,
      ...UNKNOWN_TOTALS,
      through: null,
      complete: true,
      checkpoint: null,
      blocked: false,
      availableAtomic: null,
      failed: [],
    };
  }
  const identity = { network, address: request.address, fromHeight, toHeight, keyImages: [] };
  const nowSec = nowSecondsOf(request.nowSec);
  let prior = null;
  if (checkpoint && typeof checkpoint.read === "function") {
    try {
      prior = validWitnessCheckpoint(checkpoint.read(), identity);
    } catch (error) {
      throw callerFailure("checkpoint.read", error);
    }
    if (!prior && typeof checkpoint.discard === "function") {
      try {
        await checkpoint.discard();
      } catch (error) {
        throw callerFailure("checkpoint.discard", error);
      }
    }
  }
  const firstWindow = gridIndex(fromHeight);
  const startWindow = prior ? gridIndex(prior.through.height) : firstWindow;
  const lastWindow = gridIndex(targetTop);
  if (startWindow > lastWindow) {
    if (prior)
      refreshTransferState(prior.transfers, {
        tipHeight: observedTip,
        nowSec,
      });
    return {
      transfers: prior ? prior.transfers : [],
      tip: info.height,
      fromHeight,
      toHeight,
      ...UNKNOWN_TOTALS,
      through: prior ? prior.through : null,
      complete: true,
      checkpoint: prior
        ? checkpointRecord({
            ...identity,
            through: prior.through,
            transfers: prior.transfers,
            spends: prior.spends,
            kind: "witness",
          })
        : null,
      blocked: false,
      availableAtomic: null,
      failed: [],
    };
  }
  let bytes = 0;
  const countBytes = (n) => {
    if (Number.isFinite(n) && n > 0) bytes += n;
  };
  const total = targetTop - gridStart(firstWindow) + 1;
  let replay = 0;
  const run = async (startRecord) => {
    const scanKey = scanIdentityKey({ watched, tracked });
    const reader = makeBlockReader(blockRead, node, fetchImpl, timeoutMs, {
      signal,
      onBytes: countBytes,
      rangeStart: fromHeight,
      rangeEnd: top,
      scanKey,
      // A checkpointed witness read must issue the same window requests as a cold read. Page memory serves
      // repeated checks without a checkpoint; a checkpoint resume validates and reads its window from the node.
      pageCache: checkpoint === null,
    });
    const fromWindow = startRecord ? gridIndex(startRecord.through.height) : firstWindow;
    const windowStart = gridStart(fromWindow);
    // A RECORD FROM BEFORE THIS FIX MAY HOLD A LATE TRANSFER. A resumed closed window must drop it too, not only
    // the transactions read after the fix.
    const beforeEnd = (height) =>
      toHeight === null || (height !== null && height !== undefined && Number(height) <= toHeight);
    const transfers = startRecord
      ? startRecord.transfers.filter((transfer) => transfer.height < windowStart && beforeEnd(transfer.height))
      : [];
    let spends = [];
    const spendMap = new Map();
    if (startRecord) {
      spends = startRecord.spends.filter(
        (spend) => (spend.height === null || spend.height < windowStart) && beforeEnd(spend.height),
      );
      addSpends(spendMap, spends);
    }
    let through = null;
    let previousHash = null;
    let blocksVerified = 0;
    const pointRefusals = [];
    const priorThrough = startRecord ? startRecord.through : null;
    const emit = async () => {
      try {
        await onProgress({
          phase: "witness",
          through: through ? through.height : null,
          blocksVerified,
          blocksTotal: total,
          bytes,
          operator: node.operator,
          window: through ? gridIndex(through.height) : fromWindow,
        });
      } catch (error) {
        throw callerFailure("onProgress", error);
      }
    };
    await emit();
    for (let window = fromWindow; window <= lastWindow; window += 1) {
      const start = gridStart(window);
      // THE PLAIN WITNESS GETS WHOLE GRID WINDOWS, NOT THE CALLER'S EXACT END. Three order ends inside one window
      // must produce the same request sequence; a witness that sees the exact end learns where the swap is.
      const end = Math.min(gridEnd(window), top);
      for (let height = start; height <= end; height += 1) {
        if (signal && signal.aborted)
          throw new SdkError("xmr-no-nodes", { node: node.url, name: "AbortError", why: "cancelled" });
        let block;
        let txs = [];
        let cachedScan = null;
        try {
          const read = await reader.readBlock(height, end);
          block = read.block;
          txs = read.txs;
          cachedScan = read.cachedScan || null;
          if (!hash64(block.hash)) throw new SdkError("xmr-no-nodes", { node: node.url, why: "no-block", height });
          if (block.numTxes !== null && block.txHashes.length !== block.numTxes)
            throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-incomplete", height });
          if (previousHash && (!block.parent || normalizedHash(block.parent) !== previousHash))
            throw new Error("reorg");
          if (!block.txHashes.every((hash) => hash64(hash)))
            throw new SdkError("xmr-no-nodes", { node: node.url, why: "block-incomplete", height });
        } catch (error) {
          if (String(error && error.message) === "reorg") throw error;
          if (signal && signal.aborted) throw error;
          const failure = failureOf(error, node);
          failure.height = height;
          const keptThrough = through || (startRecord ? startRecord.through : null);
          const keptTransfers = through ? transfers : startRecord ? startRecord.transfers : transfers;
          const keptSpends = through ? [...spendMap.values()] : startRecord ? startRecord.spends : [];
          refreshTransferState(keptTransfers, { tipHeight: observedTip, nowSec });
          return {
            transfers: keptTransfers,
            tip: info.height,
            fromHeight,
            toHeight,
            ...UNKNOWN_TOTALS,
            complete: false,
            through: keptThrough,
            spends: keptSpends,
            checkpoint: keptThrough
              ? checkpointRecord({
                  ...identity,
                  through: keptThrough,
                  transfers: keptTransfers,
                  spends: keptSpends,
                  kind: "witness",
                })
              : null,
            blocked: false,
            failed: [failure],
          };
        }
        if (priorThrough && height === priorThrough.height && normalizedHash(block.hash) !== priorThrough.hash)
          throw new Error("reorg");
        // A CLOSED WINDOW ENDS AT toHeight. The witness still walks its whole grid window for privacy, but a
        // transfer or spend mined after the end belongs to the next window and must not enter this answer.
        const scan =
          toHeight !== null && height > toHeight
            ? null
            : cachedScan ||
              (await rememberBlockScanFor(
                node,
                scanKey,
                height,
                block,
                txs,
                watched,
                tracked,
                observedTip,
                nowSec,
                boundWatched,
              ));
        if (scan) {
          for (const entry of scan.txs) {
            await maybeYield();
            for (const spend of entry.spends) {
              addSpends(spendMap, [
                {
                  keyImage: spend.keyImage,
                  outputKey: spend.outputKey,
                  txid: entry.txid,
                  height,
                  blockHash: block.hash,
                  pool: false,
                },
              ]);
            }
            for (const refusal of entry.refusals) {
              pointRefusals.push({ ...pointFailure(node, refusal, height), txid: entry.txid });
            }
            if (!entry.transfers.length) continue;
            if (height < fromHeight) continue;
            const confirmations =
              entry.confirmationsRaw === null || entry.confirmationsRaw === undefined
                ? Math.max(0, observedTip - height + 1)
                : confirmationsOf({ confirmations: entry.confirmationsRaw }, height, observedTip);
            for (const base of entry.transfers) {
              transfers.push(
                hydrateObservation(base, node, {
                  height,
                  blockHash: block.hash,
                  confirmations,
                }),
              );
            }
          }
        }
        through = { height, hash: normalizedHash(block.hash) };
        previousHash = through.hash;
        blocksVerified += 1;
        if (checkpoint && typeof checkpoint.save === "function") {
          refreshTransferState(transfers, { tipHeight: observedTip, nowSec });
          try {
            await checkpoint.save(
              checkpointRecord({ ...identity, through, transfers, spends: [...spendMap.values()], kind: "witness" }),
            );
          } catch (error) {
            throw callerFailure("checkpoint.save", error);
          }
        }
        await emit();
      }
    }
    spends = [...spendMap.values()];
    refreshTransferState(transfers, {
      tipHeight: observedTip,
      nowSec,
    });
    return {
      transfers,
      tip: info.height,
      fromHeight,
      toHeight,
      complete: true,
      through,
      spends,
      pointRefusals,
      ...recoveryTotals(transfers, tracked, spends),
      availableAtomic: availableAtomicOf(transfers, tracked, spends, minConfirmations),
      checkpoint: through ? checkpointRecord({ ...identity, through, transfers, spends, kind: "witness" }) : null,
      blocked: false,
      failed: [],
    };
  };
  for (;;) {
    try {
      return finalizeRecoveryResult(await run(prior), tracked, minConfirmations);
    } catch (error) {
      if (signal && signal.aborted) throw error;
      if (error && error.caller) throw error;
      if (String(error && error.message) === "reorg") clearPageBlocks(node);
      if (String(error && error.message) === "reorg" && replay === 0) {
        replay += 1;
        prior = null;
        if (checkpoint && typeof checkpoint.discard === "function") {
          try {
            await checkpoint.discard();
          } catch (discardError) {
            throw callerFailure("checkpoint.discard", discardError);
          }
        }
        continue;
      }
      const failure = failureOf(error, node);
      return {
        transfers: [],
        tip: info.height,
        fromHeight,
        toHeight,
        ...UNKNOWN_TOTALS,
        complete: false,
        through: null,
        checkpoint: null,
        blocked: false,
        availableAtomic: null,
        failed: [failure],
      };
    }
  }
}

const sameOperatorTransfer = (own, selected) =>
  own &&
  selected &&
  String(own.txid) === String(selected.txid) &&
  String(own.amountAtomic) === String(selected.amountAtomic) &&
  own.pool === selected.pool &&
  own.locked === selected.locked &&
  String(own.height) === String(selected.height);

// EACH OPERATOR'S OWN ANSWER, NOT AN INFERENCE FROM `checked`. A complete read with no transfer is
// `saw-nothing`; a read that failed is `failed` with its code and the txid it named; a transfer the verdict does
// not count is `saw-differently`, with that operator's own amount and confirmations.
const operatorAnswersOf = (recovery, answer) => {
  const reads = Array.isArray(recovery.operatorReads) ? recovery.operatorReads : [];
  return reads.map((read) => {
    const row = {
      url: read.url,
      operator: read.operator,
      outcome: read.outcome,
      txid: read.txid ?? null,
      amountAtomic: read.amountAtomic ?? null,
      confirmations: read.confirmations ?? null,
      pool: read.pool === true,
      locked: read.locked === true,
    };
    if (read.outcome === "failed" && read.code) row.code = read.code;
    if (read.outcome === "failed" && read.namedTxid) {
      row.txid = read.namedTxid;
      row.namedTxid = read.namedTxid;
    }
    if (read.outcome !== "saw" || !Array.isArray(read.transfers) || !read.transfers.length) return row;
    const picked = read.transfers.find((own) => answer.some((selected) => sameOperatorTransfer(own, selected)));
    const transfer = picked || read.transfers[0];
    return {
      ...row,
      outcome: picked ? "saw" : "saw-differently",
      txid: transfer.txid,
      amountAtomic: transfer.amountAtomic,
      confirmations: transfer.confirmations,
      pool: transfer.pool === true,
      locked: transfer.locked === true,
    };
  });
};

/**
 * THE ARRIVAL DECISION OVER ONE READ. It uses `verifyRecovery` (primary read plus plain-daemon witnesses) and applies
 * the owner's amount rule to the same observations:
 *   - `at-least` (buy): the sum of distinct verified outputs across confirmed, unlocked transfers must reach the quote;
 *   - `exact` (sale): the sum of confirmed, unlocked transfers must equal the signed amount.
 * An incomplete read is unknown; a one-node transfer is not an arrival.
 */
export async function verifyArrivalFromRead(request) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  const rule = request.amountRule === undefined || request.amountRule === null ? "at-least" : request.amountRule;
  if (rule !== "at-least" && rule !== "exact" && rule !== SALE_AMOUNT_RULE) {
    throw new SdkError("bad-input", { field: "amountRule" });
  }
  let expectedAtomic;
  try {
    expectedAtomic = BigInt(request.expectedAtomic);
  } catch {
    throw new SdkError("bad-input", { field: "expectedAtomic" });
  }
  if (expectedAtomic <= 0n) throw new SdkError("bad-input", { field: "expectedAtomic" });
  const saleLimit = rule === SALE_AMOUNT_RULE ? saleAcceptanceLimit(expectedAtomic) : null;
  const fromHeight = intOf(request.fromHeight);
  if (fromHeight === null || fromHeight < 0) throw new SdkError("bad-input", { field: "fromHeight" });
  const recovery = await verifyRecovery({
    nodes: request.nodes,
    address: request.address,
    viewSecret: request.viewSecret,
    spendPub: request.spendPub,
    fromHeight,
    toHeight: request.toHeight,
    minConfirmations: request.minConfirmations,
    nowSec: request.nowSec,
    timeoutMs: request.timeoutMs,
    fetch: request.fetch,
    keyImages: request.keyImages,
    spentStatus: request.spentStatus,
    checkpoint: request.checkpoint,
    onProgress: request.onProgress,
    _poolBudget: request._poolBudget,
    signal: request.signal,
    blockRead: request.blockRead,
  });
  const transfers = recovery.transfers || [];
  const agreed = transfers.filter((transfer) => transfer.agreed === true);
  const usable = agreed.filter((transfer) => transfer.confirmed && !transfer.pool && !transfer.locked);
  const chosen = [];
  const seenOutputs = new Set();
  let total = 0n;
  if (rule === "exact") {
    for (const transfer of usable) {
      let contributed = false;
      for (const output of transfer.outputs || []) {
        if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) continue;
        const id = output.key
          ? String(output.key) + ":" + String(output.amountAtomic)
          : transfer.txid + ":" + output.index;
        if (seenOutputs.has(id)) continue;
        seenOutputs.add(id);
        total += BigInt(output.amountAtomic);
        contributed = true;
      }
      if (contributed) chosen.push(transfer);
    }
  } else {
    for (const transfer of usable) {
      let contributed = false;
      for (const output of transfer.outputs || []) {
        if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) continue;
        const id = output.key
          ? String(output.key) + ":" + String(output.amountAtomic)
          : transfer.txid + ":" + output.index;
        if (seenOutputs.has(id)) continue;
        seenOutputs.add(id);
        total += BigInt(output.amountAtomic);
        contributed = true;
      }
      if (contributed) chosen.push(transfer);
    }
  }
  // THE DISPLAYED AMOUNT IS WHAT THE CHAIN SHOWS, EVEN WHEN IT IS NOT ENOUGH. A confirming, locked or short
  // transfer still has a txid and a verified amount; `total` alone would report zero for a payment that is right
  // there and would make the screen lose the fact it is waiting for confirmations.
  const source = agreed.length ? agreed : transfers;
  const displayed = [];
  const displayedOutputs = new Set();
  let displayTotal = 0n;
  for (const transfer of source) {
    let contributed = false;
    for (const output of transfer.outputs || []) {
      if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) continue;
      const id = output.key
        ? String(output.key) + ":" + String(output.amountAtomic)
        : transfer.txid + ":" + output.index;
      if (displayedOutputs.has(id)) continue;
      displayedOutputs.add(id);
      displayTotal += BigInt(output.amountAtomic);
      contributed = true;
    }
    if (contributed) displayed.push(transfer);
  }
  // THE SEEN AMOUNT INCLUDES EVERY TRANSFER THE READ FOUND, whatever its state. A second part in the pool or still
  // confirming is money on its way, not a reason to report the payment as short. A single unverified amount makes
  // the total unknown: the reader must not invent a zero or a partial sum.
  let seenTotal = 0n;
  let seenKnown = true;
  const seenAllOutputs = new Set();
  for (const transfer of transfers) {
    for (const output of transfer.outputs || []) {
      if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) {
        seenKnown = false;
        continue;
      }
      const id = output.key
        ? String(output.key) + ":" + String(output.amountAtomic)
        : transfer.txid + ":" + output.index;
      if (seenAllOutputs.has(id)) continue;
      seenAllOutputs.add(id);
      seenTotal += BigInt(output.amountAtomic);
    }
  }
  // THE AGREED TOTAL IS AVAILABLE EVEN WHEN THE READ IS INCOMPLETE. It is not a displayed amount: it is the
  // verified sum of the transfers the operator quorum agreed on, and lets a decision distinguish a full payment
  // from dust without turning `amountAtomic` back into a number on an unknown read.
  let agreedTotal = 0n;
  let agreedKnown = true;
  const agreedOutputs = new Set();
  for (const transfer of transfers) {
    if (transfer.agreed !== true) continue;
    for (const output of transfer.outputs || []) {
      if (!output.amountVerified || output.amountAtomic === null || output.amountAtomic === undefined) {
        agreedKnown = false;
        continue;
      }
      const id = output.key
        ? String(output.key) + ":" + String(output.amountAtomic)
        : transfer.txid + ":" + output.index;
      if (agreedOutputs.has(id)) continue;
      agreedOutputs.add(id);
      agreedTotal += BigInt(output.amountAtomic);
    }
  }
  const amountAccepted =
    rule === "at-least"
      ? total >= expectedAtomic
      : rule === "exact"
        ? total === expectedAtomic
        : total >= expectedAtomic && total <= saleLimit;
  const seenByAmount =
    amountAccepted && (rule === "at-least" || transfers.every((transfer) => transfer.agreed === true));
  const unagreed = transfers.some((transfer) => transfer.agreed !== true);
  const poolHit = transfers.find((transfer) => transfer.pool);
  const completedOperators = recovery.completedOperators || [];
  const requiredOperators = Number(recovery.requiredOperators) || 2;
  const quorate = completedOperators.length >= requiredOperators;
  const topMoved = recovery.topMoved === true;
  const busy = recovery.busy === true;
  // A DERIVATION REFUSAL WITHOUT A SECOND CLEAN OPERATOR IS AN UNKNOWN READ, not pending or absent. The point may
  // belong to our address and the refusing node could be hiding it.
  const refusalUnknown = (recovery.pointRefusals || []).some(isDerivationRefusal) && !quorate;
  const seen = seenByAmount && (recovery.complete === true || (rule === "at-least" && quorate));
  // ABSENCE IS THE STRONGEST ANSWER: it lets a buyer take the ETH back. It is allowed only when every configured
  // operator finished the range (and the pool, while the window is open), and there are enough operators to form a
  // quorum. A failing third operator or a one-node read must leave the answer unknown, never absent.
  const absent =
    transfers.length === 0 &&
    !poolHit &&
    recovery.complete === true &&
    recovery.topsEqual === true &&
    !topMoved &&
    !recovery.poolIncomplete &&
    !busy &&
    quorate;
  const lockedTransfer = source.find((transfer) => transfer.locked === true) || null;
  const need = Number(recovery.minConfirmations) || 1;
  const confirming = source.some(
    (transfer) => !transfer.pool && !transfer.confirmed && Number(transfer.confirmations) < need,
  );
  let state;
  if (seen) state = "arrived";
  else if (poolHit) state = "pool";
  else if (
    recovery.complete !== true ||
    (transfers.length === 0 && (recovery.topsEqual !== true || topMoved)) ||
    refusalUnknown
  )
    state = "unknown";
  else if (source.length === 0) state = "pending";
  else if (rule !== "at-least" && unagreed) state = "unknown";
  else if (lockedTransfer) state = "locked";
  else if (confirming) state = "confirming";
  else if (agreed.length === 0) state = rule === "exact" ? "unknown" : "one-node";
  else if (total < expectedAtomic) state = "short";
  else if ((rule === "exact" && total > expectedAtomic) || (rule === SALE_AMOUNT_RULE && total > saleLimit))
    state = "over";
  else state = "pending";
  // A BUSY NODE MAY BE HIDING THE REST OF THE PAYMENT. A shown partial amount is not a short payment while any
  // answer said busy; keep the visible transfer figures but do not conclude the short state.
  if (busy && state === "short") state = "unknown";
  // A KEPT ANSWER IS THE WHOLE PAYMENT BEFORE THE CONFIRMATION COUNT IS MET. The operators must agree on every
  // transfer, every output amount must be verified, no output may be locked, and the agreed sum must meet the same
  // amount rule as an arrived answer. Confirmations are deliberately absent from this test: the withdrawal check
  // reads the live chain later.
  const allAgreed = transfers.length > 0 && transfers.every((transfer) => transfer.agreed === true);
  const allOutputsVerified =
    allAgreed &&
    transfers.every(
      (transfer) =>
        Array.isArray(transfer.outputs) &&
        transfer.outputs.length > 0 &&
        transfer.outputs.every(
          (output) =>
            output &&
            output.amountVerified === true &&
            output.amountAtomic !== null &&
            output.amountAtomic !== undefined,
        ),
    );
  const anyLocked = transfers.some(
    (transfer) => transfer.locked === true || (transfer.unlock && transfer.unlock.locked === true),
  );
  const paymentAccepted =
    seenKnown &&
    allOutputsVerified &&
    (rule === "at-least"
      ? seenTotal >= expectedAtomic
      : rule === "exact"
        ? seenTotal === expectedAtomic
        : seenTotal >= expectedAtomic && seenTotal <= saleLimit);
  const keep =
    !refusalUnknown &&
    allAgreed &&
    allOutputsVerified &&
    !anyLocked &&
    (recovery.complete === true || (rule === "at-least" && quorate)) &&
    paymentAccepted &&
    (state === "pool" || state === "confirming");
  const answer = chosen.length ? chosen : displayed.length ? displayed : source;
  const answerTotal = chosen.length ? total : displayTotal;
  const comparison =
    seen && rule === "exact"
      ? "exact"
      : answerTotal === expectedAtomic
        ? "exact"
        : answerTotal < expectedAtomic
          ? "short"
          : "over";
  const outputs = [];
  const outputKeys = new Set();
  for (const transfer of keep ? agreed : answer) {
    for (const output of transfer.outputs || []) {
      const id = output.key
        ? String(output.key) + ":" + String(output.amountAtomic)
        : transfer.txid + ":" + output.index;
      if (outputKeys.has(id)) continue;
      outputKeys.add(id);
      outputs.push({ ...output, txid: transfer.txid, height: transfer.height, blockHash: transfer.blockHash });
    }
  }
  const first = answer[0] || poolHit || null;
  // A NUMBER THAT DEPENDS ON AN UNREAD OR UNVERIFIED PART IS UNKNOWN, NOT ZERO. The state already says so; the
  // figures must not contradict it with an amount or a shortfall from a read that did not finish.
  const figuresKnown = state !== "unknown" && (recovery.complete === true || (rule === "at-least" && quorate));
  const boundToHeight = recovery.toHeight === undefined ? (request.toHeight ?? null) : recovery.toHeight;
  return {
    seen,
    state,
    absent,
    busy,
    ...(recovery.poolIncomplete ? { poolIncomplete: recovery.poolIncomplete } : {}),
    // True when this answer has the whole agreed payment, verified and unlocked, before the confirmation count is
    // met. A client stores the latest answer with keep:true and passes it to readWithdrawalCheck.
    keep,
    // A VERDICT IS BOUND TO THE SWAP IT WAS READ FOR. The withdrawal check refuses a record whose address, network
    // or closed range differs from its own request; keeping the fields here is what makes that comparison possible.
    address: request.address,
    network: recovery.network ?? request.network ?? null,
    fromHeight: recovery.fromHeight ?? fromHeight,
    toHeight: boundToHeight,
    completedOperators: absent ? completedOperators : undefined,
    txid: figuresKnown && first ? first.txid : null,
    height: figuresKnown && first ? first.height : null,
    blockHash: figuresKnown && first ? first.blockHash : null,
    amountAtomic: figuresKnown ? answerTotal.toString() : null,
    // The signed amount and the agreed sum are not display figures: they stay available on an incomplete read so
    // a consumer can decide whether a payment it already sees is full, without a second provider read.
    signedAtomic: expectedAtomic.toString(),
    agreedAtomic: agreedKnown ? agreedTotal.toString() : null,
    countedAtomic: figuresKnown ? total.toString() : null,
    seenAtomic: figuresKnown && seenKnown ? seenTotal.toString() : null,
    amountVerified:
      figuresKnown &&
      (keep
        ? allOutputsVerified
        : answer.length > 0 &&
          answer.every((transfer) => transfer.outputs.every((output) => output.amountVerified === true))),
    amountRule: rule,
    amountComparison: figuresKnown ? comparison : null,
    shortfallAtomic: figuresKnown && answerTotal < expectedAtomic ? (expectedAtomic - answerTotal).toString() : null,
    overageAtomic:
      figuresKnown && answerTotal > expectedAtomic
        ? (answerTotal - expectedAtomic).toString()
        : figuresKnown && rule === SALE_AMOUNT_RULE && answerTotal === expectedAtomic
          ? "0"
          : null,
    confirmations:
      figuresKnown && answer.length ? Math.min(...answer.map((transfer) => Number(transfer.confirmations))) : null,
    needConfirmations: recovery.minConfirmations,
    tip: recovery.tip,
    topMoved,
    operators: [...new Set(answer.flatMap((transfer) => transfer.operators || []))],
    checked: recovery.checked,
    failed: recovery.failed,
    pointRefusals: recovery.pointRefusals,
    outputs: figuresKnown ? outputs : [],
    transfers,
    locked: lockedTransfer !== null,
    unlock: lockedTransfer ? lockedTransfer.unlock : null,
    agreedBy: answer.flatMap((transfer) => transfer.agreedBy || []),
    operatorAnswers: operatorAnswersOf(recovery, chosen.length ? chosen : answer.slice(0, 1)),
  };
}

/**
 * THE RECOVERY READ. Unlike `verifyArrival`, it has no expected amount and never calls a short transfer a refusal:
 * it returns every matching transfer from the order's start height, including a transfer still in the pool. Each
 * transfer carries its verified outputs and the operators that agreed on the same observation. A transfer seen by
 * one operator is returned with `agreed: false`; a recovery UI must decide whether to wait for the second operator.
 */
export async function verifyRecovery(request) {
  if (!request || typeof request !== "object") throw new SdkError("bad-input", { field: "request" });
  const nodes = normalizeNodes(request.nodes);
  const primaryNode = nodes[0];
  if (!isStr(request.address)) throw new SdkError("bad-input", { field: "address" });
  if (request.viewSecret === undefined || request.viewSecret === null)
    throw new SdkError("bad-input", { field: "viewSecret" });
  if (request.spendPub !== undefined && request.spendPub !== null && !isStr(request.spendPub))
    throw new SdkError("bad-input", { field: "spendPub" });
  const fromHeight = intOf(request.fromHeight);
  if (fromHeight === null || fromHeight < 0) throw new SdkError("bad-input", { field: "fromHeight" });
  const toHeight = request.toHeight === null || request.toHeight === undefined ? null : intOf(request.toHeight);
  if (request.toHeight !== null && request.toHeight !== undefined && (toHeight === null || toHeight < fromHeight)) {
    throw new SdkError("bad-input", { field: "toHeight" });
  }
  const minConfirmations = Math.max(1, intOf(request.minConfirmations) ?? 1);
  const fetchImpl = typeof request.fetch === "function" ? request.fetch : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetch" });
  const nowSec = Number.isFinite(Number(request.nowSec)) ? Number(request.nowSec) : Math.floor(Date.now() / 1000);
  const timeoutMs =
    Number.isFinite(Number(request.timeoutMs)) && Number(request.timeoutMs) > 0 ? Number(request.timeoutMs) : 20000;
  const signal = request.signal && typeof request.signal.addEventListener === "function" ? request.signal : null;
  const checkpoint = request.checkpoint && typeof request.checkpoint === "object" ? request.checkpoint : null;
  const onProgress = typeof request.onProgress === "function" ? request.onProgress : null;
  const bound = engine.xmrScan.watchedAddressVerdict({
    address: request.address,
    viewSecret: request.viewSecret,
    spendPub: request.spendPub,
  });
  if (!bound.ok) {
    if (bound.code === "bad-input")
      throw new SdkError("bad-input", { field: bound.field || "address", why: bound.why });
    throw new SdkError(bound.code, { field: bound.field || "address", address: request.address });
  }
  const watched = { address: request.address, viewSecret: bound.viewSecret, spendPub: bound.spendPub };
  const spendPub = bound.spendPub;
  const addressNetwork = bound.keys && bound.keys.network ? bound.keys.network : null;
  // THE REQUEST'S NETWORK IS A CALLER CLAIM, CHECKED BEFORE ANY NODE. A mismatch must be a named input refusal, not
  // a node failure caught inside the loop (the quorum itself is derived from this value).
  if (
    request.network !== undefined &&
    request.network !== null &&
    addressNetwork &&
    request.network !== addressNetwork
  ) {
    throw new SdkError("bad-input", { field: "network", why: "address-network-mismatch" });
  }

  const tracked = normalizeKeyImages(request.keyImages);
  const live = [];
  const failed = [];
  const busyByUrl = new Set();
  const operatorAnswers = new Map(nodes.map((node) => [operatorAnswerKey(node), blankOperatorAnswer(node)]));
  const answerFor = (node) => operatorAnswers.get(operatorAnswerKey(node));
  for (const node of nodes) {
    try {
      const info = await getInfo(node, fetchImpl, timeoutMs, { allowBusy: true });
      if (info.busy === true) busyByUrl.add(node.url);
      live.push({ node, info });
    } catch (error) {
      const failure = failureOf(error, node);
      failed.push(failure);
      const answer = answerFor(node);
      answer.outcome = "failed";
      answer.code = failure.code;
    }
  }
  if (!live.length) throw new SdkError("xmr-no-nodes", { tried: nodes.map((n) => n.url), nodes: failed });
  const checked = live.map((entry) => ({
    url: entry.node.url,
    operator: entry.node.operator,
    height: entry.info.height,
    synchronized: entry.info.synced,
    busy: entry.info.busy === true || busyByUrl.has(entry.node.url),
  }));
  // ABSENCE NEEDS ONE TOP, NOT MERELY TWO COMPLETED WALKS. A witness one or two blocks behind reads its own top
  // and is a valid operator for a payment, but it has not seen the primary's last block: it cannot prove that no
  // transfer sits there. A payment answer stays complete; an empty answer becomes unknown until the tops agree.
  const syncedHeights = checked
    .filter((entry) => entry.synchronized === true)
    .map((entry) => Number(entry.height))
    .filter((height) => Number.isFinite(height));
  const topsEqual = syncedHeights.length > 0 && syncedHeights.every((height) => height === syncedHeights[0]);
  // THE PRIMARY IS THE FIRST CONFIGURED NODE. A witness that happens to answer first is never promoted and never
  // receives the exact-start walk or key images; without the primary the read is incomplete.
  const primaryLive = live.find((entry) => entry.node === primaryNode);
  const observedNetwork =
    primaryLive && primaryLive.info.nettype
      ? primaryLive.info.nettype
      : addressNetwork || (live.find((entry) => isStr(entry.info.nettype)) || {}).info?.nettype;
  const earlyNetwork = isStr(request.network) ? request.network : observedNetwork;
  const earlyRequired = earlyNetwork === "mainnet" ? 3 : 2;
  // A DOWN PRIMARY IS NOT PROMOTED. `at-least` may still settle on witnesses that each finished their own range, so
  // a witness-only read is allowed when enough of them are present; absence and `exact` still require the primary.
  // With fewer witnesses than the quorum the read stays the old incomplete answer and no witness is walked.
  const witnessCandidates = live.filter((entry) => entry.node !== primaryNode && entry.info.synced === true);
  if (!primaryLive && witnessCandidates.length < earlyRequired) {
    return {
      state: "none",
      transfers: [],
      tip: null,
      fromHeight,
      toHeight,
      minConfirmations,
      complete: false,
      completedOperators: [],
      spends: [],
      spendsDisagreements: [],
      ...UNKNOWN_TOTALS,
      availableAtomic: null,
      availableSource: null,
      network: earlyNetwork,
      operatorReads: [...operatorAnswers.values()],
      requiredOperators: earlyRequired,
      busy: busyByUrl.size > 0,
      checked,
      failed,
    };
  }
  const tip = primaryLive
    ? primaryLive.info.height
    : Math.max(...live.filter((entry) => entry.info.synced === true).map((entry) => Number(entry.info.height) || 0));
  const top = Math.max(0, tip - 1);
  const network = isStr(request.network) ? request.network : observedNetwork;
  if (!isStr(network)) throw new SdkError("bad-input", { field: "network" });
  const requiredOperators = network === "mainnet" ? 3 : 2;
  const observations = new Map();
  const spendMap = new Map();
  // A CONFIGURED NODE THAT DID NOT ANSWER `get_info` IS NOT PART OF A COMPLETE READ. `at-least` may still settle on
  // the operator quorum; `exact` and absence may not.
  let complete = failed.length === 0;
  let topMoved = false;
  let poolIncomplete = null;
  const onNodeBusy = (node) => {
    busyByUrl.add(node.url);
  };
  const poolBudget =
    request._poolBudget && typeof request._poolBudget === "object" ? request._poolBudget : makePoolBudget();
  const completedOperators = new Set();
  const refusedOperators = new Set();
  const pointRefusals = [];
  let availableAtomic = null;
  let primarySpends = [];

  for (let index = 0; index < live.length; index += 1) {
    const { node, info } = live[index];
    const isPrimary = node === primaryNode;
    if (!info.synced) {
      failed.push({ url: node.url, operator: node.operator, code: "stale", why: "not-synchronized" });
      const answer = answerFor(node);
      answer.outcome = "failed";
      answer.code = "stale";
      complete = false;
      continue;
    }
    // A WITNESS WITHIN TWO BLOCKS OF THE PRIMARY IS PROPAGATION, NOT A LAG. It is read to the lower of the two
    // tops, so its own confirmations are honest and its observations can agree with the primary. A witness three
    // or more blocks below is still behind; one three or more blocks above still leaves the read unknown.
    if (primaryLive && !isPrimary) {
      const distance = Number(info.height) - Number(tip);
      if (distance > TOP_TOLERANCE) {
        failed.push({ url: node.url, operator: node.operator, code: "stale", why: "witness-ahead" });
        const answer = answerFor(node);
        answer.outcome = "failed";
        answer.code = "stale";
        complete = false;
        continue;
      }
      if (distance < -TOP_TOLERANCE) {
        failed.push({ url: node.url, operator: node.operator, code: "stale", why: "witness-behind" });
        const answer = answerFor(node);
        answer.outcome = "failed";
        answer.code = "stale";
        complete = false;
        continue;
      }
    }
    // EVERY WITNESS IS READ TO THE LOWER OF ITS OWN TOP AND THE PRIMARY'S. A witness one or two blocks ahead is
    // read to the primary's top; a witness one or two behind is read to its own top and cannot invent a block.
    // Without the primary each witness is read to its own top, so a witness-only `at-least` can settle.
    const witnessTop = Math.max(0, Number(info.height) - 1);
    const nodeTop = primaryLive ? Math.min(top, witnessTop) : witnessTop;
    let read;
    let poolComplete = true;
    try {
      const common = {
        address: request.address,
        viewSecret: request.viewSecret,
        spendPub,
        fromHeight,
        toHeight,
        minConfirmations,
        network,
        nowSec,
        timeoutMs,
        idleTimeoutMs: request.idleTimeoutMs ?? request.timeoutMs,
        fetch: fetchImpl,
        spentStatus: request.spentStatus,
        blockRead: request.blockRead,
        _poolBudget: poolBudget,
        _allowBusy: true,
        _onBusy: () => onNodeBusy(node),
      };
      // THE WITNESS NEVER GETS KEY IMAGES. Its job is agreement on the block data; spent status belongs to the
      // trusted primary node. `spentStatus: false` reaches this read too, so a caller that opted out sends none.
      read = isPrimary
        ? await readRecovery({
            ...common,
            node,
            keyImages: request.keyImages,
            checkpoint,
            onProgress,
            signal,
            strictTop: true,
          })
        : await readRecoveryWitness({ ...common, node, tipHeight: nodeTop, onProgress, signal });
    } catch (error) {
      if (signal && signal.aborted) throw error;
      if (error && error.caller) throw error;
      const failure = failureOf(error, node);
      failed.push(failure);
      const answer = answerFor(node);
      answer.outcome = "failed";
      answer.code = failure.code;
      complete = false;
      continue;
    }
    const nodeTransfers = [...read.transfers];
    if (read.poolIncomplete) {
      poolComplete = false;
      poolIncomplete = poolIncomplete || read.poolIncomplete;
    }
    let poolFailure = null;
    if (!isPrimary && !(toHeight !== null && toHeight < top)) {
      try {
        const pool = await scanRecoveryPoolState(node, {
          watched,
          tracked,
          tip: nodeTop,
          nowSec,
          fetchImpl,
          timeoutMs,
          poolBudget,
        });
        if (pool.poolIncomplete) {
          poolComplete = false;
          poolIncomplete = poolIncomplete || pool.poolIncomplete;
        } else {
          for (const transfer of pool.transfers) {
            nodeTransfers.push(transfer);
            if (!observations.has(transfer.txid)) observations.set(transfer.txid, []);
            observations.get(transfer.txid).push(transfer);
          }
          addSpends(spendMap, pool.spends);
          if (Array.isArray(read.pointRefusals)) read.pointRefusals.push(...(pool.refusals || []));
        }
      } catch (error) {
        failed.push({ ...failureOf(error, node), why: "pool-read" });
        complete = false;
        poolComplete = false;
        poolFailure = "pool-read";
      }
      // A WITNESS HAS TO SAY ITS POOL ANSWER STILL MATCHED ITS OWN TIP. The pool request is the moment a block can
      // be mined after the walk and before the verdict. An empty pool with a raised top means the witness could have
      // missed the block's payment; the combined answer must not call that absence. The tip is read after the pool
      // on every witness, whether or not this read found a transfer: skipping it when a payment was found made the
      // number of requests to that node depend on the payment. The flag itself keeps its old meaning and is set
      // only for an empty read, so a found transfer returns the same topMoved value as before.
      if (!poolFailure) {
        try {
          const after = await getInfo(node, fetchImpl, timeoutMs, { signal, allowBusy: true });
          if (after.busy === true) onNodeBusy(node);
          if (nodeTransfers.length === 0 && Number(after.height) > Number(info.height)) topMoved = true;
        } catch (error) {
          if (signal && signal.aborted) throw error;
          if (nodeTransfers.length === 0) topMoved = true;
        }
      }
    }
    const answer = answerFor(node);
    const readFailures = Array.isArray(read.failed) ? read.failed : [];
    if (poolFailure) {
      // THE BLOCK WALK IS NOT THE WHOLE ANSWER: a pool read that failed leaves the operator unable to say it
      // found nothing, even when its block range was empty.
      answer.outcome = "failed";
      answer.code = poolFailure;
      const named = nodeTransfers[0]?.txid || null;
      if (named) {
        answer.txid = named;
        answer.namedTxid = named;
      }
    } else if (read.complete !== true) {
      const failure = readFailures[0] || null;
      if (failure) {
        answer.outcome = "failed";
        answer.code = failure.code || "network";
        if (nodeTransfers.length) {
          answer.txid = nodeTransfers[0].txid;
          answer.namedTxid = nodeTransfers[0].txid;
        }
      } else {
        // A PARTIAL READ WITHOUT A NAMED FAILURE CANNOT BE CALLED EMPTY. It is an unanswered operator, not a node
        // that looked and found nothing.
        answer.outcome = "unknown";
      }
    } else if (!nodeTransfers.length) {
      // A COMPLETE READ WITH NO TRANSFER IS NOT ALWAYS AN EMPTY RANGE. A derivation refusal means the scanner
      // could not rule out a payment hid in that transaction; the row must name the refusal, not report that
      // this operator saw nothing. The combined verdict already treats the same refusal as unproven.
      const refusal = (Array.isArray(read.pointRefusals) ? read.pointRefusals : []).find(isDerivationRefusal);
      if (refusal) {
        answer.outcome = "failed";
        answer.code = refusal.code || "xmr-point-invalid";
        if (refusal.txid) {
          answer.txid = refusal.txid;
          answer.namedTxid = refusal.txid;
        }
      } else {
        answer.outcome = "saw-nothing";
      }
    } else {
      answer.outcome = "saw";
      answer.transfers = nodeTransfers.map((transfer) => ({
        txid: transfer.txid,
        amountAtomic: transfer.amountAtomic,
        confirmations: transfer.confirmations,
        pool: transfer.pool === true,
        locked: transfer.locked === true,
        height: transfer.height,
      }));
      const first = nodeTransfers[0];
      answer.txid = first.txid;
      answer.amountAtomic = first.amountAtomic;
      answer.confirmations = first.confirmations;
      answer.pool = first.pool === true;
      answer.locked = first.locked === true;
    }
    if (!poolComplete && nodeTransfers.length === 0 && answer.outcome === "saw-nothing") {
      answer.outcome = "unknown";
      answer.code = "pool-budget";
    }
    for (const transfer of read.transfers) {
      if (!observations.has(transfer.txid)) observations.set(transfer.txid, []);
      observations.get(transfer.txid).push(transfer);
    }
    if (isPrimary) primarySpends = read.spends || [];
    addSpends(spendMap, read.spends || []);
    if (availableAtomic === null && read.availableAtomic !== null && read.availableAtomic !== undefined) {
      availableAtomic = read.availableAtomic;
    }
    failed.push(...(read.failed || []));
    const readRefusals = Array.isArray(read.pointRefusals) ? read.pointRefusals : [];
    pointRefusals.push(...readRefusals);
    if (read.complete !== true) complete = false;
    else if (readRefusals.some(isDerivationRefusal)) {
      refusedOperators.add(node.operator);
      // A MALFORMED TRANSACTION KEY IN A DIFFERENT TRANSACTION IS NOT A FAILED PAYMENT READ. The operator
      // completed the range and saw the payment; the refusal stays named for the no-payment / absence decision,
      // but it must not erase an agreed payment's figures or its quorum.
      if (read.transfers.length > 0) completedOperators.add(node.operator);
    } else if (poolComplete) completedOperators.add(node.operator);
  }

  const transfers = [];
  for (const [txid, list] of observations) {
    // A TRANSFER IS AGREED ONLY ON THE SAME OBSERVATION. Different blocks, outputs, amounts or unlock states are
    // separate observations, not a majority vote that hides a lie.
    const groups = new Map();
    for (const observation of list) {
      const key = JSON.stringify({
        height: observation.height,
        blockHash: observation.blockHash,
        outputs: observation.outputs,
        amountAtomic: observation.amountAtomic,
        amountVerified: observation.amountVerified,
        locked: observation.locked,
        pool: observation.pool,
        unlock: observation.unlock
          ? {
              locked: observation.unlock.locked,
              untilHeight: observation.unlock.untilHeight ?? null,
              untilTime: observation.unlock.untilTime ?? null,
            }
          : null,
      });
      if (!groups.has(key)) groups.set(key, { observation, nodes: [] });
      groups.get(key).nodes.push(observation);
    }
    const ranked = [...groups.values()].sort(
      (a, b) =>
        b.nodes.length - a.nodes.length || String(a.observation.operator).localeCompare(String(b.observation.operator)),
    );
    const best = ranked[0];
    const operators = [...new Set(best.nodes.map((entry) => entry.operator))];
    const confirmations = Math.min(...best.nodes.map((entry) => Number(entry.confirmations)));
    transfers.push({
      txid,
      height: best.observation.height,
      blockHash: best.observation.blockHash,
      pool: best.observation.pool,
      confirmations,
      confirmed: confirmations >= minConfirmations && !best.observation.pool,
      amountAtomic: best.observation.amountAtomic,
      amountVerified: best.observation.amountVerified,
      outputs: best.observation.outputs,
      locked: best.observation.locked,
      unlock: best.observation.unlock,
      operators,
      agreed: operators.length >= requiredOperators,
      agreedBy: best.nodes.map((entry) => ({
        url: entry.url,
        operator: entry.operator,
        confirmations: entry.confirmations,
      })),
      disagreements:
        ranked.length > 1
          ? ranked.slice(1).map((entry) => ({
              operators: [...new Set(entry.nodes.map((node) => node.operator))],
              amountAtomic: entry.observation.amountAtomic,
            }))
          : [],
    });
  }
  transfers.sort(
    (a, b) =>
      (a.height === null ? Number.MAX_SAFE_INTEGER : a.height) -
        (b.height === null ? Number.MAX_SAFE_INTEGER : b.height) || String(a.txid).localeCompare(String(b.txid)),
  );

  const spends = [...spendMap.values()];
  const primarySpendSet = new Set(primarySpends.map((spend) => spend.keyImage));
  const spendsDisagreements = spends.filter((spend) => !primarySpendSet.has(spend.keyImage));
  // A DERIVATION REFUSAL THAT NO OTHER OPERATOR COVERED IS AN UNKNOWN RANGE. One clean operator is enough to
  // disprove a false absence, but it is not enough to make an empty read complete when another operator could not
  // derive the outputs at all.
  const blockingRefusals = pointRefusals.filter(isDerivationRefusal);
  const refusalUnresolved = blockingRefusals.length > 0 && refusedOperators.size > 0 && completedOperators.size === 0;
  if (refusalUnresolved) failed.push(...blockingRefusals);
  const completeVerdict = complete && spendsDisagreements.length === 0 && !refusalUnresolved;
  for (const entry of checked) entry.busy = entry.busy === true || busyByUrl.has(entry.url);
  const busy = busyByUrl.size > 0;
  // A BUSY NODE LEAVES THE SPENT ANSWER UNKNOWN. The shown payment stays in `transfers`, but the spent/unspent
  // window totals and `availableAtomic` are withheld when spending was actually checked.
  const spentBusy = busy && request.spentStatus !== false && tracked.provided && tracked.byImage.size > 0;
  // A SPEND ONLY A WITNESS SAW IS NOT A SETTLED FIGURE. The same conservatism that withholds `availableAtomic`
  // makes the window totals unknown rather than including a disputed spend.
  const totals =
    spentBusy || !completeVerdict
      ? { receivedAtomic: null, spentAtomic: null, unspentAtomic: null, withdrawalState: "unknown" }
      : recoveryTotals(transfers, tracked, spends);
  const availableForVerdict = !spentBusy && !spendsDisagreements.length ? availableAtomic : null;
  // A WITNESS-ONLY READ CAN SETTLE `at-least`, BUT IT IS NOT THE PRIMARY'S READY STATE. The ready mark stays with the
  // primary and the required operators; without the primary the caller gets the transfers, not a ready verdict.
  const ready =
    primaryLive !== undefined &&
    completedOperators.size >= requiredOperators &&
    transfers.some((transfer) => transfer.agreed && transfer.confirmed && !transfer.locked);
  const agreed = transfers.some((transfer) => transfer.agreed);
  return {
    state: ready ? "ready" : agreed ? "pending" : transfers.length ? "one-node" : "none",
    transfers,
    tip,
    fromHeight,
    toHeight,
    minConfirmations,
    network,
    requiredOperators,
    complete: completeVerdict,
    topsEqual,
    topMoved,
    busy,
    ...(poolIncomplete ? { poolIncomplete } : {}),
    completedOperators: [...completedOperators],
    spends,
    spendsDisagreements,
    ...totals,
    availableAtomic: availableForVerdict,
    availableSource:
      !spentBusy && availableForVerdict !== null && primaryLive
        ? { url: primaryLive.node.url, operator: primaryLive.node.operator }
        : null,
    checked,
    failed,
    operatorReads: [...operatorAnswers.values()],
    pointRefusals,
  };
}

/**
 * IS THERE STILL TIME FOR THE CONFIRMATIONS? Ten confirmations of Monero are about twenty minutes, and the ready
 * deadline does not move. If less than that is left, the client must NAME it and not start - waiting silently would
 * start a trade that cannot be finished in time. Returns seconds left; refuses with `xmr-too-late` otherwise.
 */
export function assertTimeForConfirmations({
  readyBySec,
  nowSec,
  minConfirmations,
  blockTimeSec,
  minLeadSec = null,
} = {}) {
  const readyBy = Number(readyBySec);
  const now = Number.isFinite(Number(nowSec)) ? Number(nowSec) : Math.floor(Date.now() / 1000);
  const count = Math.max(1, intOf(minConfirmations) ?? 1);
  const block = Number.isFinite(Number(blockTimeSec)) && Number(blockTimeSec) > 0 ? Number(blockTimeSec) : 120;
  if (!Number.isFinite(readyBy) || readyBy <= 0) return null; // no deadline known - nothing to compare against
  // THE NODE'S LEAD WINS WHEN IT IS LONGER. A maker that advertises a 2400 s minimum cannot be paid in the old
  // 1200 s; the client uses the longer of the two so its own confirmations and the maker's settlement both fit.
  const nodeLead = Number.isFinite(Number(minLeadSec)) && Number(minLeadSec) > 0 ? Number(minLeadSec) : 0;
  const needSec = Math.max(count * block, nodeLead);
  const leftSec = Math.floor(readyBy - now);
  if (leftSec < needSec)
    throw new SdkError("xmr-too-late", { needSec, leftSec, minConfirmations: count, readyBy: Math.floor(readyBy) });
  return leftSec;
}
