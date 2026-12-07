import { Bytes } from "../encoding/bytes.mjs";
import { createHash } from "../encoding/hash.mjs";
import { compareCodePoints } from "../encoding/canonical-order.mjs";

const DOMAIN = Bytes.from("ZSAT-STATE-v1\0", "utf8");
const MAX_DEPTH = 64;

// Type tags of the canonical state encoding, shared by serializeState and deserializeState.
const TAG = Object.freeze({
  NULL: 0,
  FALSE: 1,
  TRUE: 2,
  NUMBER: 3,
  BIGINT: 4,
  STRING: 5,
  BYTES: 6,
  ARRAY: 7,
  OBJECT: 8,
});

function lengthPrefix(length) {
  if (!Number.isSafeInteger(length) || length < 0 || length > 0xffffffff) {
    throw new RangeError("canonical state value length exceeds u32");
  }
  const bytes = Bytes.alloc(4);
  bytes.writeUInt32LE(length);
  return bytes;
}

function encodeText(tag, text) {
  const bytes = Bytes.from(text, "utf8");
  return Bytes.concat([Bytes.from([tag]), lengthPrefix(bytes.length), bytes]);
}

function encodeValue(value, ancestors, depth, path = "$state") {
  if (depth > MAX_DEPTH) throw new RangeError("canonical state nesting exceeds 64 levels");
  if (value === undefined) throw new TypeError(`undefined is not valid in canonical state at ${path}`);
  if (value === null) return Bytes.from([TAG.NULL]);
  if (value === false) return Bytes.from([TAG.FALSE]);
  if (value === true) return Bytes.from([TAG.TRUE]);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("canonical state numbers must be safe integers");
    return encodeText(TAG.NUMBER, Object.is(value, -0) ? "0" : String(value));
  }
  if (typeof value === "bigint") return encodeText(TAG.BIGINT, value.toString(10));
  if (typeof value === "string") return encodeText(TAG.STRING, value);
  if (value instanceof Uint8Array) {
    return Bytes.concat([Bytes.from([TAG.BYTES]), lengthPrefix(value.length), Bytes.from(value)]);
  }
  if (typeof value !== "object") throw new TypeError(`unsupported canonical state type: ${typeof value}`);
  if (ancestors.has(value)) throw new TypeError("cyclic values are not valid in canonical state");

  ancestors.add(value);
  let encoded;
  if (Array.isArray(value)) {
    encoded = Bytes.concat([
      Bytes.from([TAG.ARRAY]),
      lengthPrefix(value.length),
      ...value.map((item, index) => encodeValue(item, ancestors, depth + 1, `${path}[${index}]`)),
    ]);
  } else {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError("canonical state objects must be plain objects");
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string"))
      throw new TypeError("symbol keys are not valid in canonical state");
    if (keys.some((key) => /[^\x00-\x7f]/.test(key))) {
      throw new TypeError("canonical state object keys must be ASCII");
    }
    keys.sort(compareCodePoints);
    const entries = [];
    for (const key of keys) {
      entries.push(encodeText(TAG.STRING, key), encodeValue(value[key], ancestors, depth + 1, `${path}.${key}`));
    }
    encoded = Bytes.concat([Bytes.from([TAG.OBJECT]), lengthPrefix(keys.length), ...entries]);
  }
  ancestors.delete(value);
  return encoded;
}

const DECIMAL_INTEGER = /^-?(?:0|[1-9][0-9]*)$/;

function readLength(bytes, cursor) {
  if (cursor.offset + 4 > bytes.length) throw new RangeError("canonical state length is truncated");
  const length = bytes.readUInt32LE(cursor.offset);
  cursor.offset += 4;
  if (length > bytes.length - cursor.offset) throw new RangeError("canonical state length exceeds the input");
  return length;
}

function readText(bytes, cursor) {
  const length = readLength(bytes, cursor);
  const text = Bytes.from(bytes.subarray(cursor.offset, cursor.offset + length)).toString("utf8");
  cursor.offset += length;
  return text;
}

function readDecimal(bytes, cursor) {
  const text = readText(bytes, cursor);
  if (!DECIMAL_INTEGER.test(text)) throw new RangeError("canonical state integer is not decimal");
  return text;
}

function decodeValue(bytes, cursor, depth) {
  if (depth > MAX_DEPTH) throw new RangeError("canonical state nesting exceeds 64 levels");
  if (cursor.offset >= bytes.length) throw new RangeError("canonical state value is truncated");
  const tag = bytes[cursor.offset];
  cursor.offset += 1;
  switch (tag) {
    case TAG.NULL:
      return null;
    case TAG.FALSE:
      return false;
    case TAG.TRUE:
      return true;
    case TAG.NUMBER: {
      const value = Number(readDecimal(bytes, cursor));
      if (!Number.isSafeInteger(value)) throw new RangeError("canonical state number is not a safe integer");
      return value;
    }
    case TAG.BIGINT:
      return BigInt(readDecimal(bytes, cursor));
    case TAG.STRING:
      return readText(bytes, cursor);
    case TAG.BYTES: {
      const length = readLength(bytes, cursor);
      const value = Uint8Array.from(bytes.subarray(cursor.offset, cursor.offset + length));
      cursor.offset += length;
      return value;
    }
    case TAG.ARRAY: {
      const length = readLength(bytes, cursor);
      const items = [];
      for (let index = 0; index < length; index += 1) items.push(decodeValue(bytes, cursor, depth + 1));
      return items;
    }
    case TAG.OBJECT: {
      const length = readLength(bytes, cursor);
      const object = {};
      for (let index = 0; index < length; index += 1) {
        if (bytes[cursor.offset] !== TAG.STRING) throw new RangeError("canonical state key is not a string");
        cursor.offset += 1;
        const key = readText(bytes, cursor);
        // defineProperty keeps a "__proto__" key as an own property instead of replacing the prototype.
        Object.defineProperty(object, key, {
          value: decodeValue(bytes, cursor, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return object;
    }
    default:
      throw new RangeError(`canonical state tag ${tag} is unknown`);
  }
}

/**
 * The inverse of serializeState. Accepts only the canonical encoding: the decoded value must serialize back to the
 * same bytes, so duplicate or unsorted keys, non-minimal integers and trailing bytes are rejected with a RangeError.
 */
export function deserializeState(bytes) {
  const input = Bytes.from(bytes);
  const cursor = { offset: 0 };
  let value;
  try {
    value = decodeValue(input, cursor, 0);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new RangeError(`canonical state is malformed: ${error.message}`);
  }
  if (cursor.offset !== input.length) throw new RangeError("canonical state has trailing bytes");
  let reencoded;
  try {
    reencoded = serializeState(value);
  } catch (error) {
    throw new RangeError(`canonical state is malformed: ${error.message}`);
  }
  if (!Bytes.from(reencoded).equals(input)) throw new RangeError("canonical state encoding is not canonical");
  return value;
}

export function serializeState(state) {
  return encodeValue(state, new Set(), 0);
}

export function hashState(state) {
  return createHash("sha256")
    .update(Bytes.concat([DOMAIN, serializeState(state)]))
    .digest("hex");
}
