const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeString(value, encoding) {
  if (encoding === "hex") {
    const hex = String(value);
    if (!/^(?:[0-9a-f]{2})*$/i.test(hex)) throw new TypeError("hex string must contain complete byte pairs");
    // consensus-math-allow: derives byte length from an even-length hex string.
    const length = Math.floor(hex.length / 2);
    const output = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      output[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    }
    return output;
  }
  if (encoding === "ascii") {
    const text = String(value);
    for (const character of text) {
      if (character.charCodeAt(0) > 0x7f) throw new TypeError("ASCII string contains a non-ASCII character");
    }
    return Uint8Array.from(text, (character) => character.charCodeAt(0));
  }
  return textEncoder.encode(String(value));
}

function decodeString(bytes, encoding) {
  if (encoding === "hex") {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  if (encoding === "ascii") {
    if (bytes.some((byte) => byte > 0x7f)) throw new TypeError("ASCII bytes contain a non-ASCII byte");
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  }
  return textDecoder.decode(bytes);
}

export class Bytes extends Uint8Array {
  static from(value, encoding) {
    if (typeof value === "string") return new Bytes(encodeString(value, encoding));
    if (value instanceof ArrayBuffer) return new Bytes(value.slice(0));
    if (ArrayBuffer.isView(value)) {
      return new Bytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
    return new Bytes(value);
  }

  static alloc(length) {
    return new Bytes(length);
  }

  static concat(values, totalLength = values.reduce((sum, value) => sum + value.length, 0)) {
    const output = new Bytes(totalLength);
    let offset = 0;
    for (const value of values) {
      output.set(value, offset);
      offset += value.length;
    }
    return output;
  }

  static of(...values) {
    return new Bytes(values);
  }

  toString(encoding = "utf8") {
    return decodeString(this, encoding);
  }

  equals(other) {
    if (this.length !== other.length) return false;
    return this.every((byte, index) => byte === other[index]);
  }

  copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
    const copied = this.subarray(sourceStart, sourceEnd);
    target.set(copied, targetStart);
    return copied.length;
  }

  writeUInt16LE(value, offset = 0) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new RangeError("value must fit u16");
    if (!Number.isInteger(offset) || offset < 0 || offset + 2 > this.length)
      throw new RangeError("u16 write is out of bounds");
    this[offset] = value & 0xff;
    this[offset + 1] = (value >>> 8) & 0xff;
    return offset + 2;
  }

  readUInt16LE(offset = 0) {
    return this[offset] | (this[offset + 1] << 8);
  }

  writeUInt8(value, offset = 0) {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new RangeError("value must fit u8");
    if (!Number.isInteger(offset) || offset < 0 || offset + 1 > this.length)
      throw new RangeError("u8 write is out of bounds");
    this[offset] = value;
    return offset + 1;
  }

  readUInt8(offset = 0) {
    return this[offset];
  }

  writeUInt32LE(value, offset = 0) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError("value must fit u32");
    new DataView(this.buffer, this.byteOffset, this.byteLength).setUint32(offset, value, true);
    return offset + 4;
  }

  readUInt32LE(offset = 0) {
    return new DataView(this.buffer, this.byteOffset, this.byteLength).getUint32(offset, true);
  }

  writeInt32LE(value, offset = 0) {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff)
      throw new RangeError("value must fit i32");
    new DataView(this.buffer, this.byteOffset, this.byteLength).setInt32(offset, value, true);
    return offset + 4;
  }

  writeBigUInt64LE(value, offset = 0) {
    let remaining = BigInt(value);
    if (remaining < 0n || remaining > 0xffffffffffffffffn) throw new RangeError("value must fit u64");
    if (!Number.isInteger(offset) || offset < 0 || offset + 8 > this.length)
      throw new RangeError("u64 write is out of bounds");
    for (let index = 0; index < 8; index += 1) {
      this[offset + index] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
    return offset + 8;
  }
}
