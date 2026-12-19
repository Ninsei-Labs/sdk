// THE PAGE SIDE OF THE RECOVERY WORKER IS DATA, NOT A FUNCTION GRAPH.
//
// A fake Worker stands in for the browser host here: it records the request, sends progress and a checkpoint save,
// then returns a result. The real worker is exercised by the browser run; this check keeps the boundary honest in
// the normal SDK battery.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { prepareRecoveryWorker, readRecoveryWithWorker } from "../src/recovery-worker.mjs";

// VITE/ASTRO ONLY BUNDLE THE LITERAL `new Worker(new URL(...))` SHAPE. Hoisting the URL into a variable copies the
// unbundled source as a plain asset and the worker cannot load. Keep this source invariant red when that changes.
const pageSource = readFileSync(new URL("../src/recovery-worker.mjs", import.meta.url), "utf8");
assert.match(pageSource, /new Worker\(new URL\("\.\/sdk-recovery-worker\.js", import\.meta\.url\)\)/);

class FakeWorker {
  static last = null;
  static mode = "result";
  constructor(url, options) {
    this.url = String(url);
    this.options = options;
    this.terminated = false;
    FakeWorker.last = this;
    queueMicrotask(() => {
      if (FakeWorker.mode === "load-error") this.onerror?.({ message: "worker did not load" });
      else this.onmessage?.({ data: { type: "ready" } });
    });
  }
  postMessage(message) {
    if (FakeWorker.mode === "clone-error" && message.type === "read") throw new Error("DataCloneError");
    if (message.type === "read") this.message = message;
    if (message.type !== "read") return;
    queueMicrotask(() => {
      if (FakeWorker.mode === "error") {
        this.onmessage?.({
          data: {
            type: "error",
            requestId: message.requestId,
            error: { code: "xmr-no-nodes", params: { why: "fake" } },
          },
        });
        return;
      }
      this.onmessage?.({
        data: { type: "progress", requestId: message.requestId, progress: { phase: "blocks", through: 7 } },
      });
      this.onmessage?.({
        data: { type: "checkpoint-save", requestId: message.requestId, record: { through: { height: 7 } } },
      });
      this.onmessage?.({
        data: { type: "result", requestId: message.requestId, result: { complete: true, transfers: [] } },
      });
    });
  }
  terminate() {
    this.terminated = true;
  }
}

const originalWorker = globalThis.Worker;
const originalImportScripts = globalThis.importScripts;
globalThis.Worker = FakeWorker;
delete globalThis.importScripts;

const record = { through: { height: 3 } };
const saved = [];
const progress = [];
const request = {
  node: { url: "https://node.invalid", operator: "fake" },
  address: "address",
  viewSecret: "view",
  spendPub: "spend",
  fromHeight: 1,
  toHeight: 9,
  checkpoint: { read: () => record, save: (value) => saved.push(value), discard: () => {} },
  onProgress: (value) => progress.push(value),
};
const answer = await readRecoveryWithWorker(request);
assert.deepEqual(answer, { complete: true, transfers: [] });
assert.equal(FakeWorker.last.url.includes("/sdk-recovery-worker.js"), true);
assert.equal(FakeWorker.last.options, undefined);
assert.equal(FakeWorker.last.message.checkpoint, record);
assert.equal(FakeWorker.last.message.hasCheckpoint, true);
assert.equal(typeof FakeWorker.last.message.request.fetch, "undefined");
assert.equal(typeof FakeWorker.last.message.request.onProgress, "undefined");
assert.equal(typeof FakeWorker.last.message.request.checkpoint, "undefined");
assert.equal(typeof FakeWorker.last.message.request.workerUrl, "undefined");
assert.equal(FakeWorker.last.message.usePageFetch, false);
assert.deepEqual(progress, [{ phase: "blocks", through: 7 }]);
assert.deepEqual(saved, [{ through: { height: 7 } }]);
assert.equal(FakeWorker.last.terminated, true);

// A CALLER THAT SHIPS THE WORKER ITSELF OWNS THE URL; it is never forwarded as read data.
FakeWorker.last = null;
await readRecoveryWithWorker({ ...request, workerUrl: "https://assets.example/sdk-recovery-worker.abc123.js" });
assert.equal(FakeWorker.last.url, "https://assets.example/sdk-recovery-worker.abc123.js");

// A CALLER-SUPPLIED FETCH KEEPS THE PAGE BRIDGE.
await readRecoveryWithWorker({ ...request, fetch: async () => ({}) });
assert.equal(FakeWorker.last.message.usePageFetch, true);

FakeWorker.mode = "error";
await assert.rejects(
  () => readRecoveryWithWorker({ ...request, onProgress: undefined }),
  (error) => error.code === "xmr-no-nodes" && error.params.why === "fake",
);
assert.equal(FakeWorker.last.terminated, true);

// A WORKER THAT FAILS TO LOAD DOES NOT TAKE THE READ DOWN WITH IT. The direct path is used before the worker
// has started, so the caller sees the same bad-input refusal it would see from a direct read.
FakeWorker.mode = "load-error";
FakeWorker.last = null;
await assert.rejects(
  () => readRecoveryWithWorker({}),
  (error) => error.code === "bad-input",
);
assert.notEqual(FakeWorker.last, null);

// A REQUEST THAT CANNOT BE CLONED TAKES THE DIRECT PATH, NOT A DEADLOCK.
FakeWorker.mode = "clone-error";
await assert.rejects(
  () => readRecoveryWithWorker({}),
  (error) => error.code === "bad-input",
);

// A THROWING CALLBACK KEEPS THE DIRECT PATH'S ERROR SHAPE.
FakeWorker.mode = "result";
await assert.rejects(
  () =>
    readRecoveryWithWorker({
      ...request,
      onProgress: () => {
        throw new Error("caller boom");
      },
    }),
  (error) =>
    error.code === "bad-input" &&
    error.params.field === "onProgress" &&
    error.caller === true &&
    error.cause?.message === "caller boom",
);

// A request with no data object keeps the direct path: its cancellation semantics are not guessed across a thread.
FakeWorker.last = null;
await assert.rejects(
  () => readRecoveryWithWorker(null),
  (error) => error.code === "bad-input" && error.params.field === "request",
);
assert.equal(FakeWorker.last, null);

// A PREPARED WORKER IS USED BY THE NEXT READ, NOT STARTED AGAIN.
FakeWorker.mode = "result";
FakeWorker.last = null;
assert.equal(await prepareRecoveryWorker(), true);
const warmed = FakeWorker.last;
const warmedAnswer = await readRecoveryWithWorker(request);
assert.deepEqual(warmedAnswer, { complete: true, transfers: [] });
assert.equal(FakeWorker.last, warmed, "the prepared worker served the read");
assert.equal(warmed.terminated, true);

if (typeof originalWorker === "undefined") delete globalThis.Worker;
else globalThis.Worker = originalWorker;
if (typeof originalImportScripts === "undefined") delete globalThis.importScripts;
else globalThis.importScripts = originalImportScripts;
console.log("  ok    recovery worker: boundary, progress, checkpoint and fallback checks passed");
