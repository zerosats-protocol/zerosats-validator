// ZSAT receiving address: bech32m (BIP-350) over version || ownerPk || viewPk.
// ownerPk is the BN254 scalar-field owner key Poseidon(spendSecret), 32 bytes little-endian like payload fields.
// viewPk is the X25519 note-encryption public key, 32 raw bytes.
import { ADDRESS_HRP, ADDRESS_PAYLOAD_BYTES, ADDRESS_VERSION_V1, REFERRAL_CODE_HRP } from "../params/address.mjs";
import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";
import { Bytes } from "./bytes.mjs";
import {
  BECH32_BITS_PER_WORD,
  BECH32_CHARSET,
  BECH32_CHECKSUM_LENGTH,
  BECH32M_CONST,
  bech32Encode,
  bech32ExpandHrp,
  bech32Polymod,
  bech32WordsToBytes,
  bytesToBech32Words,
} from "./bech32.mjs";
import { fieldBytes } from "./field-bytes.mjs";

export const ADDRESS_ERROR_CODES = Object.freeze({
  NOT_A_STRING: "ADDRESS_NOT_A_STRING",
  BITCOIN_ADDRESS: "ADDRESS_IS_BITCOIN_ADDRESS",
  MIXED_CASE: "ADDRESS_MIXED_CASE",
  MALFORMED: "ADDRESS_MALFORMED",
  BAD_CHECKSUM: "ADDRESS_BAD_CHECKSUM",
  UNKNOWN_HRP: "ADDRESS_UNKNOWN_HRP",
  WRONG_NETWORK: "ADDRESS_WRONG_NETWORK",
  INVALID_PADDING: "ADDRESS_INVALID_PADDING",
  UNKNOWN_VERSION: "ADDRESS_UNKNOWN_VERSION",
  WRONG_LENGTH: "ADDRESS_WRONG_LENGTH",
  INVALID_OWNER_PK: "ADDRESS_INVALID_OWNER_PK",
  INVALID_VIEW_PK: "ADDRESS_INVALID_VIEW_PK",
  UNKNOWN_NETWORK: "ADDRESS_UNKNOWN_NETWORK",
  IS_PAYMENT_ADDRESS: "ADDRESS_IS_PAYMENT_ADDRESS",
  IS_REFERRAL_CODE: "ADDRESS_IS_REFERRAL_CODE",
});

export class ZsatAddressError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ZsatAddressError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new ZsatAddressError(code, message);
};

const CHARSET = BECH32_CHARSET;
const CHECKSUM_LENGTH = BECH32_CHECKSUM_LENGTH;
const BITS_PER_WORD = BECH32_BITS_PER_WORD;
// The 90-character BIP-173 limit is dropped (a v1 address is 115-116 characters); instead the input is bounded by
// the longest HRP, the separator, the longest known payload and the checksum.
// consensus-math-allow: derives encoding bounds from string lengths and bit widths.
const MAX_ADDRESS_LENGTH =
  // consensus-math-allow: derives the maximum HRP character count.
  Math.max(...Object.values(ADDRESS_HRP).map((hrp) => hrp.length)) +
  1 +
  // consensus-math-allow: converts maximum address payload bytes to 5-bit words.
  Math.ceil((Math.max(...Object.values(ADDRESS_PAYLOAD_BYTES)) * 8) / BITS_PER_WORD) +
  CHECKSUM_LENGTH;
const BITCOIN_PREFIXES = ["bc1", "tb1", "bcrt1"];
// Base58 Bitcoin addresses: mainnet P2PKH/P2SH (1, 3) and testnet/signet/regtest P2PKH/P2SH (m, n, 2),
// recognised by first character, base58 alphabet and length so that other strings are not misreported.
const BITCOIN_BASE58_FIRST_CHARACTERS = ["1", "3", "m", "n", "2"];
const BITCOIN_BASE58_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{26,35}$/;

function wordsToBytes(words) {
  const bytes = bech32WordsToBytes(words);
  if (bytes === null) fail(ADDRESS_ERROR_CODES.INVALID_PADDING, "address padding is longer than 4 bits or not zero");
  return bytes;
}

function littleEndianToBigInt(bytes) {
  let value = 0n;
  for (let index = bytes.length - 1; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[index]);
  return value;
}

// Curve25519 (Montgomery form v^2 = u^3 + A*u^2 + u over 2^255 - 19).
const CURVE25519_P = (1n << 255n) - 19n;
const CURVE25519_A = 486662n;
const CURVE25519_A24 = (CURVE25519_A - 2n) / 4n;
const CURVE25519_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;

const mod = (value) => ((value % CURVE25519_P) + CURVE25519_P) % CURVE25519_P;

function powMod(base, exponent) {
  let result = 1n;
  let factor = mod(base);
  let remaining = exponent;
  while (remaining > 0n) {
    if (remaining & 1n) result = (result * factor) % CURVE25519_P;
    factor = (factor * factor) % CURVE25519_P;
    remaining >>= 1n;
  }
  return result;
}

// Unclamped x-only Montgomery ladder; returns [X, Z] of scalar * (u, 1).
function montgomeryLadder(scalar, u) {
  let x2 = 1n;
  let z2 = 0n;
  let x3 = u;
  let z3 = 1n;
  for (let bit = BigInt(scalar.toString(2).length - 1); bit >= 0n; bit -= 1n) {
    const swap = (scalar >> bit) & 1n;
    if (swap) [x2, x3, z2, z3] = [x3, x2, z3, z2];
    const a = mod(x2 + z2);
    const aa = mod(a * a);
    const b = mod(x2 - z2);
    const bb = mod(b * b);
    const e = mod(aa - bb);
    const c = mod(x3 + z3);
    const d = mod(x3 - z3);
    const da = mod(d * a);
    const cb = mod(c * b);
    x3 = mod((da + cb) * (da + cb));
    z3 = mod(u * mod((da - cb) * (da - cb)));
    x2 = mod(aa * bb);
    z2 = mod(e * (aa + CURVE25519_A24 * e));
    if (swap) [x2, x3, z2, z3] = [x3, x2, z3, z2];
  }
  return [x2, z2];
}

// A view key must be a canonical u-coordinate of a point on Curve25519 (not its twist)
// in the prime-order subgroup, excluding the identity and every small-order point.
function isValidViewPublicKey(bytes) {
  const u = littleEndianToBigInt(bytes);
  if (u >= CURVE25519_P) return false;
  const rightHandSide = mod(u * u * u + CURVE25519_A * u * u + u);
  if (rightHandSide !== 0n && powMod(rightHandSide, (CURVE25519_P - 1n) / 2n) !== 1n) return false;
  const [, smallOrderZ] = montgomeryLadder(8n, u);
  if (smallOrderZ === 0n) return false;
  const [, primeOrderZ] = montgomeryLadder(CURVE25519_ORDER, u);
  return primeOrderZ === 0n;
}

function parseOwnerPk(ownerPk) {
  // Only bigint or a plain decimal string: Numbers lose precision and BigInt() also accepts hex and booleans.
  if (typeof ownerPk !== "bigint" && !(typeof ownerPk === "string" && /^[0-9]+$/.test(ownerPk))) {
    fail(ADDRESS_ERROR_CODES.INVALID_OWNER_PK, "ownerPk must be a bigint or a decimal string");
  }
  const value = BigInt(ownerPk);
  if (value <= 0n || value >= BN254_SCALAR_MODULUS) {
    fail(ADDRESS_ERROR_CODES.INVALID_OWNER_PK, "ownerPk must be a non-zero canonical BN254 scalar field element");
  }
  return value;
}

function parseViewPk(viewPk) {
  let bytes;
  if (viewPk instanceof Uint8Array) bytes = Uint8Array.from(viewPk);
  else if (typeof viewPk === "string" && /^[0-9a-fA-F]{64}$/.test(viewPk)) bytes = Bytes.from(viewPk, "hex");
  else fail(ADDRESS_ERROR_CODES.INVALID_VIEW_PK, "viewPk must be 32 bytes or 64 hex characters");
  if (bytes.length !== 32) fail(ADDRESS_ERROR_CODES.INVALID_VIEW_PK, "viewPk must be 32 bytes");
  if (!isValidViewPublicKey(bytes)) {
    fail(ADDRESS_ERROR_CODES.INVALID_VIEW_PK, "viewPk is not a prime-order Curve25519 point");
  }
  return bytes;
}

function hrpForNetwork(network, prefixes = ADDRESS_HRP) {
  if (!Object.hasOwn(prefixes, network)) fail(ADDRESS_ERROR_CODES.UNKNOWN_NETWORK, `unknown network: ${network}`);
  return prefixes[network];
}

function encodeAddress({ network, ownerPk, viewPk }, prefixes) {
  const hrp = hrpForNetwork(network, prefixes);
  const owner = parseOwnerPk(ownerPk);
  const view = parseViewPk(viewPk);
  const payload = new Uint8Array(ADDRESS_PAYLOAD_BYTES[ADDRESS_VERSION_V1]);
  payload[0] = ADDRESS_VERSION_V1;
  payload.set(fieldBytes(owner), 1);
  payload.set(view, 33);
  return bech32Encode(hrp, bytesToBech32Words(payload), BECH32M_CONST);
}

export function encodeZsatAddress(details) {
  return encodeAddress(details, ADDRESS_HRP);
}

export function encodeReferralCode(details) {
  return encodeAddress(details, REFERRAL_CODE_HRP);
}

function looksLikeBitcoinAddress(address) {
  const lowercase = address.toLowerCase();
  if (BITCOIN_PREFIXES.some((prefix) => lowercase.startsWith(prefix))) return true;
  return BITCOIN_BASE58_FIRST_CHARACTERS.includes(address[0]) && BITCOIN_BASE58_PATTERN.test(address);
}

function decodeAddress(address, network, prefixes, otherPrefixes, otherCode, otherMessage) {
  const expectedHrp = hrpForNetwork(network, prefixes);
  if (typeof address !== "string") fail(ADDRESS_ERROR_CODES.NOT_A_STRING, "address must be a string");
  if (address.length > MAX_ADDRESS_LENGTH) {
    fail(ADDRESS_ERROR_CODES.WRONG_LENGTH, `address is longer than ${MAX_ADDRESS_LENGTH} characters`);
  }
  const lowercase = address.toLowerCase();
  // Checked before case: base58 Bitcoin addresses are mixed case by design.
  if (looksLikeBitcoinAddress(address)) {
    fail(ADDRESS_ERROR_CODES.BITCOIN_ADDRESS, "this is a Bitcoin address, not a ZSAT address");
  }
  if (address !== lowercase && address !== address.toUpperCase()) {
    fail(ADDRESS_ERROR_CODES.MIXED_CASE, "address must be all lowercase or all uppercase");
  }
  const separator = lowercase.lastIndexOf("1");
  if (separator < 1 || lowercase.length - separator - 1 < CHECKSUM_LENGTH) {
    fail(ADDRESS_ERROR_CODES.MALFORMED, "address has no valid separator and checksum");
  }
  for (const character of lowercase) {
    const code = character.charCodeAt(0);
    if (code < 33 || code > 126) fail(ADDRESS_ERROR_CODES.MALFORMED, "address contains a non-printable character");
  }
  const hrp = lowercase.slice(0, separator);
  const data = [];
  for (const character of lowercase.slice(separator + 1)) {
    const word = CHARSET.indexOf(character);
    if (word < 0) fail(ADDRESS_ERROR_CODES.MALFORMED, `address contains invalid character "${character}"`);
    data.push(word);
  }
  if (bech32Polymod([...bech32ExpandHrp(hrp), ...data]) !== BECH32M_CONST) {
    fail(ADDRESS_ERROR_CODES.BAD_CHECKSUM, "address bech32m checksum is invalid");
  }
  if (hrp !== expectedHrp) {
    if (Object.values(otherPrefixes).includes(hrp)) fail(otherCode, otherMessage);
    if (Object.values(prefixes).includes(hrp)) {
      fail(ADDRESS_ERROR_CODES.WRONG_NETWORK, `address is for another network (${hrp}), expected ${expectedHrp}`);
    }
    fail(ADDRESS_ERROR_CODES.UNKNOWN_HRP, `address prefix ${hrp} is not a ZSAT address prefix`);
  }
  const payload = wordsToBytes(data.slice(0, -CHECKSUM_LENGTH));
  if (payload.length === 0) fail(ADDRESS_ERROR_CODES.WRONG_LENGTH, "address payload is empty");
  const version = payload[0];
  if (!Object.hasOwn(ADDRESS_PAYLOAD_BYTES, version)) {
    fail(ADDRESS_ERROR_CODES.UNKNOWN_VERSION, `unknown address version ${version}`);
  }
  if (payload.length !== ADDRESS_PAYLOAD_BYTES[version]) {
    fail(
      ADDRESS_ERROR_CODES.WRONG_LENGTH,
      `address version ${version} payload must be ${ADDRESS_PAYLOAD_BYTES[version]} bytes`,
    );
  }
  const ownerPk = littleEndianToBigInt(payload.subarray(1, 33));
  if (ownerPk === 0n || ownerPk >= BN254_SCALAR_MODULUS) {
    fail(ADDRESS_ERROR_CODES.INVALID_OWNER_PK, "address ownerPk is not a non-zero canonical BN254 field element");
  }
  const viewPk = payload.subarray(33, 65);
  if (!isValidViewPublicKey(viewPk)) {
    fail(ADDRESS_ERROR_CODES.INVALID_VIEW_PK, "address viewPk is not a prime-order Curve25519 point");
  }
  return { network, version, ownerPk: ownerPk.toString(), viewPkHex: Bytes.from(viewPk).toString("hex") };
}

export function decodeZsatAddress(address, network) {
  return decodeAddress(
    address,
    network,
    ADDRESS_HRP,
    REFERRAL_CODE_HRP,
    ADDRESS_ERROR_CODES.IS_REFERRAL_CODE,
    "this is a referral code, not a payment address",
  );
}

export function decodeReferralCode(code, network) {
  return decodeAddress(
    code,
    network,
    REFERRAL_CODE_HRP,
    ADDRESS_HRP,
    ADDRESS_ERROR_CODES.IS_PAYMENT_ADDRESS,
    "这是收款地址，不是引荐码",
  );
}
