import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import moneroTs from "monero-ts";
import { decodeBlocksResponse } from "../engine/monero/blocks-parser/index.mjs";

const { MoneroUtils } = moneroTs;
const manifest = JSON.parse(
  readFileSync(new URL("./fixtures/monero-blocks-parser/manifest.json", import.meta.url), "utf8"),
);
const fixture = (name) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/monero-blocks-parser/${name}`, import.meta.url)));

test("fixture manifest checksums and heights match recorded files", () => {
  assert.ok(manifest.fixtures.length > 0);
  for (const entry of manifest.fixtures) {
    const bytes = fixture(entry.file);
    const digest = createHash("sha256").update(bytes).digest("hex");
    assert.equal(digest, entry.sha256, entry.file);
    const decoded = decodeBlocksResponse(bytes);
    assert.equal(decoded.blocks.length, entry.heights.length, entry.file);
    for (let i = 0; i < entry.heights.length; i++) {
      const tx = decoded.blocks[i].miner_tx;
      const height = tx.vin[0]?.gen?.height;
      assert.equal(height, entry.heights[i], `${entry.file} block ${i} height`);
    }
  }
});

for (const { file: name } of manifest.fixtures) {
  test(`matches monero-ts binaryBlocksToJson on ${name}`, async () => {
    const bytes = fixture(name);
    const ours = decodeBlocksResponse(bytes);
    const oracle = await MoneroUtils.binaryBlocksToJson(bytes);
    assert.deepEqual(Object.keys(ours).sort(), ["block_hashes", "blocks", "status", "txs", "untrusted"]);
    assert.equal(typeof ours.untrusted, "boolean");
    assert.equal(ours.untrusted, oracle.untrusted === "true");
    assert.equal(ours.status, oracle.status);
    assert.deepEqual(ours.blocks, oracle.blocks);
    assert.deepEqual(ours.txs, oracle.txs);
    assert.deepEqual(ours.block_hashes, oracle.block_hashes);
  });
}
