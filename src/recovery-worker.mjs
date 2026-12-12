// THE PAGE-SIDE HALF OF THE RECOVERY WORKER.
//
// The scan is the only part that is moved: the worker owns the block walk and its JSON parsing. The page keeps
// the node request policy, the caller's progress callback and the caller's checkpoint storage. The request that
// crosses the boundary is data, not a function graph; a request that needs a caller-supplied fetch or an abort
// signal stays on the page, where its behaviour is already defined.
/* global Worker, importScripts */
import { SdkError } from "./errors.mjs";
import { readRecovery } from "./xmr-arrival.mjs";

const WORKER_URL = new URL("./sdk-recovery-worker.js", import.meta.url);
let requestSequence = 0;

// A PAGE HAS `Worker` AND ITS GLOBAL HAS NO `importScripts`; A WORKER HAS `importScripts`. This keeps the core
// free of DOM names: the decision is about the host shape, not about reading a document.
const browserWorker = () => typeof Worker === "function" && typeof importScripts === "undefined";

const errorFrom = (error) => {
  if (error && typeof error === "object" && typeof error.code === "string") {
    return new SdkError(error.code, error.params || {});
  }
  return new Error(String(error && error.message || error || "recovery worker failed"));
};

/**
 * READ RECOVERY OFF THE EVENT LOOP WHEN THE HOST IS A BROWSER.
 *
 * The public surface and the answer are the same as `readRecovery`. The worker is created only when the request
 * can cross as data: no custom fetch and no abort signal. Callers that bring those keep the direct path, so their
 * cancellation and request policy are unchanged.
 */
export function readRecoveryWithWorker(request) {
  if (!browserWorker() || !request || typeof request !== "object"
    || typeof request.fetch === "function" || request.signal) {
    return readRecovery(request);
  }
  const checkpoint = request.checkpoint && typeof request.checkpoint === "object" ? request.checkpoint : null;
  let checkpointRecord = null;
  if (checkpoint && typeof checkpoint.read === "function") {
    try { checkpointRecord = checkpoint.read(); }
    catch { return readRecovery(request); }
  }
  const { fetch: _fetch, checkpoint: _checkpoint, onProgress, signal: _signal, ...wire } = request;
  const requestId = `recovery-${++requestSequence}`;
  let settled = false;
  let worker;
  try {
    worker = new Worker(WORKER_URL, { type: "module" });
  } catch {
    return readRecovery(request);
  }
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      fn(value);
    };
    const callbackError = (error) => finish(reject, error);
    worker.onmessage = async ({ data }) => {
      if (!data || data.requestId !== requestId) return;
      if (data.type === "progress") {
        if (typeof onProgress !== "function") return;
        try {
          const out = onProgress(data.progress);
          if (out && typeof out.then === "function") out.catch(callbackError);
        } catch (error) { callbackError(error); }
        return;
      }
      if (data.type === "checkpoint-save") {
        if (!checkpoint || typeof checkpoint.save !== "function") return;
        try {
          const out = checkpoint.save(data.record);
          if (out && typeof out.then === "function") out.catch(callbackError);
        } catch (error) { callbackError(error); }
        return;
      }
      if (data.type === "checkpoint-discard") {
        if (!checkpoint || typeof checkpoint.discard !== "function") return;
        try {
          const out = checkpoint.discard();
          if (out && typeof out.then === "function") out.catch(callbackError);
        } catch (error) { callbackError(error); }
        return;
      }
      if (data.type === "result") { finish(resolve, data.result); return; }
      if (data.type === "error") finish(reject, errorFrom(data.error));
    };
    worker.onerror = (event) => finish(reject, new Error(String(event && event.message || "recovery worker failed")));
    worker.onmessageerror = () => finish(reject, new Error("recovery worker message could not be read"));
    try {
      worker.postMessage({ type: "read", requestId, request: wire,
        hasCheckpoint: Boolean(checkpoint), checkpoint: checkpointRecord });
    } catch (error) {
      worker.terminate();
      settled = true;
      // THE REQUEST DID NOT CROSS. The direct path still has the caller's functions and can run it unchanged.
      readRecovery(request).then(resolve, reject);
    }
  });
}
