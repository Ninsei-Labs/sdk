#!/usr/bin/env node
// EVERY WALLET SEND NAMES THE SDK FEE LIMIT.
//
// The limit is 2 x baseFee + tip with the tip named explicitly (0 when the wallet cannot name it), so a 90% base-fee
// rise does not reject the transaction and MetaMask does not fill a missing tip with the whole gas price. A failed
// or hanging base read leaves both fields out and never holds the request up for more than the bounded read.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evmWallet } from "../src/adapters/evm-wallet.mjs";
import { createActions } from "../src/actions.mjs";
import * as engine from "../src/engine.mjs";
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";
import { encodeCreateOrderAndFund } from "../engine/evm/factory.js";
import { keccak256, secp256k1 } from "../src/primitives.mjs";
import { readWalletFeeFields, WALLET_FEE_READ_TIMEOUT_MS, walletFeeFields } from "../engine/evm/walletFee.js";

const hex = (value) => "0x" + BigInt(value).toString(16);
const word = (value) => BigInt(value).toString(16).padStart(64, "0");
const account = "0x" + "11".repeat(20);
const other = "0x" + "22".repeat(20);
const factory = "0x" + "33".repeat(20);
const escrow = "0x" + "44".repeat(20);
const slot = "0x" + "55".repeat(32);
const point = "0x" + "66".repeat(32);
const commit = halfCommitmentHex(BigInt(slot), secp256k1, keccak256);
const REFUND_WITHOUT_HALF = engine.escrow.encodeRefund("0x" + "00".repeat(32));

const metamaskProvider = ({
  baseFee = 100n,
  tip = 3n,
  riseBps = 9000n,
  baseMode = "answer",
  tipMode = "answer",
  sendMode = "answer",
  chainId = "0x1",
  sender = account,
} = {}) => {
  const calls = [];
  const sends = [];
  const receipts = [];
  const gasPrice = baseFee + tip;
  const nextBase = (baseFee * (10_000n + BigInt(riseBps))) / 10_000n;
  let hashSeed = 0;
  const provider = {
    request: async ({ method, params }) => {
      calls.push(method);
      if (method === "eth_chainId") return chainId;
      if (method === "eth_accounts") return [sender];
      if (method === "eth_getBlockByNumber") {
        if (params && params[0] !== "latest") {
          return { number: "0x1", timestamp: "0x3e8", hash: "0x" + "ab".repeat(32) };
        }
        if (baseMode === "reject") throw new Error("base fee read failed");
        if (baseMode === "hang") return await new Promise(() => {});
        if (baseMode === "no-base") {
          return { number: "0x1", timestamp: "0x3e8", hash: "0x" + "ab".repeat(32) };
        }
        return {
          number: "0x1",
          timestamp: "0x3e8",
          hash: "0x" + "ab".repeat(32),
          baseFeePerGas: hex(baseFee),
        };
      }
      if (method === "eth_gasPrice") {
        if (tipMode === "reject") throw new Error("tip read failed");
        if (tipMode === "hang") return await new Promise(() => {});
        return hex(gasPrice);
      }
      if (method === "eth_sendTransaction") {
        const tx = { ...params[0] };
        sends.push(tx);
        if (sendMode === "reject") {
          const error = new Error("user rejected");
          error.code = 4001;
          throw error;
        }
        // METAMASK FALLBACK: a missing limit and a missing tip are filled from the current gas price. A chain that
        // charges a tip rejects a limit below the next block's base fee.
        const limit = tx.maxFeePerGas !== undefined ? BigInt(tx.maxFeePerGas) : gasPrice;
        const priority = tx.maxPriorityFeePerGas !== undefined ? BigInt(tx.maxPriorityFeePerGas) : gasPrice;
        if (limit < nextBase) {
          const error = new Error("maxFeePerGas less than block base fee");
          error.code = -32000;
          throw error;
        }
        const effective = limit < nextBase + priority ? limit : nextBase + priority;
        hashSeed += 1;
        const hash = "0x" + hashSeed.toString(16).padStart(64, "0");
        const receipt = {
          status: "0x1",
          transactionHash: hash,
          blockNumber: "0x1",
          blockHash: "0x" + "cd".repeat(32),
          effectiveGasPrice: hex(effective),
          gasUsed: "0x5208",
        };
        receipts.push(receipt);
        return hash;
      }
      if (method === "eth_getTransactionReceipt") {
        return receipts.find((receipt) => receipt.transactionHash === params[0]) || null;
      }
      if (method === "eth_getBalance") return "0x0";
      if (method === "eth_call") return "0x" + "00".repeat(32);
      throw new Error("unexpected " + method);
    },
    on: () => {},
  };
  return { provider, calls, sends, receipts, nextBase };
};

const expectOf = (claimer = account) => ({
  chainId: 1,
  claimer,
  edPointLocker: slot,
  edPointClaimer: slot,
  edViewPointLocker: slot,
  commitHalfLocker: commit,
  commitHalfClaimer: commit,
});

const makeCall = ({ ready = 0, readyBy = 9_999_999_999, t1 = 99_999_999_999 } = {}) => {
  const status = "0x" + [1, 0, 0, 0].map(word).join("");
  return async ({ data }) => {
    if (data === REFUND_WITHOUT_HALF) {
      const error = new Error("execution reverted: BadHalf");
      error.data = "0x0911bd1c";
      throw error;
    }
    if (data === engine.escrow.encodeStatus()) return status;
    if (data === engine.escrow.encodeRead("ready")) return "0x" + word(ready);
    if (data === engine.escrow.encodeRead("readyBy")) return "0x" + word(readyBy);
    if (data === engine.escrow.encodeT1()) return "0x" + word(t1);
    if (data === engine.escrow.encodeRead("commitHalfClaimer")) return commit;
    if (data === engine.escrow.encodeRead("commitHalfLocker")) return commit;
    if (data === engine.escrow.encodeTermsHash()) return slot;
    return slot;
  };
};

const assertFeeTx = (check, label, machine) => {
  const tx = machine.sends[0];
  const receipt = machine.receipts[0];
  check(machine.sends.length === 1, `${label}: one wallet request was made`);
  if (!tx || !receipt) return;
  check(BigInt(tx.maxFeePerGas) >= 2n * 100n, `${label}: limit is at least twice the request base fee`);
  check(tx.maxPriorityFeePerGas === hex(3n), `${label}: priority fee is the network tip`);
  check(BigInt(receipt.effectiveGasPrice) === machine.nextBase + 3n, `${label}: effective price is block base + tip`);
};

export const walletFeesCheck = async () => {
  const fails = [];
  const ok = (message) => console.log("  ok    " + message);
  const bad = (message) => {
    fails.push(message);
    console.log("  FAIL  " + message);
  };
  const check = (condition, message) => {
    if (condition) ok(message);
    else bad(message);
  };

  console.log("=== FEES 1) THE ONE PURE RULE ===");
  {
    const tip = walletFeeFields({ baseFeeWei: 100n, gasPriceWei: 103n });
    check(
      tip &&
        tip.maxFeePerGas === "0xcb" &&
        tip.maxPriorityFeePerGas === "0x3" &&
        tip.maxFeePerGasWei === 203n &&
        tip.maxPriorityFeePerGasWei === 3n,
      "2 x base + tip is 203 and the tip is 3",
    );
    const zero = walletFeeFields({ baseFeeWei: 100n, gasPriceWei: 100n });
    check(
      zero && zero.maxFeePerGas === "0xc8" && zero.maxPriorityFeePerGas === "0x0",
      "gasPrice equal to base names the limit with tip 0",
    );
    const below = walletFeeFields({ baseFeeWei: 100n, gasPriceWei: 50n });
    check(below && below.maxPriorityFeePerGas === "0x0", "a gas price below base becomes tip 0");
    const missing = walletFeeFields({ baseFeeWei: 100n, gasPriceWei: null });
    check(missing && missing.maxPriorityFeePerGas === "0x0", "a missing tip still names the limit with tip 0");
    const floored = walletFeeFields({ baseFeeWei: 100n, gasPriceWei: 103n, minTipWei: 5n });
    check(
      floored && floored.maxFeePerGasWei === 205n && floored.maxPriorityFeePerGasWei === 5n,
      "a network tip floor applies to both fields",
    );
    check(walletFeeFields({ baseFeeWei: 0n, gasPriceWei: 100n }) === null, "zero base fee gives no fee fields");
    check(walletFeeFields({ baseFeeWei: null, gasPriceWei: 100n }) === null, "missing base fee gives no fee fields");
    check(walletFeeFields({ baseFeeWei: "not-a-number" }) === null, "invalid base fee gives no fee fields");
  }

  console.log("=== FEES 2) A BOUNDED READ ===");
  {
    const baseReject = await readWalletFeeFields({
      timeoutMs: 30,
      request: async (method) => {
        if (method === "eth_getBlockByNumber") throw new Error("down");
        return "0x0";
      },
    });
    check(baseReject === null, "a rejected base read gives no fee fields");
    const noBase = await readWalletFeeFields({
      timeoutMs: 30,
      request: async () => ({ number: "0x1" }),
    });
    check(noBase === null, "a block without a base fee gives no fee fields");
    const tipReject = await readWalletFeeFields({
      timeoutMs: 100,
      request: async (method) => {
        if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x64" };
        throw new Error("no tip method");
      },
    });
    check(
      tipReject && tipReject.maxFeePerGas === "0xc8" && tipReject.maxPriorityFeePerGas === "0x0",
      "a rejected tip read still names base x2 with tip 0",
    );
    const started = Date.now();
    const hung = await readWalletFeeFields({
      timeoutMs: 120,
      request: () => new Promise(() => {}),
    });
    const elapsed = Date.now() - started;
    check(hung === null && elapsed >= 80 && elapsed < 800, "a hanging base read is bounded by the deadline");
    check(
      WALLET_FEE_READ_TIMEOUT_MS >= 1000 && WALLET_FEE_READ_TIMEOUT_MS <= 3000,
      "the default read budget is a few seconds",
    );
  }

  console.log("=== FEES 3) FOUR MONEY PATHS NAME THE LIMIT AND EXECUTE ON A 90% RISE ===");
  {
    const quote = {
      provider: account,
      quoteKey: "0x" + "77".repeat(20),
      registry: "0x" + "88".repeat(20),
      cashier: "0x" + "99".repeat(20),
      locker: account,
      claimer: other,
      amount: "1000000000000000000",
      readyBy: 1_000_000,
      t1: 2_000_000,
      salt: "0x" + "aa".repeat(32),
      commitHalfLocker: slot,
      edPointLocker: point,
      edViewPointLocker: point,
      commitHalfClaimer: slot,
      edPointClaimer: point,
      chainId: 1,
      feeBps: "0",
      fee: "0",
      feeRecipient: "0x" + "bb".repeat(20),
      validUntil: 1_000_600,
      nonce: "1",
      xmrAmount: "1000000000000",
      claimTip: "0",
      signature: "0x" + "00".repeat(65),
    };
    const depositData = encodeCreateOrderAndFund(quote);
    for (const [label, data, to] of [
      ["deposit", depositData, factory],
      ["ready mark", engine.escrow.encodeMarkReady(), escrow],
      ["refund", engine.escrow.encodeRefund(slot), escrow],
      ["claim", engine.escrow.encodeClaim(slot), escrow],
    ]) {
      const machine = metamaskProvider();
      const wallet = evmWallet(machine.provider);
      try {
        await wallet.send({ to, data, chainId: 1 });
        assertFeeTx(check, label, machine);
      } catch (error) {
        bad(`${label}: send failed with a 90% base-fee rise: ${error && error.message}`);
      }
    }
  }

  console.log("=== FEES 4) REAL ACTION SEAMS USE THE SAME WALLET RULE ===");
  {
    const now = 1000;
    {
      const machine = metamaskProvider();
      const wallet = evmWallet(machine.provider);
      const result = await createActions({
        call: makeCall(),
        blockTime: async () => now,
        deviceTime: async () => now,
      }).markReady({ escrow, expect: expectOf(), arrival: { state: "arrived", amountAtomic: "1" } }, wallet);
      assertFeeTx(check, "markReady action", machine);
      check(typeof result.hash === "string" && result.hash.length === 66, "markReady action returned its hash");
    }
    {
      const machine = metamaskProvider();
      const wallet = evmWallet(machine.provider);
      const result = await createActions({
        call: makeCall({ ready: 1 }),
        blockTime: async () => now,
        deviceTime: async () => now,
      }).claim({ escrow, halfClaimer: slot, claimer: account, expect: expectOf() }, wallet);
      assertFeeTx(check, "claim action", machine);
      check(typeof result.hash === "string" && result.hash.length === 66, "claim action returned its hash");
    }
    {
      const machine = metamaskProvider();
      const wallet = evmWallet(machine.provider);
      const result = await createActions({
        call: makeCall({ readyBy: 2000, t1: 3000 }),
        blockTime: async () => 1300,
        deviceTime: async () => 1300,
      }).refund({ escrow, halfLocker: slot, expect: expectOf() }, wallet);
      assertFeeTx(check, "refund action", machine);
      check(typeof result.hash === "string" && result.hash.length === 66, "refund action returned its hash");
    }
  }

  console.log("=== FEES 4b) THE SESSION SEND PATH USES THE SAME RULE ===");
  {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    let sessionSeed = 0;
    const loadSession = async (machine) => {
      sessionSeed += 1;
      const url =
        pathToFileURL(join(root, "engine", "evm", "session.js")).href + `?v=wallet-fee-session-${sessionSeed}`;
      const session = await import(url);
      await session.restoreInjected({ wallets: [{ name: "Fake MetaMask", provider: machine.provider }] });
      return session;
    };
    {
      const machine = metamaskProvider();
      const session = await loadSession(machine);
      const hash = await session.sendTransaction({ to: escrow, data: engine.escrow.encodeClaim(slot) });
      const tx = machine.sends[0];
      const receipt = machine.receipts[0];
      check(
        typeof hash === "string" &&
          hash.length === 66 &&
          tx &&
          receipt &&
          tx.maxFeePerGas === "0xcb" &&
          tx.maxPriorityFeePerGas === "0x3" &&
          BigInt(receipt.effectiveGasPrice) === machine.nextBase + 3n,
        "session send names 2 x base + tip and executes on a 90% rise",
      );
    }
    {
      const machine = metamaskProvider({ baseMode: "reject", riseBps: 0n, tip: 0n });
      const session = await loadSession(machine);
      await session.sendTransaction({ to: escrow, data: engine.escrow.encodeRefund(slot) });
      const tx = machine.sends[0];
      check(
        machine.sends.length === 1 && tx && tx.maxFeePerGas === undefined && tx.maxPriorityFeePerGas === undefined,
        "session send omits fee fields when the base read fails",
      );
    }
    {
      const machine = metamaskProvider({ tipMode: "hang", tip: 0n });
      const session = await loadSession(machine);
      const started = Date.now();
      await session.sendTransaction({ to: escrow, data: engine.escrow.encodeMarkReady() });
      const elapsed = Date.now() - started;
      const tx = machine.sends[0];
      check(
        machine.sends.length === 1 &&
          tx &&
          tx.maxFeePerGas === "0xc8" &&
          tx.maxPriorityFeePerGas === "0x0" &&
          elapsed >= WALLET_FEE_READ_TIMEOUT_MS - 400 &&
          elapsed < WALLET_FEE_READ_TIMEOUT_MS + 1500,
        "session send bounds a hanging tip read and keeps tip 0",
      );
    }
  }

  console.log("=== FEES 5) TIP ZERO, TIP OTHER, REFUSED TIP ===");
  {
    for (const [label, options, expectedPriority, expectedEffective] of [
      ["tip 0", { tip: 0n }, 0n, 190n],
      ["tip 7", { tip: 7n }, 7n, 197n],
      ["refused tip", { tip: 3n, tipMode: "reject" }, 0n, 190n],
    ]) {
      const machine = metamaskProvider(options);
      const wallet = evmWallet(machine.provider);
      await wallet.send({ to: escrow, data: engine.escrow.encodeMarkReady(), chainId: 1 });
      const tx = machine.sends[0];
      const receipt = machine.receipts[0];
      check(
        tx &&
          receipt &&
          tx.maxPriorityFeePerGas === hex(expectedPriority) &&
          BigInt(receipt.effectiveGasPrice) === expectedEffective,
        `${label}: explicit priority is ${expectedPriority} and receipt price is ${expectedEffective}`,
      );
    }
  }

  console.log("=== FEES 6) BASE READ FAILS OR HANGS: ONE REQUEST WITHOUT FEE FIELDS ===");
  {
    for (const [label, options] of [
      ["base read rejects", { baseMode: "reject", riseBps: 0n, tip: 0n }],
      ["network has no base fee", { baseMode: "no-base", riseBps: 0n, tip: 0n }],
      ["base read hangs", { baseMode: "hang", riseBps: 0n, tip: 0n }],
      ["tip read hangs", { tipMode: "hang", tip: 0n }],
    ]) {
      const machine = metamaskProvider(options);
      const wallet = evmWallet(machine.provider);
      const started = Date.now();
      await wallet.send({ to: escrow, data: engine.escrow.encodeRefund(slot), chainId: 1 });
      const elapsed = Date.now() - started;
      const tx = machine.sends[0];
      const hang = label === "base read hangs" || label === "tip read hangs";
      check(machine.sends.length === 1 && tx, `${label}: one wallet request reached the wallet`);
      if (tx) {
        if (label === "tip read hangs") {
          check(
            tx.maxPriorityFeePerGas === "0x0" && tx.maxFeePerGas === "0xc8",
            `${label}: base known still names the limit with tip 0`,
          );
        } else {
          check(
            tx.maxFeePerGas === undefined && tx.maxPriorityFeePerGas === undefined,
            `${label}: no fee fields were sent`,
          );
        }
      }
      if (hang) {
        check(
          elapsed >= WALLET_FEE_READ_TIMEOUT_MS - 400 && elapsed < WALLET_FEE_READ_TIMEOUT_MS + 1500,
          `${label}: send was held only for the bounded read (${elapsed} ms)`,
        );
      }
    }
  }

  console.log("=== FEES 7) AN UNCLEAR WALLET ANSWER IS NEVER ASKED AGAIN ===");
  {
    const machine = metamaskProvider({ sendMode: "reject" });
    const wallet = evmWallet(machine.provider);
    let rejected = false;
    try {
      await wallet.send({ to: escrow, data: engine.escrow.encodeClaim(slot), chainId: 1 });
    } catch (error) {
      rejected = error && error.code === 4001;
    }
    check(rejected, "the wallet refusal propagated");
    check(
      machine.calls.filter((method) => method === "eth_sendTransaction").length === 1,
      "an unclear answer made exactly one eth_sendTransaction request",
    );
  }

  console.log("=== FEES 8) BREAKING RUNS ===");
  {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const helperOriginal = readFileSync(join(root, "engine", "evm", "walletFee.js"), "utf8").replace(/\r\n/g, "\n");
    const adapterOriginal = readFileSync(join(root, "src", "adapters", "evm-wallet.mjs"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    const sessionOriginal = readFileSync(join(root, "engine", "evm", "session.js"), "utf8").replace(/\r\n/g, "\n");
    const dir = mkdtempSync(join(tmpdir(), "sdk-wallet-fee-mutations-"));
    try {
      const rewrite = (source, baseDir) =>
        source.replace(/from\s+"(\.[^"]+)"/g, (whole, rel) => `from "${pathToFileURL(join(baseDir, rel)).href}"`);
      const importMutant = async (name, source, baseDir, from, to) => {
        const mutant = source.replace(from, to);
        if (mutant === source) {
          bad(`the ${name} mutation anchor was not found`);
          return null;
        }
        const file = join(dir, `${name}.mjs`);
        writeFileSync(file, rewrite(mutant, baseDir), "utf8");
        return import(pathToFileURL(file).href + `?v=${name}`);
      };
      const tipMutant = await importMutant(
        "wallet-fee-tip",
        helperOriginal,
        join(root, "engine", "evm"),
        "const priorityFee = gasPrice !== null && gasPrice > baseFee ? gasPrice - baseFee : 0n;",
        "const priorityFee = 0n;",
      );
      if (tipMutant) {
        const fields = tipMutant.walletFeeFields({ baseFeeWei: 100n, gasPriceWei: 103n });
        check(
          fields && fields.maxPriorityFeePerGas === "0x0",
          "breaking run REDDENS: dropping the tip changes the fields",
        );
      }
      const adapterMutant = await importMutant(
        "evm-wallet-no-fee",
        adapterOriginal,
        join(root, "src", "adapters"),
        "      if (fee) {\n        tx.maxFeePerGas = fee.maxFeePerGas;\n        tx.maxPriorityFeePerGas = fee.maxPriorityFeePerGas;\n      }",
        "      if (false && fee) {\n        tx.maxFeePerGas = fee.maxFeePerGas;\n        tx.maxPriorityFeePerGas = fee.maxPriorityFeePerGas;\n      }",
      );
      if (adapterMutant) {
        const machine = metamaskProvider();
        const wallet = adapterMutant.evmWallet(machine.provider);
        let failed = false;
        try {
          await wallet.send({ to: escrow, data: engine.escrow.encodeMarkReady(), chainId: 1 });
        } catch (error) {
          failed = true;
        }
        check(failed, "breaking run REDDENS: omitting the fee fields rejects on the 90% base-fee rise");
      }
      const doubleMutant = await importMutant(
        "wallet-fee-double",
        helperOriginal,
        join(root, "engine", "evm"),
        "const maxFee = claimMaxFeePerGasWei({ baseFeeWei: baseFee, priorityFeeWei: priorityFee, minTipWei });",
        "const maxFee = baseFee + priorityFee;",
      );
      if (doubleMutant) {
        const fields = doubleMutant.walletFeeFields({ baseFeeWei: 100n, gasPriceWei: 103n });
        check(
          fields && fields.maxFeePerGasWei < 200n,
          "breaking run REDDENS: dropping the doubled base limit removes the 90% headroom",
        );
      }
      const sessionMutant = await importMutant(
        "wallet-fee-session",
        sessionOriginal,
        join(root, "engine", "evm"),
        "  if (fee) {\n    tx.maxPriorityFeePerGas = fee.maxPriorityFeePerGas;\n    tx.maxFeePerGas = fee.maxFeePerGas;\n  }",
        "  if (false && fee) {\n    tx.maxPriorityFeePerGas = fee.maxPriorityFeePerGas;\n    tx.maxFeePerGas = fee.maxFeePerGas;\n  }",
      );
      if (sessionMutant) {
        const machine = metamaskProvider();
        await sessionMutant.restoreInjected({ wallets: [{ name: "Fake MetaMask", provider: machine.provider }] });
        let failed = false;
        try {
          await sessionMutant.sendTransaction({ to: escrow, data: engine.escrow.encodeMarkReady() });
        } catch {
          failed = true;
        }
        check(
          failed || (machine.sends[0] && machine.sends[0].maxFeePerGas === undefined),
          "breaking run REDDENS: removing the session fee wiring drops the limit",
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  return {
    note: "wallet sends name 2 x base fee + explicit tip with a bounded fee read",
    problems: fails,
    notes: fails.length ? [] : ["deposit, markReady, refund and claim name the fee limit and execute"],
  };
};

if (import.meta.main) {
  const result = await walletFeesCheck();
  for (const problem of result.problems) console.log("  FAIL  " + problem);
  console.log(result.problems.length ? "FAILED" : "wallet fees: " + result.note);
  if (result.problems.length) process.exit(1);
}
