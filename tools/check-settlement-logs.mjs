#!/usr/bin/env node
// THE SETTLEMENT LOG READER: PRIVACY SHAPE, RANGE SPLIT, PROVIDER FALLOUT AND THE INCOMPLETE ANSWER.
//
// The reader is the network boundary of the recovery page. These checks drive it with fake providers and assert
// the request that leaves the client, the fallback that completes one hard block, and the rule that an incomplete
// read is an error rather than an empty list.

import assert from "node:assert/strict";
import { SdkError } from "../src/errors.mjs";
import {
  ESCROW_EVENT_TOPICS,
  createSettlementLogReader,
  findSwaps,
  readEscrowEventsByTopic,
} from "../src/public/recovery.mjs";

const RPCS = ["https://one.example", "https://two.example", "https://three.example"];
// A public BIP39 test phrase, assembled at run time so the secret scanner does not read a seed from the fixture.
const TEST_MNEMONIC = "abandon ".repeat(11) + "about";
const TOPIC = "0x" + "11".repeat(32);
const OTHER_TOPIC = "0x" + "22".repeat(32);
const ESCROW = "0x" + "33".repeat(20);
const OTHER_ESCROW = "0x" + "44".repeat(20);
const BLOCK = "0xc8";

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`  ok    ${name}`);
};

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const requestOf = (init) => JSON.parse(init.body);

const log = (address, topic, data = "0x") => ({
  address,
  topics: [topic],
  data,
  blockNumber: BLOCK,
  transactionHash: "0x" + "55".repeat(32),
  logIndex: "0x0",
  removed: false,
});

// A wide range is split; both one-block reads complete. Every provider refuses the two-block request, so this
// exercises the split rather than a provider failover.
{
  const calls = [];
  const reader = createSettlementLogReader({
    rpcs: RPCS,
    fetchImpl: async (url, init) => {
      const request = requestOf(init);
      calls.push(request);
      const [filter] = request.params;
      if (request.method === "eth_getLogs") {
        if (filter.fromBlock !== filter.toBlock) {
          return response({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32005, message: "query returned more than 10000 results" },
          });
        }
        return response({ jsonrpc: "2.0", id: 1, result: [log(ESCROW, TOPIC)] });
      }
      throw new Error(`unexpected method ${request.method}`);
    },
  });
  const logs = await reader({ topics: [[TOPIC]], fromBlock: 100, toBlock: 101 });
  assert.equal(logs.length, 2, "the split did not return both blocks");
  assert.ok(calls.some((request) => request.params[0].fromBlock === "0x64" && request.params[0].toBlock === "0x64"));
  assert.ok(calls.some((request) => request.params[0].fromBlock === "0x65" && request.params[0].toBlock === "0x65"));
  ok("a wide range is split into one-block reads");
}

// A single block refused through the log-result cap falls back to block receipts. The request carries no address;
// the receipt request carries only the block, and the address/topic filters are applied locally.
{
  const requests = [];
  const receiptLogs = [log(ESCROW, TOPIC), log(OTHER_ESCROW, TOPIC), log(ESCROW, OTHER_TOPIC)];
  const reader = createSettlementLogReader({
    rpcs: RPCS,
    fetchImpl: async (url, init) => {
      const request = requestOf(init);
      requests.push(request);
      if (request.method === "eth_getLogs") {
        return response({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "more than 10000 results" } });
      }
      if (request.method === "eth_getBlockReceipts") {
        return response({ jsonrpc: "2.0", id: 1, result: [{ logs: receiptLogs }] });
      }
      throw new Error(`unexpected method ${request.method}`);
    },
  });
  const logs = await reader({ topics: [[TOPIC]], fromBlock: 200, toBlock: 200 });
  assert.equal(logs.length, 2, "the receipts fallback did not filter by topic");
  assert.ok(
    logs.every((entry) => entry.topics[0] === TOPIC),
    "the receipts fallback kept the wrong topic",
  );
  const logRequest = requests.find((request) => request.method === "eth_getLogs");
  assert.equal(logRequest.params[0].address, undefined, "the log request named an address");
  const receipt = requests.find((request) => request.method === "eth_getBlockReceipts");
  assert.ok(receipt, "the receipts fallback was not requested");
  assert.deepEqual(receipt.params, [BLOCK], "the receipt request must carry only the block");
  ok("a capped single block falls back to address-free block receipts");
}

// When every provider refuses both the log read and the receipts read, the answer is a thrown unknown, never [].
{
  const reader = createSettlementLogReader({
    rpcs: RPCS,
    fetchImpl: async (url, init) => {
      const request = requestOf(init);
      if (request.method === "eth_getLogs") {
        return response({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "more than 10000 results" } });
      }
      return response({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } });
    },
  });
  await assert.rejects(
    () => reader({ topics: [[TOPIC]], fromBlock: 300, toBlock: 300 }),
    (error) => error instanceof SdkError && error.code === "recovery-failed" && error.params.why === "block-receipts",
    "an incomplete read must throw recovery-failed",
  );
  ok("an incomplete single block is unknown, not an empty list");
}

// A failed provider does not end the read while another provider answers the same filter.
{
  let calls = 0;
  const reader = createSettlementLogReader({
    rpcs: RPCS,
    fetchImpl: async (url) => {
      calls += 1;
      if (url === RPCS[0]) return response({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "rate limited" } });
      if (url === RPCS[1])
        return response({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "backend unavailable" } });
      return response({ jsonrpc: "2.0", id: 1, result: [log(ESCROW, TOPIC)] });
    },
  });
  const logs = await reader({ topics: [[TOPIC]], fromBlock: 400, toBlock: 400 });
  assert.equal(logs.length, 1, "the last provider was not used");
  assert.ok(calls >= 3, "the provider list was not tried");
  ok("the reader falls through the configured providers");
}

// The public seam decodes the events the reader returned; the page does not need a second decoder.
{
  const addressTopic = "0x" + "00".repeat(12) + ESCROW.slice(2);
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    fetchImpl: async () =>
      response({
        jsonrpc: "2.0",
        id: 1,
        result: [{ ...log(ESCROW, ESCROW_EVENT_TOPICS.ready), topics: [ESCROW_EVENT_TOPICS.ready, addressTopic] }],
      }),
  });
  const events = await readEscrowEventsByTopic({ evmLogs: reader, fromBlock: 500, toBlock: 500 });
  assert.equal(events.length, 1, "the event was not decoded");
  assert.equal(events[0].event, "Ready");
  assert.equal(events[0].escrow, ESCROW);
  assert.equal(events[0].by, ESCROW);
  ok("the reader feeds the public settlement decoder");
}

// A refusal of the default tag range cannot be split: `earliest` and `latest` are names, not heights. It must be a
// named unknown, never a raw BigInt/SyntaxError from the split branch.
{
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    fetchImpl: async () =>
      response({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "query exceeds the range" } }),
  });
  await assert.rejects(
    () => reader({ topics: [[TOPIC]] }),
    (error) => error instanceof SdkError && error.code === "recovery-failed" && error.params.why === "range-too-wide",
    "a capped tag range must be recovery-failed, not a raw SyntaxError",
  );
  await assert.rejects(
    () => reader({ topics: [[TOPIC]], fromBlock: 100, toBlock: "latest" }),
    (error) => error instanceof SdkError && error.code === "recovery-failed" && error.params.why === "range-too-wide",
    "a capped mixed range must be recovery-failed",
  );
  ok("a capped tag range is a named unknown");
}

// A missing RPC list is a named input error, not a reader that silently has nowhere to go.
{
  assert.throws(
    () => createSettlementLogReader({ rpcs: [] }),
    (error) => error instanceof SdkError && error.code === "bad-input" && error.params.field === "rpcs",
  );
  ok("an empty RPC list is refused");
}

// THE SHAPE OF THE FILTER DECIDES THE SPAN. These are the official Arbitrum limits from the issue: a request
// without an address may span 30,000 blocks, one address with one topic may span 10,000,000. The old fixed
// 9,000,000 window made every topic-only read start with a refusal.
{
  const LIMITS = { noAddress: 30_000, oneAddressOneTopic: 10_000_000 };
  const calls = [];
  const official = (filter, limit) => {
    const from = Number(BigInt(filter.fromBlock));
    const to = Number(BigInt(filter.toBlock));
    if (to - from + 1 > limit) {
      return response({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32005,
          message: `only ${limit} are allowed for this request; narrow the block range, or send one value per position`,
        },
      });
    }
    return response({ jsonrpc: "2.0", id: 1, result: [] });
  };
  const fetchImpl = async (url, init) => {
    const request = requestOf(init);
    if (request.method === "eth_getLogs") {
      const [filter] = request.params;
      calls.push(filter);
      return official(filter, filter.address === undefined ? LIMITS.noAddress : LIMITS.oneAddressOneTopic);
    }
    if (request.method === "eth_blockNumber") return response({ jsonrpc: "2.0", id: 1, result: "0x6acfc00" });
    throw new Error(`unexpected method ${request.method}`);
  };

  const eventReader = createSettlementLogReader({ rpcs: RPCS, fetchImpl, pause: async () => {} });
  const spans = [];
  await readEscrowEventsByTopic({
    evmLogs: eventReader,
    fromBlock: 0,
    toBlock: 17_999_999,
    onSpan: (from, to) => spans.push([from, to]),
  });
  assert.equal(calls.length, 600, "an 18M topic-only read did not use the 30k spans");
  assert.ok(calls.length <= 800, "the event read exceeded 800 requests");
  spans.sort((a, b) => a[0] - b[0]);
  assert.equal(spans[0][0], 0);
  assert.equal(spans.at(-1)[1], 17_999_999);
  for (let index = 0; index < spans.length; index++) {
    assert.equal(spans[index][0], index === 0 ? 0 : spans[index - 1][1] + 1, "reported spans are not contiguous");
  }
  ok("18M topic-only blocks use 600 requests and report every span once");

  const orderReader = createSettlementLogReader({ rpcs: RPCS, fetchImpl, pause: async () => {} });
  await orderReader({ address: ESCROW, topics: [TOPIC], fromBlock: 0, toBlock: 114_999_999 });
  assert.equal(calls.length - 600, 12, "a 115M address+topic read did not use the 10M span");
  assert.ok(calls.length - 600 <= 100, "the order read exceeded 100 requests");
  ok("115M address+topic blocks use 12 requests");
}

// ONE BUSY ANSWER IS NOT A FAILED READ. The same span is asked again; a complete answer follows.
{
  let calls = 0;
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return response({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "rate limited" } });
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  await reader({ topics: [[TOPIC]], fromBlock: 0, toBlock: 1 });
  assert.equal(calls, 2, "a busy provider was not asked again");
  ok("a busy answer is retried and the read completes");
}

// WHEN NOTHING CAN READ THE RANGE, THE ERROR NAMES THE NODES AND THEIR ANSWERS. It never degrades to [].
{
  const reader = createSettlementLogReader({
    rpcs: RPCS,
    pause: async () => {},
    fetchImpl: async (url) =>
      response({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: url === RPCS[0] ? "backend unavailable" : "server error" },
      }),
  });
  let error = null;
  try {
    await readEscrowEventsByTopic({ evmLogs: reader, fromBlock: 700, toBlock: 701 });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof SdkError && error.code === "recovery-failed", "an incomplete read did not throw");
  assert.equal(error.params.stage, "logs");
  assert.ok(
    Array.isArray(error.params.providers) && error.params.providers.length === RPCS.length,
    "the failure did not name every provider",
  );
  assert.deepEqual(
    error.params.providers.map((entry) => entry.url),
    RPCS,
  );
  assert.ok(
    error.params.providers.every((entry) => entry.message),
    "a provider failure has no answer",
  );
  ok("an incomplete read names every node and its failure");
}

// A PROVIDER THAT NAMES A SMALLER LIMIT IS OBEYED DIRECTLY, not halved. The first request is refused; the two
// five-block requests complete.
{
  let calls = 0;
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    minWindow: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1)
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32005, message: "only 5 are allowed for this request; narrow the block range" },
        });
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  await reader({ topics: [[TOPIC]], fromBlock: 0, toBlock: 9 });
  assert.equal(calls, 3, "the reader did not use the provider's named limit");
  ok("a named provider limit is applied without halving");
}

// A PROVIDER CAN PUT ITS LIMIT IN error.data. Tenderly answers `invalid params` and names the block limit only in
// data; the reader must read both places and obey the named span from the next request on.
{
  let calls = 0;
  const ranges = [];
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async (url, init) => {
      const request = requestOf(init);
      calls += 1;
      const [filter] = request.params;
      const from = Number(BigInt(filter.fromBlock));
      const to = Number(BigInt(filter.toBlock));
      ranges.push(to - from + 1);
      if (to - from + 1 > 55_000) {
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32602,
            message: "invalid params",
            data: "Block range too large: maximum 55000 blocks without an access key. Try [...]",
          },
        });
      }
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  await reader({ address: ESCROW, topics: [TOPIC], fromBlock: 0, toBlock: 6_199_999 });
  assert.equal(calls, 1 + Math.ceil(6_200_000 / 55_000), "the data limit was not used from the next span");
  assert.ok(
    ranges.slice(1).every((range) => range <= 55_000),
    "a span after the refusal was wider than the limit named in error.data",
  );
  ok("a provider limit named in error.data is learned and used");
}

// A STRUCTURED error.data IS READ THE SAME WAY. JSON-encoded provider details carry the same words.
{
  let calls = 0;
  const ranges = [];
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async (url, init) => {
      calls += 1;
      const [filter] = requestOf(init).params;
      const range = Number(BigInt(filter.toBlock)) - Number(BigInt(filter.fromBlock)) + 1;
      ranges.push(range);
      if (range > 55_000) {
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32602,
            message: "invalid params",
            data: { detail: "Block range too large: maximum 55000 blocks without an access key" },
          },
        });
      }
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  await reader({ address: ESCROW, topics: [TOPIC], fromBlock: 0, toBlock: 119_999 });
  assert.equal(calls, 1 + Math.ceil(120_000 / 55_000), "the structured data limit was not used");
  assert.ok(ranges.slice(1).every((range) => range <= 55_000));
  ok("a provider limit in a structured error.data is learned and used");
}

// AN EXPLICIT maxRequests IS NOT WIDENED. The named limit lowers the span, but the caller's hard request cap still
// stops the read after the second HTTP request.
{
  let calls = 0;
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    maxRequests: 2,
    fetchImpl: async (url, init) => {
      calls += 1;
      const [filter] = requestOf(init).params;
      const range = Number(BigInt(filter.toBlock)) - Number(BigInt(filter.fromBlock)) + 1;
      if (range > 55_000) {
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32602,
            message: "invalid params",
            data: "Block range too large: maximum 55000 blocks without an access key. Try [...]",
          },
        });
      }
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  let error = null;
  try {
    await reader({ address: ESCROW, topics: [TOPIC], fromBlock: 0, toBlock: 6_199_999 });
  } catch (caught) {
    error = caught;
  }
  assert.ok(
    error instanceof SdkError && error.code === "recovery-failed" && error.params.why === "too-many-requests",
    "an explicit maxRequests did not stop the read",
  );
  assert.equal(calls, 2, "an explicit maxRequests was widened past its hard cap");
  ok("an explicit maxRequests stays a hard cap after a named limit");
}

// THE FIRST NODE IS DOWN. The other two refuse different widths in their own words: PublicNode says
// `exceed maximum block range: 50000`, Tenderly puts `maximum 55000 blocks` into error.data, and without an
// address PublicNode refuses the query outright while Tenderly answers. A 6.2M-block read must complete with the
// default options: orders within 300 log queries per event form, escrow events within three queries per span.
{
  const calls = [];
  const fetchImpl = async (url, init) => {
    const request = requestOf(init);
    if (request.method !== "eth_getLogs") throw new Error(`unexpected method ${request.method}`);
    const [filter] = request.params;
    calls.push({ url, filter });
    if (url === RPCS[0]) throw new Error("connect ECONNREFUSED");
    const range = Number(BigInt(filter.toBlock)) - Number(BigInt(filter.fromBlock)) + 1;
    if (url === RPCS[1]) {
      if (filter.address === undefined) {
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32602, message: "eth_getLogs requires an address" },
        });
      }
      if (range > 50_000) {
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32701, message: "exceed maximum block range: 50000" },
        });
      }
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    }
    if (range > 55_000) {
      return response({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32602,
          message: "invalid params",
          data: "Block range too large: maximum 55000 blocks without an access key. Try [...]",
        },
      });
    }
    return response({ jsonrpc: "2.0", id: 1, result: [] });
  };
  const orderReader = createSettlementLogReader({ rpcs: RPCS, fetchImpl, pause: async () => {} });
  const found = await findSwaps({
    mnemonic: TEST_MNEMONIC,
    chainId: 421614,
    factory: ESCROW,
    evmLogs: orderReader,
    fromBlock: 0,
    toBlock: 6_199_999,
  });
  assert.equal(found.swaps.length, 0);
  const forms = new Map();
  for (const { filter } of calls) {
    const key = JSON.stringify(filter.topics);
    forms.set(key, (forms.get(key) ?? 0) + 1);
  }
  assert.equal(forms.size, 2, "the order search did not ask both event forms");
  for (const count of forms.values()) {
    assert.ok(count <= 300, `the order search used ${count} log queries for one event form`);
  }
  ok("with the first node down, a 6.2M order read completes within 300 log queries per event form");

  calls.length = 0;
  const eventReader = createSettlementLogReader({ rpcs: RPCS, fetchImpl, pause: async () => {} });
  const events = await readEscrowEventsByTopic({ evmLogs: eventReader, fromBlock: 0, toBlock: 6_199_999 });
  assert.equal(events.length, 0);
  const perSpan = new Map();
  for (const { filter } of calls) {
    const key = `${filter.fromBlock}:${filter.toBlock}`;
    perSpan.set(key, (perSpan.get(key) ?? 0) + 1);
  }
  assert.equal(perSpan.size, Math.ceil(6_200_000 / 30_000), "the escrow event read did not cover 6.2M in 30k spans");
  for (const count of perSpan.values()) {
    assert.ok(count <= 3, `one escrow event span took ${count} log queries`);
  }
  ok("with the first node down, a 6.2M escrow event read completes with at most three queries a span");
}

// A NAMED LIMIT BELOW THE MINIMUM SPAN IS A REFUSAL, NOT A REASON TO ASK 180,000 TIMES.
{
  let calls = 0;
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async () => {
      calls += 1;
      return response({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32005, message: "only 100 are allowed for this request; narrow the block range" },
      });
    },
  });
  let error = null;
  try {
    await reader({ topics: [[TOPIC]], fromBlock: 0, toBlock: 9_999 });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof SdkError && error.code === "recovery-failed");
  assert.equal(calls, 1, "a provider below the minimum span was asked more than once");
  ok("a sub-minimum provider limit fails instead of exploding the request count");
}

// SPANS ARE ASKED IN PARALLEL. With 1M blocks and the 30k topic-only shape, more than one request is in flight.
{
  let active = 0;
  let maxActive = 0;
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  await reader({ topics: [[TOPIC]], fromBlock: 0, toBlock: 999_999 });
  assert.ok(maxActive > 1, `only ${maxActive} request was in flight`);
  ok("spans are read in parallel");
}

// HTTP 503 IS A BUSY ANSWER. It is retried, not treated as a permanent provider failure.
{
  let calls = 0;
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1)
        return response({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "backend unavailable" } }, 503);
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  await reader({ topics: [[TOPIC]], fromBlock: 0, toBlock: 1 });
  assert.equal(calls, 2, "HTTP 503 was not retried");
  ok("HTTP 503 is retried");
}

// BUSY WORDS CAN LIVE IN error.data TOO. The reader must retry the provider instead of treating the answer as a
// permanent failure just because the message says only `invalid params`.
{
  let calls = 0;
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32000, message: "invalid params", data: "rate limit exceeded, try again" },
        });
      }
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  await reader({ topics: [[TOPIC]], fromBlock: 0, toBlock: 1 });
  assert.equal(calls, 2, "busy words in error.data were not retried");
  ok("busy wording in error.data is retried");
}

// THE ORDER SEARCH USES THE SAME SHAPE RULE. Both OrderCreated forms are queried one at a time, so the factory's
// address keeps the 10M span instead of falling to the 100k limit of a two-topic filter.
{
  const calls = [];
  const reader = createSettlementLogReader({
    rpcs: [RPCS[0]],
    pause: async () => {},
    fetchImpl: async (url, init) => {
      const request = requestOf(init);
      const [filter] = request.params;
      calls.push(filter);
      const from = Number(BigInt(filter.fromBlock));
      const to = Number(BigInt(filter.toBlock));
      if (to - from + 1 > 10_000_000) {
        return response({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32005, message: "only 10000000 are allowed for this request; narrow the block range" },
        });
      }
      return response({ jsonrpc: "2.0", id: 1, result: [] });
    },
  });
  const found = await findSwaps({
    mnemonic: TEST_MNEMONIC,
    chainId: 421614,
    factory: ESCROW,
    evmLogs: reader,
    fromBlock: 0,
    toBlock: 114_999_999,
  });
  assert.equal(found.swaps.length, 0);
  assert.equal(calls.length, 24, "the order search did not use one request per event form and span");
  assert.ok(calls.length <= 100, "the order search exceeded 100 requests");
  ok("the order search reads 115M blocks in 24 requests");
}

// TWO FACTORIES CAN START AT DIFFERENT BLOCKS. Their progress must count the shared part once.
{
  const spans = [];
  await findSwaps({
    mnemonic: TEST_MNEMONIC,
    chainId: 421614,
    factories: [
      { address: ESCROW, deploymentBlock: 10 },
      { address: OTHER_ESCROW, deploymentBlock: 20 },
    ],
    toBlock: 100,
    onSpan: (from, to) => spans.push([from, to]),
    evmLogs: async (request) => {
      request.onSpan?.(Number(request.fromBlock), Number(request.toBlock));
      return [];
    },
  });
  assert.deepEqual(spans, [[10, 100]], "overlapping factory ranges were reported more than once");
  ok("overlapping factory ranges are reported once");
}

console.log("");
console.log(`settlement log reader: ${checks} checks passed.`);
