import test from "node:test";
import assert from "node:assert/strict";
import { deriveBuyerOneTimeKey } from "../src/market-settlement.mjs";
import { deriveBuyerOneTimeKeyFromSeed, deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };

test("browser derivation from the signed-message seed matches validator BUY owner derivation", async () => {
  const seedHex = "ab".repeat(32);
  const keyIndex = 0;
  const nodeKey = await deriveBuyerOneTimeKey({ seedHex, keyIndex });
  const browserKey = await deriveBuyerOneTimeKeyFromSeed({ seedHex, keyIndex });
  assert.deepEqual(browserKey, nodeKey);
});

test("seed recovery derives MINT keys and separates them from BUY keys at the same index", async () => {
  const { seedHex, keyIndex } = mintKeyFixture;
  const buyerKeyIndex = BigInt(keyIndex);
  const mintKey = await deriveMintOneTimeKeyFromSeed({ seedHex, keyIndex: buyerKeyIndex });
  const buyKey = await deriveBuyerOneTimeKeyFromSeed({ seedHex, keyIndex: buyerKeyIndex });
  const recoveredMintKey = await deriveMintOneTimeKeyFromSeed({ seedHex, keyIndex: buyerKeyIndex });
  assert.equal(recoveredMintKey.buyerSpendSecret, mintKey.buyerSpendSecret);
  assert.equal(recoveredMintKey.buyerPk, mintKey.buyerPk);
  assert.equal(recoveredMintKey.buyerViewSecretKeyHex, mintKey.buyerViewSecretKeyHex);
  assert.equal(mintKey.buyerSpendSecret === buyKey.buyerSpendSecret, false);
  assert.equal(mintKey.buyerPk, recoveredMintKey.buyerPk);
});
