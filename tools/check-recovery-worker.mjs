// THE PAGE SIDE OF THE RECOVERY WORKER IS DATA, NOT A FUNCTION GRAPH.
//
// A fake Worker stands in for the browser host here: it records the request, sends progress and a checkpoint save,
// then returns a result. The real worker is exercised by the browser run; this check keeps the boundary honest in
// the normal SDK battery.
import assert from "node:assert/strict";
import { readRecoveryWithWorker } from "../src/recovery-worker.mjs";

class FakeWorker {
  static last = null;
  static mode = "result";
  constructor(url, options) {
    this.url = String(url);
    this.options = options;
    this.terminated = false;
    FakeWorker.last = this;
  }
  postMessage(message) {
    this.message = message;
    queueMicrotask(() => {
      if (FakeWorker.mode === "error") {
        this.onmessage?.({ data: { type: "error", requestId: message.requestId, error: { code: "xmr-no-nodes", params: { why: "fake" } } } });
        return;
      }
      this.onmessage?.({ data: { type: "progress", requestId: message.requestId, progress: { phase: "blocks", through: 7 } } });
      this.onmessage?.({ data: { type: "checkpoint-save", requestId: message.requestId, record: { through: { height: 7 } } } });
      this.onmessage?.({ data: { type: "result", requestId: message.requestId, result: { complete: true, transfers: [] } } });
    });
  }
  terminate() { this.terminated = true; }
}

const originalWorker = globalThis.Worker;
const originalImportScripts = globalThis.importScripts;
globalThis.Worker = FakeWorker;
delete globalThis.importScripts;

const record = { through: { height: 3 } };
const saved = [];
const progress = [];
const request = { node: { url: "https://node.invalid", operator: "fake" }, address: "address",
  viewSecret: "view", spendPub: "spend", fromHeight: 1, toHeight: 9,
  checkpoint: { read: () => record, save: (value) => saved.push(value), discard: () => {} },
  onProgress: (value) => progress.push(value) };
const answer = await readRecoveryWithWorker(request);
assert.deepEqual(answer, { complete: true, transfers: [] });
assert.equal(FakeWorker.last.url.endsWith("/sdk-recovery-worker.js"), true);
assert.equal(FakeWorker.last.options.type, "module");
assert.equal(FakeWorker.last.message.checkpoint, record);
assert.equal(FakeWorker.last.message.hasCheckpoint, true);
assert.equal(typeof FakeWorker.last.message.request.fetch, "undefined");
assert.equal(typeof FakeWorker.last.message.request.onProgress, "undefined");
assert.equal(typeof FakeWorker.last.message.request.checkpoint, "undefined");
assert.deepEqual(progress, [{ phase: "blocks", through: 7 }]);
assert.deepEqual(saved, [{ through: { height: 7 } }]);
assert.equal(FakeWorker.last.terminated, true);

FakeWorker.mode = "error";
await assert.rejects(() => readRecoveryWithWorker({ ...request, onProgress: undefined }),
  (error) => error.code === "xmr-no-nodes" && error.params.why === "fake");
assert.equal(FakeWorker.last.terminated, true);

// A request with no data object keeps the direct path: its cancellation semantics are not guessed across a thread.
FakeWorker.last = null;
await assert.rejects(() => readRecoveryWithWorker(null), (error) => error.code === "bad-input" && error.params.field === "request");
assert.equal(FakeWorker.last, null);

if (typeof originalWorker === "undefined") delete globalThis.Worker; else globalThis.Worker = originalWorker;
if (typeof originalImportScripts === "undefined") delete globalThis.importScripts; else globalThis.importScripts = originalImportScripts;
console.log("  ok    recovery worker: boundary, progress, checkpoint and fallback checks passed");
