import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  deriveMintSpendSecretFromSeed,
  deriveSeedFromSignature,
  seedHexFromSignature,
} from "../src/market-key-derivation-browser.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveViewSecretFromSeed,
} from "../src/market-key-derivation-primitives-browser.mjs";
import { deriveSpendKeyIdentity } from "../src/market-settlement-browser.mjs";
import { estimateTxFeeSats } from "../wallet-api/tx-estimates.mjs";
import {
  buildDerivationMessage,
  compareMintBuyerPk,
  deriveSpendKeys,
  isOfficialOrigin,
  planKeyMigration,
  signDerivationMessageTwice,
  verifyDeterministicSignatures,
} from "../src/wallet-derivation-browser.mjs";

const vectors = JSON.parse(
  await readFile(new URL("../fixtures/wallet-key-derivation-v1.json", import.meta.url), "utf8"),
);

test("derivation message exactly matches frozen network-specific text", () => {
  const mainnet = buildDerivationMessage({ network: "mainnet", purpose: "spend-key-v1" });
  const regtest = buildDerivationMessage({ network: "regtest", purpose: "spend-key-v1" });
  assert.equal(
    mainnet,
    [
      "Zerosats - sign only on zerosats.com",
      "This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.",
      "network: mainnet - key-v1",
    ].join("\n"),
  );
  assert.equal(
    regtest,
    [
      "Zerosats - sign only on localhost",
      "This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.",
      "network: regtest - key-v1",
    ].join("\n"),
  );
  assert.equal(
    buildDerivationMessage({ network: "signet", purpose: "spend-key-v1" }),
    [
      "Zerosats - sign only on zerosats.com",
      "This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.",
      "network: signet - key-v1",
    ].join("\n"),
  );
  assert.match(mainnet, /^[\x00-\x7f]+$/);
  assert.match(regtest, /^[\x00-\x7f]+$/);
  assert.match(buildDerivationMessage({ network: "signet", purpose: "spend-key-v1" }), /^[\x00-\x7f]+$/);
  assert.throws(() => buildDerivationMessage({ network: "unknown", purpose: "spend-key-v1" }), /unknown network/);
  assert.throws(() => buildDerivationMessage({ network: "mainnet", purpose: "other" }), /purpose/);
});

test("operational viewing keys use seed indices above wallet identity index zero", () => {
  const seedHex = "42".repeat(32);
  assert.equal(
    deriveOperationalViewSecretFromSeed({ seedHex, keyIndex: 1, purpose: "test note" }),
    deriveViewSecretFromSeed({ seedHex, keyIndex: 1 }),
  );
  assert.throws(
    () => deriveOperationalViewSecretFromSeed({ seedHex, keyIndex: 0, purpose: "test note" }),
    /requires a seed-derived view key index from 1 through u32 max/,
  );
});

test("official origins apply network-specific built-in and injected origin rules", () => {
  assert.equal(isOfficialOrigin("https://www.zerosats.com", "mainnet"), true);
  assert.equal(isOfficialOrigin("https://zerosats.com.attacker.invalid", "mainnet"), false);
  assert.equal(isOfficialOrigin("http://localhost:3000", "signet"), false);
  assert.equal(isOfficialOrigin("http://127.0.0.1:8080", "regtest"), true);
  assert.equal(isOfficialOrigin("http://10.0.0.4:5173", "regtest"), true);
  assert.equal(isOfficialOrigin("http://[::1]:5173", "regtest"), true);
  assert.equal(isOfficialOrigin("http://172.16.1.2:5173", "regtest"), true);
  assert.equal(isOfficialOrigin("http://172.31.255.254:5173", "regtest"), true);
  assert.equal(isOfficialOrigin("http://192.168.1.7:5173", "regtest"), true);
  assert.equal(isOfficialOrigin("http://8.8.8.8:5173", "regtest"), false);
  assert.equal(isOfficialOrigin("http://localhost:3000", "mainnet"), false);
  assert.equal(isOfficialOrigin("https://zerosats.com/path", "mainnet"), false);
  assert.equal(
    isOfficialOrigin("https://203.0.113.10:8443", "signet", {
      extraSignetOrigins: ["https://203.0.113.10:8443"],
    }),
    true,
  );
  assert.equal(
    isOfficialOrigin("https://203.0.113.10:8443", "mainnet", {
      extraSignetOrigins: ["https://203.0.113.10:8443"],
    }),
    false,
  );
  assert.equal(
    isOfficialOrigin("https://203.0.113.10:8443", "signet", {
      extraSignetOrigins: ["https://203.0.113.10:8443/path"],
    }),
    false,
  );
});

test("signature vectors derive stable no-passphrase and scrypt keys and addresses", async () => {
  for (const vector of vectors) {
    const signature = Uint8Array.from(vector.signatureHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
    const actual = await deriveSpendKeys({ signature, passphrase: vector.passphrase });
    assert.deepEqual(actual, {
      seed: vector.seed,
      kdf: vector.kdf,
      spendSecret: vector.spendSecret,
      viewSecret: vector.viewSecret,
      viewPk: vector.viewPk,
    });
    // The signature key is an intermediate value: the vector pins it, the wallet's keys do not carry it.
    const { sigKey } = await deriveSeedFromSignature({ signature, passphrase: vector.passphrase });
    assert.equal(Buffer.from(sigKey).toString("hex"), vector.sigKey);
    const identity = await deriveSpendKeyIdentity({
      spendSecret: actual.spendSecret,
      viewPk: actual.viewPk,
      network: "regtest",
    });
    assert.deepEqual(identity, {
      ownerPk: vector.ownerPk,
      address: vector.address,
    });
  }
});

test("the seed hashes r || s only and accepts base64 or bytes", async () => {
  const [vector] = vectors;
  const signature = Uint8Array.from(vector.signatureHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
  const base64 = btoa(String.fromCharCode(...signature));
  assert.equal((await deriveSpendKeys({ signature: base64 })).seed, vector.seed);
  // The older seed entry gives the same W8 seed, so MINT and BUY keys follow from the same derivation.
  assert.equal(await seedHexFromSignature(base64), vector.seed);
  // Another wallet may set a different header (recovery id, address-type flag) for the same key and message.
  for (const header of [27, 42]) {
    const otherHeader = Uint8Array.from(signature);
    otherHeader[0] = header;
    assert.equal((await deriveSpendKeys({ signature: otherHeader })).seed, vector.seed);
  }
  for (const position of [1, 64]) {
    const changed = Uint8Array.from(signature);
    changed[position] ^= 1;
    assert.notEqual((await deriveSpendKeys({ signature: changed })).seed, vector.seed);
  }
});

test("a header byte outside 27 to 42 is refused", async () => {
  const [vector] = vectors;
  for (const header of [0, 26, 43]) {
    const signature = Uint8Array.from(vector.signatureHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
    signature[0] = header;
    await assert.rejects(deriveSpendKeys({ signature }), /header must be 27 to 42/);
  }
});

test("signatures that are not 65 bytes in canonical base64 are refused with RangeError", async () => {
  const sixtyFourBytes = btoa(String.fromCharCode(...new Uint8Array(64)));
  for (const signature of [sixtyFourBytes, "abc$", ` ${btoa(String.fromCharCode(...new Uint8Array(65)))}`, 65]) {
    await assert.rejects(deriveSpendKeys({ signature }), RangeError);
  }
  await assert.rejects(deriveSpendKeys({ signature: new Uint8Array(64) }), RangeError);
});

test("the identity spend secret is not the MINT one-time key at index 0", async () => {
  const [vector] = vectors;
  const mint = await deriveMintSpendSecretFromSeed({ seedHex: vector.seed, keyIndex: 0 });
  assert.notEqual(mint.buyerSpendSecret, vector.spendSecret);
});

test("ECDSA repeat signing rejects byte instability and accepts exact repeats", async () => {
  const first = new Uint8Array(65).fill(7);
  first[0] = 31;
  const second = Uint8Array.from(first);
  second[64] = 8;
  const sameRsOtherHeader = Uint8Array.from(first);
  sameRsOtherHeader[0] = 39;
  const signatures = [first, second];
  const rejected = await signDerivationMessageTwice({
    network: "signet",
    signMessage: async (_message, algorithm) => {
      assert.equal(algorithm, "ecdsa");
      return signatures.shift();
    },
  });
  assert.deepEqual(rejected, { ok: false, code: "WALLET_SIGNATURE_NOT_DETERMINISTIC" });
  assert.deepEqual(verifyDeterministicSignatures(first, Uint8Array.from(first)), { ok: true });
  assert.deepEqual(verifyDeterministicSignatures(first, sameRsOtherHeader), { ok: true });
  assert.deepEqual(verifyDeterministicSignatures(new Uint8Array([7]), new Uint8Array([7])), {
    ok: false,
    code: "SIGNATURE_BYTES_INVALID",
  });
  const accepted = await signDerivationMessageTwice({ network: "signet", signMessage: async () => first });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.signature, first);
  assert.equal(accepted.message, buildDerivationMessage({ network: "signet", purpose: "spend-key-v1" }));
});

test("a wallet that refuses to sign reports WALLET_SIGNATURE_FAILED", async () => {
  const result = await signDerivationMessageTwice({
    network: "signet",
    signMessage: async () => {
      throw new Error("user rejected");
    },
  });
  assert.deepEqual(result, { ok: false, code: "WALLET_SIGNATURE_FAILED" });
});

test("repeat signing refuses wallet responses that are not a 65-byte signature", async () => {
  for (const response of ["not-signature-bytes", btoa(String.fromCharCode(...new Uint8Array(64))), null]) {
    const result = await signDerivationMessageTwice({ network: "signet", signMessage: async () => response });
    assert.deepEqual(result, { ok: false, code: "SIGNATURE_BYTES_INVALID" });
  }
});

test("MINT key mismatch is advisory and migration plan includes required work", () => {
  assert.deepEqual(compareMintBuyerPk("10", "10"), { matches: true });
  assert.deepEqual(compareMintBuyerPk("10", "11"), {
    matches: false,
    warning: "DERIVED_OWNER_PK_DIFFERS_FROM_MINT_BUYER_PK",
  });
  const plan = planKeyMigration(
    {},
    {},
    {
      unclaimedMintCount: 2,
      zsatNoteCount: 1,
      privacyNoteCount: 1,
      activeStakeCount: 1,
      openListingCount: 1,
    },
  );
  // 2 CLAIMs, 1 + 1 TRANSFERs, an UNSTAKE (priced as a TRANSFER) and its TRANSFER, 1 CANCEL: 7 transactions.
  assert.equal(plan.transactionCount, 7);
  const fee = (type, params) => estimateTxFeeSats(type, params, 1).totalFeeSats;
  const transfer = fee("TRANSFER", { inputCount: 2, outputCount: 2 });
  assert.equal(transfer, 601n);
  assert.equal(plan.estimatedFeeSats, 2n * fee("CLAIM", { recordCount: 1 }) + 4n * transfer + fee("CANCEL", {}));
  assert.equal(plan.estimatedFeeSats, 4118n);
  assert.equal(
    planKeyMigration({}, {}, { zsatNoteCount: 1 }, 3).estimatedFeeSats,
    estimateTxFeeSats("TRANSFER", { inputCount: 2, outputCount: 2 }, 3).totalFeeSats,
  );
  assert.throws(() => planKeyMigration({}, {}, { zsatNoteCount: -1 }), /nonnegative/);
  assert.equal(plan.passphraseChangesUseSameMigration, true);
  assert.ok(plan.steps.some((step) => step.action === "load-both-keys-and-scan"));
  assert.ok(plan.steps.some((step) => step.action === "referrer-identity" && step.migratable === false));
});
