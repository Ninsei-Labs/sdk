// BUILD THE BROWSER BUNDLE THE PAGE IMPORTS, AND THE RECOVERY WORKER IT STARTS.
//
// Two entries, two outputs, no runtime build on the page. The outputs are committed: the page stays static, and
// the bridge's `?v=<hash>` link is updated separately. The host page owns every other browser dependency; the SDK
// does not ship a WalletConnect bundle or load one at runtime.
import { build } from "esbuild";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "assets", "vendors", "sdk", "sdk-browser.js");
const WORKER_OUT = join(ROOT, "assets", "vendors", "sdk", "sdk-recovery-worker.js");

// THE SDK BUNDLE IS THE PAGE ARTIFACT. The worker is built beside it and is not a dependency of the host page:
// the page loads one bundle and one worker, both from this directory. The host owns any WalletConnect bundle or
// other connector; the SDK exposes `evmWallet(provider)` and does not load a vendor at runtime.

await build({
  entryPoints: [join(ROOT, "tools", "sdk-browser-entry.mjs")],
  outfile: OUT,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  define: { global: "globalThis" },
  // The bundle contains the go-dleq port, whose licence differs from the rest of the package. The banner is a legal
  // comment esbuild preserves, so a consumer of the built file sees where the LGPL part and its text live.
  banner: { js: "/*! @ninsei-labs/sdk includes a port of github.com/athanorlabs/go-dleq, licensed LGPL-3.0-only. See THIRD_PARTY_NOTICES.md. */" },
  logLevel: "info",
});
// THE WORKER IS A SECOND ARTIFACT, NOT A RUNTIME IMPORT. The facade resolves it relative to this bundle
// (`./sdk-recovery-worker.js`), so the page serves both files from the same directory. Building it from the same
// source tree keeps the scan and its worker on one version.
await build({
  entryPoints: [join(ROOT, "src", "sdk-recovery-worker.js")],
  outfile: WORKER_OUT,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  define: { global: "globalThis" },
  logLevel: "info",
});
console.log("built:", OUT, "-", ((await stat(OUT)).size / 1024).toFixed(0), "KiB");
console.log("built:", WORKER_OUT, "-", ((await stat(WORKER_OUT)).size / 1024).toFixed(0), "KiB");
