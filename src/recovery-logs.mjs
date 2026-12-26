// THE NETWORK READER FOR SETTLEMENT LOGS.
//
// A recovery page asks a public RPC for settlement events WITHOUT naming the escrows it cares about: the request
// carries only the event topics and a block range, and the caller filters the answer locally. That privacy goal
// makes provider limits a correctness problem: a broad range, or one very dense block, can be refused or truncated,
// and an empty answer must not look like "there are no events".
//
// This module owns that reader. Callers supply the RPC list (the page has its own CORS-checked endpoints), the
// fetch implementation and the limits; the module owns range splitting, provider fallthrough, the block-receipts
// fallback for one refused block, progress reporting, and the rule that an incomplete read is an error, never [].
//
// THE LIMITS ARE SHAPE-DEPENDENT. Arbitrum's public nodes accept 10 million blocks for one address and one topic,
// 100 thousand for one address and two topics (or several addresses), and 30 thousand without an address. The
// reader chooses the span from the filter, learns a smaller limit named by the node, and asks those spans in
// parallel. A fixed nine-million-block window was the old behaviour; it made every recovery read start with a
// refused request, then split the refusal on one provider and one branch at a time.

import { SdkError } from "./errors.mjs";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BLOCK_RE = /^0x[0-9a-f]+$/i;
const TAG_RE = /^(?:earliest|latest)$/;

/** The largest span allowed for one address and one topic. The other shapes use smaller limits below. */
export const SETTLEMENT_LOG_WINDOW = 10_000_000;
/** The default per-RPC timeout. */
export const SETTLEMENT_LOG_TIMEOUT_MS = 8_000;

const SHAPE_LIMITS = Object.freeze({
  oneAddressOneTopic: 10_000_000,
  oneAddressTwoTopics: 100_000,
  severalAddresses: 100_000,
  noAddress: 30_000,
});
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_RETRIES = 2;
const DEFAULT_MIN_WINDOW = 1_000;

const bad = (field) => new SdkError("bad-input", { field });
const failed = (why, providers = []) =>
  new SdkError("recovery-failed", {
    stage: "logs",
    why,
    ...(providers.length ? { providers } : {}),
  });

// A range refusal is an internal signal only. It is deliberately not an `SdkError`: it never crosses the public
// boundary, so it cannot become an unregistered error code. `readRange` turns it into a split or a named
// `recovery-failed`.
class RangeTooWide extends Error {
  constructor(providers = [], limit = null) {
    super("range-too-wide");
    this.name = "RangeTooWide";
    this.providers = providers;
    this.limit = limit;
  }
}

class ProviderFailure extends Error {
  constructor(providers = []) {
    super("providers");
    this.name = "ProviderFailure";
    this.providers = providers;
  }
}

const isHexBlock = (value) => typeof value === "string" && HEX_BLOCK_RE.test(value);

const blockTag = (value, fallback, field) => {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return "0x" + value.toString(16);
  if (typeof value === "string" && (HEX_BLOCK_RE.test(value) || TAG_RE.test(value))) return value;
  throw bad(field);
};

const blockNumber = (value) => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (isHexBlock(value)) {
    const number = Number(BigInt(value));
    return Number.isSafeInteger(number) ? number : null;
  }
  return null;
};

const topicCount = (topics) =>
  topics.reduce((count, topic) => {
    if (topic === null) return count;
    return count + (Array.isArray(topic) ? topic.length : 1);
  }, 0);

/**
 * The public provider limit for this filter shape. A single address with one topic gets the 10M span; every
 * other shape is bounded by the table in the issue. A caller may lower the span with `maxWindow`, never raise it.
 */
const shapeLimit = (filter) => {
  const addresses =
    filter.address === undefined ? [] : Array.isArray(filter.address) ? filter.address : [filter.address];
  if (addresses.length === 0) return SHAPE_LIMITS.noAddress;
  if (addresses.length > 1) return SHAPE_LIMITS.severalAddresses;
  return topicCount(filter.topics) > 1 ? SHAPE_LIMITS.oneAddressTwoTopics : SHAPE_LIMITS.oneAddressOneTopic;
};

const failureOf = (url, method, outcome = {}) => ({
  url,
  method,
  ...(outcome.status === undefined ? {} : { status: outcome.status }),
  ...(outcome.code === undefined ? {} : { code: outcome.code }),
  ...(outcome.message === undefined ? {} : { message: String(outcome.message) }),
  ...(outcome.data === undefined ? {} : { data: outcome.data }),
});

const providerWords = (failure) => {
  const message = String(failure.message || "");
  const data = failure.data;
  if (data === undefined || data === null || data === "") return message;
  let extra = "";
  if (typeof data === "string") extra = data;
  else {
    try {
      extra = JSON.stringify(data);
    } catch {
      /* an unreadable provider detail is not a refusal */
    }
  }
  return extra ? `${message} ${extra}` : message;
};

const rangeFailure = (failure) => {
  const message = providerWords(failure);
  if (
    Number(failure.code) === -32005 &&
    !/rate|too many requests|busy|retry|request limit|limit reached/i.test(message)
  )
    return true;
  return /(?:block\s*range|range\s+too|too\s+many\s+(?:blocks|results)|more\s+than\s+\d+\s+results|too\s+wide|maximum.*(?:block|range)|max\s*results|response\s+size|narrow the block range|exceed(?:s|ed)?\s+(?:the\s+)?(?:range|maximum|max))/i.test(
    message,
  );
};

/** The span a provider names in its refusal, when it names one. */
const namedLimit = (failure) => {
  const text = providerWords(failure);
  const patterns = [
    /only (\d+) (?:blocks )?are allowed/i,
    /ranges over (\d+) blocks are not supported/i,
    /limit(?:ed)? (?:to )?(\d+) (?:blocks|results)/i,
    /maximum\s+(?:block\s+)?range\s*:?\s*(\d+)/i,
    /maximum\s+(\d+)\s+blocks?\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const limit = Number(match[1]);
    if (Number.isSafeInteger(limit) && limit > 0) return limit;
  }
  return null;
};

const busyFailure = (failure) => {
  const status = Number(failure.status);
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  if (Number(failure.code) === 429) return true;
  if (Number(failure.code) === -32005) return true;
  return /rate limit|too many requests|busy|timeout|timed out|temporarily unavailable|request limit|limit reached|retry/i.test(
    providerWords(failure),
  );
};

const matchesFilter = (log, filter) => {
  if (filter.address !== undefined) {
    const wanted = (Array.isArray(filter.address) ? filter.address : [filter.address]).map((entry) =>
      entry.toLowerCase(),
    );
    if (!wanted.includes(String(log.address || "").toLowerCase())) return false;
  }
  const topics = Array.isArray(log.topics) ? log.topics : [];
  for (let index = 0; index < filter.topics.length; index++) {
    const wanted = filter.topics[index];
    if (wanted === null) continue;
    const actual = String(topics[index] || "").toLowerCase();
    if (Array.isArray(wanted)) {
      if (!wanted.some((entry) => entry.toLowerCase() === actual)) return false;
    } else if (wanted.toLowerCase() !== actual) {
      return false;
    }
  }
  return true;
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Build the `evmLogs` seam used by the recovery readers.
 *
 * `rpcs` are tried in order for one span. A busy or timed-out provider is asked again with a short backoff; a
 * range refusal is split at the next provider. A single block refused by every RPC falls back to
 * `eth_getBlockReceipts`, requested by block number only, and the same address/topic filters are applied locally.
 * If no provider can complete the evidence, the reader throws: an incomplete answer is unknown, never an empty
 * list. `request.onSpan(fromBlock, toBlock)` reports every completed span, so a screen can draw a progress bar.
 */
export function createSettlementLogReader(options = {}) {
  const rpcs = options.rpcs;
  const fetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  const timeoutMs = options.timeoutMs === undefined ? SETTLEMENT_LOG_TIMEOUT_MS : options.timeoutMs;
  const configuredWindow = options.maxWindow;
  const minWindow = options.minWindow === undefined ? DEFAULT_MIN_WINDOW : options.minWindow;
  const concurrency = options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency;
  const retries = options.retries === undefined ? DEFAULT_RETRIES : options.retries;
  const configuredMaxRequests = options.maxRequests;
  const pause = options.pause === undefined ? wait : options.pause;

  if (!Array.isArray(rpcs) || rpcs.length === 0 || rpcs.some((url) => typeof url !== "string" || !url)) {
    throw bad("rpcs");
  }
  if (typeof fetchImpl !== "function") throw bad("fetchImpl");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw bad("timeoutMs");
  if (configuredWindow !== undefined && (!Number.isSafeInteger(configuredWindow) || configuredWindow <= 0)) {
    throw bad("maxWindow");
  }
  if (!Number.isSafeInteger(minWindow) || minWindow <= 0) throw bad("minWindow");
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) throw bad("concurrency");
  if (!Number.isSafeInteger(retries) || retries < 0) throw bad("retries");
  if (
    configuredMaxRequests !== undefined &&
    (!Number.isSafeInteger(configuredMaxRequests) || configuredMaxRequests <= 0)
  ) {
    throw bad("maxRequests");
  }
  if (typeof pause !== "function") throw bad("pause");

  const requestProvider = async (url, method, params, budget = null) => {
    if (budget) {
      budget.requests += 1;
      if (budget.requests > budget.max) {
        throw failed("too-many-requests", [{ url, method, message: "request cap" }]);
      }
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { failure: failureOf(url, method, { message: error && error.message ? error.message : "no answer" }) };
    }
    if (!response || !response.ok) {
      return {
        failure: failureOf(url, method, {
          status: response && response.status,
          message: "HTTP " + (response && response.status),
        }),
      };
    }
    let body;
    try {
      body = await response.json();
    } catch {
      return { failure: failureOf(url, method, { status: response.status, message: "bad JSON" }) };
    }
    if (body && body.error) {
      return {
        failure: failureOf(url, method, {
          status: response.status,
          code: body.error.code,
          message: body.error.message || "provider error",
          data: body.error.data,
        }),
      };
    }
    if (body === null || body === undefined) {
      return { failure: failureOf(url, method, { status: response.status, message: "empty answer" }) };
    }
    return { body };
  };

  const askProvider = async (url, method, params, budget = null) => {
    let last = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const outcome = await requestProvider(url, method, params, budget);
      if (outcome.body !== undefined) return outcome;
      last = outcome.failure;
      if (rangeFailure(last) || !busyFailure(last) || attempt === retries) return outcome;
      await pause(1_000 * 2 ** attempt);
    }
    return { failure: last };
  };

  const readFromProviders = async (filter, budget = null) => {
    const failures = [];
    let refusedWidth = false;
    let limit = null;
    for (const url of rpcs) {
      const outcome = await askProvider(url, "eth_getLogs", [filter], budget);
      if (outcome.body !== undefined) {
        if (Array.isArray(outcome.body.result)) return outcome.body.result;
        failures.push(failureOf(url, "eth_getLogs", { message: "logs are not a list" }));
        continue;
      }
      failures.push(outcome.failure);
      if (rangeFailure(outcome.failure)) {
        refusedWidth = true;
        const named = namedLimit(outcome.failure);
        if (named !== null && (limit === null || named < limit)) limit = named;
      }
    }
    if (refusedWidth) throw new RangeTooWide(failures, limit);
    throw new ProviderFailure(failures);
  };

  const readHead = async () => {
    for (const url of rpcs) {
      const outcome = await askProvider(url, "eth_blockNumber", []);
      if (outcome.body !== undefined && isHexBlock(outcome.body.result)) {
        const number = Number(BigInt(outcome.body.result));
        if (Number.isSafeInteger(number)) return number;
      }
    }
    return null;
  };

  const readBlockReceipts = async ({ block, filter }) => {
    const failures = [];
    for (const url of rpcs) {
      const outcome = await askProvider(url, "eth_getBlockReceipts", [block]);
      if (outcome.body !== undefined) {
        if (!Array.isArray(outcome.body.result)) {
          failures.push(failureOf(url, "eth_getBlockReceipts", { message: "receipts are not a list" }));
          continue;
        }
        const logs = [];
        for (const receipt of outcome.body.result) {
          for (const log of Array.isArray(receipt && receipt.logs) ? receipt.logs : []) {
            if (matchesFilter(log, filter)) logs.push(log);
          }
        }
        return logs;
      }
      failures.push(outcome.failure);
    }
    throw failed("block-receipts", failures);
  };

  return async function readLogs(request) {
    if (!request || typeof request !== "object") throw bad("request");
    if (!Array.isArray(request.topics)) throw bad("topics");
    for (const topic of request.topics) {
      if (topic === null) continue;
      if (typeof topic === "string") continue;
      if (Array.isArray(topic) && topic.every((entry) => typeof entry === "string")) continue;
      throw bad("topics");
    }
    const address = request.address;
    if (address !== undefined) {
      const list = Array.isArray(address) ? address : [address];
      if (list.length === 0 || list.some((entry) => typeof entry !== "string" || !ADDRESS_RE.test(entry))) {
        throw bad("address");
      }
    }
    const onSpan = typeof request.onSpan === "function" ? request.onSpan : null;
    // REPORT EACH BLOCK ONCE. Two OrderCreated forms can cover the same range, and a split range can later be
    // reported again as a larger successful read. A progress bar that adds `to - from + 1` must not exceed 100%.
    let covered = [];
    const report = (fromBlock, toBlock) => {
      if (!onSpan) return;
      let pieces = [[fromBlock, toBlock]];
      for (const [coveredFrom, coveredTo] of covered) {
        const next = [];
        for (const [pieceFrom, pieceTo] of pieces) {
          if (coveredTo < pieceFrom || coveredFrom > pieceTo) next.push([pieceFrom, pieceTo]);
          else {
            if (pieceFrom < coveredFrom) next.push([pieceFrom, coveredFrom - 1]);
            if (coveredTo < pieceTo) next.push([coveredTo + 1, pieceTo]);
          }
        }
        pieces = next;
      }
      covered.push([fromBlock, toBlock]);
      covered.sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const interval of covered) {
        const last = merged[merged.length - 1];
        if (last && interval[0] <= last[1] + 1) last[1] = Math.max(last[1], interval[1]);
        else merged.push([interval[0], interval[1]]);
      }
      covered = merged;
      for (const [pieceFrom, pieceTo] of pieces) {
        try {
          onSpan(pieceFrom, pieceTo);
        } catch {
          /* progress is presentation, not correctness */
        }
      }
    };

    const from = blockTag(request.fromBlock, "earliest", "fromBlock");
    const to = blockTag(request.toBlock, "latest", "toBlock");
    const filter = { topics: request.topics };
    if (address !== undefined)
      filter.address = Array.isArray(address) ? address.map((entry) => entry.toLowerCase()) : address.toLowerCase();

    // NUMERIC RANGES CAN BE SPLIT AND COUNTED. A tag range cannot: `earliest` and `latest` are names, not heights.
    // Resolve `latest` once so the reader can report progress and the caller can see the exact range it covered.
    const numericFrom = from === "earliest" ? 0 : blockNumber(from);
    let numericTo = blockNumber(to);
    if (numericTo === null && to === "latest") numericTo = await readHead();
    if (numericFrom === null || numericTo === null) {
      // A provider that cannot answer `eth_blockNumber` still gets the tag request. If that range is refused, it
      // remains a named unknown rather than a raw BigInt error from the split branch.
      const answer = await readFromProviders({ ...filter, fromBlock: from, toBlock: to }).catch((error) => error);
      if (answer instanceof RangeTooWide) throw failed("range-too-wide", answer.providers);
      if (answer instanceof ProviderFailure) throw failed("providers", answer.providers);
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (numericTo < numericFrom) throw bad("toBlock");

    const initialSpan = Math.min(
      configuredWindow === undefined ? shapeLimit(filter) : configuredWindow,
      shapeLimit(filter),
    );
    let span = initialSpan;
    const total = numericTo - numericFrom + 1;
    // A CALLER CANNOT MAKE THE READ UNBOUNDED. The cap follows the work the initial span implies, with room for
    // every provider and its busy retries. A node that names a smaller limit widens the cap when the reader adopts
    // that limit, so a healthy answering node is never cut off by the request budget.
    const plannedRequests = (size) =>
      Math.max(100, Math.ceil(total / size) * rpcs.length * (retries + 1) + concurrency);
    const budget = {
      requests: 0,
      max: configuredMaxRequests === undefined ? plannedRequests(initialSpan) : configuredMaxRequests,
    };
    const widenBudget = (size) => {
      if (configuredMaxRequests !== undefined) return;
      budget.max = Math.max(budget.max, plannedRequests(size));
    };
    const waiting = [];
    for (let at = numericFrom; at <= numericTo; at += span) {
      waiting.push([at, Math.min(numericTo, at + span - 1)]);
    }
    const chunks = [];
    let active = 0;
    let failure = null;
    const waiters = [];
    const wake = () => {
      while (waiters.length) waiters.shift()();
    };
    const enqueue = (start, end) => {
      if (failure) return;
      waiting.push([start, end]);
      wake();
    };

    const readRange = async (start, end) => {
      if (failure) return;
      // A limit learned from one provider applies to the ranges that were queued before it was known.
      if (end - start + 1 > span) {
        for (let at = start; at <= end; at += span) enqueue(at, Math.min(end, at + span - 1));
        return;
      }
      const providerFilter = {
        ...filter,
        fromBlock: blockTag(start, null, "fromBlock"),
        toBlock: blockTag(end, null, "toBlock"),
      };
      try {
        const logs = await readFromProviders(providerFilter, budget);
        report(start, end);
        chunks.push({ start, logs });
      } catch (error) {
        if (error instanceof RangeTooWide) {
          if (start === end) {
            const logs = await readBlockReceipts({ block: providerFilter.fromBlock, filter });
            report(start, end);
            chunks.push({ start, logs });
            return;
          }
          const size = end - start + 1;
          // A provider that names its limit is cheaper to obey than to halve: ask exactly the spans it accepts.
          if (error.limit !== null && error.limit < size) {
            if (error.limit < minWindow) throw failed("range-too-wide", error.providers);
            span = Math.min(span, error.limit);
            widenBudget(span);
            for (let at = start; at <= end; at += error.limit) {
              enqueue(at, Math.min(end, at + error.limit - 1));
            }
            return;
          }
          if (size <= 1) throw failed("range-too-wide", error.providers);
          const middle = Math.floor((start + end) / 2);
          enqueue(start, middle);
          enqueue(middle + 1, end);
          return;
        }
        // A ONE-BLOCK READ THAT STILL FAILS IS THE HARD CASE. The receipts are a second, address-free view of the
        // same block; the caller's filters are applied locally after the provider answers.
        if (start === end) {
          const logs = await readBlockReceipts({ block: providerFilter.fromBlock, filter });
          report(start, end);
          chunks.push({ start, logs });
          return;
        }
        if (error instanceof ProviderFailure) throw failed("providers", error.providers);
        throw error;
      }
    };

    const worker = async () => {
      for (;;) {
        while (!waiting.length && active > 0) {
          await new Promise((resolve) => waiters.push(resolve));
        }
        if (!waiting.length && active === 0) return;
        if (failure) return;
        const [start, end] = waiting.shift();
        active += 1;
        try {
          await readRange(start, end);
        } catch (error) {
          failure = failure || error;
          waiting.length = 0;
        } finally {
          active -= 1;
          wake();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, waiting.length || 1) }, worker));
    if (failure) throw failure;
    return chunks.sort((a, b) => a.start - b.start).flatMap((chunk) => chunk.logs);
  };
}

export { ADDRESS_RE as SETTLEMENT_ADDRESS_RE, HEX_BLOCK_RE as SETTLEMENT_BLOCK_RE };
