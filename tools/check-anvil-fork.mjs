#!/usr/bin/env node
// A REAL CONTRACT ROUND TRIP ON A LOCAL FORK, WITHOUT REAL MONEY.
//
// Anvil forks Arbitrum Sepolia, so the factory, registry, cashier and implementation are the deployed ones. Two of
// Anvil's unlocked accounts stand in for a provider and a user; the quote is signed locally with the provider key.
// The script then does what the SDK does on the money path: predict, createOrderAndFund, markReady, claim - and
// verifies the event, the escrow address and the revealed half.
//
// It starts nothing itself: CI starts `anvil --fork-url...` and waits for the port. Run locally with:
//   anvil --fork-url https://sepolia-rollup.arbitrum.io/rpc
//   ANVIL_RPC=http://127.0.0.1:8545 node tools/check-anvil-fork.mjs
import { randomBytes } from "node:crypto";
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";
import { encodeCreateOrderAndFund, encodePredict, decodeAddress, ORDER_CREATED_TOPIC } from "../engine/evm/factory.js";
import { fundOrder, fundingRevertReason } from "../engine/evm/funding.js";
import { ed25519, keccak256, secp256k1 } from "../src/primitives.mjs";
import { quoteDigest, signQuoteDigest } from "../src/quoteEip712Spec.mjs";
import { deploymentFor } from "../engine/core/config.js";

const RPC = process.env.ANVIL_RPC || "http://127.0.0.1:8545";
const PIN = deploymentFor("arbitrum-sepolia").escrow;
const FACTORY = (process.env.ANVIL_FACTORY || PIN.address).toLowerCase();
const REGISTRY = (process.env.ANVIL_REGISTRY || PIN.registry).toLowerCase();
const CASHIER = (process.env.ANVIL_CASHIER || PIN.cashier).toLowerCase();
// THE PROVIDER IS BORN WITH THE RUN. A committed private key, even Anvil's public default, trips push
// protection; this key signs the quote and Anvil impersonates its address for the registry and decline calls.
const PROVIDER_KEY = "0x" + randomBytes(32).toString("hex");
const PROVIDER =
  "0x" +
  Buffer.from(keccak256(secp256k1.getPublicKey(Buffer.from(PROVIDER_KEY.slice(2), "hex"), false).slice(1)))
    .subarray(-20)
    .toString("hex");
const LOCKER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const RELAYER = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"; // sends a claim for the tip; never the claimer
const AMOUNT = 1_000_000_000_000_000_000n; // 1 ETH, no fee
const XMR_AMOUNT = 1_000_000_000_000n; // 1 XMR in atomic units

let pass = 0;
const fails = [];
const ok = (m) => {
  pass += 1;
  console.log("  ok    " + m);
};
const bad = (m) => {
  fails.push(m);
  console.log("  FAIL  " + m);
};
const safeJson = (value) => JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const addrWord = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const selector = (signature) =>
  "0x" +
  Buffer.from(keccak256(new TextEncoder().encode(signature)))
    .subarray(0, 4)
    .toString("hex");

let nextId = 1;
async function rpc(method, params = []) {
  const answer = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const body = await answer.json();
  if (body.error) throw new Error(method + ": " + JSON.stringify(body.error));
  return body.result;
}
const call = (to, data) => rpc("eth_call", [{ to, data }, "latest"]);
const ethBalance = async (a) => BigInt(await rpc("eth_getBalance", [a, "latest"]));
const send = (from, to, data, value = 0) =>
  rpc("eth_sendTransaction", [{ from, to, data, value: "0x" + BigInt(value).toString(16), gas: "0xc3500" }]);
const sendWithGas = (from, to, data, value, gas) =>
  rpc("eth_sendTransaction", [
    {
      from,
      to,
      data,
      value: "0x" + BigInt(value).toString(16),
      gas: "0x" + BigInt(gas).toString(16),
    },
  ]);
async function receipt(hash) {
  for (let i = 0; i < 40; i += 1) {
    const r = await rpc("eth_getTransactionReceipt", [hash]);
    if (r) return r;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("no receipt after 10s: " + hash);
}
async function statusOf(address) {
  const code = await rpc("eth_getCode", [address, "latest"]);
  if (!code || code === "0x") throw new Error("no code at " + address);
}

const setRegistry = selector("set(string,bytes32,uint32,address)");
const providerOf = selector("providerOf(address)");

async function registerProvider(factory) {
  // set("", bytes32(0), 1, factory): an empty endpoint is valid; the record is what makes providerOf answer.
  const data = setRegistry + word(0x80) + word(0) + word(1) + addrWord(factory) + word(0);
  await receipt(await send(PROVIDER, REGISTRY, data));
  const answer = await call(REGISTRY, providerOf + addrWord(PROVIDER));
  return "0x" + answer.slice(-40).toLowerCase();
}

function buildQuote({ salt, nonce, now, claimTip = 0n }) {
  const readyBy = now + 3600;
  const t1 = readyBy + 3600;
  const halves = {
    commitHalfLocker: halfCommitmentHex(11n, secp256k1, keccak256),
    commitHalfClaimer: halfCommitmentHex(7n, secp256k1, keccak256),
    edPointLocker: ed25519.Point.BASE.multiply(11n).toHex(),
    edPointClaimer: ed25519.Point.BASE.multiply(7n).toHex(),
    edViewPointLocker: ed25519.Point.BASE.multiply(22n).toHex(),
  };
  const quote = {
    provider: PROVIDER,
    quoteKey: PROVIDER,
    registry: REGISTRY,
    cashier: CASHIER,
    locker: LOCKER,
    claimer: PROVIDER,
    amount: AMOUNT.toString(),
    readyBy,
    t1,
    salt,
    chainId: 421614,
    feeBps: 0,
    fee: "0",
    feeRecipient: PROVIDER,
    validUntil: now + 600,
    nonce,
    xmrAmount: XMR_AMOUNT.toString(),
    claimTip: BigInt(claimTip).toString(),
    factory: FACTORY,
    ...halves,
  };
  quote.signature = signQuoteDigest({
    crypto: { secp256k1 },
    digest: quoteDigest({ crypto: { secp256k1, keccak256 }, quote }),
    privateKey: PROVIDER_KEY,
  });
  return quote;
}

async function runOrder({ salt, nonce, label, mode = "claim", claimTip = 0n, claimSender = PROVIDER }) {
  const latest = await rpc("eth_getBlockByNumber", ["latest", false]);
  const now = Number(BigInt(latest.timestamp));
  const quote = buildQuote({ salt, nonce, now, claimTip });

  const predicted = decodeAddress(await call(FACTORY, encodePredict(quote)));
  const hash = await send(LOCKER, FACTORY, encodeCreateOrderAndFund(quote), AMOUNT);
  const r = await receipt(hash);
  if (Number(r.status) !== 1) throw new Error(label + ": createOrderAndFund reverted: " + hash);
  const log = r.logs.find((entry) => String(entry.topics[0]).toLowerCase() === ORDER_CREATED_TOPIC);
  if (!log) throw new Error(label + ": no OrderCreated in " + hash);
  const escrow = "0x" + String(log.topics[1]).slice(26).toLowerCase();
  if (escrow !== predicted) throw new Error(label + ": event escrow " + escrow + " != predicted " + predicted);

  if (mode === "claim" || mode === "claim-tip") {
    // markReady is the locker's statement that the XMR arrived; then the claimer (or a relayer) claims the half.
    const mark = selector("markReady()");
    await receipt(await send(LOCKER, escrow, mark));
    const claim = selector("claim(bytes32)");
    await receipt(await send(claimSender, escrow, claim + word(7n)));
  } else if (mode === "refund") {
    // Before readyBy, with no mark, the locker may take the deposit back; it needs the locker's half.
    await receipt(await send(LOCKER, escrow, selector("refund(bytes32)") + word(11n)));
  } else if (mode === "decline") {
    // The claimer may decline while no readiness mark exists; the whole balance returns to the locker.
    await receipt(await send(PROVIDER, escrow, selector("decline()")));
  }

  const claimed = await call(escrow, selector("claimed()"));
  const revealed = await call(escrow, selector("revealedHalf()"));
  const locker = await call(escrow, selector("locker()"));
  const claimer = await call(escrow, selector("claimer()"));
  const status = await call(escrow, selector("status()"));
  const statusWords = status.replace(/^0x/, "").match(/.{64}/g) || [];
  return {
    escrow,
    predicted,
    quote,
    claimed: BigInt(claimed) === 1n,
    refunded: BigInt(statusWords[2] || 0) === 1n,
    revealed: "0x" + revealed.slice(-64),
    locker: "0x" + locker.slice(-40).toLowerCase(),
    claimer: "0x" + claimer.slice(-40).toLowerCase(),
  };
}

async function expectRevert(label, sendIt) {
  try {
    const hash = await sendIt();
    const r = await receipt(hash);
    if (Number(r.status) === 0) return { ok: true, hash };
    return { ok: false, why: "transaction succeeded: " + hash };
  } catch (error) {
    return { ok: true, why: "RPC refused: " + String(error.message || error) };
  }
}

console.log("=== 0) THE FORK HAS THE DEPLOYED CONTRACTS ===");
try {
  await statusOf(FACTORY);
  await statusOf(REGISTRY);
  await statusOf(CASHIER);
  ok("factory, registry and cashier have code on the fork");
} catch (error) {
  bad("fork contracts: " + String(error.message || error));
  console.log("");
  console.log("FAILED: " + fails.length + " (passed " + pass + ")");
  process.exit(1);
}

// Make sure the two stand-in accounts can pay gas and the deposit. A fork usually carries balances, but a fresh
// fork at an old block may not.
await rpc("anvil_impersonateAccount", [PROVIDER]);
await rpc("anvil_setBalance", [PROVIDER, "0x" + (100n * 10n ** 18n).toString(16)]);
await rpc("anvil_setBalance", [LOCKER, "0x" + (100n * 10n ** 18n).toString(16)]);
await rpc("anvil_setBalance", [RELAYER, "0x" + (100n * 10n ** 18n).toString(16)]);

console.log("=== 1) REGISTER THE PROVIDER IN THE REAL REGISTRY ===");
try {
  const owner = await registerProvider(FACTORY);
  if (owner === PROVIDER.toLowerCase()) ok("providerOf(provider) answers the provider");
  else bad("providerOf(provider) = " + owner);
} catch (error) {
  bad("registry set: " + String(error.message || error));
}

console.log("=== 2) A REAL createOrderAndFund, markReady AND claim ===");
try {
  const salt = "0x" + randomBytes(32).toString("hex");
  // A snapshot taken AFTER provider registration and BEFORE the order. `evm_snapshot` / `evm_revert` is the
  // rollback pair: `anvil_loadState` restores a dump but leaves the forked cache in place, so it cannot prove that
  // the order disappeared. The dump is still taken and loaded below to prove the serialized state is readable.
  const snapshot = await rpc("evm_snapshot");
  const result = await runOrder({ salt, nonce: 1, label: "order-1" });
  if (result.claimed && result.revealed === "0x" + word(7n)) ok("claim moved the state and published half 7");
  else bad("claim result: " + JSON.stringify(result));
  if (result.locker === LOCKER.toLowerCase() && result.claimer === PROVIDER.toLowerCase())
    ok("the escrow carries the signed locker and claimer");
  else bad("escrow roles: " + JSON.stringify(result));

  const dump = await rpc("anvil_dumpState");
  if (typeof dump === "string" && dump.length > 2) ok("the state dump is available for reuse");
  else bad("state dump: " + JSON.stringify(dump));
  await rpc("anvil_loadState", [dump]);

  // REWIND AND REPEAT: the first order must disappear, and a second order with a new salt must work without a
  // fresh fork. The deployed factory and the provider record stay (they were in the snapshot).
  await rpc("evm_revert", [snapshot]);
  const firstCode = await rpc("eth_getCode", [result.escrow, "latest"]);
  if (firstCode === "0x") ok("evm_revert removed the first escrow, so scenarios can be repeated");
  else bad("the first escrow survived the revert: " + firstCode.slice(0, 18));
  const second = await runOrder({ salt: "0x" + randomBytes(32).toString("hex"), nonce: 2, label: "order-2" });
  if (!second.claimed) bad("the second order did not claim");
  else ok("a second order ran after the revert with no new fork");
} catch (error) {
  bad("order round trip: " + String(error.message || error));
}

console.log("=== 3) REFUND BEFORE READY, DECLINE BEFORE READY ===");
try {
  const refund = await runOrder({
    salt: "0x" + randomBytes(32).toString("hex"),
    nonce: 3,
    label: "refund",
    mode: "refund",
  });
  if (refund.refunded && !refund.claimed && refund.revealed === "0x" + word(11n))
    ok("refund before ready returns the deposit and publishes the locker half");
  else bad("refund: " + JSON.stringify(refund));

  const decline = await runOrder({
    salt: "0x" + randomBytes(32).toString("hex"),
    nonce: 4,
    label: "decline",
    mode: "decline",
  });
  if (decline.refunded && !decline.claimed && decline.revealed === "0x" + word(0n))
    ok("decline returns the deposit and publishes no half");
  else bad("decline: " + JSON.stringify(decline));
} catch (error) {
  bad("refund/decline: " + String(error.message || error));
}

console.log("=== 4) A RELAYER TAKES THE CLAIM TIP ===");
try {
  const tip = 10_000_000_000_000_000n; // 0.01 ETH
  const before = await ethBalance(PROVIDER);
  const result = await runOrder({
    salt: "0x" + randomBytes(32).toString("hex"),
    nonce: 5,
    label: "tip",
    mode: "claim-tip",
    claimTip: tip,
    claimSender: RELAYER,
  });
  const after = await ethBalance(PROVIDER);
  if (result.claimed && after - before === AMOUNT - tip)
    ok("the claimer receives amount - tip when a relayer sends the claim");
  else bad("claim tip: " + JSON.stringify({ claimed: result.claimed, delta: (after - before).toString() }));
} catch (error) {
  bad("claim tip: " + String(error.message || error));
}

console.log("=== 5) WRONG HALF, WRONG markReady SENDER, DUPLICATE SALT ===");
try {
  const base = await runOrder({
    salt: "0x" + randomBytes(32).toString("hex"),
    nonce: 6,
    label: "negatives",
    mode: "none",
  });
  const mark = selector("markReady()");
  await receipt(await send(LOCKER, base.escrow, mark));
  const wrongHalf = await expectRevert("wrong half", () =>
    send(PROVIDER, base.escrow, selector("claim(bytes32)") + word(8n)),
  );
  if (wrongHalf.ok) ok("a half other than the committed one reverts");
  else bad("wrong half: " + JSON.stringify(wrongHalf));

  const other = await runOrder({
    salt: "0x" + randomBytes(32).toString("hex"),
    nonce: 7,
    label: "marker",
    mode: "none",
  });
  const wrongMarker = await expectRevert("wrong marker", () => send(PROVIDER, other.escrow, mark));
  if (wrongMarker.ok) ok("markReady from a non-locker reverts");
  else bad("wrong markReady sender: " + JSON.stringify(wrongMarker));

  const duplicate = await expectRevert("duplicate salt", () =>
    send(LOCKER, FACTORY, encodeCreateOrderAndFund(base.quote), AMOUNT),
  );
  if (duplicate.ok) ok("reusing the salt for a second createOrderAndFund reverts");
  else bad("duplicate salt: " + JSON.stringify(duplicate));
} catch (error) {
  bad("negative matrix: " + String(error.message || error));
}

console.log("");
console.log("=== 6) A FUNDING RECEIPT MUST SURVIVE CONFIRMATIONS AND A REORG ===");
try {
  const latest = await rpc("eth_getBlockByNumber", ["latest", false]);
  const now = Number(BigInt(latest.timestamp));
  const sdkSend = async (tx) => send(LOCKER, tx.to, tx.data, BigInt(tx.value));
  const sdkCall = async ({ to, data }) => call(to, data);
  const sdkReceipt = async ({ hash }) => rpc("eth_getTransactionReceipt", [hash]);
  const sdkBlockHash = async (at) => {
    const block = await rpc("eth_getBlockByNumber", ["0x" + Number(at).toString(16), false]);
    return block && typeof block.hash === "string" ? block.hash : null;
  };

  const reorgSalt = "0x" + randomBytes(32).toString("hex");
  const reorgQuote = buildQuote({ salt: reorgSalt, nonce: 20, now });
  const reorgPredicted = decodeAddress(await call(FACTORY, encodePredict(reorgQuote)));
  let armed = true;
  const reorgFunding = await fundOrder({
    ...reorgQuote,
    amountWei: AMOUNT,
    quote: reorgQuote,
    nowSec: now,
    call: sdkCall,
    send: sdkSend,
    receipt: sdkReceipt,
    blockNumber: async () => {
      const head = Number(await rpc("eth_blockNumber"));
      if (armed) {
        armed = false;
        await rpc("anvil_reorg", [1, []]);
      }
      return head;
    },
    blockHash: sdkBlockHash,
    confirmations: 2,
    receiptTries: 24,
    receiptDelayMs: 50,
  });
  if (reorgFunding.funded === false && reorgFunding.pending === true && reorgFunding.escrow === null)
    ok("a funding transaction orphaned before confirmation stays pending");
  else bad("reorged funding: " + safeJson(reorgFunding));
  const goneCode = await rpc("eth_getCode", [reorgPredicted, "latest"]);
  if (goneCode === "0x") ok("the reorged escrow has no code after anvil_reorg");
  else bad("reorged escrow code survived: " + String(goneCode).slice(0, 18));

  const raceSalt = "0x" + randomBytes(32).toString("hex");
  const raceQuote = buildQuote({ salt: raceSalt, nonce: 22, now });
  const racePredicted = decodeAddress(await call(FACTORY, encodePredict(raceQuote)));
  let raceArmed = true;
  const raceFunding = await fundOrder({
    ...raceQuote,
    amountWei: AMOUNT,
    quote: raceQuote,
    nowSec: now,
    call: sdkCall,
    send: sdkSend,
    receipt: sdkReceipt,
    blockNumber: async () => {
      if (raceArmed) {
        raceArmed = false;
        await rpc("anvil_reorg", [1, []]);
        await rpc("anvil_mine", ["0x1"]);
      }
      return Number(await rpc("eth_blockNumber"));
    },
    blockHash: sdkBlockHash,
    confirmations: 2,
    receiptTries: 20,
    receiptDelayMs: 50,
  });
  if (raceFunding.funded === false && raceFunding.pending === true && raceFunding.escrow === null)
    ok("a reorg between the receipt and the head read does not fund the order");
  else bad("receipt/head race funding: " + safeJson(raceFunding));
  const raceCode = await rpc("eth_getCode", [racePredicted, "latest"]);
  if (raceCode === "0x") ok("the race-reorged escrow has no code");
  else bad("race escrow code survived: " + String(raceCode).slice(0, 18));

  const confirmedSalt = "0x" + randomBytes(32).toString("hex");
  const confirmedQuote = buildQuote({ salt: confirmedSalt, nonce: 21, now });
  const confirmedPredicted = decodeAddress(await call(FACTORY, encodePredict(confirmedQuote)));
  let headReads = 0;
  const confirmedFunding = await fundOrder({
    ...confirmedQuote,
    amountWei: AMOUNT,
    quote: confirmedQuote,
    nowSec: now,
    call: sdkCall,
    send: sdkSend,
    receipt: sdkReceipt,
    blockNumber: async () => {
      headReads += 1;
      if (headReads === 2) await rpc("anvil_mine", ["0x1"]);
      return Number(await rpc("eth_blockNumber"));
    },
    blockHash: sdkBlockHash,
    confirmations: 2,
    receiptTries: 60,
    receiptDelayMs: 50,
  });
  if (confirmedFunding.funded === true && confirmedFunding.escrow === confirmedPredicted.toLowerCase())
    ok("a funding receipt confirmed two blocks deep funds the predicted escrow");
  else bad("confirmed funding: " + safeJson(confirmedFunding));
  const liveCode = await rpc("eth_getCode", [confirmedPredicted, "latest"]);
  if (liveCode !== "0x") ok("the confirmed escrow has code on the fork");
  else bad("the confirmed escrow has no code");

  const mark = selector("markReady()");
  await receipt(await send(LOCKER, confirmedPredicted, mark));
  const claim = selector("claim(bytes32)");
  const claimHash = await send(PROVIDER, confirmedPredicted, claim + word(7n));
  await receipt(claimHash);
  const claimedBefore = BigInt(await call(confirmedPredicted, selector("claimed()")));
  await rpc("anvil_reorg", [1, []]);
  const claimedAfter = BigInt(await call(confirmedPredicted, selector("claimed()")));
  const halfAfter = await call(confirmedPredicted, selector("revealedHalf()"));
  if (claimedBefore === 1n && claimedAfter === 0n && BigInt(halfAfter) === 0n)
    ok("a claim orphaned by anvil_reorg leaves the escrow unclaimed and the half hidden");
  else bad("claim reorg: " + safeJson({ claimedBefore, claimedAfter, half: BigInt(halfAfter) }));
  await receipt(await send(PROVIDER, confirmedPredicted, claim + word(7n)));
  const claimedAgain = BigInt(await call(confirmedPredicted, selector("claimed()")));
  if (claimedAgain === 1n) ok("a claim after the reorg settles the same escrow once");
  else bad("claim after reorg: " + claimedAgain.toString());
} catch (error) {
  bad("funding reorg: " + String(error.message || error));
}

console.log("");
console.log("=== 7) OUT-OF-GAS DEPOSITS NAME GAS; A CONTRACT REFUSAL NAMES REVERT ===");
try {
  const latest = await rpc("eth_getBlockByNumber", ["latest", false]);
  const now = Number(BigInt(latest.timestamp));
  const limits = [140000n, 180000n, 220000n, 260000n, 300000n, 330000n];
  let outOfGas = 0;
  let gasReasons = 0;
  for (let index = 0; index < limits.length; index += 1) {
    const salt = "0x" + randomBytes(32).toString("hex");
    const quote = buildQuote({ salt, nonce: 30 + index, now });
    const hash = await sendWithGas(LOCKER, FACTORY, encodeCreateOrderAndFund(quote), AMOUNT, limits[index]);
    const mined = await receipt(hash);
    const tx = await rpc("eth_getTransactionByHash", [hash]);
    if (Number(mined.status) === 0) outOfGas += 1;
    if (fundingRevertReason(mined, tx) === "out-of-gas") gasReasons += 1;
  }
  if (outOfGas === limits.length && gasReasons === limits.length)
    ok("every deposit that ran out of gas at a different limit is named out-of-gas");
  else bad("gas-limit matrix: " + JSON.stringify({ outOfGas, gasReasons, limits: limits.map(String) }));

  const salt = "0x" + randomBytes(32).toString("hex");
  const quote = buildQuote({ salt, nonce: 40, now });
  const createData = encodeCreateOrderAndFund(quote);
  await receipt(await sendWithGas(LOCKER, FACTORY, createData, AMOUNT, 900000n));
  const duplicateHash = await sendWithGas(LOCKER, FACTORY, createData, AMOUNT, 900000n);
  const duplicate = await receipt(duplicateHash);
  const duplicateTx = await rpc("eth_getTransactionByHash", [duplicateHash]);
  if (Number(duplicate.status) === 0 && fundingRevertReason(duplicate, duplicateTx) === "revert")
    ok("a contract refusal of the same deposit is named a revert, not out-of-gas");
  else
    bad(
      "contract refusal: " +
        JSON.stringify({ status: duplicate.status, why: fundingRevertReason(duplicate, duplicateTx) }),
    );
} catch (error) {
  bad("gas reason matrix: " + String(error.message || error));
}

console.log("");
console.log(
  fails.length ? "FAILED: " + fails.length + " (passed " + pass + ")" : "anvil fork: " + pass + " checks passed.",
);
if (fails.length) process.exit(1);
