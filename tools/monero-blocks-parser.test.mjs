import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  decodeBlocksResponse,
  decodeBlockBlob,
  decodeTransactionBlob,
  decodePortableStorage,
  encodeBlocksByHeightRequest,
  ParserError,
} from "../engine/monero/blocks-parser/index.mjs";
import { BinaryReader } from "../engine/monero/blocks-parser/binary.mjs";

const fixture = (name) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/monero-blocks-parser/${name}`, import.meta.url)));
const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof ParserError && e.code === code);

const twenty = fixture("stagenet-20.bin");
const genesis = fixture("stagenet-genesis-3.bin");
const typeFive = fixture("stagenet-type5-10.bin");
const typeOneTwo = fixture("mainnet-type1-2.bin");
const typeThree = fixture("mainnet-type3.bin");
const typeFour = fixture("mainnet-type4.bin");
const v1Transfer = fixture("mainnet-v1-transfer.bin");

test("decodes the recorded 20-block stagenet answer", () => {
  const out = decodeBlocksResponse(twenty);
  assert.equal(out.status, "OK");
  assert.equal(out.untrusted, false);
  assert.equal(out.blocks.length, 20);
  assert.equal(out.txs.length, 20);
  assert.equal("block_weights" in out, false);
  assert.deepEqual(
    out.txs.map((x) => x.length),
    [0, 2, 1, 3, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 2, 0],
  );
  assert.equal(out.block_hashes[0], "4a5769b9fa9c357640e4e923e606133e1b757e5317aa2cb74d66adf9a2204f9b");
  assert.equal(out.blocks[0].major_version, 16);
  assert.equal(out.blocks[0].miner_tx.version, 2);
  assert.deepEqual(out.blocks[0].tx_hashes, []);
  assert.equal(out.blocks[1].tx_hashes.length, 2);
  assert.equal(out.txs[1].length, 2);
  assert.equal(new Set(out.txs.flat().map((t) => t.rct_signatures.type)).size, 1);
  assert.equal(out.txs.flat()[0].rct_signatures.type, 6);
  assert.equal(out.txs.flat()[1].rct_signatures.ecdhInfo[0].amount.length, 16);
});

test("decodes v1 coinbase transactions in the first stagenet blocks", () => {
  const out = decodeBlocksResponse(genesis);
  assert.equal(out.blocks.length, 3);
  assert.equal(out.blocks[0].major_version, 1);
  assert.equal(out.blocks[0].miner_tx.version, 1);
  assert.deepEqual(out.blocks[0].miner_tx.signatures, []);
  assert.deepEqual(
    out.blocks[0].miner_tx.vout[0].target.key,
    "df5d56da0c7d643ddd1ce61901c7bdc5fb1738bfe39fbe69c28a3a7032729c0f",
  );
  assert.equal(out.block_hashes[0], "76ee3cc98646292206cd3e86f74d88b4dcc1d937088645e9b0cbca84b7ce74eb");
});

test("decodes RCTTypeCLSAG transactions (type 5)", () => {
  const out = decodeBlocksResponse(typeFive);
  assert.equal(out.blocks.length, 10);
  assert.equal(out.txs.flat().length, 29);
  for (const tx of out.txs.flat()) {
    assert.equal(tx.rct_signatures.type, 5);
    assert.equal(tx.rct_signatures.ecdhInfo.length, tx.vout.length);
    assert.equal(tx.rct_signatures.outPk.length, tx.vout.length);
  }
  assert.equal(out.block_hashes[0], "2c69aa0bbf9bfb8ce01afdbe4cb9f396555c04a261832f892286ca074798b11e");
});

test("decodes RCTTypeFull and RCTTypeSimple transactions (types 1 and 2)", () => {
  const out = decodeBlocksResponse(typeOneTwo);
  assert.equal(out.blocks.length, 1);
  assert.deepEqual(
    out.txs[0].map((t) => t.rct_signatures.type),
    [1, 1, 2],
  );
  for (const tx of out.txs[0]) {
    assert.equal(tx.rct_signatures.ecdhInfo.length, tx.vout.length);
    assert.equal(typeof tx.rct_signatures.ecdhInfo[0].mask, "string");
    assert.equal(tx.rct_signatures.ecdhInfo[0].mask.length, 64);
    assert.equal(tx.rct_signatures.outPk.length, tx.vout.length);
  }
});

test("decodes RCTTypeBulletproof transactions (type 3)", () => {
  const out = decodeBlocksResponse(typeThree);
  assert.equal(out.blocks.length, 1);
  assert.equal(out.txs[0].length, 9);
  assert.deepEqual([...new Set(out.txs[0].map((t) => t.rct_signatures.type))], [3]);
});

test("decodes RCTTypeBulletproof2 transactions (type 4)", () => {
  const out = decodeBlocksResponse(typeFour);
  assert.equal(out.blocks.length, 1);
  assert.equal(out.txs[0].length, 2);
  assert.deepEqual([...new Set(out.txs[0].map((t) => t.rct_signatures.type))], [4]);
});

test("decodes v1 ring-signature transfers without a per-input count prefix", () => {
  const out = decodeBlocksResponse(v1Transfer);
  assert.equal(out.blocks.length, 1);
  assert.equal(out.txs[0].length, 3);
  assert.deepEqual(
    out.txs[0].map((t) => t.version),
    [1, 1, 1],
  );
  assert.deepEqual(
    out.txs[0].map((t) => t.vin.length),
    [3, 2, 1],
  );
  for (const tx of out.txs[0]) assert.equal("signatures" in tx, false);
  const root = decodePortableStorage(v1Transfer);
  const tx = root.blocks[0].txs[1];
  throwsCode(() => decodeTransactionBlob(tx.subarray(0, tx.length - 1)), "truncated");
});

test("binary varints preserve uint64 values losslessly and reject non-canonical encodings", () => {
  const r = (bytes) => new BinaryReader(Uint8Array.from(bytes));
  assert.equal(r([0xac, 0x02]).varint(), 300);
  assert.equal(r([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]).varint(), "9223372036854775807");
  assert.equal(r([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]).varint(), "18446744073709551615");
  throwsCode(() => r([0x80, 0x00]).varint(), "non-canonical-varint");
  throwsCode(() => r(new Array(11).fill(0x80)).varint(), "varint-overflow");
});

test("decodes uint64 fields above MAX_SAFE_INTEGER as decimal strings", () => {
  const varintBig = (n) => {
    let v = BigInt(n);
    const out = [];
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return out;
  };
  const tx = Uint8Array.from([
    1,
    ...varintBig(2n ** 53n),
    1,
    0xff,
    0, // one gen input at height 0
    1,
    ...varintBig(10n ** 16n),
    0x02,
    ...new Uint8Array(32),
    0, // empty extra
  ]);
  const out = decodeTransactionBlob(tx);
  assert.equal(out.json.unlock_time, "9007199254740992");
  assert.equal(out.json.vout[0].amount, "10000000000000000");
});

test("applies the Monero block 202612 consensus id exception", () => {
  const out = decodeBlocksResponse(fixture("mainnet-block-202612.bin"));
  assert.equal(out.blocks[0].miner_tx.vin[0].gen.height, 202612);
  assert.equal(out.block_hashes[0], "bbd604d2ba11ba27935e006ed39c9bfdd99b76bf4a50654bc1e1e61217962698");
});

test("can expose miner transaction hashes for SDK batch adapters", () => {
  const out = decodeBlocksResponse(twenty, { includeMinerHashes: true });
  assert.equal(out.miner_hashes.length, out.blocks.length);
  assert.equal(out.miner_hashes[0], "10bc14e85399a99f0152816e16ac466a7c9a75c1b4bf798cc427864f8cfdae53");
});

test("rejects oversized transactions", () => {
  const extra = new Uint8Array(1_000_001);
  const key = new Uint8Array(32);
  const len = encodeVarintForTest(1_000_001);
  const tx = Uint8Array.from([1, 0, 1, 0xff, 0, 1, 0, 0x02, ...key, ...len, ...extra]);
  throwsCode(() => decodeTransactionBlob(tx), "limits");
  const tiny = Uint8Array.from([1, 0, 1, 0xff, 0, 1, 0, 0x02, ...key, 10, ...new Uint8Array(10)]);
  throwsCode(() => decodeTransactionBlob(tiny, { extraBudget: { remaining: 9, limit: 9 } }), "limits");
  throwsCode(() => decodeBlocksResponse(new Uint8Array(16 * 1024 * 1024 + 1)), "limits");
  const batchLimited = (fn) =>
    assert.throws(fn, (e) => e instanceof ParserError && e.code === "limits" && e.batchLimit === true);
  batchLimited(() => decodeTransactionBlob(tiny, { extraBudget: { remaining: 9, limit: 9 } }));
  batchLimited(() => decodeBlocksResponse(new Uint8Array(16 * 1024 * 1024 + 1)));
});

test("enforces vin count and total key-offset protocol limits", () => {
  throwsCode(() => decodeTransactionBlob(Uint8Array.from([1, 0, ...encodeVarintForTest(31_251)])), "limits");
  throwsCode(
    () => decodeTransactionBlob(Uint8Array.from([1, 0, 1, 0x02, 0, ...encodeVarintForTest(31_250)])),
    "limits",
  );
});

test("enforces RingCT proof coverage and input type rules", () => {
  const key = new Uint8Array(32);
  const base = [
    2,
    0, // version, unlock_time
    1,
    0x02,
    0,
    1,
    0,
    ...key, // one key input, one offset, one key image
    1,
    0,
    0x02,
    ...key, // one output
    0, // empty extra
  ];
  const type6 = Uint8Array.from([...base, 6, 0, ...new Uint8Array(8), ...key, 0, 0]); // nbp = 0
  throwsCode(() => decodeTransactionBlob(type6), "bad-bulletproof");
  const type5 = Uint8Array.from([
    ...base,
    5,
    0,
    ...new Uint8Array(8),
    ...new Uint8Array(32),
    1,
    ...new Uint8Array(6 * 32),
    1,
    ...key,
    1,
    ...key,
  ]);
  throwsCode(() => decodeTransactionBlob(type5), "bad-bulletproof");
  throwsCode(() => decodeTransactionBlob(Uint8Array.of(1, 0, 1, 0x03)), "bad-input-type");
  throwsCode(() => decodeTransactionBlob(Uint8Array.of(1, 0, 2, 0xff, 0, 0xff, 0)), "bad-input-type");
});

function encodeVarintForTest(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

test("refuses FCMP++ RingCT type 7 and Carrot outputs instead of decoding a partial prefix", () => {
  const key = new Uint8Array(32).fill(0x11);
  const base = [2, 0, 1, 0x02, 0, 1, 0, ...key, 1, 0];
  const fcmpRct = Uint8Array.from([...base, 0x03, ...key, 0x05, 0, 7]);
  throwsCode(() => decodeTransactionBlob(fcmpRct), "bad-rct-type");
  const carrotOutput = Uint8Array.from([...base, 0x01, ...key, 0x11, 0x22, 0x33, ...new Uint8Array(16), 0, 7]);
  assert.throws(
    () => decodeTransactionBlob(carrotOutput),
    (e) => e instanceof ParserError && e.code === "bad-output-type" && /Carrot/.test(e.message),
  );
  const v1Scripthash = Uint8Array.from([1, 0, 1, 0x02, 0, 1, 0, ...key, 1, 0, 0x01, ...key, 0, ...new Uint8Array(64)]);
  const decoded = decodeTransactionBlob(v1Scripthash);
  assert.equal(decoded.json.vout[0].target.scripthash.hash, "11".repeat(32));
});

test("a batch containing an FCMP++ Carrot transaction fails closed instead of looking empty", () => {
  const key = new Uint8Array(32).fill(0x11);
  const carrotTx = Uint8Array.from([
    2,
    0,
    1,
    0x02,
    0,
    1,
    0,
    ...key,
    1,
    0,
    0x01,
    ...key,
    0x11,
    0x22,
    0x33,
    ...new Uint8Array(16),
    0,
    7,
  ]);
  const txHash = new Array(32).fill(0xaa);
  const block = Uint8Array.from([2, 0, 0, ...new Array(32).fill(0), 0, 0, 0, 0, 1, 0, 1, 0xff, 1, 0, 0, 1, ...txHash]);
  const response = pBlocksResponse([
    pField("block", 10, pString(block)),
    pField("txs", 0x80 | 10, [...pvar(1), ...pString(carrotTx)]),
  ]);
  throwsCode(() => decodeBlocksResponse(response), "bad-output-type");
});

test("rejects malformed transaction, input and output variants", () => {
  throwsCode(() => decodeTransactionBlob(Uint8Array.of(3, 0, 0, 0, 0)), "unsupported-tx-version");
  throwsCode(() => decodeTransactionBlob(Uint8Array.of(2, 0, 0, 0, 0)), "unsupported-transaction");
  throwsCode(() => decodeTransactionBlob(Uint8Array.of(1, 0, 1, 0xff, 0, 1, 0, 0x09)), "bad-output-type");
  const v2BadRct = Uint8Array.from([
    2,
    0,
    1,
    0x02,
    0,
    1,
    0,
    ...new Uint8Array(32),
    1,
    0,
    0x02,
    ...new Uint8Array(32),
    0,
    7,
  ]);
  throwsCode(() => decodeTransactionBlob(v2BadRct), "bad-rct-type");
});

test("response contract rejects non-OK status and non-boolean untrusted", () => {
  const header = [0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01];
  const name = (s) => [s.length, ...Buffer.from(s)];
  const pvar = (n) => [n << 2];
  const map = (count, fields) => new Uint8Array([...header, count << 2, ...fields]);
  const statusField = (value) => [...name("status"), 10, ...pvar(value.length), ...Buffer.from(value)];
  const ok = map(1, statusField("OK"));
  const out = decodeBlocksResponse(ok);
  assert.deepEqual(out, { blocks: [], txs: [], block_hashes: [], status: "OK", untrusted: false });
  throwsCode(() => decodeBlocksResponse(map(1, statusField("Busy"))), "status-not-ok");
  const badUntrusted = map(2, [...statusField("OK"), ...name("untrusted"), 8, 1]);
  throwsCode(() => decodeBlocksResponse(badUntrusted), "bad-bool");
  const untrusted = map(2, [...statusField("OK"), ...name("untrusted"), 11, 1]);
  assert.equal(decodeBlocksResponse(untrusted).untrusted, true);
});

const pvar = (n) => {
  const v = BigInt(n);
  if (v < 0x40n) return [Number((v << 2n) | 0n)];
  if (v < 0x4000n) {
    const x = (v << 2n) | 1n;
    return [Number(x & 0xffn), Number((x >> 8n) & 0xffn)];
  }
  if (v < 0x40000000n) {
    const x = (v << 2n) | 2n;
    return [0, 1, 2, 3].map((i) => Number((x >> BigInt(8 * i)) & 0xffn));
  }
  const x = (v << 2n) | 3n;
  return [0, 1, 2, 3, 4, 5, 6, 7].map((i) => Number((x >> BigInt(8 * i)) & 0xffn));
};
const portableHeader = [0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01];
const pField = (name, type, value) => [name.length, ...Buffer.from(name), type, ...value];
const pString = (value) => [...pvar(value.length), ...value];
const pSection = (fields) => [...pvar(fields.length), ...fields.flat()];
const pMap = (fields) => new Uint8Array([...portableHeader, ...pSection(fields)]);
const blockBlob = (fixtureBytes, index = 0) => decodePortableStorage(fixtureBytes).blocks[index].block;
const pBlocksResponse = (entryFields) => {
  const blocks = [...pvar(1), ...pSection(entryFields)];
  return pMap([pField("status", 10, pString([0x4f, 0x4b])), pField("blocks", 0x80 | 12, blocks)]);
};

test("portable-storage malformed pages and contract errors are rejected by specific codes", () => {
  throwsCode(() => decodePortableStorage("not bytes"), "bad-input");
  throwsCode(
    () => decodePortableStorage(Uint8Array.from([...portableHeader.slice(0, 8), 2, 0])),
    "unsupported-version",
  );
  throwsCode(
    () => decodePortableStorage(Uint8Array.from([...portableHeader, ...pvar(1), 1, 0x61, 10, ...pvar(5), 0x4f])),
    "truncated",
  );
  throwsCode(() => decodePortableStorage(Uint8Array.from([...portableHeader, ...pvar(1), 0, 0, 0])), "bad-name");
  throwsCode(
    () => decodePortableStorage(Uint8Array.from([...portableHeader, ...pvar(1), 1, 0x61, 99])),
    "unsupported-type",
  );
  throwsCode(
    () =>
      decodePortableStorage(Uint8Array.from([...portableHeader, ...pvar(1), 1, 0x61, 0x80 | 8, ...pvar(1_000_000)])),
    "truncated",
  );
  throwsCode(() => decodePortableStorage(Uint8Array.from([...portableHeader, ...pvar(1), 1, 0x61, 11, 2])), "bad-bool");
  throwsCode(() => decodePortableStorage(Uint8Array.from([...portableHeader, ...pvar(2_000_001)])), "limits");
  throwsCode(
    () => decodePortableStorage(Uint8Array.from([...portableHeader, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
    "size-too-large",
  );
  throwsCode(() => decodeBlocksResponse(pMap([pField("status", 10, pString([0xff]))])), "bad-utf8");
  throwsCode(
    () => decodeBlocksResponse(pMap([pField("status", 10, pString([0x4f, 0x4b])), pField("blocks", 8, [2])])),
    "bad-shape",
  );
});

test("pruned and tx-count mismatches are rejected strictly", () => {
  const block = blockBlob(twenty, 0);
  const withBlock = (extraFields) => pBlocksResponse([pField("block", 10, pString(block)), ...extraFields]);
  throwsCode(() => decodeBlocksResponse(withBlock([pField("pruned", 11, [1])])), "unsupported-pruned");
  throwsCode(() => decodeBlocksResponse(withBlock([pField("pruned", 8, [1])])), "bad-bool");
  assert.equal(decodeBlocksResponse(withBlock([pField("pruned", 11, [0])])).blocks.length, 1);
  const txBlock = blockBlob(twenty, 1); // this block has two non-miner tx hashes
  const missingTxs = pBlocksResponse([pField("block", 10, pString(txBlock))]);
  throwsCode(() => decodeBlocksResponse(missingTxs), "tx-count-mismatch");
});

test("portable-storage large uint64 values use decimal strings", () => {
  const map = pMap([pField("a", 5, new Array(8).fill(0xff))]);
  assert.equal(decodePortableStorage(map).a, "18446744073709551615");
});

test("rejects a wrong portable-storage signature", () => {
  const bad = twenty.slice();
  bad[0] ^= 1;
  throwsCode(() => decodeBlocksResponse(bad), "bad-signature");
});

test("rejects every truncation of the portable-storage header", () => {
  for (let n = 0; n < 9; n++) throwsCode(() => decodeBlocksResponse(twenty.subarray(0, n)), "truncated");
});

test("rejects truncated block and transaction blobs", () => {
  const root = decodePortableStorage(twenty);
  const block = root.blocks[0].block;
  throwsCode(() => decodeBlockBlob(block.subarray(0, block.length - 1)), "truncated");
  const txBlock = root.blocks.find((b) => b.txs?.length);
  const tx = txBlock.txs[0];
  throwsCode(() => decodeTransactionBlob(tx.subarray(0, tx.length - 1)), "truncated");
});

test("rejects trailing bytes in the response, block and transaction", () => {
  throwsCode(() => decodeBlocksResponse(new Uint8Array([...twenty, 0])), "trailing-bytes");
  const root = decodePortableStorage(twenty);
  const block = root.blocks[0].block;
  throwsCode(() => decodeBlockBlob(new Uint8Array([...block, 0])), "trailing-bytes");
  const txBlock = root.blocks.find((b) => b.txs?.length);
  const tx = txBlock.txs[0];
  throwsCode(() => decodeTransactionBlob(new Uint8Array([...tx, 0])), "trailing-bytes");
});

test("a mutated transaction body no longer matches the block's tx hash", () => {
  const bad = twenty.slice();
  const root = decodePortableStorage(bad);
  const txBlock = root.blocks.find((b) => b.txs?.length);
  const tx = txBlock.txs[0];
  // Flip a byte in the prunable signature payload: structure still parses, hash must not.
  tx[tx.length - 1] ^= 1;
  throwsCode(() => decodeBlocksResponse(bad), "tx-hash-mismatch");
});

test("rejects duplicate portable-storage field names", () => {
  const header = Uint8Array.of(0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01);
  const body = Uint8Array.of(0x08, 1, 0x61, 8, 1, 1, 0x61, 8, 2); // count=2, "a": uint8 1, 2
  throwsCode(() => decodePortableStorage(new Uint8Array([...header, ...body])), "duplicate-field");
});

test("rejects a bad boolean in portable storage", () => {
  const header = Uint8Array.of(0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01);
  const body = Uint8Array.of(0x04, 1, 0x61, 11, 2); // count=1, "a": bool 2
  throwsCode(() => decodePortableStorage(new Uint8Array([...header, ...body])), "bad-bool");
});

test("rejects an unsupported portable-storage value type", () => {
  const header = Uint8Array.of(0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01);
  const body = Uint8Array.of(0x04, 1, 0x61, 99); // unknown type
  throwsCode(() => decodePortableStorage(new Uint8Array([...header, ...body])), "unsupported-type");
});

test("encodes the recorded get_blocks_by_height.bin request byte-for-byte", () => {
  const heights = Array.from({ length: 20 }, (_, i) => 2271600 + i);
  const encoded = encodeBlocksByHeightRequest(heights);
  const recorded = fixture("req20.bin");
  assert.deepEqual(Array.from(encoded), Array.from(recorded));
});
