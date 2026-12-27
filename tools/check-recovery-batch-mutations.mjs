#!/usr/bin/env node
// BREAKING RUN FOR THE BATCH RECOVERY GUARD.
//
// A guard nobody has seen fail is decoration. This script copies only the source, engine, guard and fixture into a
// throwaway tree, removes one load-bearing check in src/xmr-arrival.mjs, runs tools/check-recovery-batch.mjs as its
// own process, and requires the guard to turn red. The shipped baseline must be green first; the copy is removed
// after every case and the working checkout is never modified.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const temp = mkdtempSync(join(tmpdir(), "sdk-recovery-batch-mutations-"));
try {
  for (const dir of ["src", "engine"]) {
    cpSync(join(ROOT, dir), join(temp, dir), { recursive: true });
  }
  cpSync(join(ROOT, "tools", "check-recovery-batch.mjs"), join(temp, "tools", "check-recovery-batch.mjs"));
  cpSync(
    join(ROOT, "tools", "fixtures", "monero-blocks-parser"),
    join(temp, "tools", "fixtures", "monero-blocks-parser"),
    { recursive: true },
  );
  cpSync(join(ROOT, "package.json"), join(temp, "package.json"));
  const modules = join(ROOT, "node_modules");
  if (existsSync(modules))
    symlinkSync(modules, join(temp, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const sourcePath = join(temp, "src", "xmr-arrival.mjs");
  const guardPath = join(temp, "tools", "check-recovery-batch.mjs");
  const source = readFileSync(sourcePath, "utf8").replace(/\r\n/g, "\n");
  const runGuard = () => {
    try {
      const stdout = execFileSync(process.execPath, [guardPath], {
        cwd: temp,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      return { code: 0, output: stdout };
    } catch (error) {
      return { code: error.status ?? 1, output: String(error.stdout || "") + String(error.stderr || "") };
    }
  };

  const problems = [];
  const baseline = runGuard();
  if (baseline.code !== 0) problems.push("the unmutated guard is already red: " + baseline.output.slice(-300));

  const CASES = [
    {
      name: "the cross-batch parent-link check",
      from: 'if (previousHash && (!block.parent || normalizedHash(block.parent) !== previousHash)) throw new Error("reorg");',
      to: 'if (false) throw new Error("reorg");',
    },
    {
      name: "the partial-batch length check",
      from: "if (\n    !blocks ||\n    !txsList ||\n    !hashes ||\n    !minerHashes ||\n    (options.withSources === true && (!sources || sources.length !== heights.length)) ||\n    blocks.length !== heights.length ||\n    txsList.length !== heights.length ||\n    hashes.length !== heights.length ||\n    minerHashes.length !== heights.length\n  ) {",
      to: "if (!blocks || !txsList || !hashes || !minerHashes) {",
    },
    {
      name: "the per-block height check",
      from: "!Number.isSafeInteger(minerHeight) ||\n      minerHeight !== height",
      to: "!Number.isSafeInteger(minerHeight)",
    },
    {
      name: "the smaller-batch split on a batch limit",
      from: "if (error && error.batchLimit === true && heights.length > 1) {",
      to: "if (false) {",
    },
    {
      name: "the pool-budget incomplete answer",
      from: "if (poolBudget && isPoolBudgetError(error)) {",
      to: "if (false) {",
    },
    {
      name: "the header-validated cache prefix",
      from: "if (headerHash === page.blocks.get(candidate).hash) {",
      to: "if (false) {",
    },
    {
      name: "the reorganisation walk-down to the common ancestor",
      from: "candidate -= 1;",
      to: "break;",
    },
    {
      name: "the absence gate for a partial pool",
      from: "    !recovery.poolIncomplete &&\n",
      to: "    true &&\n",
    },
    {
      name: "the page cache reset on a reorganisation between batches",
      from: 'if (String(error && error.message) === "reorg") clearPageBlocks(node);',
      to: "if (false) clearPageBlocks(node);",
    },
    {
      name: "the checkpoint witness page cache bypass",
      from: "pageCache: checkpoint === null,",
      to: "pageCache: true,",
    },
    {
      name: "the page search result reuse",
      from: "if (remembered && remembered.hash === raw.hash && remembered.block && remembered.scan)",
      to: "if (false)",
    },
    {
      name: "the pool search body check",
      from: "let entry = remembered && remembered.bodyKey === bodyKey ? remembered.result : null;",
      to: "let entry = remembered ? remembered.result : null;",
    },
    {
      name: "the pool search reuse",
      from: "let entry = remembered && remembered.bodyKey === bodyKey ? remembered.result : null;",
      to: "let entry = null;",
    },
    {
      name: "the missing clock fallback for a time lock",
      from: "const nowSecondsOf = (value) => {\n  if (value === null || value === undefined) return Math.floor(Date.now() / 1000);\n  const seconds = Number(value);\n  return Number.isFinite(seconds) ? seconds : Math.floor(Date.now() / 1000);\n};",
      to: "const nowSecondsOf = (value) => Number(value);",
    },
  ];

  try {
    for (const item of CASES) {
      if (!source.includes(item.from)) {
        problems.push(`${item.name}: the mutation anchor is missing`);
        continue;
      }
      const mutated = source.split(item.from).join(item.to);
      writeFileSync(sourcePath, mutated, "utf8");
      try {
        const red = runGuard();
        if (red.code === 0) problems.push(`${item.name}: removing the check left the guard green`);
        else console.log(`  ok    removing ${item.name} turns the batch guard red`);
      } finally {
        writeFileSync(sourcePath, source, "utf8");
      }
    }
  } finally {
    writeFileSync(sourcePath, source, "utf8");
  }

  if (problems.length) {
    console.error("FAILED: " + problems.join("; "));
    process.exitCode = 1;
  } else {
    console.log("recovery-batch mutations: baseline green and all breaking cases red");
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
