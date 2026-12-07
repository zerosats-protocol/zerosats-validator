import test from "node:test";
import assert from "node:assert/strict";
import { normalizeFundingUtxo } from "../wallet-api/shared.mjs";

test("normalizeFundingUtxo preserves taproot spending metadata", () => {
  const tapLeafScript = [{ leafVersion: 192, script: "51", controlBlock: "c0" }];
  const utxo = normalizeFundingUtxo(
    {
      txid: "11".repeat(32),
      index: 2,
      scriptHex: "5120" + "22".repeat(32),
      amountSats: "9000",
      tapInternalKey: "33".repeat(32),
      tapMerkleRoot: "44".repeat(32),
      tapLeafScript,
      sighashType: 1,
    },
    "fundingUtxo",
  );

  assert.equal(utxo.tapInternalKey, "33".repeat(32));
  assert.equal(utxo.tapMerkleRoot, "44".repeat(32));
  assert.equal(utxo.tapLeafScript, tapLeafScript);
  assert.equal(utxo.sighashType, 1);
});

test("normalizeFundingUtxo omits absent taproot spending metadata", () => {
  const utxo = normalizeFundingUtxo(
    {
      txid: "11".repeat(32),
      index: 2,
      scriptHex: "0014" + "22".repeat(20),
      amountSats: "9000",
    },
    "fundingUtxo",
  );

  assert.equal(Object.hasOwn(utxo, "tapInternalKey"), false);
  assert.equal(Object.hasOwn(utxo, "tapMerkleRoot"), false);
  assert.equal(Object.hasOwn(utxo, "tapLeafScript"), false);
  assert.equal(Object.hasOwn(utxo, "sighashType"), false);
});
