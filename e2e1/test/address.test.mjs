import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import {
  ADDRESS_ERROR_CODES,
  ADDRESS_HRP,
  ADDRESS_VERSION_V1,
  BN254_SCALAR_MODULUS,
  decodeZsatAddress,
  decodeReferralCode,
  encodeReferralCode,
  encodeZsatAddress,
} from "../src/consensus.mjs";
import vectors from "../fixtures/encoding-v1/address-vectors.json" with { type: "json" };

const NETWORKS = ["mainnet", "signet", "regtest"];
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const CURVE25519_P = (1n << 255n) - 19n;

test("referral codes share the address payload and use distinct network HRPs", () => {
  const viewPk = x25519.getPublicKey(new Uint8Array(32).fill(44));
  for (const [network, hrp] of [
    ["mainnet", "zref"],
    ["signet", "tzref"],
    ["regtest", "rzref"],
    ["rehearsal", "pzref"],
  ]) {
    const code = encodeReferralCode({ network, ownerPk: "77", viewPk });
    assert.equal(code.startsWith(`${hrp}1`), true);
    assert.deepEqual(decodeReferralCode(code, network), {
      network,
      version: ADDRESS_VERSION_V1,
      ownerPk: "77",
      viewPkHex: Buffer.from(viewPk).toString("hex"),
    });
    assert.equal(code.length, encodeZsatAddress({ network, ownerPk: "77", viewPk }).length);
  }
  const code = encodeReferralCode({ network: "regtest", ownerPk: "77", viewPk });
  assert.throws(() => decodeReferralCode(code, "signet"), { code: ADDRESS_ERROR_CODES.WRONG_NETWORK });
  assert.throws(() => decodeReferralCode(`${code.slice(0, -1)}q`, "regtest"), {
    code: ADDRESS_ERROR_CODES.BAD_CHECKSUM,
  });
  assert.throws(() => decodeReferralCode(`${code}q`, "regtest"), { code: ADDRESS_ERROR_CODES.WRONG_LENGTH });
  assert.throws(() => decodeReferralCode(encodeZsatAddress({ network: "regtest", ownerPk: "77", viewPk }), "regtest"), {
    code: ADDRESS_ERROR_CODES.IS_PAYMENT_ADDRESS,
  });
  assert.throws(() => decodeZsatAddress(code, "regtest"), { code: ADDRESS_ERROR_CODES.IS_REFERRAL_CODE });
  assert.throws(() => decodeReferralCode(code.slice(0, 4) + code[4].toUpperCase() + code.slice(5), "regtest"), {
    code: ADDRESS_ERROR_CODES.MIXED_CASE,
  });
});

// Independent bech32m encoder for building deliberately malformed payloads.
function bytesToWords(bytes) {
  const words = [];
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((accumulator >>> bits) & 31);
    }
    accumulator &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((accumulator << (5 - bits)) & 31);
  return words;
}

function referenceBech32mWords(hrp, words, checksumConstant = 0x2bc830a3) {
  const generator = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const polymod = (values) => {
    let checksum = 1;
    for (const value of values) {
      const top = checksum >>> 25;
      checksum = ((checksum & 0x1ffffff) << 5) ^ value;
      for (let bit = 0; bit < 5; bit += 1) if ((top >>> bit) & 1) checksum ^= generator[bit];
    }
    return checksum >>> 0;
  };
  const hrpExpanded = [...[...hrp].map((c) => c.charCodeAt(0) >>> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  const remainder = polymod([...hrpExpanded, ...words, 0, 0, 0, 0, 0, 0]) ^ checksumConstant;
  const checksum = [0, 1, 2, 3, 4, 5].map((index) => (remainder >>> (5 * (5 - index))) & 31);
  return `${hrp}1${[...words, ...checksum].map((word) => CHARSET[word]).join("")}`;
}

const referenceBech32m = (hrp, bytes, checksumConstant) =>
  referenceBech32mWords(hrp, bytesToWords(bytes), checksumConstant);

const littleEndian32 = (value) => {
  const bytes = new Uint8Array(32);
  let remaining = value;
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = Number(remaining & 255n);
    remaining >>= 8n;
  }
  return bytes;
};

const validViewPk = x25519.getPublicKey(new Uint8Array(32).fill(9));
const payloadOf = ({ version = ADDRESS_VERSION_V1, ownerPk = 7n, viewPk = validViewPk, extra = [] } = {}) =>
  Uint8Array.from([version, ...littleEndian32(ownerPk), ...viewPk, ...extra]);

function assertRejects(address, network, code) {
  assert.throws(
    () => decodeZsatAddress(address, network),
    (error) => error.code === code,
  );
}

test("address constants have one definition and the agreed values", () => {
  assert.deepEqual(ADDRESS_HRP, { mainnet: "zsat", signet: "tzsat", regtest: "rzsat", rehearsal: "pzsat" });
  assert.equal(ADDRESS_VERSION_V1, 0);
});

test("golden vectors: three per network encode and decode exactly and appear in ENCODING.md", async () => {
  const encodingDocument = await readFile(resolve(import.meta.dirname, "../docs/ENCODING.md"), "utf8");
  assert.deepEqual(
    NETWORKS.map((network) => vectors.filter((vector) => vector.network === network).length),
    [3, 3, 3],
  );
  for (const vector of vectors) {
    const address = encodeZsatAddress({ network: vector.network, ownerPk: vector.ownerPk, viewPk: vector.viewPkHex });
    assert.equal(address, vector.address);
    assert.equal(address.length, vector.network === "mainnet" ? 115 : 116);
    assert.deepEqual(decodeZsatAddress(vector.address, vector.network), {
      network: vector.network,
      version: 0,
      ownerPk: vector.ownerPk,
      viewPkHex: vector.viewPkHex,
    });
    assert.deepEqual(decodeZsatAddress(vector.address.toUpperCase(), vector.network).ownerPk, vector.ownerPk);
    assert.ok(encodingDocument.includes(vector.address), `ENCODING.md is missing ${vector.address}`);
  }
});

test("encoding round-trips derived keys on every network", () => {
  for (const network of NETWORKS) {
    for (let seed = 1; seed <= 20; seed += 1) {
      const viewPk = x25519.getPublicKey(new Uint8Array(32).fill(seed));
      const ownerPk = (BN254_SCALAR_MODULUS - BigInt(seed) * 7919n).toString();
      const decoded = decodeZsatAddress(encodeZsatAddress({ network, ownerPk, viewPk }), network);
      assert.equal(decoded.ownerPk, ownerPk);
      assert.equal(decoded.viewPkHex, Buffer.from(viewPk).toString("hex"));
    }
  }
});

test("BIP-350 reference strings: valid checksums pass, invalid ones and bech32 strings fail", () => {
  for (const valid of [
    "A1LQFN3A",
    "a1lqfn3a",
    "an83characterlonghumanreadablepartthatcontainsthetheexcludedcharactersbioandnumber11sg7hg6",
    "abcdef1l7aum6echk45nj3s0wdvt2fg8x9yrzpqzd3ryx",
    "split1checkupstagehandshakeupstreamerranterredcaperredlc445v",
    "?1v759aa",
  ]) {
    assertRejects(valid, "regtest", ADDRESS_ERROR_CODES.UNKNOWN_HRP);
  }
  assertRejects("M1VUXWEZ", "regtest", ADDRESS_ERROR_CODES.BAD_CHECKSUM);
  assertRejects("a12uel5l", "regtest", ADDRESS_ERROR_CODES.BAD_CHECKSUM);
  assertRejects("y1b0jsk6g", "regtest", ADDRESS_ERROR_CODES.MALFORMED);
  assertRejects("in1muywd", "regtest", ADDRESS_ERROR_CODES.MALFORMED);
  assertRejects("qyrz8wqd2c9m", "regtest", ADDRESS_ERROR_CODES.MALFORMED);
});

test("every single-character change is rejected", () => {
  const address = vectors.find((vector) => vector.network === "regtest").address;
  const separator = address.lastIndexOf("1");
  for (let index = separator + 1; index < address.length; index += 1) {
    const replacement = address[index] === "q" ? "p" : "q";
    const changed = `${address.slice(0, index)}${replacement}${address.slice(index + 1)}`;
    assertRejects(changed, "regtest", ADDRESS_ERROR_CODES.BAD_CHECKSUM);
  }
});

test("case, network and prefix errors carry their own codes", () => {
  const regtest = vectors.find((vector) => vector.network === "regtest");
  const mainnet = vectors.find((vector) => vector.network === "mainnet");
  const mixed = `${regtest.address.slice(0, 10).toUpperCase()}${regtest.address.slice(10)}`;
  assertRejects(mixed, "regtest", ADDRESS_ERROR_CODES.MIXED_CASE);
  assertRejects(mainnet.address, "regtest", ADDRESS_ERROR_CODES.WRONG_NETWORK);
  assertRejects(regtest.address, "mainnet", ADDRESS_ERROR_CODES.WRONG_NETWORK);
  assertRejects(regtest.address, "signet", ADDRESS_ERROR_CODES.WRONG_NETWORK);
  const swappedHrp = referenceBech32m("tzsat", payloadOf());
  assertRejects(swappedHrp, "regtest", ADDRESS_ERROR_CODES.WRONG_NETWORK);
  assert.equal(decodeZsatAddress(swappedHrp, "signet").ownerPk, "7");
  assertRejects(referenceBech32m("zsatx", payloadOf()), "mainnet", ADDRESS_ERROR_CODES.UNKNOWN_HRP);
  assertRejects(referenceBech32m("rzsat", payloadOf(), 1), "regtest", ADDRESS_ERROR_CODES.BAD_CHECKSUM);
  assert.throws(
    () => decodeZsatAddress(regtest.address, "testnet"),
    (error) => error.code === ADDRESS_ERROR_CODES.UNKNOWN_NETWORK,
  );
  assert.throws(
    () => decodeZsatAddress(42, "regtest"),
    (error) => error.code === ADDRESS_ERROR_CODES.NOT_A_STRING,
  );
});

test("Bitcoin addresses are recognised and reported as such", () => {
  for (const bitcoinAddress of [
    "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    "BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ",
    "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    "bcrt1qs758ursh4q9z627kt3pp5yysm78ddny6txaqgw",
    "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
    "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy",
    "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn",
    "n3GNqMveyvaPvUbH469vDRadqpJMPc84JA",
    "2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc",
  ]) {
    assertRejects(bitcoinAddress, "mainnet", ADDRESS_ERROR_CODES.BITCOIN_ADDRESS);
  }
});

test("version, length and padding are checked exactly", () => {
  assertRejects(referenceBech32m("rzsat", payloadOf({ version: 1 })), "regtest", ADDRESS_ERROR_CODES.UNKNOWN_VERSION);
  assertRejects(referenceBech32m("rzsat", payloadOf({ extra: [0] })), "regtest", ADDRESS_ERROR_CODES.WRONG_LENGTH);
  assertRejects(referenceBech32m("rzsat", payloadOf().subarray(0, 64)), "regtest", ADDRESS_ERROR_CODES.WRONG_LENGTH);
  // A 64-byte payload is 512 bits = 103 words with 3 padding bits; setting one of them must be rejected.
  const shortWords = bytesToWords(payloadOf().subarray(0, 64));
  assert.equal(shortWords.length, 103);
  shortWords[102] |= 1;
  assertRejects(referenceBech32mWords("rzsat", shortWords), "regtest", ADDRESS_ERROR_CODES.INVALID_PADDING);
  // A whole extra 5-bit group beyond the last byte is also invalid padding (mainnet's shorter HRP keeps it in bounds).
  const longWords = [...bytesToWords(payloadOf()), 0];
  assertRejects(referenceBech32mWords("zsat", longWords), "mainnet", ADDRESS_ERROR_CODES.INVALID_PADDING);
  // Inputs longer than the longest possible address (5-char HRP + 1 + 104 + 6 = 116) are refused before parsing.
  assertRejects(referenceBech32mWords("rzsat", longWords), "regtest", ADDRESS_ERROR_CODES.WRONG_LENGTH);
  const regtestAddress = vectors.find((vector) => vector.network === "regtest").address;
  assert.equal(regtestAddress.length, 116);
  assertRejects(`${regtestAddress}q`, "regtest", ADDRESS_ERROR_CODES.WRONG_LENGTH);
  assertRejects("q".repeat(100_000), "regtest", ADDRESS_ERROR_CODES.WRONG_LENGTH);
});

test("owner keys must be non-zero canonical BN254 field elements", () => {
  for (const ownerPk of [0n, BN254_SCALAR_MODULUS, (1n << 256n) - 1n]) {
    assertRejects(referenceBech32m("rzsat", payloadOf({ ownerPk })), "regtest", ADDRESS_ERROR_CODES.INVALID_OWNER_PK);
  }
  assert.equal(
    decodeZsatAddress(referenceBech32m("rzsat", payloadOf({ ownerPk: BN254_SCALAR_MODULUS - 1n })), "regtest").ownerPk,
    (BN254_SCALAR_MODULUS - 1n).toString(),
  );
  // Only bigint or decimal strings: a Number above 2^53 would silently round, and BigInt() would accept these too.
  for (const ownerPk of ["0", 12345678901234567890, true, "0x10", " 7", "7.0", null]) {
    assert.throws(
      () => encodeZsatAddress({ network: "regtest", ownerPk, viewPk: validViewPk }),
      (error) => error.code === ADDRESS_ERROR_CODES.INVALID_OWNER_PK,
    );
  }
  assert.equal(
    decodeZsatAddress(encodeZsatAddress({ network: "regtest", ownerPk: 7n, viewPk: validViewPk }), "regtest").ownerPk,
    "7",
  );
});

test("view keys must be prime-order Curve25519 points", () => {
  const torsion = ed25519.Point.fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a");
  const mixedOrder = ed25519.utils.toMontgomery(ed25519.Point.BASE.multiply(12345n).add(torsion).toBytes());
  const primeOrder = ed25519.utils.toMontgomery(ed25519.Point.BASE.multiply(12345n).toBytes());
  const invalidViewKeys = [
    littleEndian32(0n),
    littleEndian32(1n),
    littleEndian32(325606250916557431795983626356110631294008115727848805560023387167927233504n),
    littleEndian32(39382357235489614581723060781553021112529911719440698176882885853963445705823n),
    littleEndian32(CURVE25519_P - 1n),
    littleEndian32(CURVE25519_P + 9n),
    littleEndian32(2n),
    mixedOrder,
  ];
  for (const viewPk of invalidViewKeys) {
    assertRejects(referenceBech32m("rzsat", payloadOf({ viewPk })), "regtest", ADDRESS_ERROR_CODES.INVALID_VIEW_PK);
    assert.throws(
      () => encodeZsatAddress({ network: "regtest", ownerPk: "7", viewPk }),
      (error) => error.code === ADDRESS_ERROR_CODES.INVALID_VIEW_PK,
    );
  }
  const upperHex = Buffer.from(primeOrder).toString("hex").toUpperCase();
  assert.equal(
    decodeZsatAddress(encodeZsatAddress({ network: "regtest", ownerPk: "7", viewPk: upperHex }), "regtest").viewPkHex,
    upperHex.toLowerCase(),
  );
  for (const malformed of [`0x${upperHex.slice(2)}`, upperHex.slice(2), 42]) {
    assert.throws(
      () => encodeZsatAddress({ network: "regtest", ownerPk: "7", viewPk: malformed }),
      (error) => error.code === ADDRESS_ERROR_CODES.INVALID_VIEW_PK,
    );
  }
  assert.equal(
    decodeZsatAddress(encodeZsatAddress({ network: "regtest", ownerPk: "7", viewPk: primeOrder }), "regtest").viewPkHex,
    Buffer.from(primeOrder).toString("hex"),
  );
});
