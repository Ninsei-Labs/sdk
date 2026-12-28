// THE PAGE-SIDE HALF OF THE RECOVERY WORKER.
//
// The scan is the only part that is moved: the worker owns the block walk, its JSON parsing and, by default, the
// node requests. A caller-supplied fetch stays on the page and is called through a bridge; the worker's native
// fetch is used when there is none. The page keeps the caller's progress callback and checkpoint storage.
/* global Worker, importScripts */
import { SdkError } from "./errors.mjs";
import {
  clearRecoveryPageMemory,
  exportRecoveryPageMemory,
  mergeRecoveryPageMemory,
  readRecovery,
  recoveryPageMemoryTransferList,
} from "./xmr-arrival.mjs";

let requestSequence = 0;
// ONE PREPARED WORKER MAY WAIT BETWEEN CALLS. A recovery page can pay the worker's compile cost while the person
// is still reading the page; the next read takes it instead of starting a new thread in the click handler.
let preparedWorker = null;
let preparingWorker = null;

// A page has `Worker` and no `importScripts`; a worker has `importScripts`. This keeps the core free of DOM names.
const browserWorker = () => typeof Worker === "function" && typeof importScripts === "undefined";

const createWorker = (workerUrl) => {
  if (workerUrl !== undefined && workerUrl !== null && workerUrl !== "") {
    return new Worker(workerUrl instanceof URL ? workerUrl : String(workerUrl));
  }
  // KEEP THE LITERAL INLINE. Vite/Astro recognise this exact `new Worker(new URL(...))` shape and bundle the worker;
  // hoisting the URL into a variable makes them copy the unbundled source as a plain asset. esbuild/other exporters
  // that do not understand it use the explicit `workerUrl` option instead.
  return new Worker(new URL("./sdk-recovery-worker.js", import.meta.url));
};

/**
 * START THE RECOVERY WORKER BEFORE THE FIRST READ.
 *
 * The worker's compile cost is real but can be paid while a recovery screen is idle. This returns `true` when a
 * worker is ready, `false` when the platform has no worker or the worker did not load; a later read falls back to
 * the direct path. It is deliberately only one worker per page: a second call reuses the first.
 */
export async function prepareRecoveryWorker(options = {}) {
  if (!browserWorker()) return false;
  if (preparedWorker) return true;
  if (preparingWorker) return preparingWorker;
  const settings = options && typeof options === "object" ? options : {};
  preparingWorker = (async () => {
    let worker;
    try {
      worker = createWorker(settings.workerUrl);
    } catch {
      return false;
    }
    const ready = await new Promise((resolve) => {
      let timer = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
      };
      timer = setTimeout(() => {
        cleanup();
        worker.terminate();
        resolve(false);
      }, 15000);
      worker.onmessage = ({ data }) => {
        if (data && data.type === "ready") {
          cleanup();
          resolve(true);
        }
      };
      worker.onerror = () => {
        cleanup();
        worker.terminate();
        resolve(false);
      };
      worker.onmessageerror = () => {
        cleanup();
        worker.terminate();
        resolve(false);
      };
    });
    if (!ready) return false;
    preparedWorker = worker;
    return true;
  })().finally(() => {
    preparingWorker = null;
  });
  return preparingWorker;
}

const takePreparedWorker = () => {
  const worker = preparedWorker;
  preparedWorker = null;
  return worker;
};

const errorFrom = (error) => {
  if (error && typeof error === "object" && typeof error.code === "string") {
    return new SdkError(error.code, error.params || {});
  }
  return new Error(String((error && error.message) || error || "recovery worker failed"));
};

// A CALLER BUG IS A BAD INPUT, NOT A NODE FAILURE. The direct path wraps a throwing progress or checkpoint
// callback this way; the bridge keeps the same shape when the callback runs on this side of the thread.
const callbackFailure = (field, cause) => {
  const error = new SdkError("bad-input", { field, why: "callback-failed" });
  error.caller = true;
  error.cause = cause;
  return error;
};

/**
 * READ RECOVERY OFF THE EVENT LOOP WHEN THE HOST IS A BROWSER.
 *
 * The public surface and the answer are the same as `readRecovery`. Without a caller fetch the worker uses its
 * native fetch; with one, requests go through the page's fetch so a configured transport and its headers still
 * apply. A caller's abort signal is forwarded to the worker as a signal-shaped message. If the worker cannot load,
 * the direct read is used instead.
 */
function runRecoveryWithWorker(request) {
  if (!browserWorker() || !request || typeof request !== "object") return readRecovery(request);
  const checkpoint = request.checkpoint && typeof request.checkpoint === "object" ? request.checkpoint : null;
  let checkpointRecord = null;
  if (checkpoint && typeof checkpoint.read === "function") {
    try {
      checkpointRecord = checkpoint.read();
    } catch {
      return readRecovery(request);
    }
  }
  const { fetch: fetchImpl, checkpoint: _checkpoint, onProgress, signal, workerUrl, ...wire } = request;
  const requestId = `recovery-${++requestSequence}`;
  let settled = false;
  let ready = false;
  let started = false;
  const fetchControllers = new Map();
  const pendingCallbacks = new Set();
  let worker = takePreparedWorker();
  if (worker) {
    // THE PREPARED WORKER ALREADY ANSWERED `ready`; no second handshake is needed.
    ready = true;
  } else {
    try {
      worker = createWorker(workerUrl);
    } catch {
      return readRecovery(request);
    }
  }
  return new Promise((resolve, reject) => {
    const clearCallerSignal = () => {
      if (signal && typeof signal.removeEventListener === "function")
        signal.removeEventListener("abort", onCallerAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearCallerSignal();
      for (const controller of fetchControllers.values()) controller.abort();
      fetchControllers.clear();
      worker.terminate();
      fn(value);
    };
    const callbackError = (field, error) => finish(reject, callbackFailure(field, error));
    const track = (field, value) => {
      if (!value || typeof value.then !== "function") return;
      const pending = Promise.resolve(value).catch((error) => callbackError(field, error));
      pendingCallbacks.add(pending);
      pending.finally(() => pendingCallbacks.delete(pending));
    };
    const onCallerAbort = () => {
      for (const controller of fetchControllers.values()) controller.abort();
      if (ready) {
        try {
          worker.postMessage({ type: "caller-abort", requestId });
        } catch {
          fallbackDirect();
        }
      }
    };
    const fallbackDirect = () => {
      if (settled) return;
      settled = true;
      clearCallerSignal();
      for (const controller of fetchControllers.values()) controller.abort();
      fetchControllers.clear();
      worker.terminate();
      readRecovery(request).then(resolve, reject);
    };
    const sendRead = () => {
      if (settled) return;
      ready = true;
      let memory = null;
      let transfer = [];
      let nodeUrl = null;
      try {
        try {
          nodeUrl = nodeUrlFromRequest(wire);
        } catch {
          nodeUrl = null;
        }
        // A request without one canonical node gets no page memory rather than every node's cache.
        const memoryKey = nodeUrl === null ? "\u0000no-node" : nodeUrl;
        memory = exportRecoveryPageMemory({ url: memoryKey });
        transfer = recoveryPageMemoryTransferList(memory);
        worker.postMessage(
          {
            type: "read",
            requestId,
            request: wire,
            // THE PAGE HANDS ITS VERIFIED MEMORY TO THE WORKER AND TAKES IT BACK ON RESULT. The worker thread is
            // short-lived; otherwise every read would start with an empty block cache and an empty over-budget pool.
            pageCache: memory,
            // A PAGE FETCH IS ONLY NEEDED WHEN THE CALLER OWNS A TRANSPORT. Without one the worker uses its own
            // native fetch, which keeps the 292 request round-trips off the page entirely.
            usePageFetch: typeof fetchImpl === "function",
            hasProgress: typeof onProgress === "function",
            hasCheckpoint: Boolean(checkpoint),
            checkpoint: checkpointRecord,
            hasSignal: Boolean(signal),
            signalAborted: Boolean(signal && signal.aborted),
          },
          transfer,
        );
        // The buffers are detached once they cross; the page must not keep half-views of the transferred cache.
        clearRecoveryPageMemory({ url: memoryKey });
      } catch {
        // A REQUEST THAT CANNOT CROSS IS NOT A READ FAILURE. The direct path still has the original functions.
        fallbackDirect();
      }
    };
    const fetchFromPage = async (data) => {
      started = true;
      const controller = new AbortController();
      fetchControllers.set(data.fetchId, controller);
      const abort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", abort, { once: true });
      }
      try {
        const fetchFn = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
        if (typeof fetchFn !== "function") throw new Error("fetch is not available");
        const response = await fetchFn(data.url, { ...data.init, signal: controller.signal });
        const message = (body) => ({
          type: "fetch-result",
          requestId,
          fetchId: data.fetchId,
          ok: response.ok === true,
          status: Number(response.status || 0),
          statusText: String(response.statusText || ""),
          headers: [
            ...(response.headers && typeof response.headers.entries === "function" ? response.headers.entries() : []),
          ],
          body,
        });
        // THE BODY IS A STREAM, NOT A BUFFER. The worker's idle bound resets on every chunk; buffering here would
        // make it count the whole download and turn a slow but healthy response into a timeout. A ReadableStream is
        // transferable in every browser that runs a module worker; the buffer below is only for a transport that
        // cannot hand one over.
        if (response.body && typeof response.body.getReader === "function") {
          try {
            // Transfer the original stream. Cloning it first tees every response on the page, which is avoidable
            // work on the thread this change exists to keep free.
            worker.postMessage(message(response.body), [response.body]);
            return;
          } catch {
            /* the stream did not cross; use the buffered fallback */
          }
        }
        const body =
          typeof response.arrayBuffer === "function"
            ? await response.arrayBuffer()
            : new TextEncoder().encode(await response.text()).buffer;
        if (settled) return;
        worker.postMessage(message(body), [body]);
      } catch (error) {
        if (settled) return;
        worker.postMessage({
          type: "fetch-error",
          requestId,
          fetchId: data.fetchId,
          name: String((error && error.name) || "Error"),
          message: String((error && error.message) || error),
        });
      } finally {
        // THE CONTROLLER STAYS UNTIL THE READ FINISHES. After headers have crossed, the worker may still consume a
        // transferred stream; a later fetch-abort must find this controller to abort the fetch and release its
        // connection. The read's finish path clears the map.
        if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", abort);
      }
    };
    worker.onmessage = async ({ data }) => {
      if (!data) return;
      if (data.type === "ready") {
        sendRead();
        return;
      }
      if (data.requestId !== requestId) return;
      if (data.type === "cache-state") {
        if (data.memory) mergeRecoveryPageMemory(data.memory);
        return;
      }
      if (data.type === "fetch") {
        void fetchFromPage(data);
        return;
      }
      if (data.type === "fetch-abort") {
        const controller = fetchControllers.get(data.fetchId);
        if (controller) controller.abort();
        return;
      }
      if (data.type === "progress") {
        started = true;
        if (typeof onProgress !== "function") return;
        try {
          track("onProgress", onProgress(data.progress));
        } catch (error) {
          callbackError("onProgress", error);
        }
        return;
      }
      if (data.type === "checkpoint-save") {
        started = true;
        if (!checkpoint || typeof checkpoint.save !== "function") return;
        try {
          track("checkpoint.save", checkpoint.save(data.record));
        } catch (error) {
          callbackError("checkpoint.save", error);
        }
        return;
      }
      if (data.type === "checkpoint-discard") {
        started = true;
        if (!checkpoint || typeof checkpoint.discard !== "function") return;
        try {
          track("checkpoint.discard", checkpoint.discard());
        } catch (error) {
          callbackError("checkpoint.discard", error);
        }
        return;
      }
      if (data.type === "result") {
        // AN ASYNC SAVE IS STILL PART OF THE READ. A result cannot resolve before the page has finished writing
        // the checkpoint records it was handed.
        Promise.allSettled([...pendingCallbacks]).then(() => finish(resolve, data.result));
        return;
      }
      if (data.type === "error") finish(reject, errorFrom(data.error));
    };
    worker.onerror = (event) => {
      // A 404, a CSP refusal or a syntax error arrives here asynchronously, not from the constructor. If the
      // worker never started, the page can still run the read it already knows how to run.
      if (!started && !ready) {
        fallbackDirect();
        return;
      }
      finish(reject, new Error(String((event && event.message) || "recovery worker failed")));
    };
    worker.onmessageerror = () => {
      if (!started) {
        fallbackDirect();
        return;
      }
      finish(reject, new Error("recovery worker message could not be read"));
    };
    if (signal) {
      if (signal.aborted) onCallerAbort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    if (ready) sendRead();
  });
}

// ONE NODE HAS ONE MEMORY AT A TIME. Overlapping worker reads on the same node would otherwise each start from the
// page cache as it was and the last returned state would win. A per-node queue lets the next read start after the
// active one returns its memory, so the second read reuses the first read's cache.
//
// IDENTICAL CONCURRENT READS SHARE ONE WORKER. A page poll can fire while the same read is already running; it joins
// the in-flight answer instead of starting a second worker with no memory. Requests with callbacks, a checkpoint,
// an abort signal, or a different fetch are not coalesced and take their own turn in the queue.
const nodeReadQueues = new Map();
const inflightReads = new Map();
let fetchIdentitySequence = 0;
const fetchIdentities = new WeakMap();
const fetchIdOf = (fetchImpl) => {
  if (typeof fetchImpl !== "function") return 0;
  let id = fetchIdentities.get(fetchImpl);
  if (!id) {
    id = ++fetchIdentitySequence;
    fetchIdentities.set(fetchImpl, id);
  }
  return id;
};
const cloneReadResult = (value) => {
  try {
    return typeof structuredClone === "function" ? structuredClone(value) : value;
  } catch {
    return value;
  }
};
const canonicalNodeOf = (node) => {
  if (node === null || node === undefined) return null;
  const raw = typeof node === "string" ? node : typeof node === "object" ? node.url : null;
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const url = new URL(raw).toString().replace(/\/+$/, "");
    const operator =
      node && typeof node === "object" && node.operator !== undefined && node.operator !== null
        ? String(node.operator)
        : null;
    return { url, operator };
  } catch {
    return null;
  }
};
const nodeUrlFromRequest = (request) => {
  const node = request.node !== undefined ? request.node : Array.isArray(request.nodes) ? request.nodes[0] : null;
  const canonical = canonicalNodeOf(node);
  return canonical ? canonical.url : null;
};
const COALESCE_FIELDS = new Set([
  "node",
  "nodes",
  "network",
  "address",
  "viewSecret",
  "spendPub",
  "fromHeight",
  "toHeight",
  "minConfirmations",
  "nowSec",
  "spentStatus",
  "strictTop",
  "blockRead",
  "keyImages",
  "txid",
  "timeoutMs",
  "idleTimeoutMs",
  "fetch",
  "workerUrl",
  "slots",
  "_poolBudget",
  "onProgress",
  "checkpoint",
  "signal",
]);
const normalizedKeyImagesOf = (value) => {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!Array.isArray(value)) return { ok: false, value: null };
  const records = [];
  for (const entry of value) {
    const raw = typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.keyImage : null;
    if (typeof raw !== "string") return { ok: false, value: null };
    const keyImage = raw.replace(/^0x/, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(keyImage)) return { ok: false, value: null };
    let outputKey = null;
    if (entry && typeof entry === "object" && typeof entry.outputKey === "string") {
      outputKey = entry.outputKey.replace(/^0x/, "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(outputKey)) return { ok: false, value: null };
    }
    records.push(`${keyImage}:${outputKey || ""}`);
  }
  records.sort();
  return { ok: true, value: records.join(",") };
};
const coalesceKey = (request, nodeUrl) => {
  if (request.onProgress || request.checkpoint || request.signal) return null;
  if (!Object.keys(request).every((key) => COALESCE_FIELDS.has(key))) return null;
  const images = normalizedKeyImagesOf(request.keyImages);
  if (!images.ok) return null;
  const nodes =
    request.node !== undefined
      ? [canonicalNodeOf(request.node)]
      : Array.isArray(request.nodes)
        ? request.nodes.map(canonicalNodeOf)
        : [];
  if (nodes.length === 0 || nodes.some((node) => node === null) || nodes[0].url !== nodeUrl) return null;
  const txidRaw = request.txid;
  let txid = null;
  if (txidRaw !== undefined && txidRaw !== null) {
    if (typeof txidRaw !== "string") return null;
    txid = txidRaw.replace(/^0x/, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txid)) return null;
  }
  const minConfirmationsRaw =
    request.minConfirmations === null || request.minConfirmations === undefined
      ? null
      : Number(request.minConfirmations);
  const minConfirmations =
    minConfirmationsRaw !== null && Number.isFinite(minConfirmationsRaw)
      ? Math.max(1, Math.trunc(minConfirmationsRaw))
      : 1;
  const budget =
    request._poolBudget && typeof request._poolBudget === "object"
      ? `${request._poolBudget.used}:${request._poolBudget.limit}`
      : null;
  return JSON.stringify(
    [
      nodes,
      request.network ?? null,
      request.address,
      request.viewSecret,
      request.spendPub,
      request.fromHeight ?? null,
      request.toHeight ?? null,
      minConfirmations,
      request.nowSec === undefined ? "default" : String(request.nowSec),
      request.spentStatus === undefined ? null : Boolean(request.spentStatus),
      Boolean(request.strictTop),
      request.blockRead ?? "batch",
      request.timeoutMs ?? null,
      request.idleTimeoutMs ?? null,
      images.value,
      txid,
      request.workerUrl ?? null,
      request.slots ?? null,
      budget,
      request.fetch === undefined ? 0 : fetchIdOf(request.fetch),
    ],
    (_key, value) => (typeof value === "bigint" ? `bigint:${value.toString()}` : value),
  );
};

export function readRecoveryWithWorker(request) {
  if (!browserWorker() || !request || typeof request !== "object") return readRecovery(request);
  const nodeUrl = nodeUrlFromRequest(request);
  if (nodeUrl === null) return runRecoveryWithWorker(request);
  const key = coalesceKey(request, nodeUrl);
  if (key !== null) {
    const running = inflightReads.get(key);
    if (running) return running.promise.then((result) => cloneReadResult(result));
  }
  const previous = nodeReadQueues.get(nodeUrl) || Promise.resolve();
  const runPromise = previous.then(() => runRecoveryWithWorker(request));
  const tail = runPromise.then(
    () => {},
    () => {},
  );
  nodeReadQueues.set(nodeUrl, tail);
  tail.then(() => {
    if (nodeReadQueues.get(nodeUrl) === tail) nodeReadQueues.delete(nodeUrl);
  });
  if (key !== null) {
    inflightReads.set(key, { promise: runPromise });
    const clear = () => {
      const entry = inflightReads.get(key);
      if (entry && entry.promise === runPromise) inflightReads.delete(key);
    };
    runPromise.then(clear, clear);
  }
  return runPromise;
}
