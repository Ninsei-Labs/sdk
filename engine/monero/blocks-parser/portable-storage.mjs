// Epee portable-storage binary reader, limited to the data a Monero daemon
// sends for get_blocks_by_height.bin. No network, no globals, no WASM.
import { ParserError, fail } from "./errors.mjs";

const SIG_A = 0x01011101;
const SIG_B = 0x01020101;
const FORMAT_VERSION = 1;
const TYPE = {
  INT64: 1,
  INT32: 2,
  INT16: 3,
  INT8: 4,
  UINT64: 5,
  UINT32: 6,
  UINT16: 7,
  UINT8: 8,
  DOUBLE: 9,
  STRING: 10,
  BOOL: 11,
  OBJECT: 12,
  ARRAY: 13,
};
const ARRAY_FLAG = 0x80;
const MIN_ELEMENT_BYTES = {
  [TYPE.INT64]: 8,
  [TYPE.INT32]: 4,
  [TYPE.INT16]: 2,
  [TYPE.INT8]: 1,
  [TYPE.UINT64]: 8,
  [TYPE.UINT32]: 4,
  [TYPE.UINT16]: 2,
  [TYPE.UINT8]: 1,
  [TYPE.DOUBLE]: 8,
  [TYPE.STRING]: 1,
  [TYPE.BOOL]: 1,
  [TYPE.OBJECT]: 1,
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

class Reader {
  constructor(bytes) {
    if (!(bytes instanceof Uint8Array)) fail("bad-input", "expected Uint8Array");
    this.bytes = bytes;
    this.pos = 0;
    this.objects = 0;
    this.fields = 0;
    this.strings = 0;
    this.depth = 0;
    this.limits = {
      objects: 1_000_000,
      fields: 2_000_000,
      strings: 2_000_000,
      depth: 100,
      stringBytes: 100 * 1024 * 1024,
    };
  }
  remaining() {
    return this.bytes.length - this.pos;
  }
  need(n, what = "bytes") {
    if (n < 0 || n > this.remaining()) fail("truncated", `need ${n} ${what}, have ${this.remaining()}`, this.pos);
  }
  take(n) {
    this.need(n);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  u8() {
    this.need(1);
    return this.bytes[this.pos++];
  }
  u16() {
    const b = this.take(2);
    return b[0] | (b[1] << 8);
  }
  u32() {
    const b = this.take(4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }
  u64() {
    let v = 0n;
    const b = this.take(8);
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  }
  i64() {
    let v = 0n;
    const b = this.take(8);
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    if (v >= 1n << 63n) v -= 1n << 64n;
    return v >= -BigInt(Number.MAX_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  }
  f64() {
    const b = this.take(8);
    return new DataView(b.buffer, b.byteOffset, 8).getFloat64(0, true);
  }
  // Portable-storage varint: low two bits of the first byte select 1, 2, 4 or 8 bytes;
  // the remaining bits are the little-endian value.
  varint() {
    this.need(1);
    const first = this.bytes[this.pos];
    const mark = first & 3;
    let raw;
    if (mark === 0) raw = BigInt(this.u8());
    else if (mark === 1) raw = BigInt(this.u16());
    else if (mark === 2) raw = BigInt(this.u32());
    else {
      raw = 0n;
      const b = this.take(8);
      for (let i = 7; i >= 0; i--) raw = (raw << 8n) | BigInt(b[i]);
    }
    const v = raw >> 2n;
    if (v > BigInt(Number.MAX_SAFE_INTEGER))
      fail("size-too-large", "portable-storage varint exceeds safe integer", this.pos);
    return Number(v);
  }
  stringBytes(max = this.limits.stringBytes) {
    if (++this.strings > this.limits.strings) fail("limits", "too many strings", this.pos);
    const n = this.varint();
    if (n > max) fail("limits", `string length ${n} exceeds ${max}`, this.pos);
    return this.take(n);
  }
  fieldName() {
    const n = this.u8();
    if (n === 0) fail("bad-name", "empty portable-storage field name", this.pos - 1);
    const b = this.take(n);
    try {
      return utf8.decode(b);
    } catch {
      fail("bad-name", "field name is not UTF-8", this.pos - n);
    }
  }
  section() {
    if (++this.depth > this.limits.depth) fail("limits", "portable-storage nesting too deep", this.pos);
    this.objects += 1;
    if (this.objects > this.limits.objects) fail("limits", "too many objects", this.pos);
    const count = this.varint();
    if (count > this.limits.fields - this.fields) fail("limits", "too many fields", this.pos);
    if (count > Math.floor(this.remaining() / 2))
      fail("truncated", `section of ${count} fields does not fit`, this.pos);
    this.fields += count;
    const out = Object.create(null);
    for (let i = 0; i < count; i++) {
      const name = this.fieldName();
      if (Object.prototype.hasOwnProperty.call(out, name)) fail("duplicate-field", `duplicate field ${name}`, this.pos);
      out[name] = this.entry();
    }
    this.depth -= 1;
    return out;
  }
  entry() {
    const type = this.u8();
    if (type & ARRAY_FLAG) return this.array(type & ~ARRAY_FLAG);
    return this.value(type);
  }
  array(type) {
    if (type === TYPE.ARRAY) fail("unsupported-type", "nested portable-storage arrays are not supported", this.pos);
    const count = this.varint();
    if (count > this.limits.fields - this.fields) fail("limits", "too many fields", this.pos);
    const minBytes = MIN_ELEMENT_BYTES[type];
    if (minBytes === undefined) fail("unsupported-type", `unsupported portable-storage type ${type}`, this.pos - 1);
    if (count > Math.floor(this.remaining() / minBytes))
      fail("truncated", `array of ${count} elements does not fit`, this.pos);
    this.fields += count;
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = this.value(type);
    return out;
  }
  value(type) {
    switch (type) {
      case TYPE.INT64:
        return this.i64();
      case TYPE.INT32: {
        const b = this.take(4);
        return b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24);
      }
      case TYPE.INT16: {
        const v = this.u16();
        return v & 0x8000 ? v - 0x10000 : v;
      }
      case TYPE.INT8: {
        const v = this.u8();
        return v & 0x80 ? v - 0x100 : v;
      }
      case TYPE.UINT64:
        return this.u64();
      case TYPE.UINT32:
        return this.u32();
      case TYPE.UINT16:
        return this.u16();
      case TYPE.UINT8:
        return this.u8();
      case TYPE.DOUBLE:
        return this.f64();
      case TYPE.STRING:
        return this.stringBytes();
      case TYPE.BOOL: {
        const v = this.u8();
        if (v > 1) fail("bad-bool", `invalid bool ${v}`, this.pos - 1);
        return v === 1;
      }
      case TYPE.OBJECT:
        return this.section();
      default:
        fail("unsupported-type", `unsupported portable-storage type ${type}`, this.pos - 1);
    }
  }
}

export function decodePortableStorage(bytes) {
  const r = new Reader(bytes);
  r.need(9, "portable-storage header");
  const a = r.u32(),
    b = r.u32(),
    ver = r.u8();
  if (a !== SIG_A || b !== SIG_B) fail("bad-signature", "not an epee portable-storage payload", 0);
  if (ver !== FORMAT_VERSION) fail("unsupported-version", `portable-storage version ${ver}`, 8);
  const root = r.section();
  if (r.remaining() !== 0) fail("trailing-bytes", `${r.remaining()} trailing bytes after portable-storage root`, r.pos);
  return root;
}

export { Reader, TYPE, ARRAY_FLAG };
