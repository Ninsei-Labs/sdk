// Browser-only entry for the worker acceptance harness.
//
// The harness bundles this file with esbuild, then calls both reads from one page so the only difference is the
// thread the block walk runs on. It is not part of the SDK's public surface or its browser bundle.
export { readRecovery } from "../src/xmr-arrival.mjs";
export { prepareRecoveryWorker, readRecoveryWithWorker } from "../src/recovery-worker.mjs";
