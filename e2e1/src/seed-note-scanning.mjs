import {
  deriveOperationalViewSecretFromSeed,
  validateViewKeyScanRange,
} from "./market-key-derivation-primitives-browser.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { deriveVoucherBuyRho } from "../../packages/zsat-core/src/rules/voucher-buy.mjs";
import { hexBytes } from "./market-payload-browser.mjs";
import { hexToBytes } from "@noble/hashes/utils.js";
import { tryDecryptCommittedNote } from "./note-scan-primitives.mjs";
import { VIEW_KEY_PURPOSES } from "./view-key-purposes.mjs";

/** Recover a known-owner note by scanning seed-derived operational viewing-key indexes in order. */
export async function scanEncryptedNoteFromSeed({
  seedHex,
  firstViewKeyIndex = 1,
  lastViewKeyIndex,
  ciphertextHex,
  ownerPk,
  commitment,
  assetId = "0",
  voucherBuyTxid,
}) {
  validateViewKeyScanRange(firstViewKeyIndex, lastViewKeyIndex, VIEW_KEY_PURPOSES.noteScan);
  if (!/^[1-9][0-9]*$/.test(String(ownerPk)) || BigInt(ownerPk) >= BN254_SCALAR_MODULUS) {
    throw new RangeError("ownerPk must be a non-zero canonical field element");
  }
  if (!/^(?:0|[1-9][0-9]*)$/.test(String(commitment)) || BigInt(commitment) >= BN254_SCALAR_MODULUS) {
    throw new RangeError("commitment must be a canonical field element");
  }
  const ciphertext = hexBytes(ciphertextHex, "note ciphertext");
  if (ciphertext.length !== 176) throw new RangeError("note ciphertext must be exactly 176 bytes");
  const poseidon = await getPoseidon();
  for (let keyIndex = firstViewKeyIndex; keyIndex <= lastViewKeyIndex; keyIndex++) {
    const viewSecretHex = deriveOperationalViewSecretFromSeed({
      seedHex,
      keyIndex,
      purpose: VIEW_KEY_PURPOSES.noteScan,
    });
    const note = await tryDecryptCommittedNote({
      poseidon,
      viewSecret: hexToBytes(viewSecretHex),
      ciphertext,
      ownerPk,
      commitment,
      assetId,
      // A VOUCHER_BUY note's rho is not in its ciphertext; it follows from the purchase txid.
      rho: voucherBuyTxid === undefined ? undefined : await deriveVoucherBuyRho(voucherBuyTxid, 0),
    });
    if (note === null) continue;
    return {
      ok: true,
      viewKeyIndex: keyIndex,
      note,
    };
  }
  return { ok: false, reason: "note was not found in the requested seed-derived index range" };
}
