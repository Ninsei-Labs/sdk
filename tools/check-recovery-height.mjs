#!/usr/bin/env node
// THE MONERO HEIGHT SEARCH: FEW ROUND TRIPS, WITH THE SAFE SIDE KEPT.
//
// A real Monero block time is not a perfect 120 seconds, so the range path is a window around an estimate. The old
// exact single-header search remains the fallback whenever the window cannot prove the answer. These cases pin the
// request count for a recent target and the safe relation on a non-monotonic history.
import { exactHeightAtOrBefore, heightAtOrBefore, heightAtOrAfter } from "../src/monero-height.mjs";
import { recoveryEndHeight } from "../src/xmr-arrival.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const BASE = 1_700_000_000;
const TOP = 3_000;
const HASH = (height) => height.toString(16).padStart(64, "0");
const header = (height) => ({ height, timestamp: BASE + height * 120, hash: HASH(height) });
const tip = async () => TOP;
const oneRange = async (from, to) => {
  const out = [];
  for (let height = from; height <= to; height += 1) out.push(header(height));
  return out;
};

export const recoveryHeightCheck = async () => {
  const problems = [];
  const notes = [];
  let checks = 0;
  const check = (condition, message) => {
    checks += 1;
    if (!condition) problems.push(message);
  };

// A SWAP MADE TODAY: the start is found by one range, not by a binary search over the whole chain.
{
  let tipCalls = 0;
  let headerCalls = 0;
  let rangeCalls = 0;
  const result = await heightAtOrBefore(BASE + 2_900 * 120, {
    tip: async () => { tipCalls += 1; return TOP; },
    header: async (height) => { headerCalls += 1; return header(height); },
    range: async (from, to) => { rangeCalls += 1; return oneRange(from, to); },
  });
  check(result.height === 2_900 && result.block && result.block.height === 2_900,
    `the recent start height was ${result.height}`);
  check(tipCalls + headerCalls + rangeCalls <= 5,
    `the recent start search made ${tipCalls + headerCalls + rangeCalls} round trips`);
  notes.push(`recent start: ${tipCalls} tip, ${headerCalls} header, ${rangeCalls} range`);
}

// A CLOSED WINDOW: the end is found by one range, not by a binary search from zero.
{
  let rangeCalls = 0;
  const topHeader = header(TOP);
  const result = await heightAtOrAfter(BASE + 2_800 * 120, {
    top: TOP,
    topHeader,
    header: async (height) => header(height),
    range: async (from, to) => { rangeCalls += 1; return oneRange(from, to); },
  });
  check(result.height === 2_800 && result.block && result.block.height === 2_800,
    `the recent end height was ${result.height}`);
  check(rangeCalls <= 5, `the recent end search made ${rangeCalls} range calls`);
  notes.push(`recent end: ${rangeCalls} range`);
}

// A RESTRICTED NODE REFUSES A RANGE WIDER THAN 1,000 BLOCKS. The search must stay under that limit instead of
// asking for two days and falling back to the old per-header walk.
{
  let rangeCalls = 0;
  let tipCalls = 0;
  let headerCalls = 0;
  const restrictedRange = async (from, to) => {
    rangeCalls += 1;
    if (to - from > 1_000) throw new Error("Too many block headers requested");
    return oneRange(from, to);
  };
  const result = await heightAtOrBefore(BASE + 2_900 * 120, {
    tip: async () => { tipCalls += 1; return tip(); },
    header: async (height) => { headerCalls += 1; return header(height); },
    range: restrictedRange,
  });
  check(result.height === 2_900 && tipCalls + headerCalls + rangeCalls <= 5,
    `the restricted start search made ${tipCalls + headerCalls + rangeCalls} round trips and returned ${result.height}`);
  const endHeaderCalls = { count: 0 };
  const endResult = await heightAtOrAfter(BASE + 2_800 * 120, {
    top: TOP, topHeader: header(TOP),
    header: async (height) => { endHeaderCalls.count += 1; return header(height); },
    range: restrictedRange,
  });
  check(endResult.height === 2_800 && endHeaderCalls.count + rangeCalls <= 5,
    `the restricted end search made ${endHeaderCalls.count + rangeCalls} round trips and returned ${endResult.height}`);
}

// THE PUBLIC END READER TAKES THE SAME RANGE PATH. It asks the trusted node for the top header, then one range;
// the fake daemon counts both so a future binary search cannot silently return here.
{
  const calls = [];
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ path: new URL(url).pathname, method: body.method || null });
    const respond = (result) => ({ ok: true, status: 200, json: async () => ({ result }), clone: () => ({ arrayBuffer: async () => Buffer.from("{}") }) });
    if (body.method === "get_info") return respond({ height: TOP + 1, synchronized: true, nettype: "stagenet" });
    if (body.method === "get_block_header_by_height") return respond({ block_header: header(Number(body.params.height)) });
    if (body.method === "get_block_headers_range") {
      const from = Number(body.params.start_height);
      const to = Number(body.params.end_height);
      if (to - from > 1_000) return { ok: false, status: 200, json: async () => ({ error: { code: -19, message: "Too many block headers requested." } }) };
      return respond({ headers: await oneRange(from, to) });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const result = await recoveryEndHeight({
    node: { url: "https://height.example", operator: "height" },
    t1: BASE + 2_800 * 120,
    marginSeconds: 0,
    fetch,
  });
  check(result.toHeight === 2_800 && result.block && result.block.height === 2_800,
    `the public end reader returned ${result.toHeight}`);
  check(calls.length <= 5, `the public end reader made ${calls.length} requests`);
  notes.push(`public end: ${calls.length} requests`);
}

// THE TARGET BEYOND THE TIP IS THE TIP, NOT A MADE-UP LATER HEIGHT.
{
  const result = await heightAtOrAfter(BASE + (TOP + 10) * 120, {
    top: TOP, topHeader: header(TOP), header: async (height) => header(height),
    range: async (from, to) => oneRange(from, to),
  });
  check(result.height === TOP && result.beyondTip === true, "a target beyond the tip did not return the tip");
}

// A NON-MONOTONIC HISTORY FALLS BACK TO THE EXACT SEARCH. The spike is deliberately placed where the range would
// return a height above the exact answer: without the monotonic check this fixture is unsafe.
{
  const unsafe = (height) => {
    const timestamp = height === 2_625 ? BASE + 4_000 * 120 : BASE + height * 120;
    return { height, timestamp, hash: HASH(height) };
  };
  const target = BASE + 2_900 * 120;
  const exact = await exactHeightAtOrBefore(target, {
    tip, headerTimestamp: async (height) => unsafe(height).timestamp,
  });
  const ranged = await heightAtOrBefore(target, {
    tip,
    header: async (height) => unsafe(height),
    range: async (from, to) => {
      const out = [];
      for (let height = from; height <= to; height += 1) out.push(unsafe(height));
      return out;
    },
  });
  check(ranged.height === exact && ranged.height < 2_900,
    `the non-monotonic fallback was ${ranged.height}, exact ${exact}`);
  // THE BREAKING RUN MUST REDDEN THE SAME CHECK. A copy without `monotonic()` returns the late low block and would
  // make a start above the exact answer; this is the guard's load-bearing proof.
  const source = readFileSync(join(ROOT, "src", "monero-height.mjs"), "utf8");
  const anchor = "if (!headers || !monotonic(headers)) return null;";
  if (!source.includes(anchor)) {
    check(false, "the monotonicity anchor is missing from the search module");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "height-teeth-"));
    try {
      const copy = join(dir, "monero-height.mjs");
      writeFileSync(copy, source.replace(anchor, "if (!headers) return null;"));
      const mutant = await import(pathToFileURL(copy).href + "?run=" + Date.now());
      const broken = await mutant.heightAtOrBefore(target, {
        tip,
        header: async (height) => unsafe(height),
        range: async (from, to) => {
          const out = [];
          for (let height = from; height <= to; height += 1) out.push(unsafe(height));
          return out;
        },
      });
      check(broken.height > exact,
        `removing the monotonicity check did not produce the unsafe height: ${broken.height} vs ${exact}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// THE SAFE SIDE IS A TABLE, NOT ONE HAPPY PATH. A jittered but monotonic history is read through both paths; a start
// must not rise above the exact answer and an end must not fall below it.
{
  const jittered = (height) => ({
    height,
    timestamp: BASE + height * 120 + Math.floor(height / 17),
    hash: HASH(height),
  });
  const topHeader = jittered(TOP);
  const range = async (from, to) => {
    const out = [];
    for (let height = from; height <= to; height += 1) out.push(jittered(height));
    return out;
  };
  for (const targetHeight of [2_900, 2_500, 1_500, 500, 10]) {
    const target = jittered(targetHeight).timestamp;
    const exactStart = await exactHeightAtOrBefore(target, {
      tip, headerTimestamp: async (height) => jittered(height).timestamp,
    });
    const start = await heightAtOrBefore(target, {
      tip, header: async (height) => jittered(height), range,
    });
    check(start.height <= exactStart,
      `start ${start.height} rose above the exact ${exactStart} at height ${targetHeight}`);
    const exactEnd = await heightAtOrAfter(target, {
      top: TOP, topHeader, headerTimestamp: async (height) => jittered(height).timestamp,
    });
    const end = await heightAtOrAfter(target, {
      top: TOP, topHeader, header: async (height) => jittered(height), range,
    });
    check(end.height >= exactEnd.height,
      `end ${end.height} fell below the exact ${exactEnd.height} at height ${targetHeight}`);
  }
}

// A RANGE THAT DOES NOT COVER ITS ENDS IS NOT USED. The caller gets the exact result, not a locally guessed one.
{
  const result = await heightAtOrBefore(BASE + 2_900 * 120, {
    tip,
    header: async (height) => header(height),
    range: async (from, to) => [header(from), header(to - 1)],
  });
  check(result.height === 2_900, `a short range changed the start height: ${result.height}`);
}

  return {
    note: `${checks} checks: the range search keeps the round-trip budget and the exact fallback`,
    problems,
    notes,
  };
};
