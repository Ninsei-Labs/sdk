// THE RECOVERY SCAN IN A WORKER.
//
// The page keeps its timer, UI and event handlers; this file owns the block walk. The request is data only:
// the address, the view key, the public spend key, the height window and key images. Without a caller fetch the
// worker uses its native fetch; with one, requests go back to the page through the bridge, so that transport,
// its headers and abort signal remain in force. A checkpoint record crosses as data too; its callbacks are
// proxied to the page, which owns storage. No mnemonic and no private spend key enters this worker.
/* global self */
import {
  clearRecoveryPageMemory,
  exportRecoveryPageMemory,
  importRecoveryPageMemory,
  readRecovery,
  recoveryPageMemoryTransferList,
} from "./xmr-arrival.mjs";

const errorOf = (error) => {
  if (error && typeof error === "object" && typeof error.code === "string") {
    return {
      name: String(error.name || "SdkError"),
      code: error.code,
      params: error.params || {},
      message: String(error.message || ""),
    };
  }
  return { name: String((error && error.name) || "Error"), message: String((error && error.message) || error) };
};

const abortError = () => {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
};

const fetchPending = new Map();
let fetchSequence = 0;
let callerSignal = null;
let activeRequestId = null;

const responseOf = (data) => {
  const bytes =
    data.body instanceof ArrayBuffer
      ? new Uint8Array(data.body)
      : data.body instanceof Uint8Array
        ? data.body
        : new Uint8Array(0);
  // A TRANSFERRED STREAM KEEPS THE PAGE'S IDLE BOUND HONEST. `call` reads this body chunk by chunk and re-arms
  // its timer after each one, exactly as it does for a native fetch response.
  const stream = data.body && typeof data.body.getReader === "function" ? data.body : null;
  const make = () => {
    let sent = false;
    return {
      ok: data.ok === true,
      status: Number(data.status || 0),
      statusText: String(data.statusText || ""),
      headers: new Headers(Array.isArray(data.headers) ? data.headers : []),
      body: stream || {
        getReader: () => ({
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
        }),
      },
      json: async () => JSON.parse(new TextDecoder().decode(bytes)),
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.slice().buffer,
      clone: () => make(),
    };
  };
  return make();
};

const fetchFromPage = (url, init = {}) =>
  new Promise((resolve, reject) => {
    const fetchId = ++fetchSequence;
    fetchPending.set(fetchId, { resolve, reject });
    if (init.signal) {
      if (init.signal.aborted) {
        fetchPending.delete(fetchId);
        reject(abortError());
        return;
      }
      init.signal.addEventListener(
        "abort",
        () => self.postMessage({ type: "fetch-abort", requestId: activeRequestId, fetchId }),
        { once: true },
      );
    }
    const body =
      typeof init.body === "string" || init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)
        ? init.body
        : null;
    self.postMessage({
      type: "fetch",
      requestId: activeRequestId,
      fetchId,
      url: String(url),
      init: { method: init.method || "GET", headers: init.headers || null, body },
    });
  });

const signalStub = () => {
  const listeners = new Set();
  const stub = {
    aborted: false,
    addEventListener(type, listener) {
      if (type === "abort" && typeof listener === "function") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "abort") listeners.delete(listener);
    },
  };
  stub.abort = () => {
    if (stub.aborted) return;
    stub.aborted = true;
    for (const listener of [...listeners]) listener();
  };
  return stub;
};

const postPageMemory = (requestId) => {
  try {
    const memory = exportRecoveryPageMemory();
    const transfer = recoveryPageMemoryTransferList(memory);
    self.postMessage({ type: "cache-state", requestId, memory }, transfer);
    clearRecoveryPageMemory();
  } catch {
    /* a memory message failure must not replace the read's own answer or error */
  }
};

const read = async (data) => {
  activeRequestId = data.requestId;
  callerSignal = data.hasSignal ? signalStub() : null;
  if (callerSignal && data.signalAborted) callerSignal.abort();
  if (data.pageCache) importRecoveryPageMemory(data.pageCache);
  const checkpointBridge = data.hasCheckpoint
    ? {
        // THE PAGE READ THE RECORD BEFORE STARTING THE WORKER. `read()` returns the same record so both sides agree
        // on the anchor; a save carries the later record back to the page in message order.
        read: () => data.checkpoint,
        save: (record) => self.postMessage({ type: "checkpoint-save", requestId: data.requestId, record }),
        discard: () => self.postMessage({ type: "checkpoint-discard", requestId: data.requestId }),
      }
    : null;
  const request = {
    ...data.request,
    // THE CALLER'S TRANSPORT, WHEN THERE IS ONE. With no caller fetch the worker's own native fetch is used, so a
    // standard client does not pay one page round-trip per node request.
    ...(data.usePageFetch === true ? { fetch: fetchFromPage } : {}),
    ...(data.hasProgress === true
      ? { onProgress: (value) => self.postMessage({ type: "progress", requestId: data.requestId, progress: value }) }
      : {}),
    ...(callerSignal ? { signal: callerSignal } : {}),
  };
  if (!data.hasSignal) delete request.signal;
  try {
    const result = await readRecovery({ ...request, checkpoint: checkpointBridge });
    postPageMemory(data.requestId);
    self.postMessage({ type: "result", requestId: data.requestId, result });
  } catch (error) {
    postPageMemory(data.requestId);
    self.postMessage({ type: "error", requestId: data.requestId, error: errorOf(error) });
  }
};

self.addEventListener("message", ({ data }) => {
  if (!data) return;
  if (data.type === "fetch-result") {
    const pending = fetchPending.get(data.fetchId);
    if (!pending) return;
    fetchPending.delete(data.fetchId);
    pending.resolve(responseOf(data));
    return;
  }
  if (data.type === "fetch-error") {
    const pending = fetchPending.get(data.fetchId);
    if (!pending) return;
    fetchPending.delete(data.fetchId);
    const error = new Error(String(data.message || "fetch failed"));
    error.name = String(data.name || "Error");
    pending.reject(error);
    return;
  }
  if (data.type === "caller-abort" && callerSignal) callerSignal.abort();
});
self.addEventListener("message", ({ data }) => {
  if (data && data.type === "read") void read(data);
});
self.postMessage({ type: "ready" });
