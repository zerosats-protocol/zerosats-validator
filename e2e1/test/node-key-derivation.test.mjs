// M6: wallet-derived node signing keys (ENCODING.md "Wallet-derived node signing keys"). The vectors come from an
// independent Python implementation (scripts/generate_node_sign_key_vectors.py, hmac + embit).
import test from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import vectors from "../fixtures/node-sign-key-vectors.json" with { type: "json" };
import * as primitives from "../src/market-key-derivation-primitives-browser.mjs";
import * as walletBrowser from "../src/wallet-browser.mjs";
import { nodeSignPublicKey, signNodeUnstake } from "../../packages/zsat-core/src/state/node-signatures.mjs";
import { verifyNodeUnstake } from "../src/node-signature-verification.mjs";
import { isValidNodeSigningSecret } from "../node-api/node-sign-key.mjs";

const {
  NODE_SIGN_KEY_DOMAIN,
  MAX_NODE_SIGN_KEY_INDEX,
  deriveNodeSigningSecretFromSeed,
  deriveSeedFromSignature,
  deriveViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
  deriveWalletIdentitySpendSecret,
  deriveBuyerSpendSecretFromSeed,
  deriveMintSpendSecretFromSeed,
  deriveVoucherBuySpendSecretFromSeed,
} = primitives;
const hexBytes = (hex) => Uint8Array.from(hex.match(/../g), (byte) => Number.parseInt(byte, 16));

test("node signing keys match the independent vectors for every network and index", () => {
  assert.equal(NODE_SIGN_KEY_DOMAIN, "ZSAT-NODE-SIGN-v1\0");
  assert.equal(MAX_NODE_SIGN_KEY_INDEX, 2 ** 31 - 1);
  assert.equal(vectors.vectors.length, 4 * primitives.NODE_SIGN_KEY_NETWORKS.length);
  assert.ok(vectors.vectors.some((vector) => vector.oddY) && vectors.vectors.some((vector) => !vector.oddY));
  for (const vector of vectors.vectors) {
    const secretHex = deriveNodeSigningSecretFromSeed({
      seedHex: vectors.seedHex,
      network: vector.network,
      nodeIndex: vector.nodeIndex,
    });
    assert.equal(secretHex, vector.secretHex, `${vector.network} #${vector.nodeIndex}`);
    assert.ok(isValidNodeSigningSecret(secretHex));
    assert.equal(nodeSignPublicKey(secretHex), vector.publicKeyHex);
    // A derived key signs and verifies whatever the parity of its point.
    const stakeTxid = "ab".repeat(32);
    const signature = signNodeUnstake(stakeTxid, secretHex);
    assert.equal(verifyNodeUnstake(stakeTxid, signature, vector.publicKeyHex), true);
    assert.equal(schnorr.verify(hexBytes(signature), new Uint8Array(32), hexBytes(vector.publicKeyHex)), false);
  }
  assert.equal(walletBrowser.deriveNodeSigningSecretFromSeed, deriveNodeSigningSecretFromSeed);
});

test("node signing keys from a wallet signature, with and without a passphrase", async () => {
  const signature = hexBytes(vectors.signatureHex);
  for (const vector of vectors.fromSignature) {
    const { seed } = await deriveSeedFromSignature({ signature, passphrase: vector.passphrase });
    const seedHex = Buffer.from(seed).toString("hex");
    assert.equal(seedHex, vector.seedHex, `passphrase ${JSON.stringify(vector.passphrase)}`);
    const secretHex = deriveNodeSigningSecretFromSeed({
      seedHex,
      network: vector.network,
      nodeIndex: vector.nodeIndex,
    });
    assert.equal(secretHex, vector.secretHex);
    assert.equal(nodeSignPublicKey(secretHex), vector.publicKeyHex);
  }
});

test("the node signing domain is separate from every seed-keyed wallet domain", async () => {
  const seedDomains = [
    primitives.VIEW_KEY_DOMAIN,
    primitives.WALLET_IDENTITY_KEY_DOMAIN,
    primitives.BUY_ONE_TIME_KEY_DOMAIN,
    primitives.MINT_ONE_TIME_KEY_DOMAIN,
    primitives.VOUCHER_BUY_ONE_TIME_KEY_DOMAIN,
    primitives.REFUND_SPEND_KEY_DOMAIN,
  ];
  assert.equal(new Set(seedDomains).size, 6);
  for (const domain of seedDomains) {
    assert.ok(!domain.startsWith(NODE_SIGN_KEY_DOMAIN) && !NODE_SIGN_KEY_DOMAIN.startsWith(domain), domain);
  }
  const seedHex = vectors.seedHex;
  const nodeSecret = BigInt(`0x${deriveNodeSigningSecretFromSeed({ seedHex, network: "signet", nodeIndex: 1 })}`);
  const others = [
    BigInt(`0x${deriveViewSecretFromSeed({ seedHex, keyIndex: 1 })}`),
    BigInt((await deriveRefundSpendSecretFromSeed({ seedHex, keyIndex: 1 })).refundSpendSecret),
    BigInt((await deriveWalletIdentitySpendSecret({ seedHex })).spendSecret),
    BigInt((await deriveBuyerSpendSecretFromSeed({ seedHex, keyIndex: 1 })).buyerSpendSecret),
    BigInt((await deriveMintSpendSecretFromSeed({ seedHex, keyIndex: 1 })).buyerSpendSecret),
    BigInt((await deriveVoucherBuySpendSecretFromSeed({ seedHex, keyIndex: 1 })).buyerSpendSecret),
  ];
  for (const other of others) assert.notEqual(nodeSecret, other);
  const perNetwork = primitives.NODE_SIGN_KEY_NETWORKS.map((network) =>
    deriveNodeSigningSecretFromSeed({ seedHex, network, nodeIndex: 1 }),
  );
  assert.equal(new Set(perNetwork).size, 4);
});

test("node signing key derivation rejects bad seeds, networks and indexes", () => {
  const seedHex = vectors.seedHex;
  for (const badSeed of ["ab".repeat(31), "ab".repeat(33), "zz".repeat(32), 42, undefined]) {
    assert.throws(() => deriveNodeSigningSecretFromSeed({ seedHex: badSeed, network: "signet", nodeIndex: 0 }), {
      name: "RangeError",
    });
  }
  for (const network of ["testnet", "Signet", "", undefined]) {
    assert.throws(() => deriveNodeSigningSecretFromSeed({ seedHex, network, nodeIndex: 0 }), { name: "RangeError" });
  }
  for (const nodeIndex of [-1, 2 ** 31, 1.5, "1", Number.NaN, undefined]) {
    assert.throws(() => deriveNodeSigningSecretFromSeed({ seedHex, network: "signet", nodeIndex }), {
      name: "RangeError",
    });
  }
  assert.equal(
    deriveNodeSigningSecretFromSeed({ seedHex: seedHex.toUpperCase(), network: "signet", nodeIndex: 0 }),
    deriveNodeSigningSecretFromSeed({ seedHex, network: "signet", nodeIndex: 0 }),
  );
});
