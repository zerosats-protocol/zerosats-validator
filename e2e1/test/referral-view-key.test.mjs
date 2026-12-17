import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import * as primitives from "../src/market-key-derivation-primitives-browser.mjs";
import { deriveReferralViewPk } from "../src/wallet-derivation-browser.mjs";

const seedHex = "42".repeat(32);

test("a referral viewing secret is HMAC(seed, domain || source || u64le(index))", () => {
  for (const [keySource, sourceByte] of Object.entries({ mint: 1, buy: 2 })) {
    for (const keyIndex of [0, 7, "18446744073709551615"]) {
      const index = Buffer.alloc(8);
      index.writeBigUInt64LE(BigInt(keyIndex));
      const expected = createHmac("sha256", Buffer.from(seedHex, "hex"))
        .update(Buffer.concat([Buffer.from("ZSAT-REFERRAL-VIEW-v1\0"), Buffer.of(sourceByte), index]))
        .digest("hex");
      assert.equal(primitives.deriveReferralViewSecretFromSeed({ seedHex, keySource, keyIndex }), expected);
    }
  }
  assert.throws(
    () => primitives.deriveReferralViewSecretFromSeed({ seedHex, keySource: "voucher", keyIndex: 0 }),
    /mint or buy/,
  );
  for (const keyIndex of [-1, "x", 2n ** 64n]) {
    assert.throws(
      () => primitives.deriveReferralViewSecretFromSeed({ seedHex, keySource: "mint", keyIndex }),
      RangeError,
    );
  }
});

test("every referral code has its own viewing key, none of them the wallet's", () => {
  const keys = ["mint", "buy"].flatMap((keySource) =>
    [0, 1, 2].map((keyIndex) => deriveReferralViewPk({ seedHex, keySource, keyIndex })),
  );
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every((key) => /^[0-9a-f]{64}$/.test(key)));
  const identity = primitives.deriveViewSecretFromSeed({ seedHex, keyIndex: 0 });
  assert.notEqual(primitives.deriveReferralViewSecretFromSeed({ seedHex, keySource: "mint", keyIndex: 0 }), identity);
});

test("no seed-keyed domain is a prefix of another", () => {
  const otherKeys = ["SIGNATURE_KEY_DOMAIN", "MINT_VIEW_KEY_DOMAIN"];
  const domains = Object.entries(primitives)
    .filter(([name]) => name.endsWith("_KEY_DOMAIN") && !otherKeys.includes(name))
    .map(([, label]) => label)
    .concat(primitives.VIEW_KEY_DOMAIN);
  assert.ok(domains.includes(primitives.REFERRAL_VIEW_KEY_DOMAIN));
  for (const label of new Set(domains)) {
    assert.deepEqual(
      [...new Set(domains)].filter((other) => other !== label && other.startsWith(label)),
      [],
    );
  }
});
