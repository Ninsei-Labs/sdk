#!/usr/bin/env node
// BREAKING RUN FOR THE BROWSER ACCEPTANCE GUARD.
//
// A guard nobody has seen fail is decoration. This copies the sources, the browser suite and the built SDK assets
// into a throwaway tree, changes the default block reader from `batch` to `single`, and requires the browser guard
// to turn red. The baseline must be green first; the working checkout is never modified.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const temp = mkdtempSync(join(tmpdir(), "sdk-browser-suite-mutations-"));
try {
  for (const dir of ["src", "engine"]) {
    cpSync(join(ROOT, dir), join(temp, dir), { recursive: true });
  }
  cpSync(join(ROOT, "tools", "check-browser-suite.mjs"), join(temp, "tools", "check-browser-suite.mjs"));
  cpSync(join(ROOT, "tools", "browser-suite-entry.mjs"), join(temp, "tools", "browser-suite-entry.mjs"));
  cpSync(join(ROOT, "tools", "build-sdk.mjs"), join(temp, "tools", "build-sdk.mjs"));
  cpSync(join(ROOT, "tools", "sdk-browser-entry.mjs"), join(temp, "tools", "sdk-browser-entry.mjs"));
  cpSync(
    join(ROOT, "tools", "fixtures", "monero-blocks-parser"),
    join(temp, "tools", "fixtures", "monero-blocks-parser"),
    { recursive: true },
  );
  cpSync(join(ROOT, "assets", "vendors", "sdk"), join(temp, "assets", "vendors", "sdk"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(temp, "package.json"));
  const modules = join(ROOT, "node_modules");
  if (existsSync(modules))
    symlinkSync(modules, join(temp, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const sourcePath = join(temp, "src", "xmr-arrival.mjs");
  const workerPath = join(temp, "src", "recovery-worker.mjs");
  const workerThreadPath = join(temp, "src", "sdk-recovery-worker.js");
  const guardPath = join(temp, "tools", "check-browser-suite.mjs");
  const source = readFileSync(sourcePath, "utf8").replace(/\r\n/g, "\n");
  const workerSource = readFileSync(workerPath, "utf8").replace(/\r\n/g, "\n");
  const workerThreadSource = readFileSync(workerThreadPath, "utf8").replace(/\r\n/g, "\n");
  const runGuard = ({ scenarios = "batch-direct", profiles = "browser" } = {}) => {
    try {
      const stdout = execFileSync(process.execPath, [guardPath], {
        cwd: temp,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, BROWSER_SUITE_SCENARIOS: scenarios, BROWSER_SUITE_PROFILES: profiles },
      });
      return { code: 0, output: stdout };
    } catch (error) {
      return { code: error.status ?? 1, output: String(error.stdout || "") + String(error.stderr || "") };
    }
  };
  const rebuildWorker = () => {
    execFileSync(process.execPath, [join(temp, "tools", "build-sdk.mjs")], {
      cwd: temp,
      encoding: "utf8",
      stdio: "ignore",
      windowsHide: true,
    });
  };

  const problems = [];
  const baseline = runGuard();
  if (baseline.code !== 0) problems.push("the unmutated browser guard is already red: " + baseline.output.slice(-300));
  const stalledScenarios = "worker-stalled-timeout,worker-stalled-abort";
  const stalledBaseline = runGuard({ scenarios: stalledScenarios });
  if (stalledBaseline.code !== 0)
    problems.push("the unmutated stalled-worker guard is already red: " + stalledBaseline.output.slice(-300));
  const cacheScenarios = "worker-cache-repeated";
  const cacheBaseline = runGuard({ scenarios: cacheScenarios });
  if (cacheBaseline.code !== 0)
    problems.push("the unmutated worker-cache guard is already red: " + cacheBaseline.output.slice(-300));

  const anchor = 'if (value === undefined || value === null) return "batch";';
  if (!source.includes(anchor)) {
    problems.push("the block-read default anchor is missing");
  } else {
    writeFileSync(
      sourcePath,
      source.replace(anchor, 'if (value === undefined || value === null) return "single";'),
      "utf8",
    );
    try {
      const red = runGuard();
      if (red.code === 0) problems.push("changing the default reader to single left the browser guard green");
      else console.log("  ok    changing the default reader to single turns the browser guard red");
    } finally {
      writeFileSync(sourcePath, source, "utf8");
    }
  }

  const cancelAnchor = "const cancel = () => {\n    void reader.cancel().catch(() => {});\n  };";
  const keepAnchor =
    "        // THE CONTROLLER STAYS UNTIL THE READ FINISHES. After headers have crossed, the worker may still consume a\n        // transferred stream; a later fetch-abort must find this controller to abort the fetch and release its\n        // connection. The read's finish path clears the map.\n";
  if (!source.includes(cancelAnchor) || !workerSource.includes(keepAnchor)) {
    problems.push("the stalled-worker mutation anchors are missing");
  } else {
    writeFileSync(sourcePath, source.replace(cancelAnchor, "const cancel = () => {};"), "utf8");
    writeFileSync(
      workerPath,
      workerSource.replace(keepAnchor, "        fetchControllers.delete(data.fetchId);\n"),
      "utf8",
    );
    rebuildWorker();
    try {
      const red = runGuard({ scenarios: stalledScenarios });
      if (red.code === 0) problems.push("restoring the stalled-read path left the stalled-worker guard green");
      else console.log("  ok    restoring the stalled-read path turns the stalled-worker guard red");
    } finally {
      writeFileSync(sourcePath, source, "utf8");
      writeFileSync(workerPath, workerSource, "utf8");
    }
  }

  const pageCacheAnchor = "pageCache: memory,";
  if (!workerSource.includes(pageCacheAnchor)) {
    problems.push("the page cache handoff anchor is missing");
  } else {
    writeFileSync(workerPath, workerSource.replace(pageCacheAnchor, "pageCache: null,"), "utf8");
    try {
      const red = runGuard({ scenarios: cacheScenarios });
      if (red.code === 0) problems.push("removing the page cache handoff left the worker-cache guard green");
      else console.log("  ok    removing the page cache handoff turns the worker-cache guard red");
    } finally {
      writeFileSync(workerPath, workerSource, "utf8");
    }
  }

  const workerImportAnchor = "if (data.pageCache) importRecoveryPageMemory(data.pageCache);";
  if (!workerThreadSource.includes(workerImportAnchor)) {
    problems.push("the worker cache import anchor is missing");
  } else {
    writeFileSync(workerThreadPath, workerThreadSource.replace(workerImportAnchor, ""), "utf8");
    rebuildWorker();
    try {
      const red = runGuard({ scenarios: cacheScenarios });
      if (red.code === 0) problems.push("removing the worker cache import left the worker-cache guard green");
      else console.log("  ok    removing the worker cache import turns the worker-cache guard red");
    } finally {
      writeFileSync(workerThreadPath, workerThreadSource, "utf8");
      rebuildWorker();
    }
  }

  const newCacheScenarios =
    "worker-cache-overlap-same,worker-cache-overlap-queue,worker-cache-new-block,worker-cache-after-verify";
  const newCacheBaseline = runGuard({ scenarios: newCacheScenarios });
  if (newCacheBaseline.code !== 0)
    problems.push("the unmutated new cache guards are already red: " + newCacheBaseline.output.slice(-300));

  const coalesceAnchor = "    if (running) return running.promise.then((result) => cloneReadResult(result));";
  if (!workerSource.includes(coalesceAnchor)) {
    problems.push("the coalescing anchor is missing");
  } else {
    writeFileSync(workerPath, workerSource.replace(coalesceAnchor, "    if (false) return running.promise;"), "utf8");
    try {
      const red = runGuard({ scenarios: "worker-cache-overlap-same" });
      if (red.code === 0) problems.push("removing coalescing left the overlap guard green");
      else console.log("  ok    removing coalescing turns the overlap guard red");
    } finally {
      writeFileSync(workerPath, workerSource, "utf8");
    }
  }

  const queueAnchor = "  const runPromise = previous.then(() => runRecoveryWithWorker(request));";
  if (!workerSource.includes(queueAnchor)) {
    problems.push("the per-node queue anchor is missing");
  } else {
    writeFileSync(
      workerPath,
      workerSource.replace(queueAnchor, "  const runPromise = runRecoveryWithWorker(request);"),
      "utf8",
    );
    try {
      const red = runGuard({ scenarios: "worker-cache-overlap-queue" });
      if (red.code === 0) problems.push("removing the per-node queue left the overlap guard green");
      else console.log("  ok    removing the per-node queue turns the overlap guard red");
    } finally {
      writeFileSync(workerPath, workerSource, "utf8");
    }
  }

  const nodeClearAnchor = "    pageBlockCaches.delete(url);";
  if (!source.includes(nodeClearAnchor)) {
    problems.push("the per-node clear anchor is missing");
  } else {
    writeFileSync(sourcePath, source.replace(nodeClearAnchor, "    pageBlockCaches.clear();"), "utf8");
    try {
      const red = runGuard({ scenarios: "worker-cache-after-verify" });
      if (red.code === 0) problems.push("clearing every node cache left the per-node guard green");
      else console.log("  ok    clearing every node cache turns the per-node guard red");
    } finally {
      writeFileSync(sourcePath, source, "utf8");
    }
  }

  const poolExportAnchor = "    if (url === null || key === url) overBudget.set(key, until);";
  if (!source.includes(poolExportAnchor)) {
    problems.push("the pool export anchor is missing");
  } else {
    writeFileSync(sourcePath, source.replace(poolExportAnchor, "    if (false) overBudget.set(key, until);"), "utf8");
    try {
      const red = runGuard({ scenarios: "worker-cache-pool-six" });
      if (red.code === 0) problems.push("dropping the over-budget pool export left the pool guard green");
      else console.log("  ok    dropping the over-budget pool export turns the pool guard red");
    } finally {
      writeFileSync(sourcePath, source, "utf8");
    }
  }

  if (problems.length) {
    console.error("FAILED: " + problems.join("; "));
    process.exitCode = 1;
  } else {
    console.log("browser-suite mutations: baseline green and all breaking cases red");
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
