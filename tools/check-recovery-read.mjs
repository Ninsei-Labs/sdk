#!/usr/bin/env node
// THE PRIMARY RECOVERY READ: CHECKPOINT, PROGRESS, RESUME AND THE INCOMPLETE ANSWER.
//
// A fake daemon is the only way to interrupt at every boundary and to move a block hash. The live-node smoke lives
// in the nightly job; this check is deterministic.
import { ed25519, keccak256 } from "../src/primitives.mjs";
import {
  readRecovery,
  readRecoveryWitness,
  recoveryEndHeight,
  verifyArrival,
  verifyArrivalFromRead,
} from "../src/xmr-arrival.mjs";
import { createSwaps } from "../src/swaps.mjs";
import { addressFromKeys } from "../engine/monero/address.js";
import {
  amountMaskCommitment,
  bytesToHex,
  derivedOutputKey,
  hashToScalar,
  hexToBytes,
  keyDerivation,
  viewTagOf,
  scalarToBytesLE,
  varint,
} from "../engine/monero/scan.js";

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
const le8 = (value) => {
  const out = new Uint8Array(8);
  let v = BigInt(value);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
};
const xor = (bytes, factor) => bytes.map((byte, i) => byte ^ (factor[i] || 0));
const factor = (label, scalarLE) => {
  const name = new TextEncoder().encode(label);
  const buf = new Uint8Array(name.length + scalarLE.length);
  buf.set(name);
  buf.set(scalarLE, name.length);
  return keccak256(buf);
};
const fixture = (amount, index = 0, r = R) => {
  const txPublicKey = G.multiply(r).toHex();
  const derivation = keyDerivation(txPublicKey, VIEW);
  const scalarLE = scalarToBytesLE(hashToScalar(derivation, varint(index)));
  const amountCipher = xor(Array.from(le8(amount)), factor("amount", scalarLE));
  const mask = hashToScalar(new TextEncoder().encode("commitment_mask"), scalarLE);
  const outPk = amountMaskCommitment(amount, mask);
  const key = derivedOutputKey(derivation, index, SPEND_PUB);
  return {
    version: 2,
    unlock_time: 0,
    extra: [1, ...hexToBytes(txPublicKey)],
    vout: [{ amount: 0, target: { tagged_key: { key, view_tag: viewTagOf(derivation, index) } } }],
    rct_signatures: { type: 6, ecdhInfo: [{ amount: bytesToHex(Uint8Array.from(amountCipher)) }], outPk: [outPk] },
  };
};
const H = (height) => (height < 0 ? "00" : height.toString(16).padStart(2, "0")).repeat(32);
const TX = { 6: "a".repeat(64), 7: "e".repeat(64), 9: "b".repeat(64), 8: "d".repeat(64) };
const FUNDING_6 = fixture(100_000_000_000n);
const FUNDING_6_KEY = FUNDING_6.vout[0].target.tagged_key.key;
const FUNDING_9 = fixture(200_000_000_000n, 0, R + 1n);
const FUNDING_9_KEY = FUNDING_9.vout[0].target.tagged_key.key;
const SPENT_IMAGE = "ab".repeat(32);
const UNSPENT_IMAGE = "cd".repeat(32);
const POOL_CONFIRMS = "ff".repeat(32);
const POOL_CONFIRMS_TX = fixture(50_000_000_000n, 0, R + 2n);
const LATE = "12".repeat(32);
const LATE_TX = fixture(50_000_000_000n, 0, R + 3n);
const LATE_KEY = LATE_TX.vout[0].target.tagged_key.key;
const LATE_IMAGE = "ee".repeat(32);
const TXS = {
  6: { [TX[6]]: FUNDING_6 },
  7: {
    [TX[7]]: {
      version: 2,
      unlock_time: 0,
      extra: [],
      vin: [{ key: { k_image: SPENT_IMAGE } }],
      vout: [{ target: { key: "00".repeat(32) } }],
      rct_signatures: { type: 0 },
    },
  },
  9: { [TX[9]]: FUNDING_9 },
};
const EMPTY_TX = {
  version: 2,
  unlock_time: 0,
  extra: [],
  vout: [{ target: { key: "00".repeat(32) } }],
  rct_signatures: { type: 0 },
};

function daemon({
  failAt: initialFailAt = null,
  shortAt = null,
  hashShift: initialHashShift = 0,
  nullConfirmations = false,
  poolHashes = [],
  poolTxs = {},
  poolFails = false,
  poolStatus = null,
  poolUntrusted = false,
  topHeight: initialTopHeight = 11,
  spentStatuses = null,
  batchHeight = null,
  batchHashes = [],
  shortBatchStart = null,
} = {}) {
  const calls = [];
  let failAt = initialFailAt,
    hashShift = initialHashShift,
    topHeight = initialTopHeight,
    poolList = [...poolHashes];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const path = new URL(url).pathname;
    calls.push({ path, method: body.method, height: body.params && body.params.height });
    if (body.method === "get_info")
      return {
        ok: true,
        json: async () => ({ result: { status: "OK", height: topHeight, synchronized: true, nettype: "stagenet" } }),
      };
    if (body.method === "get_block") {
      const height = Number(body.params.height);
      if (failAt === height) return { ok: false, status: 503 };
      const hashes = batchHeight === height ? batchHashes : TXS[height] ? Object.keys(TXS[height]) : [];
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: {
              height,
              hash: H(height + hashShift),
              prev_hash: H(height - 1 + hashShift),
              num_txes: hashes.length,
            },
            tx_hashes: hashes,
          },
        }),
      };
    }
    if (path.endsWith("/get_transaction_pool_hashes"))
      return poolFails
        ? { ok: false, status: 503 }
        : {
            ok: true,
            json: async () => ({
              status: poolStatus === null ? "OK" : poolStatus,
              ...(poolUntrusted ? { untrusted: true } : {}),
              tx_hashes: poolList,
            }),
          };
    if (path.endsWith("/is_key_image_spent")) {
      const images = body.key_images || [];
      return {
        ok: true,
        json: async () => ({
          status: "OK",
          spent_status: images.map((image) =>
            spentStatuses && Object.hasOwn(spentStatuses, image) ? spentStatuses[image] : image === SPENT_IMAGE ? 1 : 0,
          ),
        }),
      };
    }
    if (path.endsWith("/get_transactions")) {
      const hashes = body.txs_hashes || [];
      const batchIndex = batchHeight !== null && hashes.length ? batchHashes.indexOf(hashes[0]) : -1;
      const inBatch = batchIndex >= 0;
      const height = inBatch ? batchHeight : Object.keys(TXS).find((h) => TXS[h][hashes[0]]);
      const inPool = height === undefined;
      const source = inPool ? poolTxs : inBatch ? {} : TXS[height];
      if (inBatch && shortBatchStart !== null && batchIndex === shortBatchStart) {
        return { ok: true, json: async () => ({ status: "OK", txs: [], txs_as_json: [] }) };
      }
      if (!inPool && !inBatch && shortAt === Number(height))
        return { ok: true, json: async () => ({ status: "OK", txs: [], txs_as_json: [] }) };
      return {
        ok: true,
        json: async () => ({
          status: "OK",
          txs: hashes.map((hash) => ({
            tx_hash: hash,
            block_height: inPool ? null : Number(height),
            confirmations: inPool ? 0 : nullConfirmations ? null : 3,
            in_pool: inPool,
          })),
          txs_as_json: hashes.map((hash) => JSON.stringify(source[hash] || EMPTY_TX)),
        }),
      };
    }
    return { ok: false, status: 404 };
  };
  return {
    fetch,
    calls,
    setFailAt: (value) => {
      failAt = value;
    },
    setHashShift: (value) => {
      hashShift = value;
    },
    setTopHeight: (value) => {
      topHeight = value;
    },
    setPoolHashes: (value) => {
      poolList = [...value];
    },
  };
}

const request = (fetch, checkpoint = null, extra = {}) => ({
  node: { url: "https://one.example", operator: "one" },
  address: ADDRESS,
  viewSecret: VIEW,
  spendPub: SPEND_PUB,
  fromHeight: 5,
  fetch,
  checkpoint,
  blockRead: "single",
  ...extra,
});
const memoryCheckpoint = () => {
  let saved = null;
  return {
    read: () => saved,
    save: (value) => {
      saved = structuredClone(value);
    },
    discard: () => {
      saved = null;
    },
    get value() {
      return saved;
    },
  };
};
const problems = [];
let checks = 0;
const check = (condition, message) => {
  checks += 1;
  if (condition) console.log("  ok    " + message);
  else problems.push(message);
};

// A CLOSED WINDOW STOPS AT ITS END. The read does not walk to the tip and does not ask the pool after the window.
{
  const d = daemon({ topHeight: 11, poolHashes: [LATE], nullConfirmations: true });
  const windowed = await readRecovery(request(d.fetch, null, { toHeight: 7 }));
  const heights = d.calls.filter((entry) => entry.method === "get_block").map((entry) => Number(entry.height));
  check(
    windowed.complete === true && windowed.toHeight === 7 && windowed.through && windowed.through.height === 7,
    "a closed window did not stop at its end",
  );
  check(
    heights.length === 3 && heights[0] === 5 && heights[1] === 6 && heights[2] === 7,
    `a closed window walked beyond its end: ${heights.join(",")}`,
  );
  check(
    !d.calls.some((entry) => entry.path.endsWith("/get_transaction_pool_hashes")),
    "a closed window read the pool after its end",
  );
  check(
    windowed.transfers.length === 1 && windowed.transfers[0].height === 6,
    "a closed window did not return the transfer inside it",
  );
  check(
    windowed.transfers[0].confirmations === 5,
    `a closed window counted confirmations from its own end: ${windowed.transfers[0].confirmations}`,
  );
}

// THE PUBLIC SPEND KEY IS OPTIONAL ON THE READ. It is public and derivable from the address; requiring it made
// an arrival read fail even though the arrival rule only needs the view key.
{
  const withoutSpend = await readRecovery(request(daemon().fetch, null, { spendPub: undefined }));
  check(
    withoutSpend.complete === true &&
      withoutSpend.transfers.length === 2 &&
      withoutSpend.transfers.some((transfer) => transfer.txid === TX[6]),
    "readRecovery derives the spend key from the address",
  );
  const arrival = await verifyArrivalFromRead({
    nodes: [{ url: "https://one.example", operator: "one" }],
    address: ADDRESS,
    viewSecret: VIEW,
    amountRule: "at-least",
    expectedAtomic: "100000000000",
    fromHeight: 5,
    blockRead: "single",
    fetch: daemon().fetch,
  });
  check(
    arrival && arrival.state === "one-node" && arrival.txid === TX[6],
    "the public arrival path needs no spend key",
  );
}

// A THROWING CALLER CALLBACK IS NOT A NODE FAILURE. It rejects the read and names the callback; it must not be
// returned as a daemon failure in `failed`.
{
  let progressError = null;
  try {
    await readRecovery(
      request(daemon().fetch, null, {
        onProgress: () => {
          throw new Error("ui bug");
        },
      }),
    );
  } catch (error) {
    progressError = error;
  }
  check(
    progressError && progressError.code === "bad-input" && progressError.params.field === "onProgress",
    "a throwing onProgress rejects the read as a caller error",
  );
}
{
  let saveError = null;
  const badCheckpoint = {
    read: () => null,
    save: () => {
      throw new Error("store bug");
    },
  };
  try {
    await readRecovery(request(daemon().fetch, badCheckpoint));
  } catch (error) {
    saveError = error;
  }
  check(
    saveError && saveError.code === "bad-input" && saveError.params.field === "checkpoint.save",
    "a throwing checkpoint.save rejects the read as a caller error",
  );
}
// THE ASYNC SHAPE IS THE SAME CONTRACT. A rejected callback is awaited on the direct path too, not left as an
// unhandled rejection while the read carries on.
{
  let progressError = null;
  try {
    await readRecovery(
      request(daemon().fetch, null, {
        onProgress: async () => {
          throw new Error("ui bug async");
        },
      }),
    );
  } catch (error) {
    progressError = error;
  }
  check(
    progressError &&
      progressError.code === "bad-input" &&
      progressError.params.field === "onProgress" &&
      progressError.cause?.message === "ui bug async",
    "a rejected async onProgress rejects the read as a caller error",
  );
}
{
  let saveError = null;
  const badCheckpoint = {
    read: () => null,
    save: async () => {
      throw new Error("store bug async");
    },
  };
  try {
    await readRecovery(request(daemon().fetch, badCheckpoint));
  } catch (error) {
    saveError = error;
  }
  check(
    saveError &&
      saveError.code === "bad-input" &&
      saveError.params.field === "checkpoint.save" &&
      saveError.cause?.message === "store bug async",
    "a rejected async checkpoint.save rejects the read as a caller error",
  );
}
// AN INTERRUPTED WRITE IS STILL A RESUMABLE BOUNDARY. The store received block 7 and then the callback failed; the
// read rejects, but the caller's checkpoint holds the last complete prefix. A retry must continue after it and return
// the same answer as a cold read.
{
  let saved = null;
  let writes = 0;
  const flakyCheckpoint = {
    read: () => saved,
    save: (value) => {
      saved = structuredClone(value);
      writes += 1;
      if (writes === 3) throw new Error("write interrupted");
    },
    discard: () => {
      saved = null;
    },
  };
  let writeError = null;
  try {
    await readRecovery(request(daemon().fetch, flakyCheckpoint));
  } catch (error) {
    writeError = error;
  }
  check(
    writeError && writeError.code === "bad-input" && writeError.params.field === "checkpoint.save",
    "an interrupted checkpoint write rejects the read as a caller error",
  );
  check(
    saved && saved.through && saved.through.height === 7,
    "the interrupted write kept the prefix it had already stored",
  );
  const resumedAfterWrite = await readRecovery(request(daemon().fetch, flakyCheckpoint));
  check(
    resumedAfterWrite.complete === true &&
      resumedAfterWrite.transfers.length === 2 &&
      resumedAfterWrite.through.height === 10,
    "a retry resumes after an interrupted checkpoint write",
  );
}

const coldDaemon = daemon();
const coldCheckpoint = memoryCheckpoint();
const progress = [];
const cold = await readRecovery(
  request(coldDaemon.fetch, coldCheckpoint, { onProgress: (event) => progress.push(event) }),
);
check(cold.complete === true, "a full read is complete");
check(cold.transfers.length === 2, "every matching transfer is returned");
check(
  cold.transfers
    .map((t) => t.amountAtomic)
    .sort()
    .join(",") === "100000000000,200000000000",
  "the transfer amounts are correct",
);
check(
  cold.through && cold.through.height === 10 && cold.through.hash === H(10),
  "the checkpoint ends at the verified head",
);
check(coldCheckpoint.value && coldCheckpoint.value.through.height === 10, "the caller checkpoint is saved");
check(
  progress.length >= 7 && progress.at(-1).blocksVerified === 6 && progress.at(-1).blocksTotal === 6,
  "progress reports every block and the total",
);
check(
  coldDaemon.calls
    .filter((c) => c.method === "get_block")
    .map((c) => c.height)
    .join(",") === "5,6,7,8,9,10",
  "the primary node is read in order",
);

// Key images from sweep.keyImages make a spend and the available remainder local.
{
  const spendCheckpoint = memoryCheckpoint();
  const spendRead = await readRecovery(
    request(daemon().fetch, spendCheckpoint, {
      keyImages: [
        { keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY },
        { keyImage: UNSPENT_IMAGE, outputKey: FUNDING_9_KEY },
      ],
    }),
  );
  check(
    spendRead.complete === true &&
      spendRead.spends.length === 1 &&
      spendRead.spends[0].keyImage === SPENT_IMAGE &&
      spendRead.spends[0].height === 7,
    "a funding output's key image in a block input is reported as a spend",
  );
  check(spendRead.availableAtomic === "200000000000", "the spent output is excluded from the available remainder");
  check(spendCheckpoint.value.spends.length === 1, "the spend is stored in the checkpoint");
}
console.log("=== 1c2) A LIVE STATUS 0 LEAVES NO STALE SPEND IN THE CHECKPOINT ===");
{
  const conflictCheckpoint = memoryCheckpoint();
  const conflict = await readRecovery(
    request(daemon({ spentStatuses: { [SPENT_IMAGE]: 0 } }).fetch, conflictCheckpoint, {
      keyImages: [{ keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY }],
    }),
  );
  check(
    conflict.complete === false &&
      conflict.withdrawalState === "unknown" &&
      !conflict.spends.some((spend) => spend.keyImage === SPENT_IMAGE) &&
      conflict.failed.some((failure) => failure.why === "spent-status-unspent"),
    "a live unspent answer makes a block spend unknown",
  );
  check(conflictCheckpoint.value.spends.length === 0, "the checkpoint does not keep a spend the live answer refused");
}

// A withdrawal in the fresh pool is a spend even when the block height did not move.
{
  const poolSpend = "ef".repeat(32);
  const poolRead = await readRecovery(
    request(
      daemon({
        poolHashes: [poolSpend],
        spentStatuses: { [UNSPENT_IMAGE]: 2 },
        poolTxs: {
          [poolSpend]: {
            version: 2,
            unlock_time: 0,
            extra: [],
            vin: [{ key: { k_image: UNSPENT_IMAGE } }],
            vout: [{ target: { key: "00".repeat(32) } }],
            rct_signatures: { type: 0 },
          },
        },
      }).fetch,
      null,
      {
        keyImages: [
          { keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY },
          { keyImage: UNSPENT_IMAGE, outputKey: FUNDING_9_KEY },
        ],
      },
    ),
  );
  check(
    poolRead.spends.some((spend) => spend.keyImage === UNSPENT_IMAGE && spend.pool === true),
    "a pool input is reported as a pool spend",
  );
  check(poolRead.availableAtomic === "0", "a pool spend is excluded from the available remainder");
  check(poolRead.withdrawalState === "pending", "a pool spend is pending, not withdrawn");
}

// A failed pool read is unknown about the mempool, never an empty pool.
{
  const poolFailed = await readRecovery(request(daemon({ poolFails: true }).fetch));
  check(
    poolFailed.complete === false && poolFailed.failed.some((failure) => failure.why === "pool-read"),
    "a failed pool read makes the answer incomplete",
  );
}

// A BUSY, PAYMENT REQUIRED OR UNTRUSTED POOL ANSWER IS NOT AN EMPTY POOL. The daemon has not finished its own
// view, so its absent list is not evidence that no payment is waiting.
for (const [label, options] of [
  ["BUSY", { poolStatus: "BUSY" }],
  ["PAYMENT REQUIRED", { poolStatus: "PAYMENT REQUIRED" }],
  ["untrusted", { poolUntrusted: true }],
]) {
  const pool = await readRecovery(request(daemon(options).fetch));
  check(pool.complete === false && pool.failed.length > 0, `a ${label} pool answer was read as empty`);
}

// THE HEIGHT IS READ AFTER THE POOL. A block mined between the block walk and the pool read can hide another
// payment that was in the pool at the first answer. A covered payment stays complete at the later top; an empty
// range is unknown, never absent.
{
  const base = daemon({ topHeight: 11 });
  let moved = false;
  const fetch = async (url, init) => {
    JSON.parse(init.body);
    if (new URL(url).pathname.endsWith("/get_transaction_pool_hashes") && !moved) {
      moved = true;
      base.setTopHeight(12);
    }
    return base.fetch(url, init);
  };
  const raced = await readRecovery(request(fetch));
  check(
    raced.complete === true && raced.transfers.length >= 1 && raced.failed.length === 0,
    "a covered payment stays complete when a block is mined during the pool read: " +
      JSON.stringify({ complete: raced.complete, transfers: raced.transfers.length, failed: raced.failed }),
  );

  const emptyBase = daemon({ topHeight: 11 });
  let emptyMoved = false;
  const emptyFetch = async (url, init) => {
    JSON.parse(init.body);
    if (new URL(url).pathname.endsWith("/get_transaction_pool_hashes") && !emptyMoved) {
      emptyMoved = true;
      emptyBase.setTopHeight(12);
    }
    return emptyBase.fetch(url, init);
  };
  const racedEmpty = await readRecovery(request(emptyFetch, null, { fromHeight: 10 }));
  check(
    racedEmpty.complete === false &&
      racedEmpty.transfers.length === 0 &&
      racedEmpty.failed.some((failure) => failure.why === "height-moved"),
    "a block mined during the pool read leaves an empty range unknown: " +
      JSON.stringify({
        complete: racedEmpty.complete,
        transfers: racedEmpty.transfers.length,
        failed: racedEmpty.failed,
      }),
  );
}

// A pool transfer must not be persisted: after it confirms, the resume must return it once, not twice.
{
  const poolDaemon = daemon({
    topHeight: 8,
    poolHashes: [POOL_CONFIRMS],
    poolTxs: { [POOL_CONFIRMS]: POOL_CONFIRMS_TX },
  });
  const poolCheckpoint = memoryCheckpoint();
  const poolFirst = await readRecovery(request(poolDaemon.fetch, poolCheckpoint));
  check(
    poolFirst.transfers.some((transfer) => transfer.txid === POOL_CONFIRMS && transfer.pool === true),
    "a pool transfer is returned before its block",
  );
  check(
    poolCheckpoint.value.transfers.every((transfer) => transfer.pool !== true),
    "the pool transfer is not stored in the checkpoint",
  );
  TXS[8] = { [POOL_CONFIRMS]: POOL_CONFIRMS_TX };
  poolDaemon.setTopHeight(11);
  poolDaemon.setPoolHashes([]);
  const poolResumed = await readRecovery(request(poolDaemon.fetch, poolCheckpoint));
  delete TXS[8];
  check(
    poolResumed.transfers.filter((transfer) => transfer.txid === POOL_CONFIRMS).length === 1,
    "a pool transfer that confirms after the checkpoint is returned once",
  );
}

// A transfer that arrives after a withdrawal is found by the next read; the spent output stays out of the
// available remainder.
{
  const lateDaemon = daemon({ topHeight: 10 });
  const lateCheckpoint = memoryCheckpoint();
  const before = await readRecovery(
    request(lateDaemon.fetch, lateCheckpoint, {
      keyImages: [
        { keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY },
        { keyImage: UNSPENT_IMAGE, outputKey: FUNDING_9_KEY },
      ],
    }),
  );
  check(
    before.complete === true && before.availableAtomic === "200000000000",
    "the withdrawal leaves only the unspent funding output available",
  );
  TXS[10] = { [LATE]: LATE_TX };
  lateDaemon.setTopHeight(11);
  const after = await readRecovery(
    request(lateDaemon.fetch, lateCheckpoint, {
      keyImages: [
        { keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY },
        { keyImage: UNSPENT_IMAGE, outputKey: FUNDING_9_KEY },
        { keyImage: LATE_IMAGE, outputKey: LATE_KEY },
      ],
    }),
  );
  delete TXS[10];
  check(
    after.complete === true && after.transfers.some((transfer) => transfer.txid === LATE),
    "a transfer that arrives after the withdrawal is found by the next read",
  );
  check(
    after.availableAtomic === "250000000000",
    "the late transfer is available while the withdrawn output stays excluded (" + after.availableAtomic + ")",
  );
}

// A failure at block 8 leaves a checkpoint at 7; the retry reads only 8..10 and produces the same answer.
const interruptedDaemon = daemon({ failAt: 8 });
const interruptedCheckpoint = memoryCheckpoint();
const first = await readRecovery(request(interruptedDaemon.fetch, interruptedCheckpoint));
check(
  first.complete === false && first.through.height === 7 && first.availableAtomic === null,
  "an interrupted read keeps the last complete prefix and names availableAtomic null: " +
    JSON.stringify({ complete: first.complete, through: first.through, availableAtomic: first.availableAtomic }),
);
check(first.transfers.length === 1, "the prefix exports the transfer it already found");
interruptedDaemon.setFailAt(null);
const retryCalls = [];
const retryFetch = async (url, init) => {
  retryCalls.push(JSON.parse(init.body).params?.height);
  return interruptedDaemon.fetch(url, init);
};
const resumed = await readRecovery(request(retryFetch, interruptedCheckpoint));
check(resumed.complete === true && resumed.transfers.length === 2, "the retry completes the same range");
check(
  !retryCalls.includes(5) &&
    !retryCalls.includes(6) &&
    retryCalls.includes(8) &&
    retryCalls.includes(9) &&
    retryCalls.includes(10),
  "the retry resumes after the checkpoint",
);

// Every block boundary is resumable, not only the one used above.
for (const failAt of [5, 6, 7, 8, 9, 10]) {
  const boundary = daemon({ failAt });
  const boundaryCheckpoint = memoryCheckpoint();
  const firstAtBoundary = await readRecovery(request(boundary.fetch, boundaryCheckpoint));
  check(firstAtBoundary.complete === false, `a failure at block ${failAt} leaves the read incomplete`);
  boundary.setFailAt(null);
  const resumedAtBoundary = await readRecovery(request(boundary.fetch, boundaryCheckpoint));
  check(
    resumedAtBoundary.complete === true && resumedAtBoundary.transfers.length === 2,
    `resume after block ${failAt} returns the full set`,
  );
}

// A FAILED TRANSACTION BATCH IS A BLOCK BOUNDARY TOO. The block itself answers, the first 100 transactions
// answer, the second batch comes back short. The read must stop before that block with a checkpoint at the previous
// one; the retry must name the same batches again and never re-read the prefix.
{
  const batchHashes = Array.from({ length: 150 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
  const interruptedBatch = daemon({ topHeight: 12, batchHeight: 11, batchHashes, shortBatchStart: 100 });
  const batchCheckpoint = memoryCheckpoint();
  const firstBatchRead = await readRecovery(request(interruptedBatch.fetch, batchCheckpoint));
  const batchFailure = (firstBatchRead.failed || []).find((failure) => failure.why === "partial-transactions");
  check(
    firstBatchRead.complete === false && firstBatchRead.through && firstBatchRead.through.height === 10,
    "a short second transaction batch stops before its block and keeps the prefix",
  );
  check(
    batchFailure && batchFailure.batchStart === 100 && batchFailure.batchEnd === 150 && batchFailure.total === 150,
    "the short batch names its exact offset",
  );
  check(firstBatchRead.transfers.length === 2, "the failed batch keeps the two transfers from the verified prefix");

  const resumedBatch = daemon({ topHeight: 12, batchHeight: 11, batchHashes });
  const resumedBlocks = [];
  const resumedBatches = [];
  const resumeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_block") resumedBlocks.push(Number(body.params.height));
    if (new URL(url).pathname.endsWith("/get_transactions")) resumedBatches.push((body.txs_hashes || []).length);
    return resumedBatch.fetch(url, init);
  };
  const resumedBatchRead = await readRecovery(request(resumeFetch, batchCheckpoint));
  check(resumedBatchRead.complete === true, "the retry completes the block whose second batch failed");
  check(
    !resumedBlocks.some((height) => height >= 5 && height <= 9),
    "the retry does not re-read the checkpointed prefix",
  );
  check(
    resumedBlocks.includes(10) && resumedBlocks.includes(11),
    "the retry re-reads only the checkpoint anchor and the failed block",
  );
  check(resumedBatches.join(",") === "100,50", "the retry repeats the two batch shapes at the failed block");
}

// A resume whose anchor fetch fails keeps the last complete prefix instead of throwing it away.
{
  const anchorDaemon = daemon({ failAt: 8 });
  const anchorCheckpoint = memoryCheckpoint();
  await readRecovery(request(anchorDaemon.fetch, anchorCheckpoint));
  anchorDaemon.setFailAt(7);
  const kept = await readRecovery(request(anchorDaemon.fetch, anchorCheckpoint));
  check(
    kept.complete === false &&
      kept.transfers.length === 1 &&
      kept.through &&
      kept.through.height === 7 &&
      kept.checkpoint !== null,
    "a failed anchor fetch keeps the verified prefix",
  );
}

// A moved anchor is not trusted. The read discards it and starts at fromHeight again.
const reorgDaemon = daemon();
const reorgCheckpoint = memoryCheckpoint();
reorgCheckpoint.save(structuredClone(coldCheckpoint.value));
reorgDaemon.setHashShift(100);
const reorgCalls = [];
const reorgFetch = async (url, init) => {
  reorgCalls.push(JSON.parse(init.body).params?.height);
  return reorgDaemon.fetch(url, init);
};
const reorged = await readRecovery(request(reorgFetch, reorgCheckpoint));
check(reorged.complete === true && reorged.transfers.length === 2, "a moved anchor is replayed from the start");
check(reorgCalls.includes(5), "the replay starts at fromHeight");
check(reorgCheckpoint.value.through.hash === H(110), "the checkpoint is replaced with the new anchor");

// A digest that does not describe its own contents is not trusted either.
const badCheckpoint = memoryCheckpoint();
badCheckpoint.save({ ...structuredClone(coldCheckpoint.value), digest: "0".repeat(64) });
const badDaemon = daemon();
const badRead = await readRecovery(request(badDaemon.fetch, badCheckpoint));
check(
  badRead.complete === true && badDaemon.calls.some((c) => c.method === "get_block" && c.height === 5),
  "a bad digest forces a replay",
);

// A RESUME AT A LATER TIP RECOMPUTES CONFIRMATIONS; A TRUSTED SPENT-STATUS READ REUSES THE VIEW-ONLY
// CHECKPOINT, WHILE A BLOCK-DERIVED SPEND READ STILL REPLAYS.
{
  const d = daemon({ topHeight: 11, nullConfirmations: true });
  const c = memoryCheckpoint();
  const firstRead = await readRecovery(request(d.fetch, c));
  d.setTopHeight(21);
  const later = await readRecovery(request(d.fetch, c));
  const transfer = later.transfers.find((entry) => entry.height === 6);
  check(
    firstRead.complete && later.complete && transfer && transfer.confirmations === 15,
    `a resumed read kept the old confirmation count: ${transfer && transfer.confirmations}`,
  );
  const images = [{ keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY }];
  const withImages = memoryCheckpoint();
  d.setTopHeight(11);
  await readRecovery(request(d.fetch, withImages));
  d.setTopHeight(21);
  const beforeCount = d.calls.length;
  const changed = await readRecovery(request(d.fetch, withImages, { keyImages: images }));
  const secondPass = d.calls.slice(beforeCount);
  const secondBlocks = secondPass.filter((entry) => entry.method === "get_block").map((entry) => Number(entry.height));
  const secondBodies = secondPass.filter((entry) => entry.path.endsWith("/get_transactions"));
  check(
    changed.complete === true &&
      secondBlocks.includes(10) &&
      secondBlocks.includes(20) &&
      !secondBlocks.includes(5) &&
      secondBodies.length === 0 &&
      changed.spends.some((spend) => spend.keyImage === SPENT_IMAGE),
    `a spent-status read did not resume from the view-only checkpoint: blocks ${secondBlocks.join(",")}`,
  );
  check(
    withImages.value && withImages.value.spends.some((spend) => spend.source === "spent-status"),
    "the spent-status read did not save the trusted spend in the checkpoint",
  );
  const coldPass = await readRecovery(
    request(daemon({ topHeight: 21, nullConfirmations: true }).fetch, null, { keyImages: images }),
  );
  const sameFields = [
    "transfers",
    "availableAtomic",
    "receivedAtomic",
    "spentAtomic",
    "unspentAtomic",
    "withdrawalState",
  ].filter((field) => JSON.stringify(changed[field]) !== JSON.stringify(coldPass[field]));
  // The trusted spent answer names the image, not the transaction that spends it; the spending txid is only
  // available from a block body. Compare the money and the image identities, not that provenance.
  const spendIdentity = (spends) => spends.map((spend) => ({ keyImage: spend.keyImage, outputKey: spend.outputKey }));
  const sameSpends = JSON.stringify(spendIdentity(changed.spends)) === JSON.stringify(spendIdentity(coldPass.spends));
  check(sameFields.length === 0 && sameSpends, "a resumed spent-status read differs from a cold read");
  const beforeBlockProvenance = d.calls.length;
  const blockProvenance = await readRecovery(request(d.fetch, withImages, { keyImages: images, spentStatus: false }));
  const provenanceBlocks = d.calls
    .slice(beforeBlockProvenance)
    .filter((entry) => entry.method === "get_block")
    .map((entry) => Number(entry.height));
  check(
    blockProvenance.complete === true &&
      provenanceBlocks.includes(5) &&
      blockProvenance.spends.length === 1 &&
      blockProvenance.spends[0].height === 7 &&
      blockProvenance.spends[0].txid !== null,
    "a block-derived read trusted a spent-status checkpoint",
  );
  const withoutStatus = memoryCheckpoint();
  await readRecovery(request(d.fetch, withoutStatus));
  const withoutStatusCount = d.calls.length;
  const fromBlocks = await readRecovery(request(d.fetch, withoutStatus, { keyImages: images, spentStatus: false }));
  const blockPass = d.calls
    .slice(withoutStatusCount)
    .filter((entry) => entry.method === "get_block")
    .map((entry) => Number(entry.height));
  check(
    fromBlocks.complete === true && blockPass.includes(5) && fromBlocks.spends.length === 1,
    "a block-derived spend read replayed instead of trusting a view-only checkpoint",
  );
}
// A HEIGHT LOCK THAT MATURES BETWEEN THE TWO READS IS NOT CARRIED OVER. Both `locked` and the nested `unlock`
// answer must describe the new tip, so a resumed read equals a cold one field by field.
{
  const lockedTx = { ...fixture(100_000_000_000n), unlock_time: 20 };
  TXS[6] = { [TX[6]]: lockedTx };
  const d = daemon({ topHeight: 11 });
  const c = memoryCheckpoint();
  const before = await readRecovery(request(d.fetch, c));
  d.setTopHeight(21);
  const resumedAfterGrowth = await readRecovery(request(d.fetch, c));
  const transfer = resumedAfterGrowth.transfers.find((entry) => entry.height === 6);
  check(
    before.complete &&
      resumedAfterGrowth.complete &&
      transfer &&
      transfer.locked === false &&
      transfer.unlock &&
      transfer.unlock.locked === false &&
      transfer.unlock.code === "unlocked",
    `a resumed read kept the saved lock: ${JSON.stringify(transfer && { locked: transfer.locked, unlock: transfer.unlock })}`,
  );
  TXS[6] = { [TX[6]]: FUNDING_6 };
}

// THE TRUSTED NODE'S SPENT ANSWER MAKES THE WINDOW TOTALS. A partly spent window is not "withdrawn"; an unreadable
// answer is unknown, never "unspent".
{
  const keyImages = [
    { keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY },
    { keyImage: UNSPENT_IMAGE, outputKey: FUNDING_9_KEY },
  ];
  const partial = await readRecovery(request(daemon().fetch, null, { keyImages }));
  check(
    partial.receivedAtomic === "300000000000" &&
      partial.spentAtomic === "100000000000" &&
      partial.unspentAtomic === "200000000000" &&
      partial.withdrawalState === "partly-withdrawn",
    "a partly spent window did not report its spent and unspent amounts",
  );
  const allSpent = await readRecovery(
    request(daemon({ spentStatuses: { [SPENT_IMAGE]: 1, [UNSPENT_IMAGE]: 1 } }).fetch, null, { keyImages }),
  );
  check(
    allSpent.withdrawalState === "withdrawn" && allSpent.unspentAtomic === "0",
    "a fully spent window was not withdrawn",
  );
  const broken = await readRecovery(
    request(daemon({ spentStatuses: { [SPENT_IMAGE]: 9, [UNSPENT_IMAGE]: 0 } }).fetch, null, { keyImages }),
  );
  check(
    broken.complete === false &&
      broken.withdrawalState === "unknown" &&
      broken.receivedAtomic === null &&
      broken.failed.some((failure) => failure.why === "spent-status"),
    "an unreadable spent answer was accepted as unspent",
  );
  const movingDaemon = daemon({ topHeight: 11 });
  let movedStatus = false;
  const movingFetch = async (url, init) => {
    JSON.parse(init.body);
    if (url.endsWith("/is_key_image_spent") && !movedStatus) {
      movedStatus = true;
      movingDaemon.setTopHeight(12);
    }
    return movingDaemon.fetch(url, init);
  };
  const moved = await readRecovery(request(movingFetch, null, { keyImages }));
  check(
    moved.complete === true &&
      moved.withdrawalState === "partly-withdrawn" &&
      moved.spentAtomic === "100000000000" &&
      moved.unspentAtomic === "200000000000",
    "a tip that moves during spent status is followed through the new block and the status is read again: " +
      JSON.stringify({
        complete: moved.complete,
        state: moved.withdrawalState,
        spent: moved.spentAtomic,
        unspent: moved.unspentAtomic,
        failed: moved.failed,
      }),
  );

  // A TIP THAT KEEPS MOVING IS NOT FOLLOWED FOREVER. Two extensions are allowed; a third movement remains unknown.
  const burstDaemon = daemon({ topHeight: 11 });
  let burstCalls = 0;
  const burstFetch = async (url, init) => {
    if (url.endsWith("/is_key_image_spent")) {
      burstCalls += 1;
      burstDaemon.setTopHeight(11 + burstCalls);
      return { ok: true, json: async () => ({ status: "OK", spent_status: [1, 0] }) };
    }
    return burstDaemon.fetch(url, init);
  };
  const burst = await readRecovery(request(burstFetch, null, { keyImages }));
  check(
    burst.complete === false && burst.failed.some((failure) => failure.why === "height-moved") && burstCalls === 3,
    "a tip that keeps moving during spent status is bounded and remains unknown: " +
      JSON.stringify({ complete: burst.complete, statusCalls: burstCalls, failed: burst.failed }),
  );

  // A CLOSED WINDOW DOES NOT BECOME UNKNOWN WHEN A LATER BLOCK IS MINED. The spent status is read again at the
  // new tip, because that block can contain a spend; the closed range itself is unchanged.
  const closedDaemon = daemon({ topHeight: 11 });
  let closedStatusCalls = 0;
  const closedFetch = async (url, init) => {
    if (url.endsWith("/is_key_image_spent")) {
      closedStatusCalls += 1;
      if (closedStatusCalls === 1) closedDaemon.setTopHeight(12);
      return {
        ok: true,
        json: async () => ({ status: "OK", spent_status: closedStatusCalls === 1 ? [1, 0] : [1, 1] }),
      };
    }
    return closedDaemon.fetch(url, init);
  };
  const closed = await readRecovery(request(closedFetch, null, { toHeight: 9, keyImages }));
  check(
    closed.complete === true &&
      closed.withdrawalState === "withdrawn" &&
      closed.spentAtomic === "300000000000" &&
      closedStatusCalls === 2,
    "a closed window re-read the spent status at the later tip instead of becoming unknown: " +
      JSON.stringify({
        complete: closed.complete,
        withdrawalState: closed.withdrawalState,
        tip: closed.tip,
        spent: closed.spentAtomic,
        statusCalls: closedStatusCalls,
        failed: closed.failed,
      }),
  );

  // THE RETRY IS BOUNDED. If the tip moves again after the second status read, the answer is unknown, not a
  // stale unspent result.
  const retryDaemon = daemon({ topHeight: 11 });
  let retryStatusCalls = 0;
  const boundedRetryFetch = async (url, init) => {
    if (url.endsWith("/is_key_image_spent")) {
      retryStatusCalls += 1;
      retryDaemon.setTopHeight(retryStatusCalls === 1 ? 12 : 13);
      return { ok: true, json: async () => ({ status: "OK", spent_status: [1, 0] }) };
    }
    return retryDaemon.fetch(url, init);
  };
  const retried = await readRecovery(request(boundedRetryFetch, null, { toHeight: 9, keyImages }));
  check(
    retried.complete === false &&
      retried.withdrawalState === "unknown" &&
      retryStatusCalls === 2 &&
      retried.failed.some((failure) => failure.why === "height-moved"),
    "a tip that moves again after the closed-window retry remains unknown: " +
      JSON.stringify({
        complete: retried.complete,
        statusCalls: retryStatusCalls,
        failed: retried.failed,
      }),
  );
}
// AN UNVERIFIED OUTPUT IS NOT ZERO AND IS NOT SILENTLY LEFT OUT: the available remainder is unknown.
{
  const tampered = structuredClone(FUNDING_6);
  tampered.rct_signatures.ecdhInfo[0].amount = "00".repeat(8);
  TXS[6] = { [TX[6]]: tampered };
  const unverified = await readRecovery(
    request(daemon().fetch, null, {
      keyImages: [
        { keyImage: SPENT_IMAGE, outputKey: FUNDING_6_KEY },
        { keyImage: UNSPENT_IMAGE, outputKey: FUNDING_9_KEY },
      ],
    }),
  );
  check(
    unverified.availableAtomic === null && unverified.complete === true,
    "an unverified output gave a numeric available remainder",
  );
  TXS[6] = { [TX[6]]: FUNDING_6 };
}

// A FAILED READ STILL NAMES EVERY TOTAL AS UNKNOWN. A consumer must not receive `undefined` for a window it could
// not read.
{
  const failed = await readRecovery(request(daemon({ failAt: 6 }).fetch));
  check(
    failed.complete === false &&
      failed.receivedAtomic === null &&
      failed.spentAtomic === null &&
      failed.unspentAtomic === null &&
      failed.withdrawalState === "unknown",
    "a failed read did not return the unknown totals",
  );
}

// A missing confirmation count is not a mined transfer with zero confirmations.
{
  const nullRead = await readRecovery(request(daemon({ nullConfirmations: true }).fetch));
  check(
    nullRead.complete === true &&
      nullRead.transfers.length === 2 &&
      nullRead.transfers
        .map((transfer) => transfer.confirmations)
        .sort((a, b) => a - b)
        .join(",") === "2,5",
    "a null confirmation count falls back to the block position, not zero",
  );
}

// A short transaction body is unknown, never an empty range.
const short = await readRecovery(request(daemon({ shortAt: 6 }).fetch));
check(short.complete === false && short.transfers.length === 0, "a short transaction body makes the read incomplete");

// A request that stops advancing is bounded by the idle timeout; a long walk is not bounded by a total timer.
{
  const base = daemon();
  const stalled = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info") return base.fetch(url, init);
    if (body.method === "get_block") {
      return new Promise((_, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error("test-timeout"), { name: "AbortError" })), 200);
        init.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
      });
    }
    return base.fetch(url, init);
  };
  const result = await readRecovery(request(stalled, null, { idleTimeoutMs: 20 }));
  check(
    result.complete === false && result.failed.some((failure) => failure.code === "timeout"),
    "a stalled request times out without a total-walk bound",
  );
}

// THE IDLE BOUND IS DRIVEN BY THE TRANSPORT, NOT BY A TOTAL WALK. An advancing read never trips it; a request
// whose body never answers is aborted after the idle window.
{
  const advancing = await readRecovery(request(daemon().fetch));
  check(advancing.complete === true, "an advancing read finishes without a total-walk bound");
  const base = daemon();
  const stalled = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method !== "get_block") return base.fetch(url, init);
    return new Promise((_, reject) => {
      init.signal.addEventListener(
        "abort",
        () => {
          reject(Object.assign(new Error("idle-timeout"), { name: "AbortError" }));
        },
        { once: true },
      );
    });
  };
  const stalledRead = await readRecovery(request(stalled, null, { idleTimeoutMs: 20 }));
  check(
    stalledRead.complete === false && stalledRead.failed.some((failure) => failure.code === "timeout"),
    "the idle bound aborts only the stalled request",
  );
}

// An already-cancelled caller does not read the chain.
const controller = new AbortController();
controller.abort();
let cancelledError = null;
try {
  await readRecovery(request(daemon().fetch, null, { signal: controller.signal }));
} catch (error) {
  cancelledError = error;
}
check(
  cancelledError &&
    cancelledError.code === "xmr-no-nodes" &&
    cancelledError.params &&
    cancelledError.params.why === "cancelled",
  "a cancelled read throws instead of looking like an empty answer",
);

// A REAL FETCH HONOURS THE SIGNAL ON `get_info` TOO. Cancellation must not look like a node timeout.
{
  const abortController = new AbortController();
  abortController.abort();
  const aborting = async () => {
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  };
  let error = null;
  try {
    await readRecovery(request(aborting, null, { signal: abortController.signal }));
  } catch (caught) {
    error = caught;
  }
  check(
    error && error.code === "xmr-no-nodes" && error.params && error.params.why === "cancelled",
    "an abort during get_info throws a cancellation, not a timeout answer",
  );
}

// THE WINDOW END IS A BINARY SEARCH OVER HEADERS, NOT A WALK. The client passes the result as `toHeight`.
{
  const base = 1_000_000;
  const headerHeights = [];
  const headerFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return {
        ok: true,
        json: async () => ({ result: { status: "OK", height: 200, synchronized: true, nettype: "stagenet" } }),
      };
    if (body.method === "get_block_header_by_height") {
      const height = Number(body.params.height);
      headerHeights.push(height);
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: {
              height,
              timestamp: base + height * 120,
              hash: H(height),
            },
          },
        }),
      };
    }
    return { ok: false, status: 404 };
  };
  const node = { url: "https://one.example", operator: "one" };
  const found = await recoveryEndHeight({ node, t1: base + 50 * 120, marginSeconds: 0, fetch: headerFetch });
  check(
    found.toHeight === 50 && found.beyondTip === false && found.tip === 199,
    "the window end is the first block whose timestamp reaches t1",
  );
  const beyond = await recoveryEndHeight({ node, t1: base + 1_000 * 120, marginSeconds: 0, fetch: headerFetch });
  check(
    beyond.toHeight === null && beyond.beyondTip === true,
    "an open window has no closed end, so the caller must read to the head",
  );
  const stampFetchAt = (tip) => async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_info")
      return {
        ok: true,
        json: async () => ({ result: { status: "OK", height: tip + 1, synchronized: true, nettype: "stagenet" } }),
      };
    if (body.method === "get_block_header_by_height") {
      const height = Number(body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: {
              height,
              timestamp: height === tip ? base + 2_990 * 120 : base + height * 120,
              hash: H(height),
            },
          },
        }),
      };
    }
    return { ok: false, status: 404 };
  };
  const sibling = await recoveryEndHeight({
    node,
    t1: base + 3_001 * 120,
    marginSeconds: 0,
    fetch: stampFetchAt(3002),
  });
  check(
    sibling.toHeight === 3_001 && sibling.beyondTip === false,
    `a tip whose timestamp is behind the target did not hide the closed end: ${sibling.toHeight}`,
  );
  const siblingTen = await recoveryEndHeight({
    node,
    t1: base + 3_001 * 120,
    marginSeconds: 0,
    fetch: stampFetchAt(3010),
  });
  check(
    siblingTen.toHeight === 3_001 && siblingTen.beyondTip === false,
    `a tip ten blocks above the closed end did not hide it: ${siblingTen.toHeight}`,
  );
  check(
    headerHeights.every((height) => height <= 199),
    `the block count was requested as a header: ${Math.max(...headerHeights)}`,
  );
  let badT1 = null;
  try {
    await recoveryEndHeight({ node, t1: Date.now(), fetch: headerFetch });
  } catch (error) {
    badT1 = error;
  }
  check(
    badT1 && badT1.code === "bad-input" && badT1.params.field === "t1" && badT1.params.why === "seconds",
    "a millisecond deadline is refused, not read as the far future",
  );
}

// THE FACADE USES THE CLIENT'S CONFIRMATION TARGET AND THE BUY WATCH USES AT-LEAST. The pure read defaults to
// one confirmation and the exact amount rule; these two consumer defaults belong to `createSwaps`.
{
  const facade = createSwaps({
    fetchImpl: daemon().fetch,
    logs: () => Promise.resolve([]),
    config: { limits: { xmrConfirmations: 10 } },
  });
  const verify = await facade.verifyArrival({
    nodes: [{ url: "https://one.example", operator: "one" }],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    expectedAtomic: "100000000000",
    fromHeight: 5,
    blockRead: "single",
  });
  check(
    verify.state !== "arrived" && verify.needConfirmations === 10,
    `swaps.verifyArrival used ${verify.needConfirmations}, not the configured confirmation target`,
  );
  const nullTarget = await facade.verifyArrival({
    nodes: [{ url: "https://one.example", operator: "one" }],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    expectedAtomic: "100000000000",
    fromHeight: 5,
    minConfirmations: null,
    blockRead: "single",
  });
  check(
    nullTarget.state !== "arrived" && nullTarget.needConfirmations === 10,
    `a null confirmation target used ${nullTarget.needConfirmations}, not the configured count`,
  );
  const fromRead = await facade.verifyArrivalFromRead({
    nodes: [
      { url: "https://one.example", operator: "one" },
      { url: "https://two.example", operator: "two" },
    ],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    expectedAtomic: "100000000000",
    fromHeight: 5,
    blockRead: "single",
  });
  check(
    fromRead.state !== "arrived" && fromRead.needConfirmations === 10,
    `swaps.verifyArrivalFromRead used ${fromRead.needConfirmations}, not the configured confirmation target`,
  );
  const fromReadExplicit = await facade.verifyArrivalFromRead({
    nodes: [
      { url: "https://one.example", operator: "one" },
      { url: "https://two.example", operator: "two" },
    ],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    expectedAtomic: "100000000000",
    fromHeight: 5,
    minConfirmations: 1,
    blockRead: "single",
  });
  check(
    fromReadExplicit.state === "arrived" && fromReadExplicit.needConfirmations === 1,
    `an explicit target did not win in swaps.verifyArrivalFromRead: ${fromReadExplicit.needConfirmations}`,
  );
  // THE RECOVERY READS TAKE THE SAME TARGET. Without a request value they must use the client's count in the
  // figures, not the pure read's one-confirmation default.
  const recoveryRequest = (topHeight, block = 6) => ({
    nodes: [
      { url: "https://one.example", operator: "one" },
      { url: "https://two.example", operator: "two" },
    ],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: block,
    toHeight: block,
    blockRead: "single",
    keyImages: [{ keyImage: UNSPENT_IMAGE, outputKey: block === 6 ? FUNDING_6_KEY : FUNDING_9_KEY }],
    fetch: daemon({ topHeight }).fetch,
  });
  const atNine = await facade.verifyRecovery(recoveryRequest(18, 9));
  check(
    atNine.minConfirmations === 10 && atNine.receivedAtomic === "200000000000" && atNine.availableAtomic === "0",
    `swaps.verifyRecovery counted ${atNine.availableAtomic} available at 9 confirmations with target ${atNine.minConfirmations}`,
  );
  const atTen = await facade.verifyRecovery(recoveryRequest(19, 9));
  check(
    atTen.minConfirmations === 10 &&
      atTen.receivedAtomic === "200000000000" &&
      atTen.availableAtomic === "200000000000",
    `swaps.verifyRecovery did not release the payment at 10 confirmations: ${atTen.availableAtomic}`,
  );
  const readAtNine = await facade.readRecovery({
    ...recoveryRequest(15),
    nodes: undefined,
    node: { url: "https://one.example", operator: "one" },
  });
  check(
    readAtNine.minConfirmations === 10 &&
      readAtNine.receivedAtomic === "100000000000" &&
      readAtNine.availableAtomic === "0",
    `swaps.readRecovery counted ${readAtNine.availableAtomic} available at 9 confirmations with target ${readAtNine.minConfirmations}`,
  );
  const nineTransfer = readAtNine.transfers[0];
  check(
    nineTransfer &&
      nineTransfer.confirmed === false &&
      nineTransfer.agreed === false &&
      nineTransfer.operators.length === 1 &&
      nineTransfer.agreedBy.length === 1 &&
      nineTransfer.disagreements.length === 0,
    "a cold read transfer carries confirmed, agreed, operators, agreedBy and disagreements: " +
      JSON.stringify({
        confirmed: nineTransfer && nineTransfer.confirmed,
        agreed: nineTransfer && nineTransfer.agreed,
        operators: nineTransfer && nineTransfer.operators,
        agreedBy: nineTransfer && nineTransfer.agreedBy,
        disagreements: nineTransfer && nineTransfer.disagreements,
      }),
  );
  const readAtTen = await facade.readRecovery({
    ...recoveryRequest(16),
    nodes: undefined,
    node: { url: "https://one.example", operator: "one" },
  });
  check(
    readAtTen.minConfirmations === 10 &&
      readAtTen.receivedAtomic === "100000000000" &&
      readAtTen.availableAtomic === "100000000000",
    `swaps.readRecovery did not release the payment at 10 confirmations: ${readAtTen.availableAtomic}`,
  );
  check(readAtTen.transfers[0].confirmed === true, "a ten-confirmation transfer is confirmed at the requested target");
  // THE PRE-WITHDRAWAL CHECK IS THE SAME CONSUMER ENTRY: its available figure must use the configured count too.
  const withdrawalCheckpoint = memoryCheckpoint();
  const withdrawalArrival = await facade.readRecovery({
    ...recoveryRequest(18, 9),
    nodes: undefined,
    node: { url: "https://one.example", operator: "one" },
    checkpoint: withdrawalCheckpoint,
  });
  const withdrawalFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/json_rpc"))
      return { ok: true, json: async () => ({ result: { status: "OK", height: 11, synchronized: true } }) };
    if (url.endsWith("/get_transactions")) {
      const hashes = body.txs_hashes || [];
      return {
        ok: true,
        json: async () => ({
          status: "OK",
          txs: hashes.map((txid) => ({
            tx_hash: txid,
            block_height: 9,
            confirmations: 3,
            in_pool: false,
          })),
        }),
      };
    }
    if (url.endsWith("/is_key_image_spent")) {
      return { ok: true, json: async () => ({ status: "OK", spent_status: (body.key_images || []).map(() => 0) }) };
    }
    throw new Error("unexpected withdrawal request: " + url);
  };
  const withdrawalBase = {
    node: { url: "https://one.example", operator: "one" },
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: 9,
    toHeight: 9,
    keyImages: [{ keyImage: UNSPENT_IMAGE, outputKey: FUNDING_9_KEY }],
    arrival: {
      ...withdrawalArrival,
      state: "arrived",
      seen: true,
      signedAtomic: "100000000000",
      transfers: withdrawalArrival.transfers.map((transfer) => ({ ...transfer, agreed: true })),
    },
    fetch: withdrawalFetch,
  };
  const noTargetWithdrawal = await facade.readWithdrawalCheck(withdrawalBase);
  check(
    noTargetWithdrawal.fromArrival === true && noTargetWithdrawal.availableAtomic === "0",
    `swaps.readWithdrawalCheck counted ${noTargetWithdrawal.availableAtomic} available at 3 live confirmations with the configured target`,
  );
  const explicitWithdrawal = await facade.readWithdrawalCheck({ ...withdrawalBase, minConfirmations: 3 });
  check(
    explicitWithdrawal.availableAtomic === "200000000000",
    `an explicit target did not win in swaps.readWithdrawalCheck: ${explicitWithdrawal.availableAtomic}`,
  );
  const explicitThree = await facade.readRecovery({
    ...recoveryRequest(9),
    nodes: undefined,
    node: { url: "https://one.example", operator: "one" },
    minConfirmations: 3,
  });
  check(
    explicitThree.minConfirmations === 3 && explicitThree.availableAtomic === "100000000000",
    `an explicit target did not win over the configured count: ${explicitThree.minConfirmations}`,
  );
  const explicitVerify = await facade.verifyRecovery({ ...recoveryRequest(9), minConfirmations: 3 });
  check(
    explicitVerify.minConfirmations === 3 && explicitVerify.availableAtomic === "100000000000",
    `an explicit target did not win over the configured count in verifyRecovery: ${explicitVerify.minConfirmations}`,
  );
  let watched = null;
  try {
    watched = await facade.watch({
      id: "watch-default",
      escrow: "0x" + "12".repeat(20),
      readyWindow: { readyMinSeconds: 2400, readyMaxSeconds: 3000, side: "ask" },
      readyBySec: Math.floor(Date.now() / 1000) + 3600,
      verify: {
        nodes: [
          { url: "https://one.example", operator: "one" },
          { url: "https://two.example", operator: "two" },
        ],
        address: ADDRESS,
        viewSecret: VIEW,
        spendPub: SPEND_PUB,
        expectedAtomic: "50000000000",
        fromHeight: 5,
        blockRead: "single",
      },
      minConfirmations: 1,
      pollMs: 1,
      timeoutMs: 100,
    });
  } catch (error) {
    watched = error;
  }
  if (!(watched && watched.seen === true && watched.receivedXmr >= 0.1)) {
    console.log(
      "  WATCH  " +
        JSON.stringify(watched && (watched.code ? { code: watched.code, params: watched.params } : watched)),
    );
  }
  check(
    watched && watched.seen === true && watched.receivedXmr >= 0.1,
    "a buy watch with no amount rule did not accept an overpayment",
  );
  // A PAID BUY IS READ BEFORE THE CONFIRMATION DEADLINE. With 100 s left the old preflight threw `xmr-too-late`
  // without asking the nodes; the payment is already there. An unpaid address at the same point still refuses.
  {
    const near = Math.floor(Date.now() / 1000) + 100;
    const watchBase = {
      id: "watch-near-deadline",
      escrow: "0x" + "12".repeat(20),
      readyWindow: { readyMinSeconds: 2400, readyMaxSeconds: 3000, side: "ask" },
      readyBySec: near,
      verify: {
        nodes: [
          { url: "https://one.example", operator: "one" },
          { url: "https://two.example", operator: "two" },
        ],
        address: ADDRESS,
        viewSecret: VIEW,
        spendPub: SPEND_PUB,
        expectedAtomic: "50000000000",
        fromHeight: 5,
        blockRead: "single",
      },
      minConfirmations: 1,
      pollMs: 1,
      timeoutMs: 100,
    };
    const paidNear = await facade.watch(watchBase);
    check(paidNear && paidNear.seen === true, "a paid buy near the confirmation deadline was refused instead of read");
    let unpaid = null;
    try {
      await facade.watch({
        ...watchBase,
        id: "watch-near-deadline-unpaid",
        verify: { ...watchBase.verify, fromHeight: 11 },
      });
    } catch (error) {
      unpaid = error;
    }
    check(
      unpaid && unpaid.code === "xmr-too-late",
      "an unpaid buy near the confirmation deadline did not keep xmr-too-late: " +
        JSON.stringify(unpaid && (unpaid.code || unpaid.message)),
    );
    // A PAID TRANSFER AT 9/10 IS READ, NOT REFUSED AS TOO LATE. The old check fired `xmr-too-late` while the
    // transfer was already on chain and merely confirming; the wait must end in `xmr-timeout`, not the deadline code.
    const confirmingFacade = createSwaps({
      fetchImpl: daemon({ topHeight: 15 }).fetch,
      logs: () => Promise.resolve([]),
      config: { limits: { xmrConfirmations: 10 } },
    });
    let confirmingWatch = null;
    try {
      await confirmingFacade.watch({
        ...watchBase,
        id: "watch-paid-confirming",
        readyBySec: Math.floor(Date.now() / 1000) + 600,
        verify: { ...watchBase.verify, minConfirmations: 10 },
        minConfirmations: 10,
      });
    } catch (error) {
      confirmingWatch = error;
    }
    check(
      confirmingWatch && confirmingWatch.code === "xmr-timeout",
      "a paid confirming buy was refused before its confirmations: " +
        JSON.stringify(confirmingWatch && (confirmingWatch.code || confirmingWatch.message)),
    );
  }
}
// AN OPEN WINDOW READ TO THE HEAD KEEPS A POOLED PAYMENT VISIBLE. `recoveryEndHeight` returns toHeight:null in this
// state; a client that followed the old tip would have treated the next block as a closed window and missed the pool.
{
  const poolDaemon = daemon({ topHeight: 120, poolHashes: [LATE], poolTxs: { [LATE]: LATE_TX } });
  const endBase = 1_000_000;
  const openFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_block_header_by_height") {
      const height = Number(body.params.height);
      return {
        ok: true,
        json: async () => ({
          result: {
            status: "OK",
            block_header: {
              height,
              timestamp: endBase + height * 120,
              hash: H(height),
            },
          },
        }),
      };
    }
    return poolDaemon.fetch(url, init);
  };
  const node = { url: "https://one.example", operator: "one" };
  const end = await recoveryEndHeight({ node, t1: endBase + 1_000 * 120, marginSeconds: 0, fetch: openFetch });
  check(
    end.toHeight === null && end.beyondTip === true,
    "the open window has no closed end before the next block is mined",
  );
  poolDaemon.setTopHeight(121);
  const openFacade = createSwaps({
    fetchImpl: poolDaemon.fetch,
    logs: () => Promise.resolve([]),
    config: { limits: { xmrConfirmations: 10 } },
  });
  const openRequest = {
    nodes: [
      { url: "https://one.example", operator: "one" },
      { url: "https://two.example", operator: "two" },
    ],
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    expectedAtomic: "50000000000000",
    amountRule: "at-least",
    fromHeight: 100,
    toHeight: end.toHeight,
    minConfirmations: 1,
    blockRead: "single",
    fetch: openFetch,
  };
  const openRead = await openFacade.verifyArrival(openRequest);
  const rawRead = await verifyArrival(openRequest);
  check(
    openRead.absent !== true && rawRead.absent !== true,
    "after one empty block both arrival entries kept the pooled payment visible",
  );
}
{
  const aboveTip = await readRecovery(
    request(daemon({ topHeight: 5, poolFails: true }).fetch, null, { fromHeight: 10, toHeight: 10 }),
  );
  check(
    aboveTip.complete === false &&
      aboveTip.availableAtomic === null &&
      aboveTip.failed.some((failure) => failure.why === "pool-read"),
    "a failed pool read above the tip still carries availableAtomic:null: " +
      JSON.stringify({
        complete: aboveTip.complete,
        availableAtomic: aboveTip.availableAtomic,
        failed: aboveTip.failed,
      }),
  );
}
// A SECOND REORG IS A NAMED INCOMPLETE READ, NOT A NODE FAILURE. The first reorg replays; a reorg during that
// replay must still tell the caller the chain moved, so a client can show its chain-disagreement branch.
function reorgDuringReplay() {
  const base = daemon();
  let bumps = 0;
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "get_block" && Number(body.params.height) === 8 && bumps < 2) {
      bumps += 1;
      base.setHashShift(bumps === 1 ? 100 : 200);
    }
    return base.fetch(url, init);
  };
  return { fetch, calls: base.calls, bumps: () => bumps };
}
{
  const primary = reorgDuringReplay();
  const primaryRead = await readRecovery(request(primary.fetch));
  check(
    primary.bumps() === 2 &&
      primaryRead.complete === false &&
      primaryRead.failed.some((failure) => failure.why === "reorg"),
    "a second reorg in readRecovery is named reorg, not network",
  );
}
{
  const witness = reorgDuringReplay();
  const witnessRead = await readRecoveryWitness({
    node: { url: "https://one.example", operator: "one" },
    address: ADDRESS,
    viewSecret: VIEW,
    spendPub: SPEND_PUB,
    fromHeight: 5,
    tipHeight: 10,
    blockRead: "single",
    fetch: witness.fetch,
  });
  check(
    witness.bumps() === 2 &&
      witnessRead.complete === false &&
      witnessRead.availableAtomic === null &&
      witnessRead.failed.some((failure) => failure.why === "reorg"),
    "a second reorg in readRecoveryWitness is named reorg, not network, with availableAtomic null",
  );
}

if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  console.log("recovery read: FAILED (" + problems.length + ")");
  process.exit(1);
}
console.log("recovery read: " + checks + " checks passed");
