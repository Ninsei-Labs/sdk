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
      tip: async () => {
        tipCalls += 1;
        return TOP;
      },
      header: async (height) => {
        headerCalls += 1;
        return header(height);
      },
      range: async (from, to) => {
        rangeCalls += 1;
        return oneRange(from, to);
      },
    });
    check(
      result.height === 2_900 && result.block && result.block.height === 2_900,
      `the recent start height was ${result.height}`,
    );
    check(
      tipCalls + headerCalls + rangeCalls <= 5,
      `the recent start search made ${tipCalls + headerCalls + rangeCalls} round trips`,
    );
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
      range: async (from, to) => {
        rangeCalls += 1;
        return oneRange(from, to);
      },
    });
    check(
      result.height === 2_800 && result.block && result.block.height === 2_800,
      `the recent end height was ${result.height}`,
    );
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
      tip: async () => {
        tipCalls += 1;
        return tip();
      },
      header: async (height) => {
        headerCalls += 1;
        return header(height);
      },
      range: restrictedRange,
    });
    check(
      result.height === 2_900 && tipCalls + headerCalls + rangeCalls <= 5,
      `the restricted start search made ${tipCalls + headerCalls + rangeCalls} round trips and returned ${result.height}`,
    );
    const endHeaderCalls = { count: 0 };
    const endResult = await heightAtOrAfter(BASE + 2_800 * 120, {
      top: TOP,
      topHeader: header(TOP),
      header: async (height) => {
        endHeaderCalls.count += 1;
        return header(height);
      },
      range: restrictedRange,
    });
    check(
      endResult.height === 2_800 && endHeaderCalls.count + rangeCalls <= 5,
      `the restricted end search made ${endHeaderCalls.count + rangeCalls} round trips and returned ${endResult.height}`,
    );
  }

  // THE PUBLIC END READER TAKES THE SAME RANGE PATH. It asks the trusted node for the top header, then one range;
  // the fake daemon counts both so a future binary search cannot silently return here.
  {
    const calls = [];
    const fetch = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : {};
      calls.push({ path: new URL(url).pathname, method: body.method || null });
      const respond = (result) => ({
        ok: true,
        status: 200,
        json: async () => ({ result: { status: "OK", ...result } }),
        clone: () => ({ arrayBuffer: async () => Buffer.from("{}") }),
      });
      if (body.method === "get_info") return respond({ height: TOP + 1, synchronized: true, nettype: "stagenet" });
      if (body.method === "get_block_header_by_height")
        return respond({ block_header: header(Number(body.params.height)) });
      if (body.method === "get_block_headers_range") {
        const from = Number(body.params.start_height);
        const to = Number(body.params.end_height);
        if (to - from > 1_000)
          return {
            ok: false,
            status: 200,
            json: async () => ({ error: { code: -19, message: "Too many block headers requested." } }),
          };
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
    check(
      result.toHeight === 2_800 && result.block && result.block.height === 2_800,
      `the public end reader returned ${result.toHeight}`,
    );
    check(calls.length <= 5, `the public end reader made ${calls.length} requests`);
    notes.push(`public end: ${calls.length} requests`);
  }

  // THE TARGET BEYOND THE TIP IS THE TIP, NOT A MADE-UP LATER HEIGHT.
  {
    const result = await heightAtOrAfter(BASE + (TOP + 10) * 120, {
      top: TOP,
      topHeader: header(TOP),
      header: async (height) => header(height),
      range: async (from, to) => oneRange(from, to),
    });
    check(result.height === TOP && result.beyondTip === true, "a target beyond the tip did not return the tip");
  }

  // A HIGH SPIKE BELOW A LAGGING TIP IS STILL A CLOSED END. The last header is below the target, but an earlier
  // header in the same range is at or after it; the range must not be discarded before that crossing is seen.
  {
    const lateSpike = (height) => {
      let timestamp = BASE + height * 120;
      if (height === 2_600) timestamp = BASE + TOP * 120 + 1;
      if (height === TOP) timestamp = BASE + TOP * 120 - 1;
      return { height, timestamp, hash: HASH(height) };
    };
    const target = BASE + TOP * 120;
    let rangeCalls = 0;
    let headerCalls = 0;
    const ranged = await heightAtOrAfter(target, {
      top: TOP,
      topHeader: lateSpike(TOP),
      header: async (height) => {
        headerCalls += 1;
        return lateSpike(height);
      },
      range: async (from, to) => {
        rangeCalls += 1;
        const out = [];
        for (let height = from; height <= to; height += 1) out.push(lateSpike(height));
        return out;
      },
    });
    check(
      ranged.height === 2_600 && ranged.beyondTip !== true,
      `a crossing below a lagging tip was not used: ${ranged.height}, beyondTip ${ranged.beyondTip}`,
    );
    check(
      headerCalls === 0 && rangeCalls <= 5,
      `the lagging-tip end used ${headerCalls} headers and ${rangeCalls} range calls`,
    );

    // THE PUBLIC END READER TAKES THE SAME PATH. A wrapper regression would otherwise turn this history into an open
    // window even though the range already holds a crossing.
    const calls = [];
    const fetch = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : {};
      calls.push({ path: new URL(url).pathname, method: body.method || null });
      const respond = (result) => ({
        ok: true,
        status: 200,
        json: async () => ({ result: { status: "OK", ...result } }),
        clone: () => ({ arrayBuffer: async () => Buffer.from("{}") }),
      });
      if (body.method === "get_info") return respond({ height: TOP + 1, synchronized: true, nettype: "stagenet" });
      if (body.method === "get_block_header_by_height")
        return respond({ block_header: lateSpike(Number(body.params.height)) });
      if (body.method === "get_block_headers_range") {
        const from = Number(body.params.start_height);
        const to = Number(body.params.end_height);
        return respond({
          headers: await Promise.all(Array.from({ length: to - from + 1 }, (_, index) => lateSpike(from + index))),
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const publicEnd = await recoveryEndHeight({
      node: { url: "https://height.example", operator: "height" },
      t1: target,
      marginSeconds: 0,
      fetch,
    });
    check(
      publicEnd.toHeight === 2_600 &&
        publicEnd.beyondTip === false &&
        publicEnd.block &&
        publicEnd.block.height === 2_600,
      `the public end reader returned ${publicEnd.toHeight}, beyondTip ${publicEnd.beyondTip}`,
    );
    check(calls.length <= 5, `the public lagging-tip end made ${calls.length} requests`);
  }

  // A NON-MONOTONIC HISTORY STILL USES THE RANGE WITH THE SAFE SIDE. The high spike before the target makes the
  // old binary search settle below the target; the low spike after it makes a naive "last header at or below" answer
  // unsafe. The first upward crossing keeps the start at or below the old answer.
  {
    const unsafe = (height) => {
      let timestamp = BASE + height * 120;
      if (height === 2_625) timestamp = BASE + 4_000 * 120;
      if (height === 2_950) timestamp = BASE + 2_800 * 120;
      return { height, timestamp, hash: HASH(height) };
    };
    const target = BASE + 2_900 * 120;
    const exact = await exactHeightAtOrBefore(target, {
      tip,
      headerTimestamp: async (height) => unsafe(height).timestamp,
    });
    let rangeCalls = 0;
    let headerCalls = 0;
    const ranged = await heightAtOrBefore(target, {
      tip,
      header: async (height) => {
        headerCalls += 1;
        return unsafe(height);
      },
      range: async (from, to) => {
        rangeCalls += 1;
        const out = [];
        for (let height = from; height <= to; height += 1) out.push(unsafe(height));
        return out;
      },
    });
    check(
      ranged.height <= exact && ranged.height === 2_624,
      `the non-monotonic start was ${ranged.height}, exact ${exact}`,
    );
    check(
      rangeCalls + headerCalls + 1 <= 5,
      `the non-monotonic start made ${rangeCalls + headerCalls + 1} round trips`,
    );
    // THE BREAKING RUN MUST REDDEN THE SAME CHECK. A copy that takes the last header in the range returns 3,400
    // and rises above the exact answer; this is the guard's load-bearing proof.
    const source = readFileSync(join(ROOT, "src", "monero-height.mjs"), "utf8");
    const anchor = "const found = headers[crossing - 1];";
    if (!source.includes(anchor)) {
      check(false, "the conservative start anchor is missing from the search module");
    } else {
      const dir = mkdtempSync(join(tmpdir(), "height-mutations-"));
      try {
        const copy = join(dir, "monero-height.mjs");
        writeFileSync(copy, source.replace(anchor, "const found = headers[headers.length - 1];"));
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
        check(
          broken.height > exact,
          `the unsafe last-header start did not rise above the exact answer: ${broken.height} vs ${exact}`,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  // A HIGH SPIKE BEFORE THE TARGET DOES NOT LOWER THE END. The last downward crossing keeps the end at or above
  // the old answer even though the range contains a header at or after the target below the boundary.
  {
    const endSpike = (height) => {
      const timestamp = height === 2_800 ? BASE + 2_900 * 120 + 1 : BASE + height * 120;
      return { height, timestamp, hash: HASH(height) };
    };
    const target = BASE + 2_900 * 120;
    const exact = await heightAtOrAfter(target, {
      top: TOP,
      topHeader: endSpike(TOP),
      headerTimestamp: async (height) => endSpike(height).timestamp,
    });
    let rangeCalls = 0;
    const ranged = await heightAtOrAfter(target, {
      top: TOP,
      topHeader: endSpike(TOP),
      header: async (height) => endSpike(height),
      range: async (from, to) => {
        rangeCalls += 1;
        const out = [];
        for (let height = from; height <= to; height += 1) out.push(endSpike(height));
        return out;
      },
    });
    check(ranged.height >= exact.height, `the non-monotonic end ${ranged.height} fell below the exact ${exact.height}`);
    check(rangeCalls <= 5, `the non-monotonic end made ${rangeCalls} range calls`);
    // THE BREAKING RUN MUST REDDEN THE SAME CHECK. A copy that takes the first header in the range returns 2,400
    // and falls below the exact answer; the last-downward-crossing bound is what keeps the end safe.
    const source = readFileSync(join(ROOT, "src", "monero-height.mjs"), "utf8");
    const anchor = "const found = headers[below + 1];";
    if (!source.includes(anchor)) {
      check(false, "the conservative end anchor is missing from the search module");
    } else {
      const dir = mkdtempSync(join(tmpdir(), "height-end-mutations-"));
      try {
        const copy = join(dir, "monero-height.mjs");
        writeFileSync(copy, source.replace(anchor, "const found = headers[0];"));
        const mutant = await import(pathToFileURL(copy).href + "?run=" + Date.now());
        const broken = await mutant.heightAtOrAfter(target, {
          top: TOP,
          topHeader: endSpike(TOP),
          header: async (height) => endSpike(height),
          range: async (from, to) => {
            const out = [];
            for (let height = from; height <= to; height += 1) out.push(endSpike(height));
            return out;
          },
        });
        check(
          broken.height < exact.height,
          `the unsafe first-header end did not fall below the exact answer: ${broken.height} vs ${exact.height}`,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  // REAL HEADERS: THE MIDDLE 800 BLOCKS OF EACH RECORDED RANGE. Every target is a real timestamp, and the old search
  // is run on the same headers. The range path must stay within five round trips and keep the safe side for a start and
  // an end; a fallback shows up as more than five reads.
  {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/height-ranges.json", import.meta.url), "utf8"));
    for (const [network, recorded] of Object.entries(fixture.ranges)) {
      const headers = recorded.headers.map(([height, timestamp]) => ({ height, timestamp, hash: HASH(height) }));
      const byHeight = new Map(headers.map((entry) => [entry.height, entry]));
      const first = headers[0];
      const topHeader = headers[headers.length - 1];
      const timestampAt = (height) =>
        byHeight.get(height)?.timestamp ?? first.timestamp - (first.height - height) * 120;
      const headerAt = (height) =>
        byHeight.get(height) ?? { height, timestamp: timestampAt(height), hash: HASH(height) };
      let maxStartReads = 0;
      let maxEndReads = 0;
      let unsafe = 0;
      for (const targetHeader of headers.slice(100, 901)) {
        let startReads = 0;
        const start = await heightAtOrBefore(targetHeader.timestamp, {
          tip: async () => {
            startReads += 1;
            return topHeader.height;
          },
          header: async (height) => {
            startReads += 1;
            return headerAt(height);
          },
          range: async (from, to) => {
            startReads += 1;
            const out = [];
            for (let height = from; height <= to; height += 1) out.push(headerAt(height));
            return out;
          },
        });
        const exactStart = await exactHeightAtOrBefore(targetHeader.timestamp, {
          tip: async () => topHeader.height,
          headerTimestamp: async (height) => timestampAt(height),
        });
        if (start.height > exactStart) unsafe += 1;
        maxStartReads = Math.max(maxStartReads, startReads);

        let endReads = 0;
        const end = await heightAtOrAfter(targetHeader.timestamp, {
          top: topHeader.height,
          topHeader,
          header: async (height) => {
            endReads += 1;
            return headerAt(height);
          },
          range: async (from, to) => {
            endReads += 1;
            const out = [];
            for (let height = from; height <= to; height += 1) out.push(headerAt(height));
            return out;
          },
        });
        const exactEnd = await heightAtOrAfter(targetHeader.timestamp, {
          top: topHeader.height,
          topHeader,
          headerTimestamp: async (height) => timestampAt(height),
        });
        if (end.height < exactEnd.height) unsafe += 1;
        maxEndReads = Math.max(maxEndReads, endReads + 1);
      }
      check(maxStartReads <= 5, `${network}: a real-header start took ${maxStartReads} round trips`);
      check(maxEndReads <= 5, `${network}: a real-header end took ${maxEndReads} round trips`);
      check(unsafe === 0, `${network}: ${unsafe} real-header answers crossed the safe side`);
      notes.push(`${network}: 801 targets, max start ${maxStartReads}, max end ${maxEndReads}`);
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
        tip,
        headerTimestamp: async (height) => jittered(height).timestamp,
      });
      const start = await heightAtOrBefore(target, {
        tip,
        header: async (height) => jittered(height),
        range,
      });
      check(
        start.height <= exactStart,
        `start ${start.height} rose above the exact ${exactStart} at height ${targetHeight}`,
      );
      const exactEnd = await heightAtOrAfter(target, {
        top: TOP,
        topHeader,
        headerTimestamp: async (height) => jittered(height).timestamp,
      });
      const end = await heightAtOrAfter(target, {
        top: TOP,
        topHeader,
        header: async (height) => jittered(height),
        range,
      });
      check(
        end.height >= exactEnd.height,
        `end ${end.height} fell below the exact ${exactEnd.height} at height ${targetHeight}`,
      );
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
