// THE RECOVERY KEY CHECK: fixed v2 vectors, the backup file, and the salt-based on-chain search.
import { readFileSync } from "node:fs";
import * as recovery from "../src/public/recovery.mjs";
import { buildOwnSideFromHalves } from "../src/order.mjs";
import {
  RECOVERY_KEY_ITER,
  ESCROW_EVENT_TOPICS,
  readEscrowEvents,
  readEscrowEventsByTopic,
} from "../src/recovery-key.mjs";
import { ORDER_TERMS_TOPIC } from "../engine/evm/escrow.js";
import { startHeightFromNodes } from "../src/swaps.mjs";

const WORDS = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const CHAIN = 421614;
const TOPIC = "0xa22cdabaed3cce4f51dde71626a108ffe9c7bc4216fd14d5e719f892e2fd8ab0";
const MODERN_TOPIC = "0x09add13cca47b227c377447295bfaa00ef3169bfed0f5513d06f8be04af78aad";
const pad = (value) => "0x" + String(value).toLowerCase().replace(/^0x/, "").padStart(64, "0");
const address = (byte) => "0x" + byte.repeat(20);
const memory = () => {
  const map = new Map();
  return { get: (k) => (map.has(k) ? map.get(k) : null), set: (k, v) => map.set(k, v), remove: (k) => map.delete(k) };
};
const logFor = ({ commitment, locker, claimer, salt, index = 0 }) => ({
  topics: [TOPIC, pad(address("aa")), pad(locker), pad(claimer)],
  data:
    "0x" +
    [
      commitment,
      "0x" + "00".repeat(32),
      "0x" + "11".repeat(32),
      "0x" + "22".repeat(32),
      "0x" + "33".repeat(32),
      "0x1",
      "0x2",
      "0x3",
      salt,
      pad(address("55")),
      pad(address("66")),
      pad(address("77")),
    ]
      .map((word) => word.replace(/^0x/, "").padStart(64, "0"))
      .join(""),
  transactionHash: "0x" + String(index + 1).padStart(64, "0"),
  logIndex: index,
  blockNumber: 100 + index,
});
const modernLogFor = ({ commitment, locker, claimer, salt, index = 0, xmrAmount = "5000000000000" }) => {
  const legacy = logFor({ commitment, locker, claimer, salt, index });
  const words = [];
  const data = legacy.data.slice(2);
  for (let i = 0; i < data.length; i += 64) words.push(data.slice(i, i + 64));
  words.splice(6, 0, BigInt(xmrAmount).toString(16).padStart(64, "0"));
  return { ...legacy, topics: [MODERN_TOPIC, ...legacy.topics.slice(1)], data: "0x" + words.join("") };
};

export const recoveryKeyCheck = async () => {
  const problems = [];
  const notes = [];
  const check = (condition, message) => {
    if (!condition) problems.push(message);
  };
  const imported = recovery.importRecoveryKey(WORDS, { createdAt: "2026-10-21" });
  check(imported.mnemonic === WORDS && imported.fingerprint === "3ae0", "importRecoveryKey changed");
  const salt = "0x" + "ab".repeat(32);
  const factory = address("dd");
  const halves = recovery.takerHalvesV2({ mnemonic: WORDS, chainId: CHAIN, factory, salt });
  check(
    recovery.recoveryBindingV2({ chainId: CHAIN, factory, salt }) === `ninsei-taker-v2|421614|${factory}|taker|${salt}`,
    "the v2 binding changed",
  );
  check(
    halves.spendHalf === "0x007c77c781458811e2c9aabd59361f2360112c70cb8b20168cf468a5037b9ac6",
    "the v2 spend half changed",
  );
  check(
    halves.spendCommitment === "0xedea6e219238e63caa05acc46a3a144c4d4d34e889b7f4e9c58f23fce6ee1601",
    "the v2 commitment changed",
  );
  check(halves.derivation === "salt-v2" && !("index" in halves), "the v2 result still carries an index");
  check(
    recovery.takerHalvesV2({ mnemonic: WORDS, chainId: CHAIN, factory: address("ee"), salt }).spendCommitment !==
      halves.spendCommitment,
    "another factory produced the same half",
  );
  const freshSaltA = recovery.newRecoverySalt();
  const freshSaltB = recovery.newRecoverySalt();
  check(freshSaltA !== freshSaltB, "fresh salts repeat");

  const orderTerms = {
    chainId: 421614,
    factory: "0x" + "11".repeat(20),
    locker: "0x" + "22".repeat(20),
    claimer: "0x" + "33".repeat(20),
    amount: "1000",
    readyBy: 2000000000,
    t1: 2000003600,
    salt,
  };
  const known = buildOwnSideFromHalves(orderTerms, { spendHalf: halves.spendHalf, viewHalf: halves.viewHalf });
  const bare = (value) => String(value).replace(/^0x/i, "").toLowerCase();
  check(
    bare(known.spendPoint) === bare(halves.spendPoint) && bare(known.viewPoint) === bare(halves.viewPoint),
    "the side lost the supplied halves",
  );

  const generated = recovery.createRecoveryKey({ createdAt: "2026-10-21" });
  check(generated.mnemonic.split(" ").length === 12, "createRecoveryKey did not make twelve words");
  {
    const order = address("bb");
    const derive = (overrides = {}) =>
      recovery.recoverySubkey({
        mnemonic: WORDS,
        purpose: "order",
        chainId: CHAIN,
        factory,
        order,
        ...overrides,
      });
    const orderKey = derive();
    check(
      orderKey.purpose === "order" &&
        orderKey.scope.order === order &&
        orderKey.scope.factory === factory &&
        orderKey.scope.role === "taker",
      "the recovery subkey lost its public scope",
    );
    check(
      orderKey.key === "0x93eb9998f27e805175e2bec1ba7bcab3d49b814302f21793092ecd0da4578568",
      "the recovery order subkey changed",
    );
    check(derive().key === orderKey.key, "the same root and scope did not reproduce the subkey");
    check(derive({ purpose: "session" }).key !== orderKey.key, "the session purpose reused the order key");
    check(
      derive({ purpose: "authorization" }).key !== orderKey.key &&
        derive({ purpose: "authorization" }).key !== derive({ purpose: "session" }).key,
      "authorization and session keys are not separated",
    );
    check(derive({ order: address("bc") }).key !== orderKey.key, "another order reused the subkey");
    check(derive({ factory: address("ee") }).key !== orderKey.key, "another factory reused the subkey");
    check(derive({ chainId: 1 }).key !== orderKey.key, "another chain reused the subkey");
    check(derive({ role: "maker" }).key !== orderKey.key, "another role reused the subkey");
    check(
      /^0x[0-9a-f]{64}$/.test(orderKey.key) && !orderKey.key.includes(WORDS.split(" ")[0]),
      "the subkey is not a 32-byte value or leaked the words",
    );
    for (const [field, request] of [
      ["purpose", { purpose: "unknown" }],
      ["factory", { factory: "not-an-address" }],
      ["order", { order: "not-an-address" }],
      ["role", { role: "Not A Role" }],
      ["chainId", { chainId: 0 }],
    ]) {
      let refused = null;
      try {
        derive(request);
      } catch (error) {
        refused = error;
      }
      check(
        refused && refused.code === "bad-input" && refused.params && refused.params.field === field,
        `the recovery subkey did not refuse a bad ${field}`,
      );
    }
  }

  let refused = false;
  try {
    recovery.importRecoveryKey("abandon abandon abandon");
  } catch (error) {
    refused = error && error.code === "bad-input";
  }
  check(refused, "a short mnemonic was not refused");
  const plain = await recovery.createRecoveryKeyFile({ mnemonic: WORDS, createdAt: "2026-10-21", passphrase: "" });
  check(plain.startsWith("NINSEI RECOVERY KEY\n"), "the plain backup lost its magic line");
  const plainLines = plain.split("\n");
  check(plainLines[2] === "Restore at https://ninsei.finance", "the plain backup does not name the main site");
  check(
    (plain.match(/https?:\/\/[^\s]+/g) || []).join(",") === "https://ninsei.finance",
    "the plain backup names another address",
  );
  const plainOpened = await recovery.openRecoveryKeyFile(plain, "");
  check(plainOpened.mnemonic === WORDS, "the plain backup did not round-trip");
  check(plainOpened.createdAt === "2026-10-21T00:00:00.000Z", "the plain backup lost its header date");
  const oldPlain = plain.replace("Restore at https://ninsei.finance", "Restore at https://recovery.ninsei.finance");
  const oldPlainOpened = await recovery.openRecoveryKeyFile(oldPlain, "");
  check(
    oldPlainOpened.mnemonic === WORDS &&
      oldPlainOpened.fingerprint === plainOpened.fingerprint &&
      oldPlainOpened.createdAt === plainOpened.createdAt,
    "an older plain backup with the retired address did not open to the same key",
  );
  {
    const browserBundle = readFileSync(new URL("../assets/vendors/sdk/sdk-browser.js", import.meta.url), "utf8");
    const workerBundle = readFileSync(new URL("../assets/vendors/sdk/sdk-recovery-worker.js", import.meta.url), "utf8");
    check(
      !browserBundle.includes("recovery.ninsei.finance"),
      "the browser bundle still names the retired recovery site",
    );
    check(browserBundle.includes("Restore at https://ninsei.finance"), "the browser bundle lost the main restore site");
    check(
      !workerBundle.includes("recovery.ninsei.finance"),
      "the recovery worker still names the retired recovery site",
    );
  }
  const encrypted = await recovery.createRecoveryKeyFile({
    mnemonic: WORDS,
    createdAt: "2026-10-21T09:30:00.000Z",
    passphrase: "correct horse battery",
  });
  check(JSON.parse(encrypted).kind === "ninsei-recovery-key", "the encrypted backup has no readable kind header");
  check(
    RECOVERY_KEY_ITER === 600000 && JSON.parse(encrypted).iter === 600000,
    "recovery KDF work factor must be 600000",
  );
  for (const iter of [1000, 599999]) {
    try {
      await recovery.openRecoveryKeyFile(JSON.stringify({ ...JSON.parse(encrypted), iter }), "correct horse battery");
      check(false, `weak recovery KDF ${iter} was accepted`);
    } catch (error) {
      check(
        error?.code === "recovery-failed" && error.params?.stage === "parse",
        `weak recovery KDF ${iter} was not refused before decrypt`,
      );
    }
  }
  const encryptedOpened = await recovery.openRecoveryKeyFile(encrypted, "correct horse battery");
  check(encryptedOpened.mnemonic === WORDS, "the encrypted backup did not round-trip");
  check(encryptedOpened.createdAt === "2026-10-21T09:30:00.000Z", "the encrypted backup lost its sealed creation time");
  {
    const poisoned = JSON.parse(encrypted);
    poisoned.iter = { toString: null };
    try {
      await recovery.openRecoveryKeyFile(JSON.stringify(poisoned), "correct horse battery");
      check(false, "a non-primitive iter was accepted");
    } catch (error) {
      check(
        error && error.code === "recovery-failed" && error.params && error.params.stage === "parse",
        "a non-primitive iter is a named parse refusal",
      );
    }
  }
  const storage = memory();
  recovery.saveRecoveryKey(storage, generated);
  check(
    recovery.loadRecoveryKey(storage)?.mnemonic === generated.mnemonic,
    "the key did not round-trip through the store",
  );

  const v2Log = logFor({ commitment: halves.spendCommitment, locker: address("bb"), claimer: address("cc"), salt });
  const calls = [];
  const found = await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    address: address("bb"),
    evmLogs: async (request) => {
      calls.push(request);
      return request.topics.includes(pad(address("bb"))) ? [v2Log] : [];
    },
  });
  check(found.swaps.length === 1 && found.swaps[0].side === "locker", `the search found ${found.swaps.length} orders`);
  check(
    found.swaps[0].derivation === "salt-v2" && found.swaps[0].factory === factory && found.swaps[0].salt === salt,
    "the v2 order lost its derivation fields",
  );
  check(!("index" in found.swaps[0]), "the v2 order still carries an index");
  check(
    found.complete === true && !("nextIndex" in found) && !("scanned" in found) && !("searchedUpTo" in found),
    "the result still names an index bound",
  );
  check(
    calls.length === 4 && calls.every((call) => !JSON.stringify(call).includes(halves.spendHalf)),
    "the address query leaked a half or made the wrong number of calls",
  );
  check(
    found.swaps[0].xmrAmount === null && found.swaps[0].xmrAmountReason === "no-code-reader",
    "a search without a code reader invented an amount",
  );

  const foreign = {
    ...logFor({
      commitment: "0x" + "99".repeat(32),
      locker: address("bb"),
      claimer: address("cc"),
      salt: "0x" + "44".repeat(32),
      index: 1,
    }),
    topics: [TOPIC, pad(address("ab")), pad(address("bb")), pad(address("cc"))],
  };
  const allCalls = [];
  const all = await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    evmLogs: async (request) => {
      allCalls.push(request);
      return [v2Log, foreign];
    },
  });
  check(
    all.swaps.length === 1 && allCalls.length === 2 && all.complete === true,
    "a full log read did not return exactly the v2 order",
  );

  {
    const broken = { ...v2Log, data: "0xzz", topics: [TOPIC, v2Log.topics[1], v2Log.topics[2], v2Log.topics[3]] };
    const poisonedTx = { ...v2Log, transactionHash: { toString: null } };
    const mixed = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [broken, poisonedTx, v2Log],
    });
    check(mixed.swaps.length === 1 && mixed.swaps[0].side === "locker", "one malformed log hid the key's own order");
  }

  // A CHAIN CAN HAVE MORE THAN ONE FACTORY. Searching only the newest hides every older order; the result keeps
  // each order's own factory and the commitments are derived with that factory, not with the last one in the list.
  {
    const otherFactory = address("ef");
    const otherHalves = recovery.takerHalvesV2({ mnemonic: WORDS, chainId: CHAIN, factory: otherFactory, salt });
    const otherLog = logFor({
      commitment: otherHalves.spendCommitment,
      locker: address("bb"),
      claimer: address("cc"),
      salt,
    });
    const seen = [];
    const multi = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factories: [
        { address: factory, deploymentBlock: 10 },
        { address: otherFactory, deploymentBlock: 20 },
      ],
      evmLogs: async (request) => {
        seen.push({ address: request.address, fromBlock: request.fromBlock });
        return request.address === otherFactory ? [otherLog] : [v2Log];
      },
    });
    check(
      multi.swaps.length === 2 &&
        multi.swaps.some((row) => row.factory === factory) &&
        multi.swaps.some((row) => row.factory === otherFactory),
      `multi-factory search returned ${multi.swaps.length}`,
    );
    check(
      seen.length === 4 &&
        seen.filter((row) => row.address === factory).every((row) => row.fromBlock === 10) &&
        seen.filter((row) => row.address === otherFactory).every((row) => row.fromBlock === 20),
      "each factory was not searched from its own deployment block",
    );
  }

  const xmrWord = BigInt(5_000_000_000_000).toString(16).padStart(64, "0");
  const cloneCode = "0x" + "00".repeat(621) + xmrWord + "00".repeat(877 - 621 - 32);
  const withXmr = await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    address: address("bb"),
    evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
    evmCode: async () => cloneCode,
  });
  check(
    withXmr.swaps[0].xmrAmount === "5000000000000" && withXmr.swaps[0].xmrAmountReason === null,
    "the clone amount was not read",
  );
  const modern = await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    address: address("bb"),
    evmLogs: async () => [
      modernLogFor({
        commitment: halves.spendCommitment,
        locker: address("bb"),
        claimer: address("cc"),
        salt,
        xmrAmount: "7000000000000",
      }),
    ],
  });
  check(
    modern.swaps[0].xmrAmount === "7000000000000" && modern.swaps[0].xmrAmountReason === "event",
    "the event amount was not read",
  );

  const deploymentCalls = [];
  await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    evmLogs: async (request) => {
      deploymentCalls.push(request.fromBlock);
      return [v2Log];
    },
    deploymentBlock: 321430239,
  });
  check(deploymentCalls[0] === 321430239, `the deployment block became ${deploymentCalls[0]}`);
  const explicitCalls = [];
  await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    evmLogs: async (request) => {
      explicitCalls.push(request.fromBlock);
      return [v2Log];
    },
    fromBlock: 7,
    deploymentBlock: 321430239,
  });
  check(explicitCalls[0] === 7, `an explicit fromBlock became ${explicitCalls[0]}`);

  const withHeight = await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    address: address("bb"),
    evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
    evmBlockTime: async () => 1_000_000,
    moneroTip: async () => 2_000,
    moneroBlockTimestamp: async (height) => 500 + height * 1_000,
  });
  check(
    withHeight.swaps[0].startHeight === 939 && withHeight.swaps[0].startHeightReason === null,
    `the start height is ${withHeight.swaps[0].startHeight}`,
  );
  check(withHeight.swaps[0].blockTime === 1_000_000, "the block time was lost");

  // THE HEADER SEARCH STAYS ON THE NAMED NODE. If the first node is down, a third-party witness must not receive
  // the converging header probes that reveal the exact start.
  {
    const probes = [];
    const down = "https://ours.example";
    const third = "https://third.example";
    const downHost = new URL(down).host;
    const thirdHost = new URL(third).host;
    const fetchImpl = async (url, init) => {
      probes.push({ host: new URL(url).host, method: JSON.parse(String(init.body)).method });
      if (new URL(url).host === downHost) throw new Error("down");
      return { ok: true, json: async () => ({ result: { status: "OK", height: 2001, nettype: "stagenet" } }) };
    };
    const withoutPrimary = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      address: address("bb"),
      evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
      xmrNodes: [
        { url: down, operator: "ours" },
        { url: third, operator: "third" },
      ],
      moneroNetwork: "stagenet",
      fetchImpl,
    });
    check(
      !probes.some((probe) => probe.host === thirdHost),
      "findSwaps sent its header search to a third-party node after the named node failed",
    );
    check(
      withoutPrimary.swaps[0].startHeight === null &&
        withoutPrimary.swaps[0].startHeightReason === "monero-nodes-unreachable",
      `a failed primary still produced a start height: ${withoutPrimary.swaps[0].startHeightReason}`,
    );
  }
  // AN UNTRUSTED HEADER SEARCH IS AN UNKNOWN START HEIGHT. The search must not turn an unproved header answer
  // into a height for the scan.
  {
    const recordedHeader = (height) => ({
      height,
      timestamp: 500 + height * 1000,
      hash: height.toString(16).padStart(64, "0"),
    });
    const fetchImpl = async (url, init) => {
      const method = JSON.parse(String(init.body)).method;
      if (method === "get_info") {
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height: 2001, nettype: "stagenet", synchronized: true } }),
        };
      }
      if (method === "get_block_header_by_height") {
        const height = Number(JSON.parse(String(init.body)).params.height);
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", untrusted: true, block_header: recordedHeader(height) } }),
        };
      }
      if (method === "get_block_headers_range") {
        const params = JSON.parse(String(init.body)).params;
        const headers = [];
        for (let height = Number(params.start_height); height <= Number(params.end_height); height += 1) {
          headers.push(recordedHeader(height));
        }
        return { ok: true, json: async () => ({ result: { status: "OK", untrusted: true, headers } }) };
      }
      throw new Error("unexpected method " + method);
    };
    const untrustedHeader = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      address: address("bb"),
      evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
      evmBlockTime: async () => 1_000_000,
      xmrNodes: [{ url: "https://ours.example", operator: "ours" }],
      moneroNetwork: "stagenet",
      fetchImpl,
    });
    check(
      untrustedHeader.swaps[0].startHeight === null && untrustedHeader.swaps[0].startHeightReason === "monero-header",
      `an untrusted header still produced a start height: ${untrustedHeader.swaps[0].startHeightReason}`,
    );
  }
  // A MISSING OR BUSY STATUS ON A HEADER ANSWER IS ALSO AN UNKNOWN START HEIGHT. The local recovery reader must
  // refuse it like the shared arrival reader does, not only when the node marks the answer untrusted.
  for (const [label, mode] of [
    ["a missing status", "missing"],
    ["a BUSY status", "BUSY"],
  ]) {
    const recordedHeader = (height) => ({
      height,
      timestamp: 500 + height * 1000,
      hash: height.toString(16).padStart(64, "0"),
    });
    const fetchImpl = async (url, init) => {
      const method = JSON.parse(String(init.body)).method;
      if (method === "get_info") {
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height: 2001, nettype: "stagenet", synchronized: true } }),
        };
      }
      if (method === "get_block_header_by_height") {
        const height = Number(JSON.parse(String(init.body)).params.height);
        const result = { status: "OK", block_header: recordedHeader(height) };
        if (mode === "missing") delete result.status;
        else result.status = mode;
        return { ok: true, json: async () => ({ result }) };
      }
      if (method === "get_block_headers_range") {
        const params = JSON.parse(String(init.body)).params;
        const headers = [];
        for (let height = Number(params.start_height); height <= Number(params.end_height); height += 1) {
          headers.push(recordedHeader(height));
        }
        const result = { status: "OK", headers };
        if (mode === "missing") delete result.status;
        else result.status = mode;
        return { ok: true, json: async () => ({ result }) };
      }
      throw new Error("unexpected method " + method);
    };
    const badStatus = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      address: address("bb"),
      evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
      evmBlockTime: async () => 1_000_000,
      xmrNodes: [{ url: "https://ours.example", operator: "ours" }],
      moneroNetwork: "stagenet",
      fetchImpl,
    });
    check(
      badStatus.swaps[0].startHeight === null && badStatus.swaps[0].startHeightReason === "monero-header",
      `${label} header still produced a start height: ${badStatus.swaps[0].startHeightReason}`,
    );
  }
  // A RANGE HEADER FOR ANOTHER HEIGHT OR ORPHANED IS ALSO AN UNKNOWN START HEIGHT. The exact header reader stays
  // clean here; if the range refusal were swallowed and the search fell back, it would produce a height from the
  // later exact answer. The read that received the bad range answer must keep the height unknown.
  for (const [label, mode] of [
    ["another height", "height"],
    ["orphan_status", "orphan"],
  ]) {
    const recordedHeader = (height) => ({
      height,
      timestamp: 500 + height * 1000,
      hash: height.toString(16).padStart(64, "0"),
    });
    const fetchImpl = async (url, init) => {
      const method = JSON.parse(String(init.body)).method;
      if (method === "get_info") {
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", height: 2001, nettype: "stagenet", synchronized: true } }),
        };
      }
      if (method === "get_block_header_by_height") {
        const height = Number(JSON.parse(String(init.body)).params.height);
        return {
          ok: true,
          json: async () => ({ result: { status: "OK", block_header: recordedHeader(height) } }),
        };
      }
      if (method === "get_block_headers_range") {
        const params = JSON.parse(String(init.body)).params;
        const headers = [];
        for (let height = Number(params.start_height); height <= Number(params.end_height); height += 1) {
          headers.push(recordedHeader(height));
        }
        if (mode === "height") headers[0].height += 1;
        else headers[0].orphan_status = true;
        return { ok: true, json: async () => ({ result: { status: "OK", headers } }) };
      }
      throw new Error("unexpected method " + method);
    };
    const badRange = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      address: address("bb"),
      evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
      evmBlockTime: async () => 1_000_000,
      xmrNodes: [{ url: "https://ours.example", operator: "ours" }],
      moneroNetwork: "stagenet",
      fetchImpl,
    });
    check(
      badRange.swaps[0].startHeight === null && badRange.swaps[0].startHeightReason === "monero-header",
      `a range header ${label} still produced a start height: ${badRange.swaps[0].startHeightReason}`,
    );
  }
  // THE START HEIGHT SURVIVES A RELOAD WHEN THE CALLER GIVES THE SDK A STORE.
  // does not run the search; a changed hash, another network or an empty store falls back to the search.
  {
    const backing = new Map();
    const store = {
      get: (key) => (backing.has(key) ? backing.get(key) : null),
      set: (key, value) => backing.set(key, String(value)),
      remove: (key) => backing.delete(key),
    };
    const header = (height) => ({
      height,
      timestamp: 500 + height * 1_000,
      hash: height.toString(16).padStart(64, "0"),
    });
    let rangeCalls = 0;
    let headerCalls = 0;
    const range = async (from, to) => {
      rangeCalls += 1;
      return Array.from({ length: to - from + 1 }, (_, i) => header(from + i));
    };
    const withCache = (extra = {}) =>
      recovery.findSwaps({
        mnemonic: WORDS,
        chainId: CHAIN,
        factory,
        address: address("bb"),
        evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
        evmBlockTime: async () => 1_000_000,
        moneroTip: async () => 2_000,
        moneroHeader: (height) => {
          headerCalls += 1;
          return header(height);
        },
        moneroHeaderRange: range,
        moneroNetwork: "stagenet",
        storage: store,
        ...extra,
      });
    const cold = await withCache();
    check(
      cold.swaps[0].startHeight === 939 && rangeCalls === 1,
      `the cold cached search did not use one range: ${rangeCalls}`,
    );
    const writes = [...backing.values()];
    check(
      writes.length === 1 && JSON.parse(writes[0]).height === 939 && /^[0-9a-f]{64}$/.test(JSON.parse(writes[0]).hash),
      "the cold search did not keep the start height and block hash",
    );
    headerCalls = 0;
    rangeCalls = 0;
    const warm = await withCache();
    check(
      warm.swaps[0].startHeight === 939 && headerCalls === 1 && rangeCalls === 0,
      `the cached start height was not reused with one header read: header=${headerCalls}, range=${rangeCalls}`,
    );
    // A record whose hash no longer matches the chain is discarded and replaced by the search.
    for (const key of backing.keys())
      backing.set(key, JSON.stringify({ version: 1, height: 939, hash: "f".repeat(64) }));
    headerCalls = 0;
    rangeCalls = 0;
    const changed = await withCache();
    check(
      changed.swaps[0].startHeight === 939 && rangeCalls === 1 && headerCalls >= 1,
      `a changed block hash did not force the search: header=${headerCalls}, range=${rangeCalls}`,
    );
    // A record whose block is later than the order is not a valid start.
    for (const key of backing.keys())
      backing.set(key, JSON.stringify({ version: 1, height: 1001, hash: header(1001).hash }));
    rangeCalls = 0;
    const later = await withCache();
    check(later.swaps[0].startHeight === 939 && rangeCalls === 1, "a start height after the order's block was reused");
    // A record from another Monero network is not this network's record.
    headerCalls = 0;
    rangeCalls = 0;
    const otherNetwork = await withCache({ moneroNetwork: "mainnet" });
    check(otherNetwork.swaps[0].startHeight === 939 && rangeCalls === 1, "a record from another network was reused");
    // An empty store still searches; a call without storage still works.
    const emptyStore = { get: () => null, set: () => {}, remove: () => {} };
    const empty = await withCache({ storage: emptyStore });
    check(empty.swaps[0].startHeight === 939 && rangeCalls >= 1, "an empty store did not fall back to the search");
    const noStore = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      address: address("bb"),
      evmLogs: async (request) => (request.topics.includes(pad(address("bb"))) ? [v2Log] : []),
      evmBlockTime: async () => 1_000_000,
      moneroTip: async () => 2_000,
      moneroHeader: header,
      moneroHeaderRange: range,
    });
    check(noStore.swaps[0].startHeight === 939, "a search without storage lost its start height");
  }

  const second = recovery.takerHalvesV2({ mnemonic: WORDS, chainId: CHAIN, factory, salt: "0x" + "cd".repeat(32) });
  const secondLog = {
    ...logFor({
      commitment: second.spendCommitment,
      locker: address("bb"),
      claimer: address("cc"),
      salt: "0x" + "cd".repeat(32),
      index: 1,
    }),
    topics: [TOPIC, pad(address("ad")), pad(address("bb")), pad(address("cc"))],
  };

  // TWO CREATION LOGS WITHOUT RPC IDENTIFIERS ARE NOT ONE ORDER. `transactionHash` and `logIndex` are standard but
  // optional in a log object; the escrow is the identity the chain itself gives the order.
  {
    const otherEscrow = address("ab");
    const firstNoIds = { ...v2Log, transactionHash: undefined, logIndex: undefined };
    const secondNoIds = {
      ...secondLog,
      topics: [TOPIC, pad(otherEscrow), ...secondLog.topics.slice(2)],
      transactionHash: undefined,
      logIndex: undefined,
    };
    const withoutIds = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [firstNoIds, secondNoIds],
    });
    check(
      withoutIds.swaps.length === 2 && withoutIds.complete === true,
      `two creation logs without identifiers returned ${withoutIds.swaps.length} order(s)`,
    );
    const replayed = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [firstNoIds, firstNoIds],
    });
    check(replayed.swaps.length === 1, "the same creation log without identifiers was not deduplicated");
  }
  // ONE SALT WITH TWO ESCROWS IS NOT TWO RECOVERABLE ORDERS. The group is marked before any action material is
  // offered; without a factory answer that names the owner, the row is unproven even when it is the only one.
  {
    const twinEscrow = address("ab");
    const twin = { ...v2Log, topics: [TOPIC, pad(twinEscrow), ...v2Log.topics.slice(2)] };
    const sameSalt = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [v2Log, twin],
    });
    check(
      sameSalt.swaps.length === 2 &&
        sameSalt.swaps.every(
          (row) => row.saltMatches === 2 && row.identified === false && row.identifiedReason === "ambiguous-salt",
        ),
      "two escrows under one salt were not marked ambiguous",
    );
    const unread = await recovery.findSwaps({ mnemonic: WORDS, chainId: CHAIN, factory, evmLogs: async () => [v2Log] });
    check(
      unread.swaps[0].identified === false && unread.swaps[0].identifiedReason === "not-read",
      "a single key match was treated as identified without a factory read",
    );
    const owned = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [v2Log],
      evmCall: async () => "0x" + "00".repeat(12) + v2Log.topics[1].slice(-40),
    });
    check(
      owned.swaps[0].identified === true && owned.swaps[0].identifiedReason === null,
      "the factory's salt owner did not identify the order",
    );

    // THE SALT NAMESPACE IS PER LOCKER. A second locker using the same salt must not make the first order
    // ambiguous; both orders are read through escrowBySaltFor(locker, salt), never through the legacy lookup.
    const strangerLog = {
      ...logFor({ commitment: halves.spendCommitment, locker: address("dd"), claimer: address("cc"), salt, index: 2 }),
      topics: [TOPIC, pad(address("ee")), pad(address("dd")), pad(address("cc"))],
    };
    const namespacedCalls = [];
    const crossLocker = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [v2Log, strangerLog],
      evmCall: async ({ data }) => {
        namespacedCalls.push(data);
        check(data.startsWith("0xf9f40303"), "the identity read did not ask escrowBySaltFor");
        const argLocker = "0x" + data.slice(34, 74).toLowerCase();
        const argSalt = "0x" + data.slice(74).toLowerCase();
        check(argSalt === salt, "the namespaced identity read used another salt");
        const owner = argLocker === address("bb") ? "aa".repeat(20) : "ee".repeat(20);
        return "0x" + "00".repeat(12) + owner;
      },
    });
    check(
      crossLocker.swaps.length === 2 &&
        crossLocker.swaps.every(
          (row) => row.saltMatches === 1 && row.identified === true && row.identifiedReason === null,
        ),
      "a stranger using the same salt hid or made the order ambiguous",
    );
    check(
      namespacedCalls.length === 2 && namespacedCalls.every((data) => !data.startsWith("0xacfa990d")),
      "the cross-locker read fell back to the ambiguous legacy lookup",
    );

    // THE IDENTITY READ DOES NOT DEPEND ON THE KEY. Both a key with one match and a key with none ask the factory
    // about every distinct salt in the same log answer, with the same factory address; a read for the matched salt
    // alone would name that match.
    const identityCalls = [];
    const readOwner = async ({ to, data }) => {
      identityCalls.push({ to, data });
      return "0x" + "00".repeat(32);
    };
    const matching = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [v2Log, foreign],
      evmCall: readOwner,
    });
    const matchedCalls = [...identityCalls];
    identityCalls.length = 0;
    const noMatchMnemonic = recovery.createRecoveryKey().mnemonic;
    const none = await recovery.findSwaps({
      mnemonic: noMatchMnemonic,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [v2Log, foreign],
      evmCall: readOwner,
    });
    check(matching.swaps.length === 1 && none.swaps.length === 0, "the identity check changed which orders match");
    check(
      matchedCalls.length === 2 && identityCalls.length === 2,
      `the identity read asked about ${matchedCalls.length} and ${identityCalls.length} salts`,
    );
    check(
      JSON.stringify(matchedCalls) === JSON.stringify(identityCalls),
      "a key without a match sent a different salt-owner request",
    );
  }
  const mixed = await recovery.findSwaps({
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    address: address("bb"),
    evmLogs: async () => [v2Log, secondLog],
    evmBlockTime: async (block) => {
      if (block === 101) throw new Error("rpc down");
      return 1_000_000;
    },
  });
  const failed = mixed.swaps.find((row) => row.blockNumber === 101);
  const kept = mixed.swaps.find((row) => row.blockNumber === 100);
  check(mixed.swaps.length === 2, `a failed block-time read dropped matched orders: ${mixed.swaps.length}`);
  check(
    failed && failed.startHeightReason === "block-time-read" && kept && kept.blockTime === 1_000_000,
    "a failed block-time read was not kept and named",
  );

  // The bulk seam sees only unique matched blocks; duplicates and failures never cause singular RPC reads.
  const sameBlockLog = { ...secondLog, blockNumber: 100 };
  const nextBlockLog = {
    ...secondLog,
    topics: [TOPIC, pad(address("ae")), ...secondLog.topics.slice(2)],
    transactionHash: "0x" + "03".padStart(64, "0"),
    logIndex: 2,
  };
  const bulkLogs = [v2Log, sameBlockLog, nextBlockLog];
  const bulkCalls = [];
  let singularCalls = 0;
  const bulkRequest = {
    mnemonic: WORDS,
    chainId: CHAIN,
    factory,
    evmLogs: async () => bulkLogs,
    evmBlockTime: async () => {
      singularCalls += 1;
      return 42;
    },
  };
  const batched = await recovery.findSwaps({
    ...bulkRequest,
    evmBlockTimes: async (blocks) => {
      bulkCalls.push([...blocks]);
      return new Map([
        [100, 1_000_000],
        [101, 1_001_000],
      ]);
    },
    moneroTip: async () => 2_000,
    moneroBlockTimestamp: async (height) => 500 + height * 1_000,
  });
  check(
    bulkCalls.length === 1 && JSON.stringify(bulkCalls[0]) === "[100,101]" && singularCalls === 0,
    "bulk timestamps did not use one unique-block read with no singular fallback",
  );
  check(
    batched.swaps.length === 3 &&
      batched.swaps.every(
        (row) =>
          row.startHeightReason === null &&
          row.blockTime === (row.blockNumber === 100 ? 1_000_000 : 1_001_000) &&
          row.startHeight === (row.blockNumber === 100 ? 939 : 940),
      ),
    "bulk timestamps changed start heights, timestamps or matched orders",
  );
  const itemFailure = await recovery.findSwaps({
    ...bulkRequest,
    evmBlockTimes: async () =>
      new Map([
        [100, 1_000_000],
        [101, new Error("rpc down")],
      ]),
  });
  check(
    itemFailure.swaps.length === 3 &&
      itemFailure.swaps.filter((row) => row.blockNumber === 100).every((row) => row.blockTime === 1_000_000) &&
      itemFailure.swaps.find((row) => row.blockNumber === 101)?.startHeightReason === "block-time-read",
    "one failed bulk item dropped orders or lost the named read failure",
  );
  for (const value of [null, undefined]) {
    const missingTime = await recovery.findSwaps({
      ...bulkRequest,
      evmBlockTimes: async () => new Map([[100, 1_000_000], ...(value === null ? [[101, null]] : [])]),
    });
    check(
      missingTime.swaps.length === 3 &&
        missingTime.swaps.find((row) => row.blockNumber === 101)?.startHeightReason === "no-block-time",
      "a missing/null bulk timestamp dropped an order or lost no-block-time",
    );
  }
  const batchFailure = await recovery.findSwaps({
    ...bulkRequest,
    evmBlockTimes: async () => {
      throw new Error("batch down");
    },
  });
  check(
    batchFailure.swaps.length === 3 &&
      batchFailure.swaps.every((row) => row.blockTime === null && row.startHeightReason === "block-time-read"),
    "a whole batch failure dropped orders or lost block-time-read",
  );
  check(singularCalls === 0, "a failed/missing bulk timestamp fell back to a singular read");
  const genesisTime = await recovery.findSwaps({
    ...bulkRequest,
    evmBlockTimes: async () =>
      new Map([
        [100, 0],
        [101, Number.NaN],
      ]),
  });
  check(
    genesisTime.swaps.filter((row) => row.blockNumber === 100).every((row) => row.blockTime === 0) &&
      genesisTime.swaps.find((row) => row.blockNumber === 101)?.startHeightReason === "no-block-time",
    "zero or invalid bulk timestamps changed timestamp normalization",
  );
  const malformedBatch = await recovery.findSwaps({ ...bulkRequest, evmBlockTimes: async () => ({}) });
  check(
    malformedBatch.swaps.length === 3 &&
      malformedBatch.swaps.every((row) => row.startHeightReason === "block-time-read") &&
      singularCalls === 0,
    "a malformed batch response dropped orders or used singular fallback",
  );
  let emptyBatchCalls = 0;
  const unmatched = { ...foreign, blockNumber: 102 };
  const emptyBatch = await recovery.findSwaps({
    ...bulkRequest,
    evmLogs: async () => [unmatched],
    evmBlockTimes: async (blocks) => {
      emptyBatchCalls += 1;
      return new Map(blocks.map((block) => [block, 1_000_000]));
    },
  });
  check(
    emptyBatch.swaps.length === 0 && emptyBatchCalls === 1 && singularCalls === 0,
    "a key with no matches did not read the creation blocks without falling back to a singular reader",
  );
  let fallbackCalls = 0;
  const fallback = await recovery.findSwaps({
    ...bulkRequest,
    evmBlockTime: async () => {
      fallbackCalls += 1;
      return 1_000_000;
    },
  });
  check(
    fallback.swaps.length === 3 && fallbackCalls === 2 && fallback.swaps.every((row) => row.blockTime === 1_000_000),
    "omitting the bulk seam changed the singular reader/cache behavior",
  );
  {
    // A LOG WITHOUT A BLOCK NUMBER IS NOT BLOCK ZERO. It keeps its row with a named reason and makes no batch call.
    const withoutBlock = { ...v2Log };
    delete withoutBlock.blockNumber;
    let batchRead = false;
    const missingBlock = await recovery.findSwaps({
      mnemonic: WORDS,
      chainId: CHAIN,
      factory,
      evmLogs: async () => [withoutBlock],
      evmBlockTimes: async () => {
        batchRead = true;
        return new Map();
      },
    });
    check(
      missingBlock.swaps.length === 1 &&
        missingBlock.swaps[0].startHeightReason === "no-block-number" &&
        batchRead === false,
      `a log without a block number invented block zero or made a batch call: ${missingBlock.swaps.length} order(s), reason ${missingBlock.swaps[0] && missingBlock.swaps[0].startHeightReason}, batch ${batchRead}`,
    );
  }

  const answer = (result) => async () => ({ ok: true, json: async () => ({ result: { status: "OK", ...result } }) });
  check(
    (await startHeightFromNodes({
      nodes: ["https://node.example"],
      network: "stagenet",
      fetchImpl: answer({ height: 2234563, nettype: "stagenet", synchronized: true }),
    })) === 2234563,
    "the node height was not read",
  );
  const twoNodes = (first, secondHeight) => async (url) => ({
    ok: true,
    json: async () => ({
      result: {
        status: "OK",
        height: url.includes("one") ? first : secondHeight,
        nettype: "stagenet",
        synchronized: true,
      },
    }),
  });
  check(
    (await startHeightFromNodes({
      nodes: ["https://one.example", "https://two.example"],
      network: "stagenet",
      fetchImpl: twoNodes(1200, 1150),
    })) === 1150,
    "the scan started at a newer witness instead of the oldest",
  );
  let disagree = null;
  try {
    await startHeightFromNodes({
      nodes: ["https://one.example", "https://two.example"],
      network: "stagenet",
      fetchImpl: twoNodes(1200, 1000),
    });
  } catch (error) {
    disagree = error;
  }
  check(
    disagree && disagree.code === "xmr-no-nodes" && disagree.params?.why === "disagree",
    "two witnesses far apart were not refused as a disagreement",
  );
  let wrongNetwork = null;
  try {
    await startHeightFromNodes({
      nodes: ["https://node.example"],
      network: "mainnet",
      fetchImpl: answer({ height: 1, nettype: "stagenet", synchronized: true }),
    });
  } catch (error) {
    wrongNetwork = error;
  }
  check(
    wrongNetwork && wrongNetwork.code === "xmr-no-nodes" && wrongNetwork.params?.why === "network",
    "a wrong-network node was accepted",
  );
  // BULK SETTLEMENT EVENTS. One request with an address list returns the half, the ready mark and a decline
  // without asking the RPC about each escrow separately.
  {
    const escrow = "0x" + "ab".repeat(20);
    const foreignEscrow = "0x" + "ee".repeat(20);
    const half = "0x" + "cd".repeat(32);
    const words = (values) => "0x" + values.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("");
    const logs = [
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.halfRevealed],
        data: words([BigInt(half), 1]),
        blockNumber: 5,
        transactionHash: "0x" + "01".repeat(32),
        logIndex: 0,
      },
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.ready, "0x" + "0".repeat(24) + "11".repeat(20)],
        data: "0x",
        blockNumber: 6,
        transactionHash: "0x" + "02".repeat(32),
        logIndex: 0,
      },
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.declined, "0x" + "0".repeat(24) + "22".repeat(20)],
        data: "0x",
        blockNumber: 7,
        transactionHash: "0x" + "03".repeat(32),
        logIndex: 0,
      },
      {
        address: foreignEscrow,
        topics: [ESCROW_EVENT_TOPICS.ready, "0x" + "0".repeat(24) + "44".repeat(20)],
        data: "0x",
        blockNumber: 8,
        transactionHash: "0x" + "06".repeat(32),
        logIndex: 0,
      },
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.ready, "0x" + "0".repeat(24) + "55".repeat(20)],
        data: "0x",
        blockNumber: 9,
        transactionHash: "0x" + "07".repeat(32),
        logIndex: 0,
        removed: true,
      },
    ];
    let request = null;
    let timeBlocks = null;
    const events = await readEscrowEvents({
      escrows: [escrow],
      evmLogs: async (value) => {
        request = value;
        return logs;
      },
      evmBlockTimes: async (blocks) => {
        timeBlocks = blocks;
        return new Map([
          [5, 100],
          [6, 200],
          [7, 300],
          [8, 400],
          [9, 500],
        ]);
      },
    });
    check(
      events.length === 3 && events.every((event) => event.escrow === escrow),
      "bulk events kept a foreign escrow or a removed event",
    );
    check(
      events[0].event === "HalfRevealed" && events[0].half === half && events[0].byClaimer === true,
      "bulk events did not decode the revealed half",
    );
    check(
      events[1].event === "Ready" && events[2].event === "Declined",
      "bulk events lost the ready or declined event",
    );
    check(
      request && Array.isArray(request.address) && request.address[0] === escrow,
      "bulk events did not send the escrow list",
    );
    check(
      Array.isArray(timeBlocks) && timeBlocks.includes(5) && timeBlocks.includes(8) && timeBlocks.includes(9),
      "bulk events did not ask for every block in the log answer, including a removed-only block",
    );
    check(
      events[0].blockTime === 100 && events[1].blockTime === 200 && events[0].blockTimeReason === null,
      "bulk events lost the block time",
    );
    let emptyCalls = 0;
    const onlyForeign = await readEscrowEvents({
      escrows: [escrow],
      evmLogs: async () => [logs[3]],
      evmBlockTimes: async () => {
        emptyCalls += 1;
        return new Map();
      },
    });
    check(
      onlyForeign.length === 0 && emptyCalls === 1,
      "an answer with only foreign events skipped the block-time request",
    );
  }
  // THE SAME EVENTS WITHOUT NAMING ANY ESCROW. The privacy path asks for the three topics and the range; the
  // decoder takes each escrow from log.address. Two escrows prove the local filter has something to filter.
  {
    const first = "0x" + "ac".repeat(20);
    const secondEscrow = "0x" + "bd".repeat(20);
    const half = "0x" + "ce".repeat(32);
    const words = (values) => "0x" + values.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("");
    const logs = [
      {
        address: first,
        topics: [ESCROW_EVENT_TOPICS.halfRevealed],
        data: words([BigInt(half), 1]),
        blockNumber: 2,
        transactionHash: "0x" + "04".repeat(32),
        logIndex: 0,
      },
      {
        address: secondEscrow,
        topics: [ESCROW_EVENT_TOPICS.ready, "0x" + "0".repeat(24) + "33".repeat(20)],
        data: "0x",
        blockNumber: 1,
        transactionHash: "0x" + "05".repeat(32),
        logIndex: 0,
      },
      {
        address: first,
        topics: [ESCROW_EVENT_TOPICS.ready, "0x" + "0".repeat(24) + "66".repeat(20)],
        data: "0x",
        blockNumber: 3,
        transactionHash: "0x" + "08".repeat(32),
        logIndex: 0,
        removed: true,
      },
    ];
    let request = null;
    let topicBlocks = null;
    const events = await readEscrowEventsByTopic({
      evmLogs: async (value) => {
        request = value;
        return logs;
      },
      evmBlockTimes: async (blocks) => {
        topicBlocks = blocks;
        return new Map([
          [1, 10],
          [2, 20],
        ]);
      },
    });
    check(request && !("address" in request), "the topic-only read sent an address filter");
    check(
      events.length === 2 && events[0].escrow === secondEscrow && events[1].escrow === first,
      "topic-only events were not decoded or sorted",
    );
    check(
      events[1].event === "HalfRevealed" && events[1].half === half && events[1].byClaimer === true,
      "topic-only events lost the revealed half",
    );
    check(
      Array.isArray(topicBlocks) && topicBlocks.includes(1) && topicBlocks.includes(2),
      "topic-only events did not ask for every block in the log answer",
    );
    check(events[0].blockTime === 10 && events[1].blockTime === 20, "topic-only events lost the block time");
    const failedEvents = await readEscrowEventsByTopic({
      evmLogs: async () => logs,
      evmBlockTimes: async () =>
        new Map([
          [1, 10],
          [2, null],
        ]),
    });
    check(
      failedEvents[0].blockTime === 10 &&
        failedEvents[1].blockTime === null &&
        failedEvents[1].blockTimeReason === "block-time-missing",
      "a missing block time was not kept null with its reason",
    );
    let refusalError = null;
    try {
      await readEscrowEventsByTopic({});
    } catch (error) {
      refusalError = error;
    }
    check(
      refusalError &&
        refusalError.code === "bad-input" &&
        refusalError.params &&
        refusalError.params.field === "evmLogs",
      "a topic-only read without a log seam was not refused",
    );
  }

  // A HISTORY READ WITH NO RPC IDENTIFIERS MUST KEEP DISTINCT EVENTS AND MUST NOT DUPLICATE THEM ON RESUME.
  {
    const escrow = "0x" + "ba".repeat(20);
    const locker = address("bb");
    const half = "0x" + "df".repeat(32);
    const words = (values) => "0x" + values.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("");
    const termsWords = Array.from({ length: 15 }, () => "0x" + "0".repeat(64));
    termsWords[5] = "0x" + BigInt(1000).toString(16).padStart(64, "0");
    termsWords[6] = "0x" + BigInt(2000).toString(16).padStart(64, "0");
    termsWords[7] = "0x" + BigInt(3000).toString(16).padStart(64, "0");
    const termsLog = {
      address: escrow,
      topics: [ORDER_TERMS_TOPIC, pad(escrow), pad(locker), pad(address("cc"))],
      data: "0x" + termsWords.map((word) => word.slice(2)).join(""),
      blockNumber: 4,
    };
    const readyLog = { address: escrow, topics: [ESCROW_EVENT_TOPICS.ready, pad(locker)], data: "0x", blockNumber: 5 };
    const indexedReady = { ...readyLog, logIndex: 1 };
    const halfLog = {
      address: escrow,
      topics: [ESCROW_EVENT_TOPICS.halfRevealed],
      data: words([BigInt(half), 1]),
      blockNumber: 6,
    };
    const read = (previous) =>
      recovery.readEscrowHistory({
        escrows: [escrow],
        previous,
        evmLogs: async () => [termsLog, readyLog, indexedReady, halfLog],
        evmBlockTimes: async () =>
          new Map([
            [4, 40],
            [5, 50],
            [6, 60],
          ]),
      });
    const history = await read(null);
    const row = history.escrows[0];
    check(
      row.events.length === 3 && row.status.ready === true && row.status.isClaimed === true,
      "events without transaction ids were merged by their block and payload",
    );
    const resumed = await read(history.escrows);
    check(resumed.escrows[0].events.length === 3, "a resume duplicated settlement events without identifiers");
  }

  // A ZERO HEADER TIME IS A TIME, AND A FAILED BLOCK LOSES ONLY ITS OWN ROWS. Two events in the same unreadable
  // block keep null with the read reason; the rows before and after keep their exact header timestamps.
  {
    const escrow = "0x" + "af".repeat(20);
    const half = "0x" + "cf".repeat(32);
    const words = (values) => "0x" + values.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("");
    const logs = [
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.halfRevealed],
        data: words([BigInt(half), 0]),
        blockNumber: 20,
        transactionHash: "0x" + "10".repeat(32),
        logIndex: 0,
      },
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.ready, "0x" + "0".repeat(24) + "12".repeat(20)],
        data: "0x",
        blockNumber: 21,
        transactionHash: "0x" + "11".repeat(32),
        logIndex: 0,
      },
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.declined, "0x" + "0".repeat(24) + "13".repeat(20)],
        data: "0x",
        blockNumber: 21,
        transactionHash: "0x" + "11".repeat(32),
        logIndex: 1,
      },
      {
        address: escrow,
        topics: [ESCROW_EVENT_TOPICS.halfRevealed],
        data: words([BigInt(half), 1]),
        blockNumber: 22,
        transactionHash: "0x" + "12".repeat(32),
        logIndex: 0,
      },
    ];
    const events = await readEscrowEventsByTopic({
      evmLogs: async () => logs,
      evmBlockTimes: async () =>
        new Map([
          [20, 0],
          [21, new Error("block-time-read")],
          [22, 220],
        ]),
    });
    check(events.length === 4, "the failed-block read lost an event");
    check(
      events[0].event === "HalfRevealed" &&
        events[0].byClaimer === false &&
        events[0].blockTime === 0 &&
        events[0].blockTimeReason === null,
      "a zero header time was not kept as a refunded event's time",
    );
    check(
      events[1].event === "Ready" && events[1].blockTime === null && events[1].blockTimeReason === "block-time-read",
      "the first event in a failed block was not kept null with its reason",
    );
    check(
      events[2].event === "Declined" && events[2].blockTime === null && events[2].blockTimeReason === "block-time-read",
      "the second event in a failed block was not kept null with its reason",
    );
    check(
      events[3].event === "HalfRevealed" && events[3].byClaimer === true && events[3].blockTime === 220,
      "a later block's event lost its exact time after a failed block",
    );
  }

  notes.push("the v2 search uses the event salt, reads every log once, and derives the Monero start height");
  return { note: "the recovery key, its backup file and the salt-based search behave", problems, notes };
};
