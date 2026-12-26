#!/usr/bin/env node
// THE BREAKING RUNS FOR THE GUARDS THAT TOUCH MONEY. Each case changes one guard, boundary or constant in a source copy, runs the
// named check, and requires it to redden with its own reason. Every source file is restored byte for byte.
//
// Run: node tools/check-guard-mutations.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const read = (file) => readFileSync(join(ROOT, file), "utf8");

const guard = (check) => {
  try {
    const stdout = execFileSync(process.execPath, [join(ROOT, "tools", "check.mjs"), "--only=" + check], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return { code: 0, text: stdout.toString() };
  } catch (error) {
    return { code: error.status ?? 1, text: `${error.stdout || ""}${error.stderr || ""}`.toString() };
  }
};

const cases = [
  // Remove each request pair separately; a different refusal must not stand in for the named field.
  ...[
    ["chainId", "String(order.chainId)"],
    ["locker", "order.locker"],
    ["claimer", "order.claimer"],
    ["readyBy", "String(order.readyBy)"],
    ["t1", "String(order.t1)"],
    ["salt", "order.salt"],
    ["claimTip", "String(terms.claimTip)"],
    ["provider", "terms.maker"],
    ["registry", "terms.registry"],
  ].map(([field, expression]) => ({
    check: "relay-http",
    source: "src/relayQuote.mjs",
    name: `the signed ${field} request binding is removed`,
    from: `    ["${field}", ${expression}],`,
    to: "",
    wants: `signed field ${field}`,
  })),
  // The ETH side is a floor on a bid and exact on an ask; v4 no longer keeps it in the signed request pairs.
  {
    check: "relay-http",
    source: "src/relayQuote.mjs",
    name: "the signed amount request binding is removed",
    from: "if (bid ? quoteAmount < floor : quoteAmount !== floor) {",
    to: "if (false) {",
    wants: "signed field amount",
  },
  {
    check: "relay-http",
    source: "src/relayQuote.mjs",
    name: "the envelope factory binding is removed",
    from: "if (!same(payload.factory, request.terms.order.factory))",
    to: "if (false)",
    wants: "signed field factory",
  },
  {
    check: "dleq-vectors",
    source: "engine/atomic/dleq2.js",
    name: "the subject subgroup check is removed",
    from: 'if (!torsionFree(curves.B, XB)) return { ok: false, reason: "proof: XB is not in the prime-order subgroup" };',
    to: "",
    wants: "order-2 XB did not get its subgroup refusal",
  },
  {
    check: "dleq-vectors",
    source: "engine/atomic/dleq2.js",
    name: "the secp256k1 knowledge proof is removed",
    from: 'if (!verifyKnowledge(curves.A, XA, proof.pokA, context, "A"))\n          return { ok: false, reason: "proof: the secp256k1 knowledge proof did not verify" };',
    to: "",
    wants: "a proof without pokA was accepted",
  },
  {
    check: "dleq-vectors",
    source: "engine/atomic/dleq2.js",
    name: "the ed25519 knowledge proof is removed",
    from: 'if (!verifyKnowledge(curves.B, XB, proof.pokB, context, "B"))\n          return { ok: false, reason: "proof: the ed25519 knowledge proof did not verify" };',
    to: "",
    wants: "a proof without pokB was accepted",
  },
  {
    check: "dleq-vectors",
    source: "engine/atomic/dleq2.js",
    name: "the pure-multiple knowledge guard is disabled",
    from: "if (requireKnowledge) {",
    to: "if (false) {",
    wants: "the knowledge proofs accepted a pure-multiple proof",
  },
  {
    check: "uniswapx-refusal",
    source: "src/legs/uniswapx.mjs",
    name: "the status read accepts the first returned order",
    from: 'const matches = orders.filter(\n    (o) => o && String(o.orderHash || "").toLowerCase() === String(orderHash).toLowerCase(),\n  );',
    to: "const matches = orders;",
    wants: "another order hash",
  },
  {
    check: "uniswap-relay-refusal",
    source: "src/legs/uniswaprelay.mjs",
    name: "the reactor address is ignored",
    from: '&& String(log.address || "").toLowerCase() === expectedAddress && log.removed !== true',
    to: "&& log.removed !== true",
    wants: "a foreign reactor address",
  },
  {
    check: "uniswap-relay-refusal",
    source: "src/legs/uniswaprelay.mjs",
    name: "a removed event is accepted",
    from: " && log.removed !== true",
    to: "",
    wants: "a removed event",
  },
  {
    check: "fees",
    source: "engine/evm/fees.js",
    name: "the buy fee is omitted from funding",
    from: "totalWei: feeOnTop ? amount + fee : amount",
    to: "totalWei: amount",
    wants: "fee roles and wei",
  },
  {
    check: "fees",
    source: "engine/evm/fees.js",
    name: "the fee cap rejects its boundary",
    from: "bps > BigInt(MAX_FEE_BPS)",
    to: "bps >= BigInt(MAX_FEE_BPS)",
    wants: "fee rate must be an integer from 0 to 200",
  },
  {
    check: "arrival-consensus",
    source: "src/xmr-arrival.mjs",
    name: "the fastest node supplies confirmations",
    from: "Math.min(...best.nodes.map((r) => r.confirmations))",
    to: "Math.max(...best.nodes.map((r) => r.confirmations))",
    wants: "confirmation boundary",
  },
  {
    check: "arrival-consensus",
    source: "src/xmr-arrival.mjs",
    name: "the confirmation threshold moves by one",
    from: "confirmations < minConfirmations",
    to: "confirmations <= minConfirmations",
    wants: "confirmation boundary",
  },
  {
    check: "recovery-key",
    source: "src/recovery-key.mjs",
    name: "the recovery KDF work factor is weakened",
    from: "export const RECOVERY_KEY_ITER = 600000;\nconst ITER_MIN = 600000;",
    to: "export const RECOVERY_KEY_ITER = 1000;\nconst ITER_MIN = 1000;",
    wants: "recovery KDF work factor",
  },
  {
    check: "recovery-key",
    source: "src/recovery-key.mjs",
    name: "the minimum recovery KDF work factor moves by one",
    from: "const ITER_MIN = 600000;",
    to: "const ITER_MIN = 599999;",
    wants: "weak recovery KDF 599999",
  },
  {
    check: "relay-adapter",
    source: "src/quotes.mjs",
    name: "screening always selects the claimer",
    from: 'side === "bid" ? order.claimer : order.locker',
    to: "order.claimer",
    wants: "ask denylist",
  },
  {
    check: "sweep-adapter",
    source: "src/sweep-fees.mjs",
    name: "an unknown signed fee is omitted",
    from: "if (value === null || value === undefined) return null;",
    to: "if (value === null || value === undefined) continue;",
    wants: "partial signed fee",
  },
  {
    check: "action-state",
    source: "src/swap-flow.mjs",
    name: "the clock guard is removed",
    from: "if (!Number.isSafeInteger(at) || at <= 0) {",
    to: "if (false) {",
    wants: "no clock",
  },
  {
    check: "action-state",
    source: "src/action-decision.mjs",
    name: "the claim deadline margin is removed",
    from: "  claimMarginSec: 60,",
    to: "  claimMarginSec: 0,",
    wants: "inside the t1 margin",
  },
  {
    check: "action-state",
    source: "src/swap-flow.mjs",
    name: "the simulation refusal is removed",
    from: 'if (!reverted) throw error;\n    throw new SdkError("contract-reverted", {',
    to: 'if (true) return;\n    throw new SdkError("contract-reverted", {',
    wants: "simulation",
  },
  {
    check: "action-state",
    source: "src/action-decision.mjs",
    name: "the watched arrival is ignored",
    from: 'if (state === "short") return "short";',
    to: 'if (state === "short") return "unknown";',
    wants: "a short watch verdict",
  },
  {
    check: "action-state",
    source: "src/swap-flow.mjs",
    name: "the refund dry run is removed",
    from: "  await simulateRefundWithoutHalf(escrow, deps);\n",
    to: "",
    wants: "did not dry-run refund(0)",
  },
  {
    check: "sell-start",
    source: "src/swaps.mjs",
    name: "the full-width commitment check is removed",
    from: "const halfProblem = claimerHalfMismatch(quote, own);",
    to: "const halfProblem = null;",
    wants: "low 160 bits",
  },
  {
    check: "sell-start",
    source: "src/swaps.mjs",
    name: "the assembled joint address check is removed",
    from: 'if (assembledText !== String(offer.jointAddress || "").trim()) {',
    to: "if (false) {",
    wants: "valid but different joint address",
  },
  {
    check: "sell-start",
    source: "src/swaps.mjs",
    name: "the quote signature recovery is removed",
    from: "if (!recoveredKey || !sameValue(recoveredKey, quote.quoteKey)) {",
    to: "if (false) {",
    wants: "replaced quote signature",
  },
  {
    check: "sell-start",
    source: "src/swaps.mjs",
    name: "a missing sale lead falls back to a local estimate",
    from: "const leadSec = Number.isFinite(Number(nodeLeadSec)) && Number(nodeLeadSec) > 0 ? Number(nodeLeadSec) : null;",
    to: "const leadSec = Number.isFinite(Number(nodeLeadSec)) && Number(nodeLeadSec) > 0 ? Number(nodeLeadSec) : 60;",
    wants: "a sale without the node's window produced send-xmr",
  },
  {
    check: "sell-start",
    source: "src/swaps.mjs",
    name: "a sale payout keeps the claim tip",
    from: "ethAtoms = payout.guaranteedMinimumWei.toString();",
    to: "ethAtoms = payout.sellerClaimWei.toString();",
    wants: "1 XMR given and 0.994 ETH received",
  },
  {
    check: "sell-start",
    source: "src/swaps.mjs",
    name: "an old sale record falls back to the old wei payAmount",
    from: "  const payAmount = xmrAtomic !== null ? wholeFromAtoms(xmrAtomic, 12) : xmrDisplay;",
    to: "  const payAmount = xmrAtomic !== null ? wholeFromAtoms(xmrAtomic, 12) : num(swap && swap.payAmount);",
    wants: "old wei value",
  },
  {
    check: "sell-start",
    source: "src/swaps.mjs",
    name: "startSell stores the old ETH pay side again",
    from: '          payToken: "XMR",\n          payAmount: Number(quote.xmrAmount) / 1e12,',
    to: "          payToken: order.asset || quote.asset || undefined,\n          payAmount: quote.amount,",
    wants: "the sale record stores XMR as the paid amount",
  },
  {
    check: "sell-watch",
    source: "src/swaps.mjs",
    name: "the claim-open report is removed",
    from: "if (Number.isSafeInteger(readyBy) && Number.isSafeInteger(t1) && at !== null && at >= readyBy) {",
    to: "if (false) {",
    wants: "exact proof path failed",
  },
  {
    check: "claim-sender",
    source: "src/actions.mjs",
    name: "the claim-sender policy is removed",
    from: 'if (from !== to) return { ok: false, code: "bad-input", field: "wallet", why: "not-the-claimer" };',
    to: 'if (false) return { ok: false, code: "bad-input", field: "wallet", why: "not-the-claimer" };',
    wants: "third-party sender",
  },
  {
    check: "funding-receipt",
    source: "engine/evm/funding.js",
    name: "a reverted receipt is no longer reverted",
    from: 'if (status === 0) return { status: "reverted", reason: "status-0" };',
    to: 'if (false) return { status: "reverted", reason: "status-0" };',
    wants: "status 0",
  },
  {
    check: "funding-receipt",
    source: "engine/evm/funding.js",
    name: "a removed OrderCreated log is accepted",
    from: "if (log && log.removed === true) continue;",
    to: "if (false) continue;",
    wants: "removed log verdict",
  },
  {
    check: "funding-receipt",
    source: "engine/evm/funding.js",
    name: "the EIP-150 gas reserve is treated as a contract revert",
    from: 'if (used * 64n >= limit * 63n) return "out-of-gas";',
    to: 'if (used === limit) return "out-of-gas";',
    wants: "a deposit that kept the EIP-150 1/64 reserve is still out-of-gas",
  },
  {
    check: "fees",
    source: "engine/evm/funding.js",
    name: "the funding receipt confirmation depth is ignored",
    from: "if (Number.isFinite(head) && Number.isFinite(at) && head - at + 1 >= need) {",
    to: "if (Number.isFinite(head) && Number.isFinite(at)) {",
    wants: "a receipt that disappears after one poll does not fund the order",
  },
  {
    check: "fees",
    source: "engine/evm/funding.js",
    name: "the funding receipt block hash is not pinned",
    from: "if (sameHash(current, r.blockHash)) return r;",
    to: "return r;",
    wants: "a receipt from a replaced block does not fund the order",
  },
  {
    check: "order-proof",
    source: "engine/atomic/order.js",
    name: "the proof-to-commitment binding is removed",
    from: "if (!provenCommit || low160(provenCommit) !== low160(side.commitHalfClaimer)) {",
    to: "if (false) {",
    wants: "substituted commitment",
  },
  {
    check: "claim-tip",
    source: "src/quotes.mjs",
    name: "the claim-tip ceiling is removed",
    from: "if (tip > ceiling) {",
    to: "if (false) {",
    wants: "too-large",
  },
  {
    check: "relay-http",
    source: "src/relayQuote.mjs",
    name: "the forwarded provider binding is removed",
    from: "if (!same(forwarded.provider, provider)) {",
    to: "if (false) {",
    wants: "a different provider",
  },
  {
    check: "relay-http",
    source: "src/relayQuote.mjs",
    name: "the signed bid locker view point binding is removed",
    from: '  if (side === "bid" && !same(payload.edViewPointLocker, quote.edViewPointLocker)) {\n    throw new SdkError("quote-refused", { step: "answer", why: "view-points" });\n  }',
    to: "",
    wants: "another signed locker view point",
  },
  {
    check: "relay-adapter",
    source: "src/quotes.mjs",
    name: "the registry pin is removed",
    from: "if (pinnedRegistry && !sameText(registry, pinnedRegistry)) {",
    to: "if (false) {",
    wants: "foreign registry",
  },
  {
    check: "relay-adapter",
    source: "src/quotes.mjs",
    name: "a foreign cashier is accepted",
    from: 'if (got !== pin) fail("quote-cashier-mismatch", { step, got: got || null, want: pin });',
    to: 'if (false) fail("quote-cashier-mismatch", { step, got: got || null, want: pin });',
    wants: "foreign cashier",
  },
  {
    check: "refund-if-missing",
    source: "src/swaps.mjs",
    name: "the wallet provider is no longer used as the escrow reader",
    from: 'if (request.wallet && typeof request.wallet.driver === "function") {',
    to: "if (false) {",
    wants: "wallet-only reader did not reach",
  },
  {
    check: "action-state",
    source: "src/swap-flow.mjs",
    name: "the claim's half read moves off the cut",
    from: 'await assertHalfMatchesCommit(escrow, halfClaimer, "commitHalfClaimer", "claim", sameCut);',
    to: 'await assertHalfMatchesCommit(escrow, halfClaimer, "commitHalfClaimer", "claim", deps);',
    wants: "the wallet provider reads used more than one block",
  },
  {
    check: "action-state",
    source: "src/swap-flow.mjs",
    name: "the claim's dry run carries the half again",
    from: 'await assertHalfMatchesCommit(escrow, halfClaimer, "commitHalfClaimer", "claim", sameCut);',
    to: 'await simulateAction(escrow, encodeClaim(halfClaimer), "claim", deps);',
    wants: "read call(s) carried the half",
  },
  {
    check: "action-state",
    source: "src/swap-flow.mjs",
    name: "the local half comparison is removed",
    from: "if (got !== low160Hex(commit)) {",
    to: "if (false) {",
    wants: "with a foreign half",
  },
  {
    check: "relay-claim",
    source: "src/swaps.mjs",
    name: "the relay claim window guard is removed",
    from: "return windowResult(gate.reason, tried);",
    to: "return null;",
    wants: "did not stop before the relay",
  },
  {
    check: "relay-claim",
    source: "src/swaps.mjs",
    name: "an unread escrow is no longer named",
    from: 'throw new SdkError("claim-unknown", {\n            step: "relay-claim",\n            why: "escrow-unread",\n            detail: String((error && error.message) || error).slice(0, 160),\n          });',
    to: 'throw new Error("escrow-unread");',
    wants: "unread escrow",
  },
  {
    check: "key-view",
    source: "src/swaps.mjs",
    name: "the pending salt is no longer canonicalised",
    from: 'saltForResume =\n          rawSaltForResume === null || rawSaltForResume === undefined || rawSaltForResume === ""\n            ? null\n            : recoverySaltOf(rawSaltForResume);',
    to: "saltForResume = rawSaltForResume;",
    wants: "bigint salt retry",
  },
  {
    check: "key-view",
    source: "src/lock.mjs",
    name: "a wallet error after the send is no longer classified",
    from: 'if (walletAsked) throw walletError(error, "lock");',
    to: 'if (false) throw walletError(error, "lock");',
    wants: "lost wallet answer",
  },
  {
    check: "actions-wallet-errors",
    source: "src/actions.mjs",
    name: "the WalletConnect 5000 refusal code is removed",
    from: "    code === 5000 ||\n",
    to: "",
    wants: "5000 with a message that does not name a rejection",
  },
  {
    check: "actions-wallet-errors",
    source: "src/actions.mjs",
    name: "ERR_NETWORK is treated as a caller refusal",
    from: '  "ERR_NETWORK",\n',
    to: "",
    wants: "provider ERR_NETWORK",
  },
  {
    check: "relay-adapter",
    source: "src/config.mjs",
    name: "the cashier is dropped from the network projection",
    from: "    cashier: chain.escrow.cashier || null,",
    to: "",
    wants: "has cashier",
  },
  {
    check: "wallet-balances",
    source: "src/wallet.mjs",
    name: "the balance chain snapshot check is removed",
    from: "if (chainMoved) {",
    to: "if (false) {",
    wants: "a chain change and return during the read",
  },
  {
    check: "wallet-balances",
    source: "src/wallet.mjs",
    name: "the balance account snapshot check is removed",
    from: "if (accountMoved) {",
    to: "if (false) {",
    wants: "an account change between the native and token replies",
  },
  {
    check: "arrival-recovery",
    source: "src/xmr-arrival.mjs",
    name: "an output-key refusal blocks the whole range",
    from: "else if (readRefusals.some(isDerivationRefusal)) {",
    to: "else if (readRefusals.length) { complete = false;",
    wants: "unrelated refused output",
  },
  {
    check: "arrival-recovery",
    source: "src/xmr-arrival.mjs",
    name: "the arrived answer is cut at the signed amount",
    from: 'const laterAnswer = arrivalOuter.state === "over";',
    to: "const laterAnswer = true;",
    wants: "sale-105: the output after the signed amount is counted, available and partly withdrawn when spent",
  },
  {
    check: "arrival-recovery",
    source: "src/xmr-arrival.mjs",
    name: "a later over answer is not cut at the signed amount",
    from: 'const laterAnswer = arrivalOuter.state === "over";',
    to: "const laterAnswer = false;",
    wants: "a payment that arrived after the arrival read is not part of this check",
  },
  {
    check: "action-decision",
    source: "src/action-decision.mjs",
    name: "the split-sale confirmation rule is removed",
    from: "try {\n    return BigInt(arrival.seenAtomic) >= BigInt(arrival.amountAtomic) + BigInt(arrival.shortfallAtomic);\n  } catch {",
    to: "try {\n    return false;\n  } catch {",
    wants: "a split sale whose full amount is still confirming waits",
  },
  // AN UNTRUSTED NODE ANSWER IS NEVER A VERDICT. The four modules that read monerod each carry the refusal; this
  // case removes it from one module at a time and requires the guard to stay red for that read.
  {
    check: "monerod-untrusted",
    source: "src/xmr-arrival.mjs",
    name: "the central untrusted-answer refusal is removed",
    from: 'if (isUntrustedAnswer(answer)) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });',
    to: 'if (false) throw new SdkError("xmr-no-nodes", { node: node.url, why: "untrusted" });',
    wants: "the primary read keeps an untrusted info answer unknown",
  },
  {
    check: "monerod-untrusted",
    source: "src/xmr-arrival.mjs",
    name: "an untrusted header in the withdrawal read is swallowed",
    from: 'if (why === "untrusted" || why === "rpc-status" || why === "busy" || why === "block-ambiguous") throw error;',
    to: 'if (why === "rpc-status" || why === "busy" || why === "block-ambiguous") throw error;',
    wants: "the withdrawal read keeps an untrusted header answer unknown",
  },
  {
    check: "monerod-untrusted",
    source: "src/probes.mjs",
    name: "an untrusted get_info probe answer is accepted",
    from: '  if (body.untrusted === true || (body.result && body.result.untrusted === true)) {\n    return { ok: false, why: "untrusted", ms: Date.now() - started };\n  }\n',
    to: "",
    wants: "the node probe refuses an untrusted get_info answer",
  },
  {
    check: "monerod-untrusted",
    source: "engine/monero/scan.js",
    name: "scanRange accepts an untrusted block answer",
    from: '  if (isUntrustedAnswer(j)) throw new Error("block untrusted: " + height);\n',
    to: "",
    wants: "scanRange marks every block missing for an untrusted block answer",
  },
  {
    check: "monerod-untrusted",
    source: "engine/monero/scan.js",
    name: "scanRange accepts untrusted transactions",
    from: '  if (isUntrustedAnswer(j)) throw new Error("transactions-untrusted");\n',
    to: "",
    wants: "scanRange marks the transaction blocks missing for an untrusted transactions answer",
  },
  // A MONEROD ANSWER WITHOUT status: "OK" IS NEVER EVIDENCE. The status helper is shared; this case weakens it for a
  // missing status, and the following cases remove one transport's gate at a time so each removal reddens its read.
  {
    check: "monerod-status",
    source: "engine/monero/answerStatus.js",
    name: "the shared status helper accepts a missing status",
    from: 'if (status === "OK") return null;',
    to: 'if (status === "OK" || status === null) return null;',
    wants: "the primary read keeps a missing status on info unknown",
  },
  {
    check: "monerod-status",
    source: "src/xmr-arrival.mjs",
    name: "the central status refusal is removed",
    from: "const refusal = statusRefusal(answer, statusEnvelope(path));",
    to: "const refusal = null;",
    wants: "the primary read keeps a missing status on info unknown",
  },
  {
    check: "monerod-status",
    source: "src/xmr-arrival.mjs",
    name: "a non-OK header status in the withdrawal read is swallowed",
    from: 'if (why === "untrusted" || why === "rpc-status" || why === "busy" || why === "block-ambiguous") throw error;',
    to: 'if (why === "untrusted" || why === "block-ambiguous") throw error;',
    wants: "the withdrawal read keeps a missing status on a header answer unknown",
  },
  {
    check: "monerod-status",
    source: "src/probes.mjs",
    name: "the node probe accepts a non-OK get_info status",
    from: '  const refusal = statusRefusal(body, "result");\n  if (refusal) return { ok: false, why: refusal.why, status: refusal.status, ms: Date.now() - started };\n',
    to: "",
    wants: "the node probe refuses a missing status on get_info",
  },
  {
    check: "monerod-status",
    source: "engine/monero/scan.js",
    name: "scanRange accepts a non-OK block status",
    from: 'const refusal = statusRefusal(j, "result");',
    to: "const refusal = null;",
    wants: "scanRange marks every block missing for a missing status on a block answer",
  },
  {
    check: "monerod-status",
    source: "engine/monero/scan.js",
    name: "scanRange accepts a non-OK transactions status",
    from: 'const refusal = statusRefusal(j, "direct");',
    to: "const refusal = null;",
    wants: "scanRange marks the transaction blocks missing for a missing status on a transactions answer",
  },
  {
    check: "monerod-status",
    source: "src/xmr-arrival.mjs",
    name: "a foreign non-BUSY get_info status loses its busy classification",
    from: 'options.busyStatus === true && (refusal.why === "busy" || explicitStatus) ? "busy" : "rpc-status"',
    to: 'options.busyStatus === true && refusal.why === "busy" ? "busy" : "rpc-status"',
    wants: "the primary read refuses a foreign non-BUSY get_info status as busy",
  },
  {
    check: "sweep-window",
    source: "src/sweep-restore.mjs",
    name: "the window block status gate is removed",
    from: '    const refusal = statusRefusal(body, "result");\n    if (refusal)\n',
    to: "    const refusal = null;\n    if (refusal)\n",
    wants: "windowTxHashes accepts a missing status",
  },
  {
    check: "sweep-window",
    source: "src/sweep-restore.mjs",
    name: "the window block accepts an untrusted answer",
    from: '    if (body.untrusted === true || result.untrusted === true)\n      throw new SdkError("wallet-rejected", { surface: "window-blocks", height, why: "untrusted" });\n',
    to: "",
    wants: "windowTxHashes accepts an untrusted answer",
  },
  {
    check: "recovery-key",
    source: "src/recovery-key.mjs",
    name: "the header search accepts a non-OK status",
    from: '    if (statusRefusal(body, "result")) throw new Error("monero-rpc");\n',
    to: "",
    wants: "a missing status header still produced a start height",
  },
  {
    check: "recovery-key",
    source: "src/recovery-key.mjs",
    name: "the header search accepts an untrusted answer",
    from: '    if (body.untrusted === true || (body.result && body.result.untrusted === true)) {\n      throw new Error("monero-untrusted");\n    }\n',
    to: "",
    wants: "an untrusted header still produced a start height",
  },
  {
    check: "recovery-read",
    source: "src/xmr-arrival.mjs",
    name: "the view-only checkpoint is refused for a spent-status read",
    from: "if (!sameImages && !(allowViewOnlyCheckpoint && recordImages.length === 0)) return null;",
    to: "if (!sameImages) return null;",
    wants: "a spent-status read did not resume from the view-only checkpoint",
  },
  {
    check: "recovery-read",
    source: "src/xmr-arrival.mjs",
    name: "a block-derived read accepts a spent-status checkpoint",
    from: 'if (!allowTrustedSpends && (record.spends ?? []).some((spend) => spend.source === "spent-status")) return null;',
    to: "if (false) return null;",
    wants: "a block-derived read trusted a spent-status checkpoint",
  },
  {
    check: "recovery-read",
    source: "src/xmr-arrival.mjs",
    name: "a second reorg is reported as a network failure",
    from: 'if (String((error && error.message) || "") === "reorg") {',
    to: "if (false) {",
    wants: "a second reorg in readRecovery is named reorg, not network",
  },
  {
    check: "recovery-read",
    source: "src/swaps.mjs",
    name: "a paid confirming buy takes the confirmation-deadline refusal",
    from: 'const paidConfirming = verdict.state === "confirming";',
    to: "const paidConfirming = false;",
    wants: "a paid confirming buy was refused before its confirmations",
  },
  {
    check: "recovery-read",
    source: "src/xmr-arrival.mjs",
    name: "a cold transfer's confirmed ignores the requested target",
    from: "confirmed: transfer.pool !== true && Number(transfer.confirmations) >= minConfirmations,",
    to: "confirmed: transfer.pool !== true,",
    wants: "a cold read transfer carries confirmed",
  },
  {
    check: "arrival-recovery",
    source: "src/xmr-arrival.mjs",
    name: "a grown open read stops at the old top",
    from: "if (strictTop ? moved <= TOP_TOLERANCE && chainStable : chainStable) {",
    to: "if (moved <= TOP_TOLERANCE && chainStable) {",
    wants: "an open read follows a node that grew",
  },
  {
    check: "arrival-recovery",
    source: "src/xmr-arrival.mjs",
    name: "the through anchor is removed",
    from: "if (!through) chainStable = false;\n            else {\n              try {\n                const anchor = await getBlock(node, through.height, fetchImpl, timeoutMs, { signal });\n                if (normalizedHash(anchor.hash) !== normalizedHash(through.hash)) chainStable = false;\n              } catch {\n                chainStable = false;\n              }\n            }",
    to: "if (!through) chainStable = false;",
    wants: "a replaced through block leaves a pool-only grown read incomplete",
  },
  {
    check: "recovery-read",
    source: "src/xmr-arrival.mjs",
    name: "the spent-status growth retry is removed",
    from: "while (\n        !strictTop &&\n        afterStatus &&\n        status.complete &&\n        !windowClosed &&",
    to: "while (\n        false &&\n        !strictTop &&\n        afterStatus &&\n        status.complete &&\n        !windowClosed &&",
    wants: "a tip that moves during spent status is followed",
  },
  {
    check: "recovery-read",
    source: "src/xmr-arrival.mjs",
    name: "a failed pool read above the tip drops availableAtomic",
    from: "? { availableAtomic: null, failed: failures }",
    to: "? { failed: failures }",
    wants: "a failed pool read above the tip still carries availableAtomic:null",
  },
  {
    check: "recovery-read",
    source: "src/xmr-arrival.mjs",
    name: "a second witness reorg drops availableAtomic",
    from: "const failure = failureOf(error, node);\n      return {\n        transfers: [],\n        tip: info.height,\n        fromHeight,\n        toHeight,\n        ...UNKNOWN_TOTALS,\n        complete: false,\n        through: null,\n        checkpoint: null,\n        blocked: false,\n        availableAtomic: null,\n        failed: [failure],\n      };",
    to: "const failure = failureOf(error, node);\n      return {\n        transfers: [],\n        tip: info.height,\n        fromHeight,\n        toHeight,\n        ...UNKNOWN_TOTALS,\n        complete: false,\n        through: null,\n        checkpoint: null,\n        blocked: false,\n        failed: [failure],\n      };",
    wants: "a second reorg in readRecoveryWitness is named reorg, not network, with availableAtomic null",
  },
  {
    check: "fees",
    source: "engine/evm/funding.js",
    name: "the fixed funding gas limit is restored",
    from: '  const createHash = await send({\n    to: factory,\n    data: createData,\n    value: "0x" + totalValueWei.toString(16),\n  });',
    to: '  const createHash = await send({\n    to: factory,\n    data: createData,\n    value: "0x" + totalValueWei.toString(16),\n    gas: GAS_CREATE_ORDER_AND_FUND,\n  });',
    wants: "funding leaves the gas limit to the wallet's own sizing",
  },
  {
    check: "action-state",
    source: "src/actions.mjs",
    name: "the wallet gas failure classifier is removed",
    from: '  if (OUT_OF_GAS_FAILURE.test(text)) {\n    throw new SdkError("unknown", { step, why: "out-of-gas" });',
    to: '  if (false) {\n    throw new SdkError("unknown", { step, why: "out-of-gas" });',
    wants: "an out-of-gas wallet error did not keep its reason",
  },
  {
    check: "action-state",
    source: "src/actions.mjs",
    name: "a revert reason inside a failed estimate is ignored",
    from: "    /execution reverted|revert/i.test(text)\n",
    to: "    false\n",
    wants: "a failed estimate with a revert reason was not a contract revert",
  },
  {
    check: "action-state",
    source: "src/actions.mjs",
    name: "an estimate failure is no longer named pre-send",
    from: '  if (isEstimateFailure(error)) {\n    throw new SdkError("unknown", { step, why: "unclassified", preSend: true });',
    to: '  if (false) {\n    throw new SdkError("unknown", { step, why: "unclassified", preSend: true });',
    wants: "an unreadable wallet estimate did not stay unclassified",
  },
  {
    check: "action-state",
    source: "src/actions.mjs",
    name: "a wrapped provider gas message is ignored",
    from: "    nested && nested.message,\n",
    to: "    false,\n",
    wants: "a wrapped gas error did not keep its reason",
  },
];

// THREE BALANCED CORE GROUPS. The split is by check, so a check's baseline is paid once per group and the jobs
// never mutate the same source file at the same time. Keep every check in exactly one group; the CI matrix runs all.
// The action/recovery groups are split by measured runtime so both CI blocks finish in about the same time.
const groups = {
  "quote-wire": new Set([
    "relay-adapter",
    "dleq-vectors",
    "relay-http",
    "uniswapx-refusal",
    "uniswap-relay-refusal",
    "fees",
    "arrival-consensus",
    "recovery-key",
  ]),
  "action-recovery-a": new Set(["sell-start", "sell-watch", "relay-claim", "arrival-recovery", "sweep-window"]),
  "action-recovery-b": new Set([
    "action-state",
    "action-decision",
    "actions-wallet-errors",
    "claim-sender",
    "funding-receipt",
    "order-proof",
    "claim-tip",
    "refund-if-missing",
    "key-view",
    "wallet-balances",
    "monerod-untrusted",
    "monerod-status",
    "recovery-read",
    "sweep-adapter",
  ]),
};
const groupArg = process.argv.find((arg) => arg.startsWith("--group="));
const groupName = groupArg ? groupArg.slice("--group=".length) : null;
const selectedCases = groupName
  ? cases.filter((item) => groups[groupName] && groups[groupName].has(item.check))
  : cases;
if (groupName && !groups[groupName]) {
  console.error("unknown guard-mutations group: " + groupName);
  process.exit(2);
}
const groupedChecks = new Set(Object.values(groups).flatMap((checks) => [...checks]));
const ungrouped = [...new Set(cases.map((item) => item.check))].filter((check) => !groupedChecks.has(check));
if (ungrouped.length) {
  console.error("guard-mutations checks outside every group: " + ungrouped.join(", "));
  process.exit(2);
}

const originals = new Map();
for (const item of selectedCases) if (!originals.has(item.source)) originals.set(item.source, read(item.source));
let failed = 0;
const fail = (message) => {
  failed += 1;
  console.log("  FAIL  " + message);
};
const ok = (message) => console.log("  ok    " + message);

const baselines = new Set(selectedCases.map((item) => item.check));
for (const check of baselines) {
  const result = guard(check);
  if (result.code !== 0) fail("baseline " + check + " is already red");
  else ok("baseline " + check + " is green");
}

for (const item of selectedCases) {
  const original = originals.get(item.source);
  const normalized = original.replace(/\r\n/g, "\n");
  const mutated = normalized.replace(item.from, item.to);
  if (mutated === normalized) {
    fail(item.name + ": the anchor was not found");
    continue;
  }
  try {
    writeFileSync(join(ROOT, item.source), mutated, "utf8");
    const result = guard(item.check);
    if (result.code === 0) fail(item.name + ": " + item.check + " stayed green");
    else if (!result.text.includes(item.wants)) fail(item.name + ": red without " + JSON.stringify(item.wants));
    else ok(item.name + " reddens " + item.check + " with " + item.wants);
  } finally {
    writeFileSync(join(ROOT, item.source), original, "utf8");
  }
}

for (const [source, original] of originals) {
  if (sha256(read(source)) !== sha256(original)) fail(source + " was not restored byte for byte");
}
if (!failed) ok("sources restored byte for byte");

if (failed) {
  console.log("FAILED: " + failed + " case(s)");
  process.exit(1);
}
console.log("guard mutations: " + (selectedCases.length + baselines.size + 1) + " checks passed.");
