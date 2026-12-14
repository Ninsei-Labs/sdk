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
  cpSync(join(ROOT, "tools", "fixtures", "monero-blocks-parser"), join(temp, "tools", "fixtures", "monero-blocks-parser"), { recursive: true });
  cpSync(join(ROOT, "assets", "vendors", "sdk"), join(temp, "assets", "vendors", "sdk"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(temp, "package.json"));
  const modules = join(ROOT, "node_modules");
  if (existsSync(modules)) symlinkSync(modules, join(temp, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const sourcePath = join(temp, "src", "xmr-arrival.mjs");
  const guardPath = join(temp, "tools", "check-browser-suite.mjs");
  const source = readFileSync(sourcePath, "utf8").replace(/\r\n/g, "\n");
  const runGuard = () => {
    try {
      const stdout = execFileSync(process.execPath, [guardPath], {
        cwd: temp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        env: { ...process.env, BROWSER_SUITE_SCENARIOS: "batch-direct", BROWSER_SUITE_PROFILES: "browser" },
      });
      return { code: 0, output: stdout };
    } catch (error) {
      return { code: error.status ?? 1, output: String(error.stdout || "") + String(error.stderr || "") };
    }
  };

  const problems = [];
  const baseline = runGuard();
  if (baseline.code !== 0) problems.push("the unmutated browser guard is already red: " + baseline.output.slice(-300));

  const anchor = "if (value === undefined || value === null) return \"batch\";";
  if (!source.includes(anchor)) {
    problems.push("the block-read default anchor is missing");
  } else {
    writeFileSync(sourcePath, source.replace(anchor, "if (value === undefined || value === null) return \"single\";"), "utf8");
    try {
      const red = runGuard();
      if (red.code === 0) problems.push("changing the default reader to single left the browser guard green");
      else console.log("  ok    changing the default reader to single turns the browser guard red");
    } finally {
      writeFileSync(sourcePath, source, "utf8");
    }
  }

  if (problems.length) {
    console.error("FAILED: " + problems.join("; "));
    process.exitCode = 1;
  } else {
    console.log("browser-suite mutations: baseline green and the default-reader breaking case red");
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
