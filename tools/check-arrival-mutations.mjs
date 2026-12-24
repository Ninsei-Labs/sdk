#!/usr/bin/env node
// THE ARRIVAL GUARDS ARE LOAD-BEARING.
//
// The consensus check drives the real verifyArrival cases, but a case stays green if the guard it protects is
// removed and a later fallback returns the same shape. These mutations are the deletion proofs: an unsynchronized
// witness must stop counting as absence, and a key that does not belong to the address must be refused before the
// network walk.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { addressFromKeys } from "../engine/monero/address.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const G = ed25519.Point.BASE;
const VIEW = 11n;
const SPEND = 13n;
const spendPub = G.multiply(SPEND).toHex();
const viewPub = G.multiply(VIEW).toHex();
const address = addressFromKeys({ network: "stagenet", kind: "primary", spendPub, viewPub }, { keccak256 });
const wrongSpend = G.multiply(SPEND + 1n).toHex();
const dir = mkdtempSync(join(tmpdir(), "sdk-arrival-mutations-"));

let pass = 0;
const problems = [];
const ok = (name) => {
  pass += 1;
  console.log("  ok    " + name);
};
const bad = (name, why) => {
  problems.push(name + ": " + why);
  console.log("  FAIL  " + name + ": " + why);
};

const fetchFor =
  ({ synchronized, tx = false, empty = false } = {}) =>
  async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return { ok: true, json: async () => ({ result: { status: "OK", height: 121, synchronized } }) };
    if (body.method === "get_block") {
      const at = Number(body.params && body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: { height: at, hash: "a".repeat(64) },
            tx_hashes: tx ? ["b".repeat(64)] : [],
          },
        }),
      };
    }
    if (String(url).endsWith("/get_transaction_pool_hashes")) {
      return { ok: true, json: async () => ({ status: "OK", tx_hashes: [] }) };
    }
    if (body.method === "get_transactions")
      return { ok: true, json: async () => ({ status: "OK", txs: [], txs_as_json: [] }) };
    if (empty) throw new Error("unexpected call");
    return { ok: true, json: async () => ({ status: "OK", txs: [], txs_as_json: [] }) };
  };

const request = (overrides = {}) => ({
  nodes: [
    { url: "https://a.example", operator: "A" },
    { url: "https://b.example", operator: "B" },
  ],
  address,
  viewSecret: VIEW,
  spendPub,
  expectedAtomic: "1",
  minConfirmations: 1,
  blockRead: "single",
  fromHeight: 120,
  txid: null,
  fetch: fetchFor({ synchronized: false }),
  ...overrides,
});

async function mutatedLadder(from, to, name, all = false) {
  const source = readFileSync(join(ROOT, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
  const needles = Array.isArray(from) ? from : [from];
  let changed = source;
  if (all) {
    for (const needle of needles) changed = changed.split(needle).join(to);
  } else {
    const at = source.indexOf(needles[0]);
    if (at < 0) throw new Error("the mutation did not apply: " + needles[0].slice(0, 70));
    changed = source.slice(0, at) + to + source.slice(at + needles[0].length);
  }
  if (changed === source) throw new Error("the mutation changed nothing: " + needles[0].slice(0, 70));
  const rewritten = changed.replace(
    /from\s+"(\.{1,2}\/[^"]+)"/g,
    (whole, rel) => `from "${pathToFileURL(join(ROOT, "src", rel)).href}"`,
  );
  const file = join(dir, name + ".mjs");
  writeFileSync(file, rewritten, "utf8");
  return import(pathToFileURL(file).href + "?v=" + name);
}

try {
  const real = await import(pathToFileURL(join(ROOT, "src", "xmr-arrival.mjs")).href);
  const pending = await real.verifyArrivalLegacy(request());
  if (pending && pending.state === "pending" && pending.absent === false)
    ok("the shipped module does not call two stale witnesses absent");
  else bad("shipped unsynchronized verdict", JSON.stringify(pending));

  const noSyncCheck = await mutatedLadder("if (!info.synced) {", "if (false) {", "no-sync-check", true);
  const staleMutant = await noSyncCheck.verifyArrivalLegacy(request());
  if (staleMutant && staleMutant.absent === true)
    ok("removing both sync checks makes the stale pair absent (the guard is load-bearing)");
  else bad("sync-check mutation", JSON.stringify(staleMutant));

  // EACH CHECK ALONE. Removing only the block-walk guard leaves the pool guard refusing the stale pair; removing
  // only the pool guard leaves the block walk refusing it. The combined mutation above is the positive control.
  const noBlockSync = await mutatedLadder(
    "if (!info.synced) {\n      staleWitnesses",
    "if (false) {\n      staleWitnesses",
    "no-block-sync",
  );
  const blockStale = await noBlockSync.verifyArrivalLegacy(request());
  if (blockStale && blockStale.absent === false) ok("the pool guard still refuses a stale block witness");
  else bad("block sync mutation", JSON.stringify(blockStale));
  const noPoolSync = await mutatedLadder(
    "if (!info.synced) {\n        continue;\n      }",
    "if (false) {\n        continue;\n      }",
    "no-pool-sync",
  );
  const poolStale = await noPoolSync.verifyArrivalLegacy(request());
  if (poolStale && poolStale.absent === false) ok("the block walk still refuses a stale pool witness");
  else bad("pool sync mutation", JSON.stringify(poolStale));

  let originalMismatch = null;
  try {
    await real.verifyArrivalLegacy(request({ spendPub: wrongSpend, fetch: fetchFor({ synchronized: true }) }));
  } catch (error) {
    originalMismatch = error;
  }
  if (originalMismatch && originalMismatch.code === "xmr-address-mismatch")
    ok("the shipped module refuses a key from another address");
  else
    bad(
      "original key binding",
      JSON.stringify(originalMismatch && (originalMismatch.code || originalMismatch.message)),
    );

  const noSpendCheck = await mutatedLadder("if (!bound.ok) {", "if (false) {", "no-spend-check");
  let mutantMismatch = null;
  try {
    await noSpendCheck.verifyArrivalLegacy(request({ spendPub: wrongSpend, fetch: fetchFor({ synchronized: true }) }));
  } catch (error) {
    mutantMismatch = error;
  }
  if (!mutantMismatch || mutantMismatch.code !== "xmr-address-mismatch") {
    ok("removing the address binding stops refusing the wrong key (the guard is load-bearing)");
  } else bad("spend-check mutation", "it kept refusing");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (problems.length) {
  console.log("FAILED: " + problems.length + " (passed " + pass + ")");
  process.exit(1);
}
console.log("arrival mutations: " + pass + " checks passed.");
