#!/usr/bin/env node
// A BUSY MONERO NODE IS A LIMITED OBSERVER, NOT A FAILURE.
//
// A payment it shows still counts with its own confirmations; a busy answer never proves absence or a short
// payment, and the busy flag stays public on the arrival verdict and each checked row.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ed25519, keccak256 } from "../src/primitives.mjs";
import { readRecovery, verifyArrival, verifyRecovery } from "../src/xmr-arrival.mjs";
import { actionDecision } from "../src/action-decision.mjs";
import {
  amountMaskCommitment,
  bytesToHex,
  derivedOutputKey,
  hashToScalar,
  hexToBytes,
  keyDerivation,
  scalarToBytesLE,
  varint,
  viewTagOf,
} from "../engine/monero/scan.js";
import { addressFromKeys } from "../engine/monero/address.js";

const G = ed25519.Point.BASE;
const VIEW = 11n;
const SPEND = 13n;
const R = 17n;
const SPEND_PUB = G.multiply(SPEND).toHex();
const VIEW_PUB = G.multiply(VIEW).toHex();
const ADDRESS = addressFromKeys(
  { network: "stagenet", kind: "primary", spendPub: SPEND_PUB, viewPub: VIEW_PUB },
  { keccak256 },
);

const fails = [];
const ok = (message) => {
  console.log("  ok    " + message);
};
const bad = (message) => {
  fails.push(message);
  console.log("  FAIL  " + message);
};
const okIf = (condition, message) => {
  if (condition) ok(message);
  else bad(message);
};

function le8(value) {
  const out = new Uint8Array(8);
  let v = BigInt(value);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
function xorBytes(bytes, mask) {
  const out = bytes.slice();
  for (let i = 0; i < out.length && i < mask.length; i++) out[i] ^= mask[i];
  return out;
}
function factor(label, scalarLE) {
  const name = new TextEncoder().encode(label);
  const buf = new Uint8Array(name.length + scalarLE.length);
  buf.set(name, 0);
  buf.set(scalarLE, name.length);
  return keccak256(buf);
}
function fixture(amount, index = 0, r = R) {
  const txPublicKey = G.multiply(r).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalarLE = scalarToBytesLE(hashToScalar(derivation, varint(0)));
  const amountCipher = xorBytes(le8(amount), factor("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  const outPk = amountMaskCommitment(amount, mask);
  const key = derivedOutputKey(derivation, index, SPEND_PUB);
  return {
    version: 2,
    unlock_time: 0,
    extra: [1, ...hexToBytes(txPublicKey)],
    vout: [{ amount: 0, target: { tagged_key: { key, view_tag: viewTagOf(derivation, index) } } }],
    rct_signatures: { type: 6, ecdhInfo: [{ amount: bytesToHex(amountCipher) }], outPk: [outPk] },
  };
}
const ATOMIC_QUOTE = 300_000_000_000n; // 0.3 XMR
const T2 = "b".repeat(64);
const T3 = "c".repeat(64);
const REAL_OUTPUT_KEY = derivedOutputKey(keyDerivation(G.multiply(R).toHex(), VIEW), 0, SPEND_PUB);

function rpc({
  blockTxids = [],
  blocks = {},
  poolHashes = [],
  poolFails = false,
  txs = {},
  poolTxs = {},
  failAt = null,
  network = "stagenet",
  txConfirmations = 16,
  blockHeight = 105,
  infoHeight = 121,
  spent = {},
  miner = {},
} = {}) {
  const blockHashes = new Set([...blockTxids, ...Object.values(blocks).flat()]);
  const blockHeights = new Map(blockTxids.map((hash) => [hash, blockHeight]));
  for (const [height, hashes] of Object.entries(blocks))
    for (const hash of hashes) blockHeights.set(hash, Number(height));
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return {
        ok: true,
        json: async () => ({ result: { status: "OK", height: infoHeight, synchronized: true, nettype: network } }),
      };
    if (body.method === "get_block") {
      const height = Number(body.params.height);
      if (height === failAt) return { ok: false, status: 503 };
      const hashes = blocks[height] || (height === blockHeight ? blockTxids : []);
      const blockHash = (value) => {
        if (value < 0) return "00";
        const hex = Math.max(0, value).toString(16).padStart(2, "0");
        return hex.repeat(32).slice(0, 64);
      };
      const minerTx = miner[height] || null;
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: {
              height,
              hash: blockHash(height),
              prev_hash: blockHash(height - 1),
              num_txes: hashes.length,
            },
            tx_hashes: hashes,
            ...(minerTx
              ? { json: JSON.stringify({ tx_hashes: hashes, miner_tx: minerTx.tx, miner_tx_hash: minerTx.hash }) }
              : {}),
          },
        }),
      };
    }
    if (url.endsWith("/get_transaction_pool_hashes")) {
      if (poolFails) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ status: "OK", tx_hashes: poolHashes }) };
    }
    if (url.endsWith("/is_key_image_spent")) {
      const images = body.key_images || [];
      return { ok: true, json: async () => ({ status: "OK", spent_status: images.map((image) => spent[image] ?? 0) }) };
    }
    const hashes = body.txs_hashes || [];
    const inPool = !hashes.some((hash) => blockHashes.has(hash));
    const source = inPool ? (Object.keys(poolTxs).length ? poolTxs : txs) : txs;
    return {
      ok: true,
      json: async () => ({
        status: "OK",
        txs: hashes.map((hash) => ({
          tx_hash: hash,
          block_height: inPool ? null : (blockHeights.get(hash) ?? blockHeight),
          confirmations: inPool ? 0 : txConfirmations,
        })),
        txs_as_json: hashes.map((hash) =>
          JSON.stringify(source[hash] || { extra: [], vout: [{ target: { key: "00".repeat(32) } }] }),
        ),
      }),
    };
  };
}

const request = (
  fetch,
  nodes = [
    { url: "https://a.example", operator: "A" },
    { url: "https://b.example", operator: "B" },
  ],
  extra = {},
) => ({
  nodes,
  address: ADDRESS,
  viewSecret: VIEW,
  spendPub: SPEND_PUB,
  fromHeight: 100,
  minConfirmations: 1,
  blockRead: "single",
  fetch,
  ...extra,
});

const ARRIVAL_EXTRA = {
  amountRule: "exact",
  expectedAtomic: ATOMIC_QUOTE,
  minConfirmations: 10,
  spentStatus: false,
};
const busyRequest = (fetch, extra = {}) => request(fetch, undefined, { ...ARRIVAL_EXTRA, ...extra });
const escrowAt = (readyBy, timestamp) => ({
  status: { isFunded: true, isClaimed: false, isRefunded: false },
  ready: false,
  readyBy,
  t1: readyBy + 3600,
  block: { number: 1, hash: "0x" + "11".repeat(32), timestamp },
});
const markBusy = (base, shouldBusy) => {
  const counts = new Map();
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const host = new URL(url).hostname;
    if (body.method === "get_info") {
      const count = (counts.get(host) || 0) + 1;
      counts.set(host, count);
      if (shouldBusy(host, count)) {
        const response = await base(url, init);
        const payload = await response.json();
        return {
          ok: true,
          json: async () => ({ ...payload, result: { ...payload.result, busy_syncing: true } }),
        };
      }
    }
    return base(url, init);
  };
};
const infoCounts = async (base) => {
  const counts = {};
  const fetch = async (url, init) => {
    if (JSON.parse(init.body).method === "get_info") {
      const host = new URL(url).hostname;
      counts[host] = (counts[host] || 0) + 1;
    }
    return base(url, init);
  };
  await verifyArrival(busyRequest(fetch));
  return counts;
};
const perHost = (routes) => (url, init) => routes[new URL(url).hostname](url, init);

export const arrivalBusyCheck = async () => {
  console.log("=== BUSY 1) A BUSY NODE'S SHOWN PAYMENT STILL COUNTS ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const base = rpc({ blockTxids: [T2], txs, infoHeight: 111 });
    const counts = await infoCounts(base);
    const lastB = counts["b.example"] || 1;
    for (const [label, busy, expectA, expectB] of [
      ["second node busy at first answer", (host, count) => host === "b.example" && count === 1, false, true],
      ["second node busy at last answer", (host, count) => host === "b.example" && count === lastB, false, true],
      ["first node busy only", (host, count) => host === "a.example" && count === 1, true, false],
      ["both nodes busy", () => true, true, true],
    ]) {
      const verdict = await verifyArrival(busyRequest(markBusy(base, busy)));
      const checkedB = (verdict.checked || []).find((entry) => entry.operator === "B");
      const checkedA = (verdict.checked || []).find((entry) => entry.operator === "A");
      okIf(
        verdict.state === "confirming" &&
          verdict.seen === false &&
          verdict.busy === true &&
          checkedB &&
          checkedB.busy === expectB &&
          checkedA &&
          checkedA.busy === expectA &&
          (verdict.failed || []).length === 0,
        `${label}: confirming payment stays visible, busy is public, not failed`,
      );
      const now = 10_000;
      const later = actionDecision({
        side: "buy",
        arrival: verdict,
        deviceTimeSec: now,
        escrow: escrowAt(now + 20 * 60, now),
      });
      okIf(
        later.action === "later" && later.reason === "confirmations",
        `${label}: 20 minutes before readyBy waits for confirmations`,
      );
      const refund = actionDecision({
        side: "buy",
        arrival: verdict,
        deviceTimeSec: now,
        escrow: escrowAt(now + 10 * 60, now),
      });
      okIf(
        refund.action === "refund" && refund.reason === "arrival-confirming",
        `${label}: 10 minutes before readyBy keeps refund/arrival-confirming`,
      );
    }
  }

  console.log("=== BUSY 2) TEN OF TEN WITH A BUSY NODE IS ARRIVED AND CLAIMABLE ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const base = rpc({ blockTxids: [T2], txs, infoHeight: 115 });
    for (const busyNode of ["a.example", "b.example"]) {
      const verdict = await verifyArrival(busyRequest(markBusy(base, (host) => host === busyNode)));
      const now = 10_000;
      const ready = actionDecision({
        side: "buy",
        arrival: verdict,
        deviceTimeSec: now,
        escrow: escrowAt(now + 20 * 60, now),
      });
      const sale = actionDecision({
        side: "sale",
        arrival: verdict,
        deviceTimeSec: now,
        escrow: escrowAt(now - 10, now),
      });
      okIf(
        verdict.state === "arrived" &&
          verdict.seen === true &&
          verdict.busy === true &&
          ready.action === "markReady" &&
          ready.reason === "arrival-verified",
        `${busyNode} busy: ten confirmations arrive and allow markReady`,
      );
      okIf(
        sale.action === "claim" && sale.reason === "claim-proof",
        `${busyNode} busy: a sale after readyBy allows claim`,
      );
    }
  }

  console.log("=== BUSY 2b) THREE OPERATORS WITH BUSY NODES STILL ARRIVE ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const base = rpc({ blockTxids: [T2], txs, infoHeight: 115 });
    const nodes = [
      { url: "https://a.example", operator: "A" },
      { url: "https://b.example", operator: "B" },
      { url: "https://c.example", operator: "C" },
    ];
    for (const busySet of [["b.example"], ["a.example", "c.example"], ["a.example", "b.example", "c.example"]]) {
      const verdict = await verifyArrival(
        request(
          markBusy(base, (host) => busySet.includes(host)),
          nodes,
          ARRIVAL_EXTRA,
        ),
      );
      const now = 10_000;
      const ready = actionDecision({
        side: "buy",
        arrival: verdict,
        deviceTimeSec: now,
        escrow: escrowAt(now + 20 * 60, now),
      });
      const sale = actionDecision({
        side: "sale",
        arrival: verdict,
        deviceTimeSec: now,
        escrow: escrowAt(now - 10, now),
      });
      okIf(
        verdict.state === "arrived" && verdict.busy === true && ready.action === "markReady" && sale.action === "claim",
        `three operators, busy ${busySet.join("/")}: arrived, markReady and claim allowed`,
      );
    }
  }

  console.log("=== BUSY 3) ONE NODE SHOWS IT, BUSY NODE SHOWS NOTHING: NOT ARRIVED AND NOT ABSENT ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const fetch = markBusy(
      perHost({
        "a.example": rpc({ blockTxids: [T2], txs, infoHeight: 115 }),
        "b.example": rpc({ infoHeight: 115 }),
      }),
      (host) => host === "b.example",
    );
    const verdict = await verifyArrival(busyRequest(fetch));
    okIf(
      verdict.state !== "arrived" && verdict.absent === false && verdict.busy === true,
      "one shown payment plus one busy empty witness is neither arrived nor absent: " +
        JSON.stringify({ state: verdict.state, absent: verdict.absent, busy: verdict.busy }),
    );
  }

  console.log("=== BUSY 4) NOTHING SHOWN: BUSY IN FIRST OR LAST ANSWER NEVER PROVES ABSENT ===");
  {
    const base = rpc({});
    const counts = await infoCounts(base);
    const lastB = counts["b.example"] || 1;
    for (const [label, at] of [
      ["first", 1],
      ["last", lastB],
    ]) {
      const verdict = await verifyArrival(
        busyRequest(markBusy(base, (host, count) => host === "b.example" && count === at)),
      );
      okIf(
        verdict.absent === false &&
          verdict.busy === true &&
          (verdict.checked || []).some((entry) => entry.operator === "B" && entry.busy === true),
        `empty check with busy only at ${label} answer is not absent`,
      );
    }
  }

  console.log("=== BUSY 5) PARTIAL PAYMENT WITH A BUSY NODE IS NOT ARRIVAL-SHORT ===");
  {
    const txs = { [T2]: fixture(100_000_000_000n, 0, R), [T3]: fixture(100_000_000_000n, 0, R + 1n) };
    const base = rpc({ blockTxids: [T2, T3], txs, infoHeight: 115 });
    const verdict = await verifyArrival(busyRequest(markBusy(base, (host) => host === "b.example")));
    const now = 10_000;
    const decision = actionDecision({
      side: "buy",
      arrival: verdict,
      deviceTimeSec: now,
      escrow: escrowAt(now + 50 * 60, now),
    });
    okIf(
      verdict.state !== "short" && verdict.busy === true && verdict.absent === false && verdict.transfers.length === 2,
      "busy two-part partial payment does not produce the short state",
    );
    okIf(
      decision.reason !== "arrival-short" && decision.action !== "refund",
      "busy partial payment does not produce refund/arrival-short: " +
        JSON.stringify({ action: decision.action, reason: decision.reason }),
    );
  }

  console.log("=== BUSY 6) A BUSY NODE THREE BLOCKS BEHIND KEEPS WITNESS-BEHIND ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const base = rpc({ blockTxids: [T2], txs, infoHeight: 121 });
    const behind = async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "get_info" && new URL(url).hostname === "b.example") {
        return {
          ok: true,
          json: async () => ({
            result: { status: "OK", height: 118, synchronized: true, nettype: "stagenet", busy_syncing: true },
          }),
        };
      }
      return base(url, init);
    };
    const verdict = await verifyRecovery(request(behind));
    okIf(
      verdict.complete === false &&
        verdict.busy === true &&
        (verdict.failed || []).some((failure) => failure.why === "witness-behind"),
      "busy does not bypass witness-behind",
    );
  }

  console.log("=== BUSY 7) PUBLIC RECOVERY READ WITH BUSY NODE STAYS UNKNOWN ===");
  {
    const base = rpc({});
    for (const at of [1, 2]) {
      const verdict = await readRecovery(
        request(markBusy(base, (host, count) => host === "a.example" && count === at)),
      );
      const unknown = verdict.complete === false && (verdict.failed || []).length > 0;
      okIf(
        unknown && (at !== 1 || verdict.failed.some((failure) => failure.why === "busy")),
        `public readRecovery still refuses a busy node at answer ${at}`,
      );
    }
  }

  console.log("=== BUSY 8) SPENT CHECK WITH A BUSY NODE STAYS UNKNOWN ===");
  {
    const txs = { [T2]: fixture(ATOMIC_QUOTE) };
    const base = rpc({ blockTxids: [T2], txs, infoHeight: 115 });
    const keyImages = [{ keyImage: "11".repeat(32), outputKey: REAL_OUTPUT_KEY }];
    const spentRequest = (fetch) =>
      request(fetch, undefined, {
        amountRule: "exact",
        expectedAtomic: ATOMIC_QUOTE,
        minConfirmations: 10,
        spentStatus: true,
        keyImages,
      });
    const known = await verifyRecovery(spentRequest(base));
    okIf(
      known.busy === false &&
        known.availableAtomic === ATOMIC_QUOTE.toString() &&
        known.withdrawalState === "unspent" &&
        known.unspentAtomic === ATOMIC_QUOTE.toString(),
      "without busy the spent answer is known",
    );
    for (const busyHost of ["a.example", "b.example"]) {
      const verdict = await verifyRecovery(spentRequest(markBusy(base, (host) => host === busyHost)));
      okIf(
        verdict.busy === true &&
          verdict.transfers.length === 1 &&
          verdict.availableAtomic === null &&
          verdict.availableSource === null &&
          verdict.receivedAtomic === null &&
          verdict.spentAtomic === null &&
          verdict.unspentAtomic === null &&
          verdict.withdrawalState === "unknown",
        `${busyHost} busy keeps the shown payment but leaves the spent answer unknown`,
      );
    }
  }

  console.log("=== BUSY 9) BREAKING RUNS: BUSY ABSENCE, ALLOW-BUSY, SHORT SUPPRESSION, SPENT AND DECISION ===");
  {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const original = readFileSync(join(root, "src", "xmr-arrival.mjs"), "utf8").replace(/\r\n/g, "\n");
    const decisionOriginal = readFileSync(join(root, "src", "action-decision.mjs"), "utf8").replace(/\r\n/g, "\n");
    const dir = mkdtempSync(join(tmpdir(), "sdk-arrival-busy-mutations-"));
    try {
      const rewrite = (source) =>
        source.replace(/from\s+"(\.[^"]+)"/g, (whole, rel) => `from "${pathToFileURL(join(root, "src", rel)).href}"`);
      const importMutant = async (name, source, from, to) => {
        const mutant = source.replace(from, to);
        if (mutant === source) {
          bad(`the ${name} mutation anchor was not found`);
          return null;
        }
        const file = join(dir, `${name}.mjs`);
        writeFileSync(file, rewrite(mutant), "utf8");
        return import(pathToFileURL(file).href + `?v=${name}`);
      };
      const confirmingBase = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, infoHeight: 111 });
      const partialBase = rpc({
        blockTxids: [T2, T3],
        txs: { [T2]: fixture(100_000_000_000n, 0, R), [T3]: fixture(100_000_000_000n, 0, R + 1n) },
        infoHeight: 115,
      });
      const spentBase = rpc({ blockTxids: [T2], txs: { [T2]: fixture(ATOMIC_QUOTE) }, infoHeight: 115 });
      const spentKeyImages = [{ keyImage: "11".repeat(32), outputKey: REAL_OUTPUT_KEY }];
      const spentRequest = (fetch) =>
        request(fetch, undefined, {
          amountRule: "exact",
          expectedAtomic: ATOMIC_QUOTE,
          minConfirmations: 10,
          spentStatus: true,
          keyImages: spentKeyImages,
        });

      const absenceModule = await importMutant(
        "arrival-busy-absence",
        original,
        "const busy = recovery.busy === true;",
        "const busy = false;",
      );
      if (absenceModule) {
        const broken = await absenceModule.verifyArrival(
          busyRequest(markBusy(rpc({}), (host, count) => host === "b.example" && count === 1)),
        );
        okIf(
          broken.absent === true,
          "breaking run REDDENS: removing the busy absence blocker makes the empty check absent",
        );
      }

      const allowModule = await importMutant(
        "arrival-busy-allow",
        original,
        "if (busy && options.allowBusy !== true) {",
        "if (busy) {",
      );
      if (allowModule) {
        const broken = await allowModule.verifyArrival(
          busyRequest(markBusy(confirmingBase, (host) => host === "b.example")),
        );
        okIf(
          broken.state !== "confirming" || broken.busy !== true,
          "breaking run REDDENS: removing allowBusy drops the busy confirming payment",
        );
      }

      const shortModule = await importMutant(
        "arrival-busy-short",
        original,
        'if (busy && state === "short") state = "unknown";',
        'if (false && busy && state === "short") state = "unknown";',
      );
      if (shortModule) {
        const broken = await shortModule.verifyArrival(
          busyRequest(markBusy(partialBase, (host) => host === "b.example")),
        );
        okIf(
          broken.state === "short",
          "breaking run REDDENS: removing busy short suppression brings back the short state",
        );
      }

      const spentModule = await importMutant(
        "arrival-busy-spent",
        original,
        "const spentBusy = busy && request.spentStatus !== false && tracked.provided && tracked.byImage.size > 0;",
        "const spentBusy = false;",
      );
      if (spentModule) {
        const broken = await spentModule.verifyRecovery(
          spentRequest(markBusy(spentBase, (host) => host === "a.example")),
        );
        okIf(
          broken.withdrawalState !== "unknown" || broken.availableAtomic !== null,
          "breaking run REDDENS: removing spentBusy publishes a known spent answer",
        );
      }

      const decisionModule = await importMutant(
        "arrival-busy-decision",
        decisionOriginal,
        'if (comparison === "short") return arrival.busy === true ? "unknown" : "short";',
        'if (comparison === "short") return "short";',
      );
      if (decisionModule) {
        const arrival = await verifyArrival(busyRequest(markBusy(partialBase, (host) => host === "b.example")));
        const decision = decisionModule.actionDecision({
          side: "buy",
          arrival,
          deviceTimeSec: 10_000,
          escrow: escrowAt(10_000 + 50 * 60, 10_000),
        });
        okIf(
          decision.reason === "arrival-short",
          "breaking run REDDENS: removing the busy decision check brings back arrival-short",
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  return {
    note: "busy Monero answers keep shown payments and block empty/short conclusions",
    problems: fails,
    notes: fails.length ? [] : ["arrival busy policy and public busy flags are covered"],
  };
};

if (import.meta.main) {
  const result = await arrivalBusyCheck();
  for (const problem of result.problems) console.log("  FAIL  " + problem);
  console.log(result.problems.length ? "FAILED" : "arrival busy: " + result.note);
  if (result.problems.length) process.exit(1);
}
