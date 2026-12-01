#!/usr/bin/env node
// A RECOVERY-ROOT SUBKEY MUST NAME ITS PURPOSE AND ITS PUBLIC ORDER SCOPE.
//
// The one recovery key may derive session, authorization and per-order keys. If the purpose or any scope field is
// dropped from the binding, two different uses collide. This check drives the public derivation and then removes
// the purpose from a copy of the binding module; the collision must appear, so the domain is load-bearing.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as recovery from "../src/public/recovery.mjs";
import { recoverySubkeyBinding } from "../src/recovery-subkey.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORDS = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const CHAIN = 421614;
const FACTORY = "0x" + "dd".repeat(20);
const ORDER = "0x" + "bb".repeat(20);
const request = { mnemonic: WORDS, chainId: CHAIN, factory: FACTORY, order: ORDER };
let pass = 0;
const fails = [];
const ok = (m) => { pass += 1; console.log("  ok    " + m); };
const bad = (m) => { fails.push(m); console.log("  FAIL  " + m); };
const refusal = (fn) => { try { fn(); return null; } catch (error) { return error; } };

console.log("=== 1) THE PUBLIC SUBKEY IS DETERMINISTIC AND PURPOSE/ORDER SEPARATED ===");
{
  const order = recovery.recoverySubkey({ ...request, purpose: "order" });
  const again = recovery.recoverySubkey({ ...request, purpose: "order" });
  if (order.key === again.key && order.key !== recovery.recoverySubkey({ ...request, purpose: "session" }).key
    && order.key !== recovery.recoverySubkey({ ...request, purpose: "authorization" }).key
    && order.key !== recovery.recoverySubkey({ ...request, purpose: "order", order: "0x" + "bc".repeat(20) }).key) {
    ok("one root gives one key per purpose and order");
  } else bad("the public subkey lost purpose/order separation");
  if (/^0x[0-9a-f]{64}$/.test(order.key) && !order.key.includes(WORDS.split(" ")[0])) {
    ok("the subkey is 32 bytes and does not carry the words");
  } else bad("the subkey shape or secrecy is wrong: " + order.key);
}

console.log("=== 2) A BAD PURPOSE OR SCOPE IS A NAMED REFUSAL ===");
{
  const cases = [
    ["purpose", { ...request, purpose: "unknown" }],
    ["factory", { ...request, purpose: "order", factory: "not-an-address" }],
    ["order", { ...request, purpose: "order", order: "not-an-address" }],
    ["role", { ...request, purpose: "order", role: "Not A Role" }],
    ["chainId", { ...request, purpose: "order", chainId: 0 }],
  ];
  for (const [field, value] of cases) {
    const error = refusal(() => recovery.recoverySubkey(value));
    if (error && error.code === "bad-input" && error.params && error.params.field === field) {
      ok("bad " + field + " is refused by name");
    } else bad("bad " + field + ": " + JSON.stringify(error && { code: error.code, params: error.params }));
  }
}

console.log("=== 3) BREAKING RUN: DROPPING THE PURPOSE COLLIDES TWO USES ===");
{
  const source = readFileSync(join(ROOT, "src/recovery-subkey.mjs"), "utf8");
  const anchor = "RECOVERY_SUBKEY_DOMAIN, purpose, chainIdOf(chainId)";
  if (!source.includes(anchor)) throw new Error("the purpose anchor is missing from the binding");
  const mutated = source
    .replace(anchor, "RECOVERY_SUBKEY_DOMAIN, chainIdOf(chainId)")
    .replace('from "./errors.mjs"', 'from "' + pathToFileURL(join(ROOT, "src/errors.mjs")).href + '"');
  const dir = mkdtempSync(join(tmpdir(), "recovery-subkey-"));
  const copy = join(dir, "recovery-subkey.mjs");
  try {
    writeFileSync(copy, mutated, "utf8");
    const mod = await import(pathToFileURL(copy).href + "?run=" + Date.now());
    const one = mod.recoverySubkeyBinding({ ...request, purpose: "order" });
    const two = mod.recoverySubkeyBinding({ ...request, purpose: "session" });
    if (one === two) ok("the mutated copy collides on purpose, as expected");
    else bad("the mutated copy still separated purposes; the breaking run is not load-bearing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("");
console.log(fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "recovery subkeys: " + pass + " checks passed.");
if (fails.length) process.exit(1);
