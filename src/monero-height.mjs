// MONERO HEIGHT SEARCH WITH A BOUNDED NUMBER OF NODE ROUND TRIPS.
//
// The old search read one header per binary-search step from genesis. At a phone's round-trip time that is more
// waiting than the block walk itself. This module first probes a narrow window around the height implied by the
// average block interval; one `get_block_headers_range` answer is enough when the target is recent. A recorded
// timestamp can go backwards when miners' clocks differ, so the range is not discarded for that reason: the
// search takes the last header before the first upward crossing for a start, and the first header after the last
// downward crossing for an end. The old single-header search remains the exact fallback only when the window
// cannot establish the safe side (or no range reader is supplied).
//
// The safe side is part of the result: a start may be lower than the exact answer (more blocks are read), and an
// end may be higher (more blocks are read). It must never be the other way round. A lagging tip is the one apparent
// exception: the exact closed end can sit below a tip whose timestamp is earlier, and the search returns that end
// instead of the tip. That is the exact height, not a lower approximation.
const AVERAGE_BLOCK_SECONDS = 120;
// A RESTRICTED MONEROD REFUSES A HEADER RANGE WIDER THAN 1,000 BLOCKS. The window is therefore bounded by the
// restricted node's limit, not by two days of average blocks: a 2,881-header request was refused and sent every
// recent search back to the old per-header walk.
const RESTRICTED_RANGE_LIMIT = 1000;
const RANGE_HALF_SPAN = RESTRICTED_RANGE_LIMIT / 2;

export function secondsOf(value) {
  // A MISSING BLOCK TIME IS NOT 1970. `Number(null)` is 0, so a reader that answered null used to place an order
  // at the epoch and derive a Monero height from it. Null means "not read": the caller names no-block-time.
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

function normalizedHeader(value, expectedHeight = null) {
  if (!value || typeof value !== "object") return null;
  const height = Number(value.height);
  const timestamp = Number(value.timestamp);
  if (!Number.isSafeInteger(height) || height < 0) return null;
  if (expectedHeight !== null && height !== expectedHeight) return null;
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return null;
  const hash =
    typeof value.hash === "string" && /^[0-9a-f]{64}$/i.test(value.hash.replace(/^0x/i, ""))
      ? value.hash.replace(/^0x/i, "").toLowerCase()
      : null;
  return { height, timestamp, hash };
}

async function readHeader(header, height) {
  if (typeof header !== "function") return null;
  return normalizedHeader(await header(height), height);
}

async function readRange(range, from, to) {
  if (typeof range !== "function") return null;
  const answer = await range(from, to);
  if (!Array.isArray(answer) || !answer.length) return null;
  const headers = [];
  for (const entry of answer) {
    const header = normalizedHeader(entry);
    if (!header) return null;
    headers.push(header);
  }
  // A RANGE THAT OMITS ITS ENDS IS NOT A RANGE. The local decision would otherwise silently search a different
  // interval than the one that was requested.
  if (headers[0].height > from || headers[headers.length - 1].height < to) return null;
  // The heights themselves must be the ordered interval; a re-labeled entry would make a local comparison look
  // authoritative for a height the node did not actually return.
  for (let i = 0; i < headers.length; i += 1) {
    if (headers[i].height !== from + i) return null;
  }
  return headers;
}

/**
 * Find a conservative height for a timestamp.
 *
 * `mode: "start"` returns a height at or below the last block whose timestamp is at or before `target`.
 * `mode: "end"` returns a height at or above the first block whose timestamp is at or after `target`.
 *
 * A range is still usable when its timestamps go backwards. For a start, the height just before the first
 * upward crossing is a safe lower bound; for an end, the height just after the last downward crossing is a safe
 * upper bound. The old exact search decides only when the window has no crossing, so the range cannot establish
 * either side.
 */
async function rangeSearch(target, { mode, top, topHeader, header, range }) {
  if (!Number.isSafeInteger(top) || top < 0 || !topHeader) return null;
  if (mode === "start" && topHeader.timestamp <= target) return { height: top, block: topHeader };
  if (typeof range !== "function" || typeof header !== "function") return null;
  const distance = Math.max(0, topHeader.timestamp - target);
  const estimate = Math.max(0, Math.min(top, top - Math.ceil(distance / AVERAGE_BLOCK_SECONDS)));
  const from = Math.max(0, estimate - RANGE_HALF_SPAN);
  const to = Math.min(top, estimate + RANGE_HALF_SPAN);
  let headers;
  try {
    headers = await readRange(range, from, to);
  } catch {
    return null;
  }
  if (!headers) return null;
  if (mode === "start") {
    // The first header above the target is the earliest place the old monotonic boundary could be. The header
    // before it is at or below the target, and no later header can make the start height rise above this one.
    if (headers[0].timestamp > target) return null;
    let crossing = -1;
    for (let i = 0; i < headers.length; i += 1) {
      if (headers[i].timestamp > target) {
        crossing = i;
        break;
      }
    }
    // The target is after the whole window: the exact answer may be above it, so the old search must decide.
    if (crossing <= 0) return null;
    const found = headers[crossing - 1];
    return { height: found.height, block: found };
  }
  // THE LAST HEADER IS NOT THE WHOLE WINDOW. A lagging tip can be below the target while an earlier block in the
  // same range is at or after it; discarding the range there returned `beyondTip` and widened the sale. Find the
  // first crossing in the range before falling back to the exact search.
  if (headers[headers.length - 1].timestamp < target) {
    for (let i = 0; i < headers.length; i += 1) {
      if (headers[i].timestamp >= target) return { height: headers[i].height, block: headers[i] };
    }
    return null;
  }
  let below = -1;
  for (let i = 0; i < headers.length; i += 1) {
    if (headers[i].timestamp < target) below = i;
  }
  // Every header is at or after the target: the first safe answer is the start of the window.
  if (below < 0) return { height: headers[0].height, block: headers[0] };
  const found = headers[below + 1];
  return { height: found.height, block: found };
}

/**
 * The old exact binary search. It is the fallback and the definition of the safe side when a range is unavailable.
 */
export async function exactHeightAtOrBefore(target, { tip, header, headerTimestamp }) {
  const top = Number(await tip());
  if (!Number.isSafeInteger(top) || top < 0) throw new Error("monero-tip");
  const at = async (height) => {
    if (typeof header === "function") {
      const entry = await readHeader(header, height);
      return entry ? entry.timestamp : null;
    }
    if (typeof headerTimestamp === "function") return secondsOf(await headerTimestamp(height));
    return null;
  };
  const topTime = await at(top);
  if (topTime !== null && topTime <= target) return top;
  let low = 0;
  let high = top;
  const zeroTime = await at(0);
  if (zeroTime !== null && zeroTime > target) return 0;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const timestamp = await at(mid);
    if (timestamp === null) throw new Error("monero-header");
    if (timestamp <= target) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * The start height: the range path when it proves a result, otherwise the exact old search.
 * Returns `{height, block}` so the caller can keep the block hash with the height.
 */
export async function heightAtOrBefore(target, { tip, header, headerTimestamp, range }) {
  const top = Number(await tip());
  if (!Number.isSafeInteger(top) || top < 0) throw new Error("monero-tip");
  const read = async (height) => {
    if (typeof header === "function") {
      const entry = await readHeader(header, height);
      if (!entry) throw new Error("monero-header");
      return entry;
    }
    if (typeof headerTimestamp === "function") {
      const timestamp = secondsOf(await headerTimestamp(height));
      if (timestamp === null) throw new Error("monero-header");
      return { height, timestamp, hash: null };
    }
    throw new Error("monero-header");
  };
  const topHeader = await read(top);
  const ranged = await rangeSearch(target, { mode: "start", top, topHeader, header, range });
  if (ranged) return ranged;
  const height = await exactHeightAtOrBefore(target, { tip: async () => top, header, headerTimestamp });
  return { height, block: await read(height) };
}

/**
 * The end height: the first block at or after `target`; the range path or the exact old search.
 */
export async function heightAtOrAfter(target, { top, topHeader, header, range, headerTimestamp }) {
  const ranged = await rangeSearch(target, { mode: "end", top, topHeader, header, range });
  if (ranged) return ranged;
  let low = 0;
  let high = top;
  const at = async (height) => {
    if (typeof header === "function") {
      const entry = await readHeader(header, height);
      return entry ? entry.timestamp : null;
    }
    if (typeof headerTimestamp === "function") return secondsOf(await headerTimestamp(height));
    return null;
  };
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const timestamp = await at(middle);
    if (timestamp === null) throw new Error("monero-header");
    if (timestamp >= target) high = middle;
    else low = middle + 1;
  }
  if (low === top) return { height: top, block: topHeader, beyondTip: topHeader.timestamp < target };
  if (typeof header === "function") {
    const entry = await readHeader(header, low);
    if (!entry) throw new Error("monero-header");
    return { height: low, block: entry };
  }
  return { height: low, block: null };
}
