import { Bytes } from "./bytes.mjs";
import * as schema from "./market-payload-schema.mjs";
import { decodeGroth16Proof } from "./proof-binary.mjs";
import { MAX_ARRAY_LENGTH, MARKET_PAYLOAD_MAX_BYTES } from "./market-payload-types.mjs";
import { MAX_MARKET_OBJECT_FIELDS, MAX_MARKET_PAYLOAD_NESTING_DEPTH } from "../params/consensus.mjs";
const {
  FIELD,
  V2_KEY_IDS,
  V2_ID_KEYS,
  FIELD_VALUE_KEYS,
  U64_VALUE_KEYS,
  U32_VALUE_KEYS,
  U16_VALUE_KEYS,
  INDEX_VALUE_KEYS,
  HEX_VALUE_KEYS,
  NUMBER_VALUE_KEYS,
  STRING_INTEGER_KEYS,
  binaryWidth,
  signedInRange,
  isUnsignedKey,
  unsignedInRange,
  u16,
  u256le,
} = schema;
export function encodeBinaryValue(value, key = "", depth = 0) {
  if (depth > MAX_MARKET_PAYLOAD_NESTING_DEPTH)
    throw new RangeError(`market payload nesting exceeds depth ${MAX_MARKET_PAYLOAD_NESTING_DEPTH}`);
  if (key === "proof") {
    const bytes = value instanceof Uint8Array ? value : value?.proof instanceof Uint8Array ? value.proof : null;
    if (!bytes || bytes.length !== 256)
      throw new TypeError("formal proof payloads must contain a 256-byte Groth16 proof");
    return Bytes.concat([Bytes.from([10]), Bytes.from(bytes)]);
  }
  if (value === null) return Bytes.from([0]);
  if (value === false || value === true) return Bytes.from([1, value ? 1 : 0]);
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    if (STRING_INTEGER_KEYS.has(key))
      throw new TypeError(`${key} must use its canonical decimal-string representation`);
    if (FIELD_VALUE_KEYS.has(key)) {
      if (BigInt(value) < 0n || BigInt(value) >= FIELD) throw new RangeError("field integer is not canonical");
      return Bytes.concat([Bytes.from([2]), u256le(value)]);
    }
    const width = binaryWidth(key);
    let n = BigInt(value);
    if (!(isUnsignedKey(key) ? unsignedInRange(n, width) : signedInRange(n, width)))
      throw new RangeError("binary integer is outside its fixed-width range");
    const out = Bytes.alloc(width);
    if (n < 0n) n = (1n << BigInt(width * 8)) + n;
    for (let i = 0; i < width; i++) {
      out[i] = Number(n & 255n);
      n >>= 8n;
    }
    return Bytes.concat([Bytes.from([6, width]), out]);
  }
  if (typeof value === "string") {
    if (HEX_VALUE_KEYS.has(key) && /^(?:[0-9a-f]{2})+$/i.test(value)) {
      const raw = Bytes.from(value, "hex");
      return Bytes.concat([Bytes.from([9]), u16(raw.length), raw]);
    }
    if (
      key !== "recordId" &&
      /^-?(0|[1-9][0-9]*)$/.test(value) &&
      BigInt(value) > -(1n << 255n) &&
      BigInt(value) < 1n << 255n
    ) {
      if (NUMBER_VALUE_KEYS.has(key)) throw new TypeError(`${key} must use its canonical numeric representation`);
      const n = BigInt(value);
      if (FIELD_VALUE_KEYS.has(key)) {
        if (n < 0n || n >= FIELD) throw new RangeError("field integer is not canonical");
        return Bytes.concat([Bytes.from([2]), u256le(n)]);
      }
      const width = binaryWidth(key);
      if (!(isUnsignedKey(key) ? unsignedInRange(n, width) : signedInRange(n, width)))
        throw new RangeError(`binary integer for ${key || "unnamed field"} is outside its fixed-width range`);
      const out = Bytes.alloc(width);
      let v = n;
      if (v < 0n) v = (1n << BigInt(width * 8)) + v;
      for (let i = 0; i < width; i++) {
        out[i] = Number(v & 255n);
        v >>= 8n;
      }
      return Bytes.concat([Bytes.from([7, width]), out]);
    }
    const bytes = Bytes.from(value, "utf8");
    return Bytes.concat([Bytes.from([3]), u16(bytes.length), bytes]);
  }
  if (Array.isArray(value))
    return Bytes.concat([
      Bytes.from([4]),
      u16(value.length),
      ...value.map((item) => encodeBinaryValue(item, key, depth + 1)),
    ]);
  if (typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => {
      const ai = V2_KEY_IDS.get(a),
        bi = V2_KEY_IDS.get(b);
      if (ai === undefined || bi === undefined) throw new TypeError("unknown formal binary market payload field");
      return ai - bi;
    });
    const chunks = [Bytes.from([5]), u16(entries.length)];
    for (const [childKey, entry] of entries) {
      const id = V2_KEY_IDS.get(childKey);
      if (id === undefined) throw new TypeError(`unknown formal binary market payload field ${childKey}`);
      chunks.push(u16(id));
      chunks.push(encodeBinaryValue(entry, childKey, depth + 1));
    }
    return Bytes.concat(chunks);
  }
  throw new TypeError("unsupported value in binary market payload");
}

function requireBytes(bytes, cursor, width, key) {
  if (cursor.i + width > bytes.length) {
    const field = key || "value";
    throw new RangeError(`market payload is truncated in ${field}`);
  }
}

function readLittleEndian(bytes, cursor, width, key) {
  requireBytes(bytes, cursor, width, key);
  let value = 0n;
  for (let index = width - 1; index >= 0; index -= 1) {
    value = (value << 8n) + BigInt(bytes[cursor.i + index]);
  }
  cursor.i += width;
  return value;
}

export function decodeBinaryValue(bytes, cursor = { i: 0 }, key = "", depth = 0) {
  if (bytes.length > MARKET_PAYLOAD_MAX_BYTES) throw new RangeError("market payload exceeds 65536 bytes");
  if (depth > MAX_MARKET_PAYLOAD_NESTING_DEPTH)
    throw new RangeError(`market payload nesting exceeds depth ${MAX_MARKET_PAYLOAD_NESTING_DEPTH}`);
  if (cursor.i >= bytes.length) throw new RangeError("market payload is truncated before a value tag");
  const tag = bytes[cursor.i++];
  if (tag === 10) {
    if (key !== "proof") throw new TypeError("invalid fixed-width Groth16 proof field");
    requireBytes(bytes, cursor, 256, key);
    const proof = Bytes.from(bytes.subarray(cursor.i, cursor.i + 256));
    decodeGroth16Proof(proof);
    cursor.i += 256;
    return proof;
  }
  if (tag === 0) return null;
  if (tag === 1) {
    requireBytes(bytes, cursor, 1, key);
    const value = bytes[cursor.i++];
    if (value > 1) throw new TypeError("binary boolean is noncanonical");
    return value === 1;
  }
  if (tag === 2) {
    if (!FIELD_VALUE_KEYS.has(key)) throw new TypeError("field integer appears in a non-field field");
    const n = readLittleEndian(bytes, cursor, 32, key);
    if (n >= FIELD) throw new RangeError("field integer is not canonical");
    return n.toString();
  }
  if (tag === 6 || tag === 7) {
    requireBytes(bytes, cursor, 1, key);
    const width = bytes[cursor.i++],
      expected = binaryWidth(key);
    if (width !== expected || width < 1 || width > 32) throw new TypeError("binary integer width is noncanonical");
    let n = readLittleEndian(bytes, cursor, width, key);
    if (!isUnsignedKey(key) && n >= 1n << BigInt(width * 8 - 1)) n -= 1n << BigInt(width * 8);
    if (tag === 6) {
      const number = Number(n);
      if (!Number.isSafeInteger(number)) throw new RangeError("binary safe integer is out of range");
      return number;
    }
    return n.toString();
  }
  if (tag === 9) {
    requireBytes(bytes, cursor, 2, key);
    const len = bytes.readUInt16LE(cursor.i);
    cursor.i += 2;
    requireBytes(bytes, cursor, len, key);
    const out = bytes.subarray(cursor.i, cursor.i + len).toString("hex");
    cursor.i += len;
    return out;
  }
  if (tag === 3) {
    requireBytes(bytes, cursor, 2, key);
    const len = bytes.readUInt16LE(cursor.i);
    cursor.i += 2;
    requireBytes(bytes, cursor, len, key);
    const out = bytes.subarray(cursor.i, cursor.i + len).toString("utf8");
    cursor.i += len;
    return out;
  }
  if (tag === 4) {
    requireBytes(bytes, cursor, 2, key);
    const len = bytes.readUInt16LE(cursor.i);
    cursor.i += 2;
    const maximum = MAX_ARRAY_LENGTH[key] ?? 256;
    if (len > maximum) throw new RangeError(`${key || "array"} exceeds maximum length ${maximum}`);
    return Array.from({ length: len }, () => decodeBinaryValue(bytes, cursor, key, depth + 1));
  }
  if (tag === 5) {
    requireBytes(bytes, cursor, 2, key);
    const len = bytes.readUInt16LE(cursor.i);
    cursor.i += 2;
    if (len > MAX_MARKET_OBJECT_FIELDS)
      throw new RangeError(`market object exceeds ${MAX_MARKET_OBJECT_FIELDS} fields`);
    const out = {};
    for (let i = 0; i < len; i++) {
      requireBytes(bytes, cursor, 2, key);
      let id = bytes.readUInt16LE(cursor.i);
      cursor.i += 2;
      let childKey;
      if (id === 0xffff) {
        throw new TypeError("unknown binary market payload field id 0xffff");
      } else {
        childKey = V2_ID_KEYS.get(id);
        if (childKey === undefined) throw new TypeError("unknown binary market payload field id");
      }
      if (Object.hasOwn(out, childKey)) throw new TypeError("duplicate binary market payload field");
      out[childKey] = decodeBinaryValue(bytes, cursor, childKey, depth + 1);
    }
    return out;
  }
  throw new TypeError("invalid binary market payload value tag");
}
