// THE BINARY BLOCK PARSER: PARSER TESTS PLUS THE INDEPENDENT monero-ts ORACLE.
//
// The test files live beside this runner so `node --test` can execute them directly; this wrapper gives the SDK
// check battery one deterministic entry point and prints its named `ok` line.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["tools/monero-blocks-parser.test.mjs", "tools/monero-blocks-parser-oracle.test.mjs"];
const result = spawnSync(process.execPath, ["--test", ...files], { cwd: root, encoding: "utf8" });
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
if (result.status !== 0) {
  console.error("FAIL monero-blocks-parser tests");
  process.exit(result.status || 1);
}
console.log("  ok    monero blocks parser: parser and oracle tests passed");
