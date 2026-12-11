#!/usr/bin/env node
// A SLICE IS ONLY EVIDENCE AFTER ITS CHECKPOINT VERIFIES.
//
// The guard builds the canonical bytes independently with node:crypto, signs them with a fresh Ed25519 key and then
// asks the SDK verifier to accept them. Every mutation must be a named refusal, never a silently accepted slice.
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { verifyWitnessCheckpoint } from "../src/witness-slice.mjs";

const problems = [];
const check = (condition, message) => { if (condition) console.log("  ok    " + message); else problems.push(message); };
const hash = (height) => String(height).padStart(64, "0");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
const leaf = (block) => sha256(Buffer.from("ninsei-witness-checkpoint-v2:leaf\n" + block.height + "\n" + block.hash
  + "\n" + block.num_txes + "\n" + block.txids.join("\n")));
const rootOf = (blocks) => {
  let level = blocks.map(leaf);
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha256(Buffer.concat([level[i], level[i + 1]])) : level[i]);
    level = next;
  }
  return level[0].toString("hex");
};
const messageOf = (slice, root) => [
  "ninsei-witness-checkpoint-v2", slice.network, slice.grid, slice.slice, slice.from, slice.to,
  slice.complete ? "1" : "0", root, slice.tip === null ? "none" : slice.tip.height + ":" + slice.tip.hash,
].join("\n");
const keyPair = generateKeyPairSync("ed25519");
const publicKey = createPublicKey(keyPair.privateKey);
const publicHex = Buffer.from(publicKey.export({ type: "spki", format: "der" }).subarray(-32)).toString("hex");
const blocks = Array.from({ length: 20 }, (_, i) => ({
  height: 100 + i, hash: hash(100 + i), num_txes: i === 0 ? 1 : 0,
  txids: i === 0 ? ["ab".repeat(32)] : [],
}));
const slice = { version: 1, network: "stagenet", grid: 20, slice: 5, from: 100, to: 119, complete: true, tip: null, blocks };
const root = rootOf(blocks);
const signature = sign(null, Buffer.from(messageOf(slice, root), "utf8"), keyPair.privateKey).toString("hex");
const checkpoint = { version: 2, network: "stagenet", grid: 20, slice: 5, root, tip: null,
  operatorKey: publicHex, signature };
const signed = { ...slice, checkpoint };

const refusal = (fn) => {
  try { fn(); return null; } catch (error) { return error && error.params && error.params.why || (error && error.code) || "threw"; }
};

console.log("=== 1) A PINNED OPERATOR'S CHECKPOINT IS ACCEPTED ===");
{
  const verified = verifyWitnessCheckpoint(signed, { operatorKey: publicHex });
  check(verified.root === root && verified.operatorKey === publicHex, "the verifier returns the verified root and key");
  check(verified.signature === signature, "the verifier returns the verified signature");
}

console.log("=== 2) A PIN IS A KEY, NOT A HINT FROM THE ANSWER ===");
{
  check(refusal(() => verifyWitnessCheckpoint(signed, { operatorKey: "11".repeat(32) })) === "witness-checkpoint-key",
    "a different pinned key is a named key refusal");
  const carried = { ...signed, checkpoint: { ...checkpoint, operatorKey: "22".repeat(32) } };
  check(refusal(() => verifyWitnessCheckpoint(carried, { operatorKey: publicHex })) === "witness-checkpoint-key",
    "a checkpoint naming another key is refused");
  const v1 = { ...signed, checkpoint: { ...checkpoint, version: 1 } };
  check(refusal(() => verifyWitnessCheckpoint(v1, { operatorKey: publicHex })) === "witness-checkpoint-version",
    "a version-1 checkpoint is refused");
}

console.log("=== 3) THE ROOT, TIP, SCOPE AND SIGNATURE ARE ALL BOUND ===");
{
  const changedRoot = { ...signed, checkpoint: { ...checkpoint, root: "00".repeat(32) } };
  check(refusal(() => verifyWitnessCheckpoint(changedRoot, { operatorKey: publicHex })) === "witness-checkpoint-root",
    "a changed root is refused");
  const changedTip = { ...signed, tip: { height: 119, hash: hash(119) }, checkpoint: { ...checkpoint, tip: { height: 119, hash: hash(119) } } };
  check(refusal(() => verifyWitnessCheckpoint(changedTip, { operatorKey: publicHex })) === "witness-checkpoint-signature-invalid",
    "a changed tip invalidates the signature");
  const changedScope = { ...signed, checkpoint: { ...checkpoint, slice: 6 } };
  check(refusal(() => verifyWitnessCheckpoint(changedScope, { operatorKey: publicHex })) === "witness-checkpoint-scope",
    "a checkpoint for another slice is refused");
  const badSignature = { ...signed, checkpoint: { ...checkpoint, signature: "00".repeat(64) } };
  check(refusal(() => verifyWitnessCheckpoint(badSignature, { operatorKey: publicHex })) === "witness-checkpoint-signature-invalid",
    "a forged signature is refused");
  const malformedHex = { ...signed, checkpoint: { ...checkpoint, signature: "1g".repeat(64) } };
  check(refusal(() => verifyWitnessCheckpoint(malformedHex, { operatorKey: publicHex })) === "witness-checkpoint-signature",
    "a signature with non-hex characters is refused as malformed, not as a wrong key");
  const missing = { ...slice, checkpoint: null };
  check(refusal(() => verifyWitnessCheckpoint(missing, { operatorKey: publicHex })) === "witness-checkpoint-missing",
    "an unsigned slice is refused when a key is pinned");
}

console.log("=== 4) A CHANGED BLOCK IS NOT THE SIGNED SLICE ===");
{
  const changed = { ...signed, blocks: blocks.map((block, i) => i === 0 ? { ...block, hash: hash(999) } : block) };
  check(refusal(() => verifyWitnessCheckpoint(changed, { operatorKey: publicHex })) === "witness-checkpoint-root",
    "a changed block is refused as a root mismatch");
  const changedTxid = { ...signed, blocks: blocks.map((block, i) => i === 0 ? { ...block, txids: ["cd".repeat(32)] } : block) };
  check(refusal(() => verifyWitnessCheckpoint(changedTxid, { operatorKey: publicHex })) === "witness-checkpoint-root",
    "a changed txid is refused as a root mismatch");
  const partial = { ...slice, to: 115, complete: false, tip: { height: 115, hash: hash(115) }, blocks: blocks.slice(0, 16) };
  const partialRoot = rootOf(partial.blocks);
  const partialSignature = sign(null, Buffer.from(messageOf(partial, partialRoot), "utf8"), keyPair.privateKey).toString("hex");
  const partialSigned = { ...partial, checkpoint: { ...checkpoint, root: partialRoot, tip: partial.tip, signature: partialSignature } };
  const verified = verifyWitnessCheckpoint(partialSigned, { operatorKey: publicHex });
  check(verified.tip.height === 115 && verified.root === partialRoot, "a partial slice signs and verifies its actual tip");
}

console.log("");
console.log(problems.length ? "FAILED: " + problems.length : "witness checkpoint: all checks passed");
if (problems.length) process.exit(1);
