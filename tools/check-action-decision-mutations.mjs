#!/usr/bin/env node
// BREAKING RUNS FOR THE ACTION DECISION. Each case damages one load-bearing boundary, runs the table and requires
// the table's own message. A guard without a breaking run is decoration.
//
// Run: node tools/run-mutations-isolated.mjs tools/check-action-decision-mutations.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(ROOT, "src", "action-decision.mjs");
const hash = (text) => createHash("sha256").update(text).digest("hex");
const original = readFileSync(source, "utf8");
const cases = [
  {
    name: "the late refund opens after t1 instead of at t1",
    from: 'if (blockTimeSec >= t1) return answer("refund", "late-refund");',
    to: 'if (blockTimeSec > t1) return answer("refund", "late-refund");',
    wants: "a read block at t1 opens the late refund",
  },
  {
    name: "the device clock no longer closes the early refund",
    from: 'if (closingNow >= earlyRefundClosesAt) return answer("none", "refund-margin");',
    to: 'if (false) return answer("none", "refund-margin");',
    wants: "a device clock 200 s ahead closes the early refund",
  },
  {
    name: "the sale send deadline accepts its boundary second",
    from: 'if (blockTimeSec < sendClosesAt && closingNow < sendClosesAt) return answer("sendXmr", "send-window", sendClosesAt);',
    to: 'if (blockTimeSec <= sendClosesAt && closingNow <= sendClosesAt) return answer("sendXmr", "send-window", sendClosesAt);',
    wants: "the deadline second is not a send",
  },
  {
    name: "an unmarked claim accepts any arrived verdict",
    from: 'if (arrival.amountComparison !== "exact") return false;',
    to: "if (false) return false;",
    wants: "an arrived verdict without its comparison cannot claim",
  },
  {
    name: "an overpayment without its excess widens the band",
    from: '(arrival.amountComparison !== "over" || overage > 0n) &&',
    to: "true &&",
    wants: "an overpayment verdict without a positive excess opens no claim (null)",
  },
  {
    name: "one operator stands in for the required quorum",
    from: "if (payment && payment.operators >= requiredOperators)",
    to: "if (payment && payment.operators >= 1)",
    wants: "two operators cannot stand in for a three-operator quorum",
  },
  {
    name: "a txid without an output is payment evidence",
    from: "if (!txid || !outputs.length) return null;",
    to: "if (!txid) return null;",
    wants: "a txid without an output is not a payment",
  },
  {
    name: "a short or locked refund counts only the block time",
    from: "if (closingNow < earlyRefundClosesAt)",
    to: "if (blockTimeSec < earlyRefundClosesAt)",
    wants: "short: a device clock at the closing second closes the early refund",
  },
  {
    name: "an unmarked sale claim counts only the block time",
    from: 'if (closingNow < claimClosesAt) return answer("claim", "claim-proof", claimClosesAt);',
    to: 'if (blockTimeSec < claimClosesAt) return answer("claim", "claim-proof", claimClosesAt);',
    wants: "unmarked sale: a device clock at the closing second closes the claim",
  },
  {
    name: "the short or locked refund accepts its closing second",
    from: "if (closingNow < earlyRefundClosesAt)",
    to: "if (closingNow <= earlyRefundClosesAt)",
    wants: "short: the closing second is not an early refund",
  },
  {
    name: "the unmarked sale claim accepts its closing second",
    from: 'if (closingNow < claimClosesAt) return answer("claim", "claim-proof", claimClosesAt);',
    to: 'if (closingNow <= claimClosesAt) return answer("claim", "claim-proof", claimClosesAt);',
    wants: "unmarked sale: the closing second is not a claim",
  },
  {
    name: "every closing window counts only the device time",
    from: "const closingNow = Math.max(blockTimeSec, deviceTimeSec);",
    to: "const closingNow = deviceTimeSec;",
    wants: "short: a block at the closing second closes the early refund",
  },
  {
    name: "the payment refund window ignores the fixed 13 minutes",
    from: "const paymentRefundOpensAt = Math.max(readyBy - refundLeadSec, readyBy - ACTION_DECISION_DEFAULTS.refundLeadSec);",
    to: "const paymentRefundOpensAt = readyBy - refundLeadSec;",
    wants: "T-1700 with a client window of 1740 s waits for confirmations",
  },
  {
    name: "the payment refund ignores the protective margin",
    from: "if (blockTimeSec >= paymentRefundOpensAt && closingNow < earlyRefundClosesAt) {",
    to: "if (blockTimeSec >= paymentRefundOpensAt) {",
    wants: "T-180 with 1 of 10 waits for confirmations as before",
  },
  {
    name: "a payment on its way is not named in the refund answer",
    from: 'payment: poolOnly ? "pool" : partial ? "partly-confirming" : "confirming",',
    to: 'payment: "confirming",',
    wants: "partly confirming payment",
  },
  {
    name: "a payment on its way is not given the warning-window refund",
    from: "if (paymentOnItsWay) {",
    to: "if (false) {",
    wants: "the refund names the confirming payment",
  },
  {
    name: "an unagreed transfer is named as payment on its way",
    from: 'transfer && typeof transfer === "object" && transfer.agreed !== false',
    to: 'transfer && typeof transfer === "object"',
    wants: "an unagreed transfer is not named as payment on its way",
  },
  {
    name: "the top-level count ignores an unknown waiting count",
    from: "return counts.some((count) => count === null) ? null : Math.min(...counts);",
    to: "return counts.filter((count) => count !== null).length ? Math.min(...counts.filter((count) => count !== null)) : null;",
    wants: "the top-level count is unknown when any waiting part has no count",
  },
];
const fail = (message) => {
  console.log("  FAIL  " + message);
  process.exitCode = 1;
};
const okay = (message) => console.log("  ok    " + message);
let failed = false;

for (const item of cases) {
  const normalized = original.replace(/\r\n/g, "\n");
  const mutated = normalized.replace(item.from, item.to);
  if (mutated === normalized) {
    fail(item.name + ": the anchor was not found");
    failed = true;
    continue;
  }
  try {
    writeFileSync(source, mutated, "utf8");
    let text = "";
    try {
      text = execFileSync(process.execPath, [join(ROOT, "tools", "check-action-decision.mjs")], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      fail(item.name + ": the table stayed green");
      failed = true;
    } catch (error) {
      text = `${error.stdout || ""}${error.stderr || ""}`;
      if (text.includes(item.wants)) okay(item.name + " reddens with " + item.wants);
      else {
        fail(item.name + ": red without " + JSON.stringify(item.wants));
        failed = true;
      }
    }
  } finally {
    writeFileSync(source, original, "utf8");
  }
}

if (hash(readFileSync(source, "utf8")) !== hash(original)) {
  fail("src/action-decision.mjs was not restored byte for byte");
  failed = true;
} else {
  okay("source restored byte for byte");
}
if (failed) process.exit(1);
console.log("action decision mutations: " + (cases.length + 1) + " checks passed.");
