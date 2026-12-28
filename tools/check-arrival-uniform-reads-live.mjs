#!/usr/bin/env node
// LIVE CHECK: PUBLIC MONERO NODES SEE THE SAME REQUESTS FOR A PAYMENT AND A STRANGER.
//
// The deterministic guard runs the stages against scripted daemons. This check runs the same read against the
// default public stagenet nodes with a real stagenet transaction (tools/fixtures/stagenet-arrival.json) and with a
// stranger's address in its place. It also checks the claim/refund arrival read shapes and the withdrawal reads
// against a live node. A live-node failure to answer is exit 2; a different request shape is exit 1.
//
// Run: node tools/check-arrival-uniform-reads-live.mjs
import { readFileSync } from "node:fs";
import { DEFAULT_XMR_NODES } from "../src/config.mjs";
import { readWithdrawalCheck, readWithdrawalState, verifyArrival } from "../src/xmr-arrival.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { fromSeed } from "../engine/monero/keys.js";
import { addressFromKeys } from "../engine/monero/address.js";
import { keccak256 } from "../src/primitives.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/stagenet-arrival.json", import.meta.url), "utf8"));
const nodes = DEFAULT_XMR_NODES.stagenet;
if (!nodes || nodes.length < 2) {
  console.error("arrival uniform live: UNREACHABLE - no default stagenet nodes");
  process.exit(2);
}
const fail = (message) => {
  console.error("arrival uniform live: FAILED - " + message);
  process.exit(1);
};
const unreachable = (message) => {
  console.error("arrival uniform live: UNREACHABLE - " + message);
  process.exit(2);
};

function batchHeights(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 20) return [];
  const count = bytes[19] >> 2;
  if (bytes.length !== 20 + count * 8) return [];
  const heights = [];
  for (let index = 0; index < count; index += 1) {
    let height = 0;
    for (let byte = 0; byte < 8; byte += 1) height += bytes[20 + index * 8 + byte] * 2 ** (byte * 8);
    heights.push(height);
  }
  return heights;
}
function requestShape(path, init, body) {
  if (path === "/json_rpc") {
    if (body.method === "get_info") return "info";
    if (body.method === "get_block") return "block:" + String(body.params.height);
    if (body.method === "get_block_header_by_height") return "header:" + String(body.params.height);
    return "rpc:" + String(body.method);
  }
  if (path === "/get_transaction_pool_hashes") return "pool-hashes";
  if (path === "/get_transactions") return "txs:" + String(Array.isArray(body.txs_hashes) ? body.txs_hashes.length : 0);
  if (path === "/is_key_image_spent")
    return "spent:" + String(Array.isArray(body.key_images) ? body.key_images.length : 0);
  if (path === "/get_blocks_by_height.bin") return "batch:" + batchHeights(init.body).join(",");
  return path;
}
const recordingFetch = () => {
  const byNode = new Map();
  const fetchImpl = async (url, init) => {
    const nodeKey = new URL(url).origin;
    let body = null;
    let shape = null;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
        shape = requestShape(new URL(url).pathname, init, body);
      } catch {
        shape = new URL(url).pathname;
      }
    } else if (init.body) {
      shape = requestShape(new URL(url).pathname, init, null);
    }
    if (!byNode.has(nodeKey)) byNode.set(nodeKey, []);
    if (shape) byNode.get(nodeKey).push(shape);
    return globalThis.fetch(url, init);
  };
  return { byNode, fetchImpl };
};
const shapesEqual = (left, right) => {
  const keys = new Set([...left.byNode.keys(), ...right.byNode.keys()]);
  const differences = [];
  for (const key of keys) {
    const a = left.byNode.get(key) || [];
    const b = right.byNode.get(key) || [];
    if (JSON.stringify(a) !== JSON.stringify(b)) differences.push({ node: key, a, b });
  }
  return differences;
};
const rawInfo = async (url) => {
  let res;
  try {
    res = await globalThis.fetch(url.replace(/\/+$/, "") + "/json_rpc", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "live", method: "get_info" }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    unreachable(url + ": " + (error && error.message ? error.message : error));
  }
  if (!res || !res.ok) unreachable(url + ": HTTP " + (res ? res.status : "no response"));
  const payload = await res.json();
  const result = payload && payload.result;
  if (!result || !Number.isFinite(Number(result.height))) unreachable(url + ": no height");
  return result;
};
const strangerWallet = fromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 91));
// `blockRead: "single"` keeps each profile cold in this process. Page memory is shared per node URL and would make
// the second read reuse a batch from the first, which is a cache effect rather than the payment's effect.
const stranger = {
  address: addressFromKeys(
    {
      network: "stagenet",
      spendPub: Buffer.from(strangerWallet.publicSpendKey).toString("hex"),
      viewPub: Buffer.from(strangerWallet.publicViewKey).toString("hex"),
    },
    { keccak256 },
  ),
  viewSecret: Buffer.from(strangerWallet.privateViewKey).toString("hex"),
  spendPub: Buffer.from(strangerWallet.publicSpendKey).toString("hex"),
};
const arrival = async ({
  address,
  viewSecret,
  spendPub,
  amountRule = "exact",
  fromHeight,
  toHeight = fixture.height,
}) => {
  const recording = recordingFetch();
  let verdict;
  try {
    verdict = await verifyArrival({
      nodes,
      address,
      viewSecret,
      spendPub,
      expectedAtomic: fixture.expectedAtomic,
      minConfirmations: 1,
      fromHeight,
      toHeight,
      amountRule,
      blockRead: "single",
      timeoutMs: 20000,
      fetch: recording.fetchImpl,
    });
  } catch (error) {
    if (error && error.code === "xmr-no-nodes") unreachable(error.message || "all nodes failed");
    fail("verifyArrival threw " + (error && (error.code || error.message)));
  }
  return { verdict, recording };
};

try {
  for (const node of nodes) await rawInfo(node.url);

  const payment = await arrival({
    address: fixture.address,
    viewSecret: fixture.viewSecret,
    spendPub: fixture.spendPub,
    fromHeight: fixture.height,
  });
  const strangerRead = await arrival({
    address: stranger.address,
    viewSecret: stranger.viewSecret,
    spendPub: stranger.spendPub,
    fromHeight: fixture.height,
  });
  const baseDiff = shapesEqual(payment.recording, strangerRead.recording);
  if (baseDiff.length) fail("request shapes differ between the payment and a stranger: " + JSON.stringify(baseDiff));
  if (payment.verdict.seen !== true || payment.verdict.state !== "arrived") {
    fail(
      "the recorded stagenet payment did not arrive: " +
        JSON.stringify({ state: payment.verdict.state, seen: payment.verdict.seen }),
    );
  }
  if (strangerRead.verdict.seen !== false) fail("a stranger address was seen as paid");
  console.log(
    "  ok    live stagenet arrival: payment and stranger request shapes are equal on " + nodes.length + " nodes",
  );

  // The claim read uses the sale rule (the signed amount through its 105% band) and must ask the live nodes the
  // same questions as the base payment read.
  const claim = await arrival({
    address: fixture.address,
    viewSecret: fixture.viewSecret,
    spendPub: fixture.spendPub,
    fromHeight: fixture.height,
    amountRule: "sale-105",
  });
  const claimDiff = shapesEqual(payment.recording, claim.recording);
  if (claimDiff.length) fail("claim read shape differs from the live payment read: " + JSON.stringify(claimDiff));
  if (claim.verdict.seen !== true || claim.verdict.state !== "arrived" || claim.verdict.amountRule !== "sale-105") {
    fail(
      "the live claim read did not keep the sale arrival rule: " +
        JSON.stringify({ state: claim.verdict.state, rule: claim.verdict.amountRule }),
    );
  }
  console.log("  ok    live stagenet sale-rule claim read uses the same node request shapes");

  // The refund path's real entry verifies absence with the same arrival read. Drive it over the live nodes for the
  // recorded payment and for a stranger address; the stranger must refund only through the flow, and both request
  // shapes must match the live base profiles.
  const NOW = 1_800_000_000;
  const expect = {
    edPointLocker: "0x" + "11".repeat(32),
    edPointClaimer: "0x" + "11".repeat(32),
    edViewPointLocker: "0x" + "11".repeat(32),
    commitHalfLocker: "0x" + "11".repeat(32),
    commitHalfClaimer: "0x" + "11".repeat(32),
  };
  const runRefund = async ({ address, viewSecret, spendPub }) => {
    const recording = recordingFetch();
    let refunds = 0;
    const swaps = createSwaps({});
    const result = await swaps.refundIfXmrMissing(
      {
        nodes,
        escrow: "0x" + "aa".repeat(20),
        halfLocker: "0x" + "11".repeat(32),
        address,
        viewSecret,
        spendPub,
        expect,
        expectedAtomic: fixture.expectedAtomic,
        fromHeight: fixture.height,
        minConfirmations: 1,
        readyBySec: NOW + 250,
        nowSec: NOW,
        leadSec: 300,
        timeoutMs: 20000,
      },
      {
        verify: (verifyRequest) =>
          verifyArrival({
            ...verifyRequest,
            toHeight: fixture.height,
            blockRead: "single",
            timeoutMs: 20000,
            fetch: recording.fetchImpl,
          }),
        refund: async () => {
          refunds += 1;
          return { hash: "0x" + "bb".repeat(32) };
        },
        now: () => NOW,
        orderRead: async () => ({
          status: { isFunded: true, isClaimed: false, isRefunded: false, balance: 1n },
          ready: false,
          readyBy: NOW + 250,
          t1: NOW + 5000,
          block: { timestamp: NOW },
        }),
      },
    );
    return { result, refunds, recording };
  };
  const refundPaid = await runRefund({
    address: fixture.address,
    viewSecret: fixture.viewSecret,
    spendPub: fixture.spendPub,
  });
  const refundStranger = await runRefund({
    address: stranger.address,
    viewSecret: stranger.viewSecret,
    spendPub: stranger.spendPub,
  });
  const refundPaidDiff = shapesEqual(payment.recording, refundPaid.recording);
  const refundStrangerDiff = shapesEqual(strangerRead.recording, refundStranger.recording);
  if (refundPaidDiff.length) fail("refund flow payment read shape differs: " + JSON.stringify(refundPaidDiff));
  if (refundStrangerDiff.length) fail("refund flow stranger read shape differs: " + JSON.stringify(refundStrangerDiff));
  if (!refundPaid.result || refundPaid.result.refunded !== false || refundPaid.refunds !== 0) {
    fail("the live refund flow refunded a payment that was found");
  }
  if (!refundStranger.result || refundStranger.result.refunded !== true || refundStranger.refunds !== 1) {
    fail("the live refund flow did not refund an absent stranger address");
  }
  console.log("  ok    live stagenet refund flow uses the same node request shapes and refunds only absence");

  // The withdrawal reads use the selected node and the exact kept transaction by design. Check that the live node
  // answers them, and that the pre-withdrawal check sends no block read.
  const keyImages = [
    {
      keyImage: "0f".repeat(32),
      outputKey: payment.verdict.outputs[0] && payment.verdict.outputs[0].key,
    },
  ];
  if (!keyImages[0].outputKey) fail("the live arrival did not carry its output key");
  const withdrawalRecording = recordingFetch();
  const withdrawalCheck = await readWithdrawalCheck({
    node: nodes[0],
    arrival: payment.verdict,
    keyImages,
    address: fixture.address,
    network: "stagenet",
    fromHeight: fixture.height,
    toHeight: fixture.height,
    minConfirmations: 1,
    timeoutMs: 20000,
    fetch: withdrawalRecording.fetchImpl,
  });
  if (!withdrawalCheck.complete || withdrawalCheck.transfers.length !== 1) {
    fail(
      "the live pre-withdrawal check did not complete: " +
        JSON.stringify({ complete: withdrawalCheck.complete, failed: withdrawalCheck.failed }),
    );
  }
  const withdrawalShapes = [...withdrawalRecording.byNode.values()].flat();
  if (
    withdrawalShapes.some(
      (shape) => shape.startsWith("block:") || shape.startsWith("batch:") || shape.startsWith("pool-hashes"),
    )
  ) {
    fail("the pre-withdrawal check walked blocks or the pool: " + JSON.stringify(withdrawalShapes));
  }
  console.log("  ok    live stagenet pre-withdrawal check reads the kept transaction without a block walk");

  const stateRecording = recordingFetch();
  const state = await readWithdrawalState({
    node: nodes[0],
    txid: fixture.txid,
    keyImages,
    timeoutMs: 20000,
    fetch: stateRecording.fetchImpl,
  });
  if (!state.complete || !state.target || state.target.txid !== fixture.txid) {
    fail("the live withdrawal state read did not complete: " + JSON.stringify(state));
  }
  console.log("  ok    live stagenet withdrawal state read finds the recorded transaction");
} catch (error) {
  if (error && (error.code === "xmr-no-nodes" || error.name === "TimeoutError" || error.name === "AbortError")) {
    unreachable(error.message || String(error));
  }
  fail(error && error.stack ? error.stack : String(error));
}
