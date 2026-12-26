// RESTORING THE WITHDRAWAL WALLET: THE PASS BEFORE ANYTHING IS SIGNED.
//
// WHY THIS IS IN THE PACKAGE. The sweep page used to run this itself: set the restore height ten blocks below
// the one the file names, rescan, sync, read the balance, and - if the balance was non-zero while nothing was
// spendable - rescan the spent status and sync again. The second pass was not a guess: coins are locked for ten
// blocks after they arrive, and the spent status of outputs restored from a key is not known until the wallet
// asks the chain. Both are facts about wallet2, not about a page, and a node or a CLI needs the same pass.
//
// WHAT IS NOT HERE: creating the wallet, opening it and closing it. The wallet arrives as the same withdrawal
// adapter the signing step takes (`sync`, `unlockedBalance`, `driver`); who built it and where the WASM and the
// worker live is the caller's business.
//
// REFUSALS CARRY CODES. A missing method, a missing height and a library error all come out as `SdkError`; a
// low-level exception never escapes with `code: null`, because the interface has no phrase for it and a check
// cannot assert it.
import { SdkError } from "./errors.mjs";
import { statusRefusal } from "../engine/monero/answerStatus.js";

// THE SECOND PASS IS BOUNDED: a wallet that reports a balance but no spendable coins twice is not helped by a
// third pass, and repeating it would only make an empty answer slower to arrive.
const PASSES = 2;
// HOW FAR BELOW THE NAMED HEIGHT THE SCAN STARTS. A gap in an arrival block is worth more than the ten blocks it
// costs: scanning from the exact height has already missed an arrival one block earlier.
const SCAN_BACK = 10;

const asAmount = (value, field) => {
  try {
    return BigInt(value);
  } catch {
    throw new SdkError("bad-input", { field });
  }
};

const driverOf = (wallet) => {
  if (!wallet || typeof wallet.driver !== "function") throw new SdkError("bad-input", { field: "wallet.driver" });
  const driver = wallet.driver();
  if (!driver || typeof driver !== "object") throw new SdkError("bad-input", { field: "wallet.driver" });
  const missing = ["setRestoreHeight", "getBalance"].filter((name) => typeof driver[name] !== "function");
  if (missing.length) throw new SdkError("bad-input", { field: "wallet.driver", missing });
  return driver;
};

// A WALLET STEP THAT FAILS IS A REFUSAL WITH A CODE, never raw library text. The surface is named so a reader can
// tell which call went wrong.
const step = async (surface, fn) => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SdkError) throw error;
    throw new SdkError("wallet-rejected", { surface, why: String((error && error.message) || error) });
  }
};

const heightOf = async (driver, name) => {
  if (typeof driver[name] !== "function") return null;
  try {
    const value = await driver[name]();
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  } catch {
    // A missing height is not a refusal: the balance is the answer this pass exists for.
    return null;
  }
};

// AN INCOMPLETE SCAN IS A NAMED OUTCOME, NOT A ZERO BALANCE. The wallet library's sync is best-effort: a node
// that refuses block downloads leaves a wallet at height 0, and a caller that only reads `unlocked` shows "no
// XMR". For a full scan the heights and the sync error decide the verdict here, so the page does not have to guess;
// a bounded window uses its trusted spent answer instead, as the branch below explains.
const scanCompleteness = async (
  driver,
  { syncError = null, rescanError = null, spentChecked = true, window = false } = {},
) => {
  const walletHeight = await heightOf(driver, "getHeight");
  const nodeHeight = await heightOf(driver, "getDaemonHeight");
  let reason = null;
  // A FAILED RESCAN IS NOT A COMPLETE SCAN even when the heights happen to be equal: the wallet was already at the
  // tip, the rescan was the only operation that would have walked the restored range, and its failure leaves the
  // old range unscanned. It outranks the sync error because it names why the sync was a no-op.
  if (rescanError) reason = "rescan-failed";
  else if (syncError) reason = "sync-failed";
  // A WINDOW IS A BOUNDED SCAN, so a height that moved after the sync is not a gap in it. When the trusted node
  // answered for every key image, the window plus that answer is complete: a block landing during or after the
  // sync does not unscan the lock's blocks. The spent answer still has to be valid; without it the window is
  // incomplete, and an unreadable answer never becomes a complete scan.
  else if (!window && (walletHeight === null || nodeHeight === null)) reason = "no-heights";
  else if (!window && walletHeight < nodeHeight) reason = "behind-node";
  else if (!spentChecked) reason = "spent-status-unavailable";
  return {
    scanComplete: reason === null,
    ...(reason === null ? {} : { scanIncompleteReason: reason }),
    walletHeight,
    nodeHeight,
  };
};

// THE BLOCK WINDOW AROUND THE LOCK. A full rescan of mainnet takes hours; the lock can only be in the blocks from
// the order's start to just after its t1. The caller may pass the hashes, or a node URL and the SDK asks for them.
export async function windowTxHashes({
  nodeUrl,
  fromHeight,
  toHeight,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  attempts = 3,
} = {}) {
  let base = typeof nodeUrl === "string" ? nodeUrl.trim() : "";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const from = Number(fromHeight);
  const to = Number(toHeight);
  if (!base) throw new SdkError("bad-input", { field: "window.nodeUrl" });
  if (!Number.isSafeInteger(from) || from < 0) throw new SdkError("bad-input", { field: "window.fromHeight" });
  if (!Number.isSafeInteger(to) || to < from) throw new SdkError("bad-input", { field: "window.toHeight" });
  if (typeof fetchImpl !== "function") throw new SdkError("bad-input", { field: "fetchImpl" });
  const tries = Math.max(1, Math.min(5, Number(attempts) || 3));
  const hashes = [];
  for (let height = from; height <= to; height += 1) {
    let response = null;
    let last = null;
    for (let attempt = 1; attempt <= tries; attempt += 1) {
      try {
        response = await fetchImpl(base + "/json_rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "block", method: "get_block", params: { height } }),
          signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
        });
      } catch {
        // A TIMEOUT OR A BROKEN CONNECTION IS RETRIED, NOT THE END OF THE WINDOW. The node is rate-limited by the
        // same bursts the page sends; a withdrawal that stops on the first 429 or timeout is a refund waiting to
        // happen (the page's measured failure: 93 of 150 parallel reads answered 429).
        response = null;
        last = new SdkError("wallet-rejected", { surface: "window-blocks", height, why: "transport" });
        if (attempt < tries) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw last;
      }
      if (response && response.ok === true) {
        last = null;
        break;
      }
      const status = response ? response.status : null;
      last = new SdkError("wallet-rejected", { surface: "window-blocks", height, status });
      // ONLY A RATE LIMIT AND A SERVER FAULT ARE WORTH ANOTHER READ. A 404 or a bad request will answer the same
      // way every time, and retrying it only makes the fallback slower.
      if ((status === 429 || (status !== null && status >= 500)) && attempt < tries) {
        await sleep(retryAfterMs(response) ?? backoffMs(attempt));
        continue;
      }
      throw last;
    }
    if (!response || response.ok !== true)
      throw last || new SdkError("wallet-rejected", { surface: "window-blocks", height });
    let body = null;
    try {
      body = await response.json();
    } catch {
      throw new SdkError("wallet-rejected", { surface: "window-blocks", height, why: "not-json" });
    }
    if (!body || body.error || !body.result)
      throw new SdkError("wallet-rejected", { surface: "window-blocks", height, why: "rpc" });
    const result = body.result;
    if (body.untrusted === true || result.untrusted === true)
      throw new SdkError("wallet-rejected", { surface: "window-blocks", height, why: "untrusted" });
    const refusal = statusRefusal(body, "result");
    if (refusal)
      throw new SdkError("wallet-rejected", {
        surface: "window-blocks",
        height,
        why: refusal.why,
        status: refusal.status,
      });
    let list = Array.isArray(result.tx_hashes) ? result.tx_hashes : null;
    if (!list && typeof result.json === "string") {
      try {
        const json = JSON.parse(result.json);
        list = Array.isArray(json.tx_hashes) ? json.tx_hashes : null;
      } catch {
        list = null;
      }
    }
    if (!list) throw new SdkError("wallet-rejected", { surface: "window-blocks", height, why: "no-tx-hashes" });
    hashes.push(...list.map(String));
  }
  return hashes;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const backoffMs = (attempt) => Math.min(4000, 250 * 2 ** Math.max(0, attempt - 1));
function retryAfterMs(response) {
  try {
    const value =
      response && response.headers && typeof response.headers.get === "function"
        ? response.headers.get("retry-after")
        : null;
    if (value === null || value === undefined || value === "") return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(5000, Math.floor(seconds * 1000));
    const date = Date.parse(String(value));
    if (Number.isFinite(date)) return Math.min(5000, Math.max(0, date - Date.now()));
  } catch {
    /* a bad header is not a reason to stop */
  }
  return null;
}

// A SCREEN FOLLOWS THE SCAN, THE SCAN DOES NOT FOLLOW THE SCREEN. The reporter is called at the start, when the
// whole percent changes and once more at the top. A callback that throws is presentation failing, not the read
// failing: its error never reaches `restoreWallet` or changes a balance.
const scanReporter = (onProgress, from, to) => {
  let lastPercent = -1;
  let lastAt = from;
  const report = (height, fraction = null, force = false, final = false) => {
    let at = Number(height);
    const ratio = Number(fraction);
    // A LIBRARY REPORTS THE HEIGHT IT HAS READ, NOT A SHARE OF THE REQUESTED RANGE. Heights below the range are
    // its block-hash list before the swap's blocks: keep the reported height at the range start and its share at
    // zero until the library reaches the range. Heights inside the range follow the blocks, and heights above it
    // stop at the top. Only a missing height falls back to the library's share.
    if (!Number.isFinite(at)) {
      at = Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? from + Math.round(ratio * (to - from)) : from;
    } else if (at < from) {
      at = from;
    }
    at = Math.max(from, Math.min(to, Math.floor(at)));
    if (!force && at <= lastAt) return;
    const done = final ? 1 : to > from ? (at - from) / (to - from) : 0;
    const percent = Math.floor(done * 100);
    if (!force && percent === lastPercent) return;
    lastPercent = percent;
    lastAt = at;
    try {
      const pending = onProgress({ from, to, at, ratio: done });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch {
      /* progress is presentation, not correctness */
    }
  };
  report(from, 0, true, false);
  return report;
};

// THE LIBRARY'S LISTENER SHAPE. `monero-ts` decides whether its first `sync` argument is a listener by
// `instanceof MoneroWalletListener`; this object is registered with `addListener`, which accepts the interface,
// and the numeric start height is passed to `sync` separately. The other methods are no-ops: the SDK subscribes
// only to block progress.
const syncProgressListener = (report) => ({
  onSyncProgress(height, _start, _end, percent) {
    report(height, percent);
  },
  async onNewBlock() {},
  async onBalancesChanged() {},
  async onOutputReceived() {},
  async onOutputSpent() {},
});

/**
 * Restore the wallet from a height and report what it holds.
 *
 * @param {object} request
 * @param {object} request.wallet   the withdrawal adapter: `sync`, `unlockedBalance`, `driver`
 * @param {number} request.fromHeight the height the file names; the scan starts a little below it
 * @param {number} [request.scanBack] how far below, default 10
 * @param {boolean} [request.rescanWhenLocked] run the second pass, default true
 * @param {function} [request.onProgress] receives `{ from, to, at, ratio }` as the scan reads blocks
 * @returns {Promise<{total: string, unlocked: string, scanHeight: number, walletHeight: number|null,
 *   nodeHeight: number|null, passes: number, lockedPass: boolean}>}
 */
export async function restoreWallet(request = {}) {
  const wallet = request.wallet;
  if (!wallet || typeof wallet !== "object") throw new SdkError("bad-input", { field: "wallet" });
  const missing = ["sync", "unlockedBalance"].filter((name) => typeof wallet[name] !== "function");
  if (missing.length) throw new SdkError("bad-input", { field: "wallet", missing });

  const fromHeight = Number(request.fromHeight);
  if (!Number.isFinite(fromHeight) || fromHeight <= 0) throw new SdkError("bad-input", { field: "restoreHeight" });

  const scanBack =
    Number.isFinite(Number(request.scanBack)) && Number(request.scanBack) >= 0
      ? Math.floor(Number(request.scanBack))
      : SCAN_BACK;
  const scanHeight = Math.max(0, Math.floor(fromHeight) - scanBack);
  const driver = driverOf(wallet);

  // THE WINDOW PATH: set the wallet at the node tip, scan the lock's blocks, and only fall back to a full scan
  // when that window holds nothing. An empty window is "not found", not "no funds".
  const requestWindow = request.window && typeof request.window === "object" ? request.window : null;
  let windowReport = null;
  let windowTotal = 0n;
  let windowUnlocked = 0n;
  if (requestWindow) {
    const tipHeight = Number(requestWindow.tipHeight);
    if (!Number.isSafeInteger(tipHeight) || tipHeight <= 0)
      throw new SdkError("bad-input", { field: "window.tipHeight" });
    windowReport = {
      used: false,
      skipped: null,
      fallback: false,
      fromHeight,
      toHeight: Number(requestWindow.toHeight),
      blocks: Math.max(0, Number(requestWindow.toHeight) - fromHeight + 1),
      txs: 0,
    };
    let hashes = Array.isArray(requestWindow.txHashes) ? requestWindow.txHashes.map(String) : null;
    if (hashes === null) {
      try {
        hashes = await windowTxHashes({
          nodeUrl: requestWindow.nodeUrl,
          fromHeight,
          toHeight: requestWindow.toHeight,
          fetchImpl: request.fetchImpl,
        });
      } catch (e) {
        // A MALFORMED WINDOW IS NOT A BUSY NODE. A bad height or a missing URL is the caller's error and is
        // rethrown; only a read the node refused reaches the fallback.
        if (e && e.code === "bad-input") throw e;
        // THE WINDOW READ FAILED: FALL BACK TO THE FULL SCAN, NOT TO A REFUSAL. A 429 from a busy node, a timeout
        // or a 5xx is a fact about the node, not about the coins; the scan below can still find them. The reason is
        // carried on the report so the caller does not present this as a normal empty window.
        windowReport.fallback = true;
        windowReport.fallbackWhy = "window-read";
        windowReport.error = {
          code: e && e.code ? e.code : "wallet-rejected",
          surface: e && e.params && e.params.surface ? e.params.surface : "window-blocks",
          status: e && e.params && e.params.status !== undefined ? e.params.status : null,
          height: e && e.params && e.params.height !== undefined ? e.params.height : null,
          why: e && e.params && e.params.why ? e.params.why : null,
        };
        hashes = [];
      }
    }
    windowReport.txs = hashes.length;
    if (hashes.length && typeof driver.scanTxs === "function") {
      let windowSyncError = null;
      try {
        await step("setRestoreHeight", () => driver.setRestoreHeight(tipHeight));
        await step("scanTxs", () => driver.scanTxs(hashes));
        try {
          await wallet.sync();
        } catch (error) {
          windowSyncError = error;
        }
        windowTotal = asAmount(await step("getBalance", () => driver.getBalance()), "balance");
        windowUnlocked = asAmount(await step("unlockedBalance", () => wallet.unlockedBalance()), "unlockedBalance");
        windowReport.used = true;
      } catch (e) {
        // A WINDOW THAT WAS READ BUT NOT APPLIED IS STILL A FAILED WINDOW. `scanTxs` and the balance read use the
        // wallet's own transport; a node that misses one route (`/gettransactions`) or a wallet that refuses the
        // scan must not end the withdrawal. The full scan below is the fallback, and the reason says which step.
        if (e && e.code === "bad-input") throw e;
        windowTotal = 0n;
        windowUnlocked = 0n;
        windowReport.fallback = true;
        windowReport.fallbackWhy = "window-scan";
        windowReport.error = {
          code: e && e.code ? e.code : "wallet-rejected",
          surface: e && e.params && e.params.surface ? e.params.surface : "scanTxs",
          status: null,
          height: null,
          why: e && e.params && e.params.why ? e.params.why : null,
        };
      }
      // THE KEY IMAGES OF THE WALLET, CHECKED AT THE NODE - ONLY WHEN THE CALLER EXPLICITLY TRUSTS THAT NODE.
      // Key images are linkable: a third-party daemon can tie them to the visitor's connection and recognise later
      // spends. The window path must not leak them by default. A trusted-node caller opts in with
      // `window.trustedNode: true`; otherwise the pass reports spent status as unavailable and the full-scan path
      // (which uses the wallet's own spent check) remains available.
      if (
        windowReport.used &&
        requestWindow.nodeUrl &&
        requestWindow.trustedNode === true &&
        (typeof driver.exportKeyImages === "function" || typeof driver.getKeyImages === "function")
      ) {
        try {
          // THE LIBRARY'S OWN EXPORT IS `exportKeyImages(all)`, and `all: true` is the set the spent answer must
          // cover. `getKeyImages()` remains for older adapters that exposed the result directly.
          const exported =
            typeof driver.exportKeyImages === "function"
              ? await driver.exportKeyImages(true)
              : await driver.getKeyImages();
          const images = Array.isArray(exported)
            ? exported
            : exported && typeof exported.getKeyImages === "function"
              ? exported.getKeyImages()
              : [];
          const hexes = images
            .map((image) =>
              typeof image === "string"
                ? image
                : image && typeof image.getHex === "function"
                  ? image.getHex()
                  : image && image.hex,
            )
            .filter(Boolean)
            .map((hex) => String(hex).replace(/^0x/i, "").toLowerCase());
          if (hexes.length) {
            let base = String(requestWindow.nodeUrl);
            while (base.endsWith("/")) base = base.slice(0, -1);
            const response = await (request.fetchImpl || globalThis.fetch)(base + "/is_key_image_spent", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ key_images: hexes }),
              signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
            });
            const body = response && response.ok === true ? await response.json() : null;
            if (body && Array.isArray(body.spent_status)) {
              windowReport.keyImages = hexes.length;
              // The node must answer for every key image, and only 0, 1 or 2 are known, and it must be a trusted
              // answer. A short, long, non-integer or untrusted list is not a spent count.
              const statuses = body.spent_status;
              const valid =
                body.status === "OK" &&
                body.untrusted !== true &&
                statuses.length === hexes.length &&
                statuses.every((value) => Number.isInteger(value) && value >= 0 && value <= 2);
              if (valid) {
                windowReport.spent = statuses.filter((value) => value === 1 || value === 2).length;
                // THE WALLET'S OUTPUTS ARE THE AMOUNTS, THE NODE'S STATUSES ARE THE SPEND. The wallet balance alone
                // cannot exclude a spent output: `scanTxs` found it and `unlockedBalance` may still count it.
                try {
                  const outputs = await step("getOutputs", () => driver.getOutputs());
                  if (!Array.isArray(outputs) || outputs.length !== hexes.length) {
                    windowReport.spent = null;
                    windowReport.spentWhy = "key-images-short";
                  } else {
                    const byImage = new Map(hexes.map((hex, index) => [hex, statuses[index]]));
                    let covered = true;
                    let removedTotal = 0n;
                    let removedUnlocked = 0n;
                    let pending = 0;
                    for (const output of outputs) {
                      const rawImage =
                        output && typeof output.getKeyImage === "function"
                          ? output.getKeyImage()
                          : output && output.keyImage;
                      const image =
                        rawImage && typeof rawImage.getHex === "function"
                          ? rawImage.getHex()
                          : rawImage && rawImage.hex !== undefined
                            ? rawImage.hex
                            : rawImage;
                      const key = String(image == null ? "" : image)
                        .replace(/^0x/i, "")
                        .toLowerCase();
                      const status = byImage.get(key);
                      const rawAmount =
                        output && typeof output.getAmount === "function" ? output.getAmount() : output && output.amount;
                      let amount;
                      try {
                        amount = BigInt(rawAmount);
                      } catch {
                        amount = null;
                      }
                      if (status === undefined || amount === null) {
                        covered = false;
                        break;
                      }
                      if (status === 1) {
                        removedTotal += amount;
                        removedUnlocked += amount;
                      } else if (status === 2) {
                        removedUnlocked += amount;
                        pending += 1;
                      }
                    }
                    if (!covered) {
                      windowReport.spent = null;
                      windowReport.spentWhy = "key-images-mismatch";
                    } else {
                      // THE WALLET MUST ALSO KNOW THE SPEND: SIGNING READS ITS OWN BALANCE, NOT THIS REPORT.
                      // `rescanSpent` is the one call that turns the trusted answer into a spendable remainder;
                      // when it is absent or leaves the balance unchanged, the report subtracts the amounts
                      // itself so a complete scan never calls a spent output spendable.
                      let walletUpdated = false;
                      if (windowReport.spent > 0 && typeof driver.rescanSpent === "function") {
                        try {
                          const beforeTotal = windowTotal;
                          const beforeUnlocked = windowUnlocked;
                          await step("rescanSpent", () => driver.rescanSpent());
                          try {
                            await wallet.sync();
                          } catch {
                            /* the balances below decide */
                          }
                          const afterTotal = asAmount(await step("getBalance", () => driver.getBalance()), "balance");
                          const afterUnlocked = asAmount(
                            await step("unlockedBalance", () => wallet.unlockedBalance()),
                            "unlockedBalance",
                          );
                          if (afterTotal < beforeTotal || afterUnlocked < beforeUnlocked) {
                            windowTotal = afterTotal;
                            windowUnlocked = afterUnlocked;
                            walletUpdated = true;
                          }
                        } catch {
                          /* the trusted answer remains; subtract below */
                        }
                      }
                      if (!walletUpdated) {
                        windowTotal = windowTotal > removedTotal ? windowTotal - removedTotal : 0n;
                        windowUnlocked = windowUnlocked > removedUnlocked ? windowUnlocked - removedUnlocked : 0n;
                      }
                      windowReport.pending = pending;
                    }
                  }
                } catch {
                  windowReport.spent = null;
                  windowReport.spentWhy = "outputs-unavailable";
                }
              } else {
                windowReport.spent = null;
                windowReport.spentWhy =
                  body.untrusted === true
                    ? "untrusted"
                    : body.status !== "OK"
                      ? "spent-status"
                      : "spent-status-invalid";
              }
            } else {
              windowReport.spent = null;
              windowReport.spentWhy = "spent-status-unreadable";
            }
          } else {
            windowReport.spent = null;
            windowReport.spentWhy = "no-key-images";
          }
        } catch {
          windowReport.spent = null;
          windowReport.spentWhy = "check-failed";
        }
      } else if (windowReport.used && requestWindow.nodeUrl) {
        windowReport.spent = null;
        windowReport.spentWhy = requestWindow.trustedNode === true ? "no-key-images" : "untrusted-node";
      }
      // A WINDOW WITH COINS IS THE ANSWER. A window with none falls through to the full scan unless the caller
      // explicitly turned the fallback off. A window whose every coin was spent still had coins: its zero balances
      // are the answer, not an empty window.
      if (
        windowReport.used &&
        (windowTotal > 0n ||
          windowUnlocked > 0n ||
          (windowReport.spent !== null && windowReport.spent !== undefined) ||
          requestWindow.fallback === false)
      ) {
        const completeness = await scanCompleteness(driver, {
          syncError: windowSyncError,
          spentChecked: windowReport.spent !== null && windowReport.spent !== undefined,
          window: true,
        });
        return {
          total: windowTotal.toString(),
          unlocked: windowUnlocked.toString(),
          scanHeight,
          ...completeness,
          passes: 1,
          lockedPass: false,
          window: windowReport,
        };
      }
    } else if (hashes.length) {
      windowReport.skipped = "no-scan-txs";
    }
  }

  // THE WINDOW DID NOT ANSWER: the full scan below is the fallback. Say so on the report, so the caller does not
  // have to infer it from `used: false` and a balance.
  if (windowReport) {
    windowReport.fallback = true;
    if (!windowReport.fallbackWhy) windowReport.fallbackWhy = "empty-window";
  }
  // A PROGRESS-CAPABLE SCAN MUST START ON A WALLET THAT HAS NOT ALREADY SCANNED ABOVE IT. `sync(startHeight)` reads
  // forward from the handed height; it is not a rescan of an existing higher wallet. When the wallet is already
  // above the start, the old `rescanBlockchain()` path stays in charge so its history is not silently shortened.
  const onProgress = typeof request.onProgress === "function" ? request.onProgress : null;
  const walletHeightAtStart = onProgress ? await heightOf(driver, "getHeight") : null;
  const progressTop = onProgress ? await heightOf(driver, "getDaemonHeight") : null;
  await step("setRestoreHeight", () => driver.setRestoreHeight(scanHeight));
  // A FULL-RANGE READ IS REQUIRED, AND THE FALLBACK IS A RESCAN. Without a read from the restore height the
  // wallet-only height would look like a complete scan; the progress path below uses the library's sync from that
  // height, while a driver without the progress surface falls back to `rescanBlockchain`. A driver that cannot
  // rescan is the caller's mistake, named here.
  if (typeof driver.rescanBlockchain !== "function")
    throw new SdkError("bad-input", { field: "wallet.driver.rescanBlockchain" });
  // A RESCAN IS BEST-EFFORT, LIKE THE SYNC BELOW. A wallet built from keys already carries the height it was opened
  // with, and a library that cannot rescan a chain (monero-ts against a regtest node answers "failed to get hashes")
  // would otherwise stop a withdrawal the sync can still serve. The balance below is the verdict, not the rescan.
  let rescanError = null;
  let syncError = null;
  let progressScan = false;
  const canWatchProgress =
    onProgress !== null &&
    Number.isSafeInteger(progressTop) &&
    progressTop >= scanHeight &&
    (walletHeightAtStart === null || walletHeightAtStart <= scanHeight) &&
    typeof driver.addListener === "function" &&
    typeof driver.removeListener === "function" &&
    typeof driver.sync === "function";
  if (canWatchProgress) {
    const report = scanReporter(onProgress, scanHeight, progressTop);
    const listener = syncProgressListener(report);
    let listening = false;
    try {
      await step("addListener", () => driver.addListener(listener));
      listening = true;
      await step("sync", () => driver.sync(scanHeight));
      // The library's last notification can be the block below the top; the caller still needs the top as the
      // final height, or a bar would stop at 99%.
      report(progressTop, 1, true, true);
      progressScan = true;
    } catch {
      // A PROGRESS ATTEMPT IS NOT THE VERDICT. If the library cannot sync from this height, the rescan path below
      // still reads the wallet; a listening caller only loses the bar, not the withdrawal.
    } finally {
      if (listening) {
        try {
          await driver.removeListener(listener);
        } catch {
          /* the wallet may already be closing */
        }
      }
    }
  }
  if (!progressScan) {
    try {
      await step("rescanBlockchain", () => driver.rescanBlockchain());
    } catch (error) {
      rescanError = error;
    }

    // A FAILED SYNC IS BEST-EFFORT, exactly as in the signing step: what blocks a withdrawal is the spendable
    // remainder, and it is read below. The library throws low-level while scanning a chain it cannot read; that must
    // not pre-empt the verdict. The error is remembered and named in `scanIncompleteReason`.
    try {
      await wallet.sync();
    } catch (error) {
      syncError = error;
    }
  }

  let total = asAmount(await step("getBalance", () => driver.getBalance()), "balance");
  let unlocked = asAmount(await step("unlockedBalance", () => wallet.unlockedBalance()), "unlockedBalance");
  let passes = 1;
  let lockedPass = false;
  // A LOCKED BALANCE MAY NEED THE OPTIONAL SPENT-STATUS PASS. A public node can refuse that call; the full scan
  // itself is still complete, but "no spendable coins" cannot be read as "nothing is locked" when the status was
  // never checked. Keep the scan and name the missing fact instead of failing the whole restore.
  let spentChecked = true;

  // THE SECOND PASS: coins exist but none is spendable. The spent status is re-checked and the wallet is synced
  // again; the arrival may have been locked by time rather than lost.
  const rescanWhenLocked = request.rescanWhenLocked !== false;
  if (rescanWhenLocked && total > 0n && unlocked === 0n && passes < PASSES) {
    lockedPass = true;
    if (typeof driver.rescanSpent !== "function") {
      spentChecked = false;
    } else {
      try {
        await step("rescanSpent", () => driver.rescanSpent());
      } catch {
        // THE OPTIONAL PASS IS NOT THE FULL SCAN. A node that refuses `rescanSpent` must not discard the balances
        // already read; the caller receives `spent-status-unavailable` and can still decide what to do.
        spentChecked = false;
      }
      if (spentChecked) {
        try {
          await wallet.sync();
        } catch (error) {
          syncError = error;
        }
        total = asAmount(await step("getBalance", () => driver.getBalance()), "balance");
        unlocked = asAmount(await step("unlockedBalance", () => wallet.unlockedBalance()), "unlockedBalance");
        passes += 1;
      }
    }
  }

  const completeness = await scanCompleteness(driver, { syncError, rescanError, spentChecked });
  return {
    total: total.toString(),
    unlocked: unlocked.toString(),
    scanHeight,
    ...completeness,
    passes,
    // Whether the second pass RAN - not whether it helped. A reader must be able to tell "nothing was locked" from
    // "it was locked and stayed locked".
    lockedPass,
    window: windowReport,
  };
}
