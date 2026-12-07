// BIP-173 (bech32) and BIP-350 (bech32m) primitives. Pure functions with no dependencies, shared by the ZSAT
// receiving address and Bitcoin segwit address encoding.
export const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
export const BECH32_CONST = 1;
export const BECH32M_CONST = 0x2bc830a3;
export const BECH32_CHECKSUM_LENGTH = 6;
const BITS_PER_WORD = 5;
const WORD_MASK = (1 << BITS_PER_WORD) - 1;
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
export const BECH32_BITS_PER_WORD = BITS_PER_WORD;

export function bech32Polymod(values) {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << BITS_PER_WORD) ^ value;
    for (let bit = 0; bit < GENERATOR.length; bit += 1) {
      if ((top >>> bit) & 1) checksum ^= GENERATOR[bit];
    }
  }
  return checksum >>> 0;
}

export function bech32ExpandHrp(hrp) {
  const high = [...hrp].map((character) => character.charCodeAt(0) >>> BITS_PER_WORD);
  const low = [...hrp].map((character) => character.charCodeAt(0) & WORD_MASK);
  return [...high, 0, ...low];
}

function createChecksum(hrp, words, constant) {
  const placeholder = new Array(BECH32_CHECKSUM_LENGTH).fill(0);
  const remainder = bech32Polymod([...bech32ExpandHrp(hrp), ...words, ...placeholder]) ^ constant;
  const checksum = [];
  for (let index = 0; index < BECH32_CHECKSUM_LENGTH; index += 1) {
    checksum.push((remainder >>> (BITS_PER_WORD * (BECH32_CHECKSUM_LENGTH - 1 - index))) & WORD_MASK);
  }
  return checksum;
}

export function bech32Encode(hrp, words, constant) {
  return `${hrp}1${[...words, ...createChecksum(hrp, words, constant)].map((word) => BECH32_CHARSET[word]).join("")}`;
}

export function bytesToBech32Words(bytes) {
  const words = [];
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= BITS_PER_WORD) {
      bits -= BITS_PER_WORD;
      words.push((accumulator >>> bits) & WORD_MASK);
    }
    accumulator &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((accumulator << (BITS_PER_WORD - bits)) & WORD_MASK);
  return words;
}

// Returns null when the padding is longer than 4 bits or not zero (BIP-173).
export function bech32WordsToBytes(words) {
  const bytes = [];
  let accumulator = 0;
  let bits = 0;
  for (const word of words) {
    accumulator = (accumulator << BITS_PER_WORD) | word;
    bits += BITS_PER_WORD;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >>> bits) & 255);
    }
    accumulator &= (1 << bits) - 1;
  }
  if (bits >= BITS_PER_WORD || accumulator !== 0) return null;
  return Uint8Array.from(bytes);
}

// Bitcoin segwit address for a witness output script (OP_n <push program>): bech32 for v0, bech32m for v1+.
export function encodeSegwitAddress(hrp, scriptHex) {
  const script = String(scriptHex).toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(script)) throw new TypeError("witness script must be hex");
  const opcode = Number.parseInt(script.slice(0, 2), 16);
  const version = opcode === 0 ? 0 : opcode >= 0x51 && opcode <= 0x60 ? opcode - 0x50 : -1;
  const pushLength = Number.parseInt(script.slice(2, 4), 16);
  const program = Uint8Array.from(script.slice(4).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  if (version < 0 || pushLength !== program.length || program.length < 2 || program.length > 40) {
    throw new TypeError("script is not a segwit witness program");
  }
  if (version === 0 && program.length !== 20 && program.length !== 32) {
    throw new TypeError("segwit v0 program must be 20 or 32 bytes");
  }
  return bech32Encode(hrp, [version, ...bytesToBech32Words(program)], version === 0 ? BECH32_CONST : BECH32M_CONST);
}

// Inverse of encodeSegwitAddress: the witness output script of a segwit address on the network with prefix hrp.
// Throws on a wrong prefix, mixed case, bad checksum, wrong checksum variant for the version, or bad program length.
// BIP-173: an address is at most 90 characters.
const MAX_ADDRESS_LENGTH = 90;

export function decodeSegwitAddress(hrp, address) {
  const text = String(address);
  if (text.length > MAX_ADDRESS_LENGTH) throw new TypeError("address is longer than 90 characters");
  if (text !== text.toLowerCase() && text !== text.toUpperCase())
    throw new TypeError("address mixes upper and lower case");
  const lower = text.toLowerCase();
  const separator = lower.lastIndexOf("1");
  if (separator < 1) throw new TypeError("address has no separator");
  if (lower.slice(0, separator) !== hrp) throw new TypeError(`address is not for the ${hrp} network`);
  const words = [...lower.slice(separator + 1)].map((character) => BECH32_CHARSET.indexOf(character));
  // One version word, at least one data word and the checksum.
  if (words.length < BECH32_CHECKSUM_LENGTH + 2 || words.includes(-1))
    throw new TypeError("address has invalid characters or no data");
  const version = words[0];
  if (version > 16) throw new TypeError("address witness version is above 16");
  const checksum = bech32Polymod([...bech32ExpandHrp(hrp), ...words]);
  const expected = version === 0 ? BECH32_CONST : BECH32M_CONST;
  if (checksum !== expected) throw new TypeError("address checksum is invalid");
  const program = bech32WordsToBytes(words.slice(1, -BECH32_CHECKSUM_LENGTH));
  if (!program || program.length < 2 || program.length > 40) throw new TypeError("address witness program is invalid");
  if (version === 0 && program.length !== 20 && program.length !== 32) {
    throw new TypeError("segwit v0 program must be 20 or 32 bytes");
  }
  const opcode = version === 0 ? 0 : 0x50 + version;
  const hex = (byte) => byte.toString(16).padStart(2, "0");
  return hex(opcode) + hex(program.length) + [...program].map(hex).join("");
}
