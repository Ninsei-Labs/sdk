// THE RECOVERY SCAN IN A MODULE WORKER.
//
// The page keeps its timer, UI and event handlers; this file owns the block walk. The request is data only:
// the address, the view key, the public spend key, the height window and key images. A checkpoint record crosses
// as data too; its callbacks are proxied to the page, which owns storage. No mnemonic and no private spend key
// enters this worker.
/* global self */
import { readRecovery } from "./xmr-arrival.mjs";

const errorOf = (error) => {
  if (error && typeof error === "object" && typeof error.code === "string") {
    return { name: String(error.name || "SdkError"), code: error.code, params: error.params || {}, message: String(error.message || "") };
  }
  return { name: "Error", message: String(error && error.message || error) };
};

const progress = (requestId, value) => self.postMessage({ type: "progress", requestId, progress: value });

self.onmessage = async ({ data }) => {
  if (!data || data.type !== "read") return;
  const { requestId, request, hasCheckpoint, checkpoint } = data;
  const checkpointBridge = hasCheckpoint ? {
    // THE PAGE READ THE RECORD BEFORE STARTING THE WORKER. `read()` is called again by the scan; the same record
    // is returned so the worker and the page agree on the anchor.
    read: () => checkpoint,
    // `save` is called inside the scan and must stay synchronous. The record is posted to the page, which writes it
    // through the store it already owns. A later save carries a later record; message order is preserved.
    save: (record) => self.postMessage({ type: "checkpoint-save", requestId, record }),
    discard: () => self.postMessage({ type: "checkpoint-discard", requestId }),
  } : null;
  try {
    const result = await readRecovery({ ...request, checkpoint: checkpointBridge, onProgress: (value) => progress(requestId, value) });
    self.postMessage({ type: "result", requestId, result });
  } catch (error) {
    self.postMessage({ type: "error", requestId, error: errorOf(error) });
  }
};
