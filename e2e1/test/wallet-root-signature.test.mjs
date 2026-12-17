import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { seedHexFromSignature } from "../src/market-key-derivation-browser.mjs";
import {
  buildDerivationMessage,
  deriveSpendKeys,
  signDerivationMessageTwice,
} from "../src/wallet-derivation-browser.mjs";
import { lowSSignature } from "../src/wallet-root-signature-browser.mjs";

const fixture = JSON.parse(
  await readFile(new URL("../fixtures/wallet-root-signature-v1.json", import.meta.url), "utf8"),
);
const ORDER = secp256k1.Point.Fn.ORDER;
const CHECKED = ["mainnet", "rehearsal"];
const vectorFor = (network) => fixture.vectors.find((vector) => vector.network === network);
const accountFor = (network) => ({ address: vectorFor(network).address, publicKeyHex: fixture.publicKeyHex });
const bytes = (hex) => Uint8Array.from(Buffer.from(hex, "hex"));
const compact = (rsHex, header = 32) => Buffer.from([header, ...bytes(rsHex)]).toString("base64");
const sha256 = (...parts) =>
  createHash("sha256")
    .update(Buffer.concat(parts.map((part) => Buffer.from(part))))
    .digest();

// A wallet with the key `secretHex`, signing as the Bitcoin message format says.
function signRs(message, secretHex) {
  const text = Buffer.from(message);
  const digest = sha256(sha256("\x18Bitcoin Signed Message:\n", [text.length], text));
  return Buffer.from(secp256k1.sign(digest, bytes(secretHex), { prehash: false })).toString("hex");
}
const sign = (network, answer, account = accountFor(network)) =>
  signDerivationMessageTwice({ network, account, signMessage: async (message) => answer(message) });

test("the account's own signature gives the seed of the independent reference signer", async () => {
  for (const { network, rs, seed } of fixture.vectors) {
    const signed = await sign(network, (message) => compact(signRs(message, fixture.privateKeyHex)));
    assert.equal(signed.ok, true, network);
    assert.equal(signed.accountWarning, undefined);
    assert.equal(signRs(signed.message, fixture.privateKeyHex), rs);
    assert.equal((await deriveSpendKeys({ signature: signed.signature })).seed, seed);
  }
});

test("mainnet and the rehearsal refuse a signature the connected account did not make", async () => {
  const otherKey = "11".repeat(32);
  const cases = {
    "another key": (message) => compact(signRs(message, otherKey)),
    "another text": (message) => compact(signRs(`${message}.`, fixture.privateKeyHex)),
    "all 0xff": () => compact("ff".repeat(64)),
    "all zero": () => compact("00".repeat(64)),
    "r equal to the order": () => compact(ORDER.toString(16).padStart(64, "0") + "00".repeat(31) + "01"),
  };
  for (const network of CHECKED) {
    for (const [name, answer] of Object.entries(cases)) {
      assert.deepEqual(await sign(network, answer), { ok: false, code: "WALLET_SIGNATURE_NOT_BY_ACCOUNT" }, name);
    }
  }
});

test("mainnet and the rehearsal ask for no signature before the key matches the Taproot address", async () => {
  const otherPublicKey = Buffer.from(secp256k1.getPublicKey(bytes("11".repeat(32)), true)).toString("hex");
  for (const network of CHECKED) {
    const { address } = vectorFor(network);
    const cases = [
      [undefined, "WALLET_PUBLIC_KEY_UNAVAILABLE"],
      [{ address, publicKeyHex: "" }, "WALLET_PUBLIC_KEY_UNAVAILABLE"],
      // x-only: the parity the ECDSA check needs is missing.
      [{ address, publicKeyHex: fixture.publicKeyHex.slice(2) }, "WALLET_PUBLIC_KEY_UNAVAILABLE"],
      [{ address, publicKeyHex: otherPublicKey }, "WALLET_PUBLIC_KEY_NOT_FOR_ADDRESS"],
      [{ address: "not an address", publicKeyHex: fixture.publicKeyHex }, "WALLET_PUBLIC_KEY_NOT_FOR_ADDRESS"],
      // x = 2^256 - 1 is on no curve.
      [{ address, publicKeyHex: `02${"ff".repeat(32)}` }, "WALLET_PUBLIC_KEY_NOT_FOR_ADDRESS"],
    ];
    for (const [account, code] of cases) {
      let asked = 0;
      const signMessage = async () => {
        asked += 1;
        return compact(vectorFor(network).rs);
      };
      assert.deepEqual(await signDerivationMessageTwice({ network, account, signMessage }), { ok: false, code });
      assert.equal(asked, 0);
    }
  }
});

test("signet and regtest keep every signature they accepted, byte for byte, and only name the failure", async () => {
  const anySignature = compact("42".repeat(64), 31);
  for (const network of ["signet", "regtest"]) {
    const signMessage = async () => anySignature;
    const without = await signDerivationMessageTwice({ network, signMessage });
    assert.deepEqual(without, {
      ok: true,
      message: buildDerivationMessage({ network, purpose: "spend-key-v1" }),
      signature: anySignature,
    });
  }
  const warned = await sign("signet", () => anySignature);
  assert.equal(warned.accountWarning, "WALLET_SIGNATURE_NOT_BY_ACCOUNT");
  assert.equal(warned.signature, anySignature);
  const noKey = await sign("signet", () => anySignature, { address: vectorFor("signet").address, publicKeyHex: "" });
  assert.equal(noKey.accountWarning, "WALLET_PUBLIC_KEY_UNAVAILABLE");
  assert.equal((await deriveSpendKeys({ signature: warned.signature })).seed, await seedHexFromSignature(anySignature));
});

// The other valid signature of the same key and text: (r, n - s).
const highS = (rsHex) => rsHex.slice(0, 64) + (ORDER - BigInt(`0x${rsHex.slice(64)}`)).toString(16).padStart(64, "0");

test("mainnet and the rehearsal give one wallet for the low-S and the high-S signature", async () => {
  for (const network of CHECKED) {
    const { rs, seed } = vectorFor(network);
    const answers = [compact(highS(rs)), compact(rs)];
    const mixed = await sign(network, () => answers.shift());
    const high = await sign(network, () => compact(highS(rs)));
    for (const signed of [mixed, high]) {
      assert.equal(signed.ok, true);
      assert.equal(Buffer.from(signed.signature).subarray(1).toString("hex"), rs);
      assert.equal((await deriveSpendKeys({ signature: signed.signature })).seed, seed);
    }
    // The header still recovers the account's key after s is negated.
    const recovered = [27, 28].map((header) => lowSSignature(compact(highS(rs), header))[0]);
    assert.deepEqual(recovered, [28, 27]);
  }
});

test("signet wallets that return high-S signatures keep the key they have", async () => {
  const { rs, seed } = vectorFor("signet");
  const high = compact(highS(rs));
  const signed = await sign("signet", () => high);
  assert.equal(signed.signature, high);
  assert.equal(signed.accountWarning, undefined);
  const { seed: kept } = await deriveSpendKeys({ signature: signed.signature });
  assert.equal(kept, await seedHexFromSignature(high));
  assert.notEqual(kept, seed);
  // Low-S and high-S answered in turn stay "not deterministic" on signet.
  const answers = [high, compact(rs)];
  const mixed = await sign("signet", () => answers.shift());
  assert.deepEqual(mixed, { ok: false, code: "WALLET_SIGNATURE_NOT_DETERMINISTIC" });
});

test("a wallet answer that is no 65-byte signature is refused on mainnet too", async () => {
  for (const answer of ["not-signature-bytes", null, Buffer.alloc(64).toString("base64")]) {
    assert.deepEqual(await sign("mainnet", () => answer), { ok: false, code: "SIGNATURE_BYTES_INVALID" });
  }
});
