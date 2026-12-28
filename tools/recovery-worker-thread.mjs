// The worker-thread shim used by check-recovery-worker.mjs. It gives the browser worker source the two globals a
// dedicated worker has in a page (`self` and a message dispatcher) and lets the check drive its fetch bridge.
import { parentPort } from "node:worker_threads";

const listeners = [];
globalThis.self = {
  postMessage: (data, transferList) => parentPort.postMessage(data, transferList),
  addEventListener: (type, listener) => {
    if (type === "message" && typeof listener === "function") listeners.push(listener);
  },
};
parentPort.on("message", (data) => {
  for (const listener of listeners) listener({ data });
});
await import("../src/sdk-recovery-worker.js");
