import { BinaryReader, MAX_BLOCK_BYTES, MAX_TX_BYTES } from "./binary.mjs";
import { fail } from "./errors.mjs";
import { keccak, keccakConcat } from "./hash.mjs";
import { toHex } from "./hex.mjs";

const MAX_VIN_COUNT = 31_250; // CRYPTONOTE_MAX_TX_SIZE / sizeof(key_image)
const MAX_TOTAL_KEY_OFFSETS = 31_250; // CRYPTONOTE_MAX_TX_SIZE / sizeof(public_key)
const MAX_NON_COINBASE_VOUT_COUNT = 31_250; // CRYPTONOTE_MAX_TX_SIZE / sizeof(public_key)
const MAX_COINBASE_VOUT_COUNT = 3_125_000; // 100 MB / sizeof(public_key)
const MAX_TX_OUTPUTS = MAX_NON_COINBASE_VOUT_COUNT;
const BLOCK_202612_BLOB_HASH = "3a8a2b3a29b50fc86ff73dd087ea43c6f0d6b8f936c849194d5c84c737903966";
const BLOCK_202612_ID = "bbd604d2ba11ba27935e006ed39c9bfdd99b76bf4a50654bc1e1e61217962698";

const concat = (...parts) => {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
};

const encodeVarint = (n) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("varint out of range");
  const out = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return Uint8Array.from(out);
};

const readKeyVec = (r, max = MAX_TX_OUTPUTS) => {
  const count = r.count(max);
  if (count > Math.floor(r.remaining() / 32)) fail("truncated", `need ${count} keys`, r.pos);
  const out = new Array(count);
  for (let i = 0; i < count; i++) out[i] = r.key();
  return out;
};

const readVarintVec = (r, max = MAX_TX_OUTPUTS) => {
  const count = r.count(max);
  if (count > r.remaining()) fail("truncated", `need ${count} varints`, r.pos);
  const out = new Array(count);
  for (let i = 0; i < count; i++) out[i] = r.varint();
  return out;
};

const readBytesVec = (r, max = MAX_TX_OUTPUTS) => {
  const count = r.count(max);
  if (count > r.remaining()) fail("truncated", `need ${count} bytes`, r.pos);
  const out = new Array(count);
  for (let i = 0; i < count; i++) out[i] = r.u8();
  return out;
};

const readVin = (r) => {
  const count = r.count(MAX_VIN_COUNT);
  if (count > r.remaining()) fail("truncated", `need ${count} inputs`, r.pos);
  const vin = new Array(count);
  let totalKeyOffsets = 0;
  for (let i = 0; i < count; i++) {
    const tag = r.u8();
    if (i === 0 && tag === 0xff) {
      // coinbase txin_gen
      if (count !== 1) fail("bad-input-type", "coinbase transaction must have exactly one input", r.pos - 1);
      vin[i] = { gen: { height: r.varint() } };
      continue;
    }
    if (tag !== 0x02) {
      fail("bad-input-type", `unsupported tx input variant tag 0x${tag.toString(16)}`, r.pos - 1);
    }
    const amount = r.varint();
    const remainingOffsets = MAX_TOTAL_KEY_OFFSETS - totalKeyOffsets - 1;
    if (remainingOffsets < 0) fail("limits", "transaction input count leaves no room for key offsets", r.pos);
    const keyOffsets = readVarintVec(r, remainingOffsets);
    totalKeyOffsets += keyOffsets.length;
    if (totalKeyOffsets >= MAX_TOTAL_KEY_OFFSETS) {
      fail("limits", `total key offsets ${totalKeyOffsets} exceeds ${MAX_TOTAL_KEY_OFFSETS}`, r.pos);
    }
    const kImage = r.key();
    vin[i] = { key: { amount, key_offsets: keyOffsets, k_image: kImage } };
  }
  return { vin };
};

const readVout = (r, version, max = MAX_NON_COINBASE_VOUT_COUNT) => {
  const count = r.count(max);
  if (count > Math.floor(r.remaining() / 2)) fail("truncated", `need ${count} outputs`, r.pos);
  const vout = new Array(count);
  for (let i = 0; i < count; i++) {
    const amount = r.varint();
    const tag = r.u8();
    let target;
    switch (tag) {
      case 0x02: {
        // txout_to_key
        target = { key: r.key() };
        break;
      }
      case 0x03: {
        // txout_to_tagged_key
        const key = r.key();
        const viewTag = r.u8();
        target = { tagged_key: { key, view_tag: viewTag.toString(16).padStart(2, "0") } };
        break;
      }
      case 0x01: {
        // txout_to_scripthash (v1) or a Carrot v1 output in the FCMP++ format
        if (version === 2) fail("bad-output-type", "Carrot tx output variant tag 0x1 is not supported", r.pos - 1);
        target = { scripthash: { hash: r.hash() } };
        break;
      }
      case 0x00: {
        // txout_to_script
        const keys = readKeyVec(r);
        const script = readBytesVec(r);
        target = { script: { keys, script } };
        break;
      }
      default:
        fail("bad-output-type", `unknown tx output variant tag 0x${tag.toString(16)}`, r.pos - 1);
    }
    vout[i] = { amount, target };
  }
  return vout;
};

const readRctBase = (r, inputs, outputs) => {
  const type = r.u8();
  const out = { type };
  if (type === 0) return { json: out, type, compressed: false };
  if (type < 1 || type > 6) fail("bad-rct-type", `unsupported RingCT type ${type}`, r.pos - 1);
  out.txnFee = r.varint();
  if (type === 2) {
    out.pseudoOuts = new Array(inputs);
    for (let i = 0; i < inputs; i++) out.pseudoOuts[i] = r.key();
  }
  const compressed = type === 4 || type === 5 || type === 6;
  out.ecdhInfo = new Array(outputs);
  for (let i = 0; i < outputs; i++) {
    if (compressed) {
      out.ecdhInfo[i] = { amount: r.hex(8) };
    } else {
      const mask = r.key();
      const amount = r.key();
      out.ecdhInfo[i] = { mask, amount };
    }
  }
  out.outPk = new Array(outputs);
  for (let i = 0; i < outputs; i++) out.outPk[i] = r.key();
  return { json: out, type, compressed };
};

const readBulletproof = (r) => {
  r.take(6 * 32); // A, S, T1, T2, taux, mu
  const l = readKeyVec(r);
  const rr = readKeyVec(r);
  if (l.length < 6 || l.length > 10 || l.length !== rr.length) {
    fail("bad-bulletproof", "invalid bulletproof L/R sizes", r.pos);
  }
  r.take(3 * 32); // a, b, t
  return 1 << (l.length - 6);
};

const readBulletproofPlus = (r) => {
  r.take(6 * 32); // A, A1, B, r1, s1, d1
  const l = readKeyVec(r);
  const rr = readKeyVec(r);
  if (l.length < 6 || l.length > 10 || l.length !== rr.length) {
    fail("bad-bulletproof", "invalid bulletproof-plus L/R sizes", r.pos);
  }
  return 1 << (l.length - 6);
};

const readClsags = (r, inputs, mixin) => {
  for (let i = 0; i < inputs; i++) {
    r.take((mixin + 1) * 32); // s[0..mixin]
    r.take(32 + 32); // c1, D
  }
};

const readMgs = (r, type, inputs, mixin) => {
  const mgElements = type === 2 || type === 3 || type === 4 ? inputs : 1;
  const mgSs2Elements = (type === 2 || type === 3 || type === 4 ? 1 : inputs) + 1;
  for (let i = 0; i < mgElements; i++) {
    for (let j = 0; j <= mixin; j++) r.take(mgSs2Elements * 32);
    r.take(32); // cc
  }
};

const readRangeSigs = (r, outputs) => {
  // boroSig: s0[64], s1[64], ee; Ci[64]
  for (let i = 0; i < outputs; i++) r.take((64 + 64 + 1 + 64) * 32);
};

const readRctPrunable = (r, type, inputs, outputs, mixin) => {
  const readProofs = (nbp, readOne) => {
    let maxAmounts = 0;
    for (let i = 0; i < nbp; i++) maxAmounts += readOne(r);
    if (maxAmounts < outputs) {
      fail("bad-bulletproof", `bulletproofs cover ${maxAmounts} outputs, need ${outputs}`, r.pos);
    }
  };
  if (type === 6) {
    const rawNbp = r.varint();
    if (typeof rawNbp !== "number" || rawNbp > outputs) {
      fail("bad-bulletproof", `bulletproof-plus count ${rawNbp} exceeds ${outputs}`, r.pos);
    }
    readProofs(rawNbp, readBulletproofPlus);
    readClsags(r, inputs, mixin);
    r.take(inputs * 32); // pseudoOuts
    return;
  }
  if (type === 3 || type === 4 || type === 5) {
    const nbp = type === 3 ? r.u32() : r.varint();
    if (typeof nbp !== "number" || nbp > outputs) {
      fail("bad-bulletproof", `bulletproof count ${nbp} exceeds ${outputs}`, r.pos);
    }
    readProofs(nbp, readBulletproof);
    if (type === 5) readClsags(r, inputs, mixin);
    else readMgs(r, type, inputs, mixin);
    r.take(inputs * 32); // pseudoOuts
    return;
  }
  // RCTTypeFull (1) and RCTTypeSimple (2): Borromean range signatures + MLSAG.
  readRangeSigs(r, outputs);
  readMgs(r, type, inputs, mixin);
};

const readTransactionBody = (r, options = {}) => {
  const start = r.pos;
  const version = r.varint();
  if (version !== 1 && version !== 2)
    fail("unsupported-tx-version", `unsupported transaction version ${version}`, start);
  const unlockTime = r.varint();
  const { vin } = readVin(r);
  const coinbase = vin.length === 1 && vin[0].gen;
  const vout = readVout(r, version, coinbase ? MAX_COINBASE_VOUT_COUNT : MAX_NON_COINBASE_VOUT_COUNT);
  const extraBytes = r.blob(MAX_TX_BYTES);
  if (options.extraBudget) {
    options.extraBudget.remaining -= extraBytes.length;
    if (options.extraBudget.remaining < 0) {
      fail("limits", `total extra bytes exceed ${options.extraBudget.limit}`, r.pos, { batchLimit: true });
    }
  }
  const extra = Array.from(extraBytes);
  const prefixEnd = r.pos;
  const json = { version, unlock_time: unlockTime, vin, vout, extra };

  let rctEnd = prefixEnd;
  let rctType = 0;
  if (version === 1) {
    // v1 signatures are raw: for every key input, exactly key_offsets.size()
    // 64-byte signatures follow, with no per-input count prefix. Coinbase gen
    // inputs have no signature bytes. monero-ts omits signatures on v1
    // transfers and keeps an empty array on v1 coinbase transactions.
    let hasSignatures = false;
    for (const input of vin) {
      const sigSize = input.key && Array.isArray(input.key.key_offsets) ? input.key.key_offsets.length : 0;
      if (sigSize === 0) continue;
      hasSignatures = true;
      r.take(sigSize * 64);
    }
    if (!hasSignatures) json.signatures = [];
    rctEnd = r.pos;
  } else if (vin.length === 0) {
    fail("unsupported-transaction", "version 2 transaction with no inputs", prefixEnd);
  } else {
    const baseStart = r.pos;
    const base = readRctBase(r, vin.length, vout.length);
    rctType = base.type;
    json.rct_signatures = base.json;
    const baseEnd = r.pos;
    rctEnd = baseEnd;
    if (rctType !== 0) {
      const firstOffsets = vin[0]?.key?.key_offsets;
      if (firstOffsets && firstOffsets.length === 0) fail("bad-input", "first key input has no key offsets", baseEnd);
      const mixin = firstOffsets ? firstOffsets.length - 1 : 0;
      readRctPrunable(r, rctType, vin.length, vout.length, mixin);
      rctEnd = r.pos;
    }
    // v2 hash pieces: prefix, rct base, and prunable (zero for RCTTypeNull).
    const prefixHash = keccak(r.bytes.subarray(start, prefixEnd));
    const baseHash = keccak(r.bytes.subarray(baseStart, baseEnd));
    const prunableHash = rctType === 0 ? new Uint8Array(32) : keccak(r.bytes.subarray(baseEnd, rctEnd));
    const hash = toHex(keccakConcat(prefixHash, baseHash, prunableHash));
    return { json, hash, end: rctEnd, version };
  }
  // v1: the whole blob is hashed
  const hash = toHex(keccak(r.bytes.subarray(start, rctEnd)));
  return { json, hash, end: rctEnd, version };
};

export function decodeTransactionBlob(bytes, options = {}) {
  if (bytes instanceof Uint8Array && bytes.length > MAX_TX_BYTES) {
    fail("limits", `transaction length ${bytes.length} exceeds ${MAX_TX_BYTES}`);
  }
  const r = new BinaryReader(bytes, { maxBlob: MAX_TX_BYTES });
  const out = readTransactionBody(r, options);
  if (r.remaining() !== 0) fail("trailing-bytes", `${r.remaining()} trailing bytes in transaction`, r.pos);
  return out;
}

const treeHash = (hashes) => {
  if (hashes.length === 1) return hashes[0];
  if (hashes.length === 2) return keccakConcat(hashes[0], hashes[1]);
  let cnt = 2;
  while (cnt < hashes.length) cnt <<= 1;
  cnt >>= 1;
  let ints = new Array(cnt);
  const start = 2 * cnt - hashes.length;
  for (let i = 0; i < start; i++) ints[i] = hashes[i];
  for (let i = start, j = start; j < cnt; i += 2, j += 1) ints[j] = keccakConcat(hashes[i], hashes[i + 1]);
  while (cnt > 2) {
    cnt >>= 1;
    const next = new Array(cnt);
    for (let i = 0, j = 0; j < cnt; i += 2, j += 1) next[j] = keccakConcat(ints[i], ints[i + 1]);
    ints = next;
  }
  return keccakConcat(ints[0], ints[1]);
};

const hexToKey32 = (h) => {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};

export function decodeBlockBlob(bytes, options = {}) {
  if (bytes instanceof Uint8Array && bytes.length > MAX_BLOCK_BYTES) {
    fail("limits", `block length ${bytes.length} exceeds ${MAX_BLOCK_BYTES}`);
  }
  const r = new BinaryReader(bytes);
  const start = r.pos;
  const major = r.varint();
  const minor = r.varint();
  const timestamp = r.varint();
  const prevId = r.hash();
  const nonce = r.u32();
  const headerBytes = r.bytes.subarray(start, r.pos);
  const miner = readTransactionBody(r, options);
  const txCount = r.count(100_000);
  if (txCount > Math.floor(r.remaining() / 32)) fail("truncated", `need ${txCount} tx hashes`, r.pos);
  const txHashes = new Array(txCount);
  for (let i = 0; i < txCount; i++) txHashes[i] = r.hash();
  if (r.remaining() !== 0) fail("trailing-bytes", `${r.remaining()} trailing bytes in block`, r.pos);
  const blockJson = {
    major_version: major,
    minor_version: minor,
    timestamp,
    prev_id: prevId,
    nonce,
    miner_tx: miner.json,
    tx_hashes: txHashes,
  };
  const allHashes = [hexToKey32(miner.hash), ...txHashes.map(hexToKey32)];
  const root = treeHash(allHashes);
  const body = concat(headerBytes, root, encodeVarint(txHashes.length + 1));
  // The block identifier is the hash of the length-prefixed hashing blob
  // (the serialized header, the tx tree root and the tx count varint).
  let blockHash = toHex(keccakConcat(encodeVarint(body.length), body));
  // Monero's calculate_block_hash has a consensus exception for block 202612.
  const minerVin = miner.json.vin;
  const isOrdinaryMiner = minerVin.length === 1 && minerVin[0].gen && minerVin[0].gen.height !== 202612;
  if (!isOrdinaryMiner) {
    const blobHash = toHex(keccak(r.bytes));
    if (blobHash === BLOCK_202612_BLOB_HASH) {
      blockHash = BLOCK_202612_ID;
    } else if (blockHash === BLOCK_202612_ID) {
      fail("bad-block-hash", "block id for 202612 with incorrect block blob hash", r.pos);
    }
  }
  return { json: blockJson, hash: blockHash, minerHash: miner.hash, headerBytes };
}

export { encodeVarint, treeHash };
